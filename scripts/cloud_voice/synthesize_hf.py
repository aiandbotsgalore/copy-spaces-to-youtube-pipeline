#!/usr/bin/env python3
"""
scripts/cloud_voice/synthesize_hf.py

Cloud Neural Voice Synthesizer using OpenBMB VoxCPM-2 on Hugging Face Spaces.
Defaults to Logan's dedicated ZeroGPU Space: loganblack0/voxcpm-voice-clone.
Executes 100% in the cloud on Hugging Face ZeroGPU.
Zero local GPU inference required.
Uses Logan's designated reference sample for every request, with local reference audio format normalization,
automatic token failover across primary and backup Hugging Face tokens,
and native VoxCPM parameters (timesteps, cfg).
"""

import sys
import os
import re
import json
import time
import base64
import argparse
import shutil
import tempfile
import subprocess
from pathlib import Path
from gradio_client import Client, handle_file
from gradio_client.utils import QueueError

DEFAULT_LOGAN_REF_TEXT = (
    "Ten years before Hiroshima, the American presidency still belonged to a different world. "
    "This is Franklin Roosevelt at Boulder Dam in 1935."
)

def find_speaker_reference(project_root: Path, speaker: str = "Logan"):
    """
    Locates Logan's designated reference audio under public/speaker_samples/Logan/.
    Returns (ref_audio_path, ref_transcript).
    Logan is the only supported narrator reference. Other speaker names are rejected
    so Angela, Sav, generic, or randomly selected samples cannot enter narration.
    """
    target_speaker = speaker.strip() if speaker and speaker.strip() else "Logan"
    if target_speaker.lower() != "logan":
        raise ValueError("Only the Logan reference sample may be used for narration synthesis.")
    target_speaker = "Logan"
    speaker_dir = project_root / "public" / "speaker_samples" / target_speaker

    if not speaker_dir.exists():
        # Case-insensitive search fallback
        samples_root = project_root / "public" / "speaker_samples"
        if samples_root.exists():
            for d in samples_root.iterdir():
                if d.is_dir() and d.name.lower() == target_speaker.lower():
                    speaker_dir = d
                    break

    if not speaker_dir.exists():
        return None, None

    # Priority audio filenames
    # Note: Logan's master_reference.wav was updated to a 180s (17MB) archive sample, while
    # master_reference.mp3 is the 9.3s FDR clip matching DEFAULT_LOGAN_REF_TEXT.
    wav_candidate = speaker_dir / "master_reference.wav"
    mp3_candidate = speaker_dir / "master_reference.mp3"
    candidates = []
    if target_speaker.lower() == "logan" and mp3_candidate.exists() and wav_candidate.exists() and wav_candidate.stat().st_size > 2_000_000:
        candidates.extend([mp3_candidate, wav_candidate])
    else:
        candidates.extend([wav_candidate, mp3_candidate])

    # Any other audio files in directory
    for f in speaker_dir.glob("*.*"):
        if f.suffix.lower() in [".wav", ".mp3", ".m4a", ".ogg", ".flac"] and f not in candidates:
            candidates.append(f)

    found_audio = None
    for c in candidates:
        if c.exists() and c.stat().st_size > 1000:
            found_audio = c
            break

    if not found_audio:
        return None, None

    # Resolve transcript (must match the selected reference audio!)
    transcript = ""
    sidecar_txt = found_audio.with_suffix(".txt")
    if sidecar_txt.exists():
        try:
            transcript = sidecar_txt.read_text(encoding="utf-8").strip()
        except Exception:
            pass
    elif target_speaker.lower() == "logan" and (found_audio.name == "master_reference.mp3" or found_audio.stat().st_size < 1_000_000):
        transcript = DEFAULT_LOGAN_REF_TEXT

    return found_audio, transcript

def normalize_to_wav(source_audio: Path, temp_dir: Path, trim_sec: int = 15) -> Path:
    """
    Normalizes any audio file to 48kHz mono 16-bit WAV for optimal Gradio/VoxCPM transmission,
    capping long timbre-only samples to trim_sec so ZeroGPU inference stays fast and reliable.
    """
    normalized_wav = temp_dir / f"norm_{source_audio.stem}.wav"
    if shutil.which("ffmpeg"):
        cmd = [
            "ffmpeg", "-y", "-i", str(source_audio),
            "-t", str(trim_sec),
            "-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le",
            str(normalized_wav)
        ]
        res = subprocess.run(cmd, capture_output=True, text=True)
        if res.returncode == 0 and normalized_wav.exists():
            return normalized_wav

    raise RuntimeError("Unable to normalize Logan reference audio: ffmpeg failed or is not installed.")


def collect_hf_tokens(environ=None):
    """Return the configured HF token pool, rejecting an unconfigured runtime."""
    env = os.environ if environ is None else environ
    raw_tokens = []
    for key in ("HF_TOKEN", "HF_BACKUP_TOKEN"):
        value = env.get(key)
        if value and value.strip():
            raw_tokens.append(value.strip())
    extra = env.get("HF_TOKENS")
    if extra:
        raw_tokens.extend(token.strip() for token in extra.split(",") if token.strip())
    token_pool = []
    for token in raw_tokens:
        if token not in token_pool:
            token_pool.append(token)
    if not token_pool:
        raise RuntimeError("HF_TOKEN or HF_BACKUP_TOKEN is required for VoxCPM-2 synthesis.")
    return token_pool


def write_output_audio(result_path: Path, out_path: Path):
    """Convert the Space result to the requested output format without silent fallback."""
    if not result_path.exists() or result_path.stat().st_size <= 0:
        raise RuntimeError("The Hugging Face Space returned no readable audio file.")
    out_path.parent.mkdir(parents=True, exist_ok=True)
    if out_path.suffix.lower() != ".mp3" or result_path.suffix.lower() == ".mp3":
        shutil.copy2(result_path, out_path)
        return
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is required to convert VoxCPM-2 output to MP3.")
    converted = subprocess.run(
        ["ffmpeg", "-y", "-i", str(result_path), "-codec:a", "libmp3lame", "-b:a", "192k", str(out_path)],
        capture_output=True,
        text=True,
    )
    if converted.returncode != 0 or not out_path.exists() or out_path.stat().st_size <= 0:
        detail = (converted.stderr or "ffmpeg returned no diagnostic output").strip()[-500:]
        raise RuntimeError(f"ffmpeg failed to convert VoxCPM-2 output: {detail}")

def clean_script_text(raw: str) -> str:
    """
    Strips emotion/direction chips [laughing], [whisper], [deep breath], [urgent], etc.
    so bracketed instructions are NEVER read aloud by the speech synthesizer.
    """
    # Remove all square-bracketed tokens
    cleaned = re.sub(r"\[[^\]]*\]", " ", raw)
    # Collapse whitespace
    cleaned = re.sub(r"\s+", " ", cleaned).strip()
    return cleaned

def main():
    parser = argparse.ArgumentParser(description="Generate voice clone via OpenBMB VoxCPM-2 Hugging Face Space")
    parser.add_argument("--text", default=None, help="Text to generate in cloned voice")
    parser.add_argument("--text-b64", default=None, help="Base64-encoded text to generate")
    parser.add_argument("--speaker", default="Logan", help="Must be Logan. Other narrator references are rejected.")
    parser.add_argument("--instruction", default="clear, authentic podcast host tone", help="Style control instruction")
    parser.add_argument("--timesteps", type=int, default=15, help="Diffusion inference timesteps (10-30)")
    parser.add_argument("--cfg", type=float, default=2.0, help="Classifier-Free Guidance scale (1.0-5.0)")
    parser.add_argument("--out", required=True, help="Output destination path (MP3/WAV)")
    parser.add_argument("--retries", type=int, default=3, help="Max retry attempts on queue congestion")
    args = parser.parse_args()

    raw_text = ""
    if args.text_b64:
        try:
            raw_text = base64.b64decode(args.text_b64).decode("utf-8")
        except Exception:
            raw_text = args.text or ""
    elif args.text:
        raw_text = args.text
    else:
        print("[!] Either --text or --text-b64 must be provided.", file=sys.stderr)
        sys.exit(1)

    clean_text = clean_script_text(raw_text)
    if not clean_text:
        print("[!] Text is empty after stripping bracketed direction tokens.", file=sys.stderr)
        sys.exit(1)

    project_root = Path(__file__).resolve().parent.parent.parent

    # Logan-only reference lookup. There is deliberately no fallback to another speaker.
    try:
        ref_audio, ref_text = find_speaker_reference(project_root, args.speaker)
    except ValueError as exc:
        print(f"[!] {exc}", file=sys.stderr)
        sys.exit(1)
    if not ref_audio:
        print(f"[!] Reference audio for speaker '{args.speaker}' not found under public/speaker_samples/{args.speaker}/.", file=sys.stderr)
        sys.exit(1)

    temp_dir = Path(tempfile.mkdtemp(prefix="vox_synth_"))
    try:
        norm_ref_audio = normalize_to_wav(ref_audio, temp_dir)

        target_space = os.environ.get("VOXCPM_SPACE", "loganblack0/voxcpm-voice-clone")

        try:
            token_pool = collect_hf_tokens()
        except RuntimeError as exc:
            print(f"[!] {exc}", file=sys.stderr)
            sys.exit(2)

        print(f"[*] Target VoxCPM-2 Space: {target_space}")
        print(f"[*] Speaker: {args.speaker} (reference: {norm_ref_audio.name}, text: {'yes' if ref_text else 'timbre-only'})")
        print(f"[*] Generating VoxCPM-2 speech in cloud: \"{clean_text[:60]}...\" (timesteps={args.timesteps}, cfg={args.cfg})")

        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)

        result = None
        for token_idx, current_token in enumerate(token_pool):
            masked_token = f"...{current_token[-6:]}" if current_token and len(current_token) > 6 else ("present" if current_token else "none")
            print(f"[*] Connecting to {target_space} (token {token_idx + 1}/{len(token_pool)}: {masked_token})...")

            try:
                client = Client(target_space, token=current_token)
            except Exception as init_err:
                err_msg = str(init_err)
                if "404" in err_msg or "Repository Not Found" in err_msg:
                    print(f"[!] Space '{target_space}' not found on Hugging Face (404). Ensure the Space is created and deployed.", file=sys.stderr)
                else:
                    print(f"[!] Error connecting to {target_space} with token {masked_token}: {init_err}", file=sys.stderr)
                if token_idx < len(token_pool) - 1:
                    print(f"[*] Attempting next token in pool...", file=sys.stderr)
                    continue
                else:
                    sys.exit(1)

            token_succeeded = False
            failover_requested = False

            for attempt in range(1, args.retries + 1):
                try:
                    print(f"[*] Dispatching synthesis request (attempt {attempt}/{args.retries})...")
                    if target_space == "openbmb/VoxCPM-Demo":
                        result = client.predict(
                            text_input=clean_text,
                            control_instruction=args.instruction,
                            reference_wav_path_input=handle_file(str(norm_ref_audio)),
                            use_prompt_text=bool(ref_text),
                            prompt_text_input=ref_text or "",
                            cfg_value_input=float(args.cfg),
                            do_normalize=True,
                            denoise=False,
                            api_name="/generate"
                        )
                    else:
                        # Dedicated Logan Space API with timesteps and cfg_value
                        result = client.predict(
                            text=clean_text,
                            ref_audio=handle_file(str(norm_ref_audio)),
                            ref_text=ref_text or "",
                            timesteps=int(args.timesteps),
                            cfg_value=float(args.cfg),
                            api_name="/generate"
                        )
                    token_succeeded = True
                    break
                except QueueError as qe:
                    print(f"[!] Hugging Face queue is congested (attempt {attempt}): {qe}", file=sys.stderr)
                    if attempt < args.retries:
                        time.sleep(3)
                    else:
                        print(f"[!] Queue full after {args.retries} attempts.", file=sys.stderr)
                except Exception as e:
                    err_str = str(e)
                    print(f"[!] Error during synthesis (attempt {attempt}): {err_str}", file=sys.stderr)
                    if "quota" in err_str.lower() or "runs limit" in err_str.lower() or "429" in err_str or "exceeded" in err_str.lower():
                        if token_idx < len(token_pool) - 1:
                            print(f"[!] Token {masked_token} exceeded quota/rate limit. Failing over to backup token immediately...", file=sys.stderr)
                            failover_requested = True
                            break
                        else:
                            print("[!] All configured Hugging Face tokens have exceeded ZeroGPU quota/limits.", file=sys.stderr)
                            sys.exit(3)
                    if attempt < args.retries:
                        time.sleep(2)
                    else:
                        if token_idx < len(token_pool) - 1:
                            failover_requested = True
                            break
                        else:
                            sys.exit(1)

            if token_succeeded and result:
                break
            if failover_requested:
                continue

        if not result:
            print("[!] Synthesis failed to produce audio.", file=sys.stderr)
            sys.exit(1)

        write_output_audio(Path(str(result)), out_path)

        print(f"[OK] VoxCPM-2 Cloud voice synthesized: {out_path} ({out_path.stat().st_size} bytes)")

    finally:
        # Clean up temporary directory
        shutil.rmtree(temp_dir, ignore_errors=True)

if __name__ == "__main__":
    main()
