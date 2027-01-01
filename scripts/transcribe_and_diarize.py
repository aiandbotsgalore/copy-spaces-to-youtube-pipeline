#!/usr/bin/env python3
"""
scripts/transcribe_and_diarize.py - Cloud Audio Transcriber, Speaker Diarizer & Highlight Extractor

Transcribes Twitter Spaces with faster-whisper and SpeechBrain biometric diarization:
- Speech-to-text with word-level timestamps
- Automatic multi-speaker diarization & ECAPA-TDNN voiceprint matching
- Automated Cloud Audio Workarounds:
  * Auto-compression via FFmpeg (24kHz 64kbps mono) for high-bitrate audio near 2GB
  * Lossless 2-hour chunking & timestamp offset stitching for marathon spaces (>2 hours)
- Multi-tier contextual & acoustic speaker discovery (identifying Logan, hosts, guests, etc.)
- AI Highlight Clip extraction & cutting (via scripts/find_and_cut_best_clips.py)
- Direct upload of .txt, .srt, .json, and clips to GitHub Release assets
- Zero local PC disk/bandwidth usage (runs in GitHub Actions cloud runners or locally)
"""

import os
import sys
import re
import json
import time
import math
import shutil
import argparse
import tempfile
import subprocess
import urllib.parse
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple
from collections import defaultdict

import requests

try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

_SCRIPTS_DIR_STR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR_STR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR_STR)

_CACHED_ENCODERS: Dict[str, Any] = {}


def _release_torch_cuda_cache() -> None:
    """Releases cached PyTorch VRAM so CTranslate2 and SpeechBrain never starve each other."""
    try:
        import gc
        gc.collect()
        import torch
        if torch.cuda.is_available():
            torch.cuda.empty_cache()
    except Exception:
        pass


def _get_speechbrain_encoder(device: str):
    """Loads/reuses SpeechBrain ECAPA-TDNN encoder cleanly inside the active process."""
    cached = _CACHED_ENCODERS.get(device)
    if cached is not None:
        return cached
    from speechbrain.inference.speaker import EncoderClassifier
    savedir = os.path.join(os.path.expanduser("~"), ".cache", "speechbrain", "spkrec-ecapa-voxceleb")
    clf = EncoderClassifier.from_hparams(
        source="speechbrain/spkrec-ecapa-voxceleb",
        savedir=savedir,
        run_opts={"device": device},
    )
    _CACHED_ENCODERS[device] = clf
    return clf


def _clear_speechbrain_encoders() -> None:
    """Unloads cached SpeechBrain encoders from VRAM before heavy GPU Whisper batches."""
    _CACHED_ENCODERS.clear()
    _release_torch_cuda_cache()


def load_env_files():
    for f in [".env.local", ".env"]:
        p = Path(f)
        if p.exists():
            try:
                for line in p.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
            except Exception:
                pass


load_env_files()



def find_ffmpeg() -> str:
    """Finds ffmpeg executable across Linux, macOS, and Windows environments."""
    cand = shutil.which("ffmpeg")
    if cand:
        return cand
    for p in [
        "/usr/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
        r"C:\ffmpeg-6.1.1-essentials_build\bin\ffmpeg.exe",
        r"C:\Program Files\ffmpeg\bin\ffmpeg.exe",
        r"C:\Program Files\ShareX\ffmpeg.exe",
    ]:
        if os.path.exists(p):
            return p
    return "ffmpeg"


def find_ffprobe() -> str:
    """Finds ffprobe executable across Linux, macOS, and Windows environments."""
    cand = shutil.which("ffprobe")
    if cand:
        return cand
    for p in [
        "/usr/bin/ffprobe",
        "/usr/local/bin/ffprobe",
        r"C:\ffmpeg-6.1.1-essentials_build\bin\ffprobe.exe",
        r"C:\Program Files\ffmpeg\bin\ffprobe.exe",
        r"C:\Program Files\ShareX\ffprobe.exe",
    ]:
        if os.path.exists(p):
            return p
    return "ffprobe"


FFMPEG_EXE = find_ffmpeg()
FFPROBE_EXE = find_ffprobe()


def _safe_asset_stem(title: str, fallback: str = "transcript") -> str:
    """Produces an ASCII-only filename stem safe for GitHub Release uploads (no '#', emojis, or shell chars)."""
    cleaned = re.sub(r"[^A-Za-z0-9._-]+", "_", str(title or "")).strip("._-")
    return cleaned[:120] or fallback


def format_timestamp(seconds: float, srt: bool = False) -> str:
    """Formats seconds into HH:MM:SS or HH:MM:SS,mmm."""
    hours = int(seconds // 3600)
    minutes = int((seconds % 3600) // 60)
    secs = int(seconds % 60)
    millis = int((seconds - int(seconds)) * 1000)
    if srt:
        return f"{hours:02d}:{minutes:02d}:{secs:02d},{millis:03d}"
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{secs:02d}"
    return f"{minutes:02d}:{secs:02d}"


def get_audio_duration(file_path: Path) -> float:
    """Returns audio duration in seconds using ffprobe or ffmpeg."""
    try:
        cmd = [
            FFPROBE_EXE, "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(file_path)
        ]
        res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
        if res.returncode == 0 and res.stdout.strip():
            return float(res.stdout.strip())
    except Exception:
        pass

    try:
        cmd = [FFMPEG_EXE, "-i", str(file_path)]
        res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
        match = re.search(r"Duration:\s*(\d+):(\d+):(\d+\.?\d*)", res.stderr)
        if match:
            h, m, s = match.groups()
            return int(h) * 3600 + int(m) * 60 + float(s)
    except Exception:
        pass

    # Fallback for MP3 files based on standard 160 kbps CBR stream rate (20,000 bytes/sec)
    try:
        if file_path.exists() and file_path.stat().st_size > 0:
            bytes_size = file_path.stat().st_size
            est_seconds = bytes_size / 20000.0
            print(f"[*] Estimated duration from MP3 file size ({bytes_size / (1024*1024):.1f} MB): {format_timestamp(est_seconds)}")
            return est_seconds
    except Exception:
        pass

    return 0.0


def load_known_speakers(repo_root: Optional[Path] = None) -> List[str]:
    """Loads known recurring hosts and community speakers."""
    default_speakers = [
        "Angela", "Logan", "Oor", "Eric Hecker", "Mary", "Shane",
        "Lana", "Rick Doty", "Gabe", "Parr", "Chan", "Tom"
    ]
    known_set = set(default_speakers)

    paths_to_try = []
    if repo_root:
        paths_to_try.append(repo_root / "voice_profiles.json")
    paths_to_try.extend([
        Path("voice_profiles.json"),
        Path(__file__).parent.parent / "voice_profiles.json",
        Path(__file__).parent / "voice_profiles.json"
    ])

    for p in paths_to_try:
        if p.exists():
            try:
                with open(p, "r", encoding="utf-8") as f:
                    data = json.load(f)
                    for k in data.get("profiles", {}).keys():
                        if k and not k.lower().startswith("speaker"):
                            known_set.add(k.strip())
            except Exception:
                pass
    extra_hints = os.environ.get("EPISODE_SPEAKER_HINTS", "").strip()
    if extra_hints:
        for item in re.split(r"[,;/|]+", extra_hints):
            clean = item.strip()
            if clean and not clean.lower().startswith("speaker"):
                known_set.add(clean)

    return sorted(list(known_set))


def resolve_speakers_llm(
    segments: List[Dict[str, Any]],
    title: str,
    known_speakers: List[str],
    gemini_key: str = "",
    cohere_key: str = "",
    openrouter_key: str = "",
    acoustic_hints: Optional[Dict[str, str]] = None
) -> Dict[str, str]:
    """Resolves speaker names via LLM with conversational context and acoustic voiceprint anchors."""
    if not segments:
        return {}

    total_segs = len(segments)
    sample_candidates = segments if total_segs <= 120 else (
        segments[:60] + segments[max(60, (total_segs // 2) - 20):max(60, (total_segs // 2) + 20)] + segments[-40:]
    )
    sample_lines = [f"[{s['start']:.1f}s] {s['speaker']}: {s['text']}" for s in sample_candidates]
    transcript_sample = "\n".join(sample_lines)

    hints_block = ""
    if acoustic_hints:
        hint_items = ", ".join(f"{k} = {v}" for k, v in acoustic_hints.items())
        hints_block = f"\nConfirmed Acoustic Voiceprint Anchors (100% Verified): {hint_items}\nUse these confirmed speakers as conversational anchors to deduce who the remaining generic speakers are when they address each other.\n"

    prompt = f"""You are an expert audio diarization analyst. Identify the real names of the generic speakers (e.g. Speaker A, Speaker B, etc.) in this Twitter Space transcript.

Space Title: {title}
Known Community Hosts & Recurring Speakers: {', '.join(known_speakers)}{hints_block}
Diarization & Identification Rules:
1. Direct Self-Introductions: Look for speakers introducing themselves (e.g. "I'm Angela", "This is Logan").
2. Direct Conversational Address: Look for when one speaker directly addresses another (e.g. "Good morning Angela, thanks for hosting", "I agree with you Angela"). Note who was speaking before or after.
3. Third-Person vs Direct Address: Do NOT confuse talking ABOUT a person (e.g. "we are reading Logan Black chats") with the person speaking!
4. Host Identification: The dominant speaker who is addressed as host by participants is the host.
5. Only map speakers you are confident about (confidence >= 0.70). Do not use generic labels like "Unknown" or "Speaker".

Return a valid JSON object with this exact schema:
{{
  "speaker_mappings": [
    {{"speaker_id": "Speaker A", "identified_name": "Angela", "confidence": 0.95}}
  ]
}}

Transcript sample:
{transcript_sample}
"""

    def parse_speaker_json(text: str) -> Dict[str, str]:
        if not text:
            return {}
        clean_text = text.strip()
        if "```" in clean_text:
            m = re.search(r"```(?:json)?\s*([\s\S]*?)\s*```", clean_text)
            if m:
                clean_text = m.group(1).strip()
        try:
            parsed = json.loads(clean_text)
            out_map = {}
            for item in parsed.get("speaker_mappings", []):
                spk_id = item.get("speaker_id", "").strip()
                name = item.get("identified_name", "").strip()
                conf = float(item.get("confidence", 0.0))
                if spk_id and spk_id.lower().startswith("speaker") and name and conf >= 0.70 and not name.lower().startswith("speaker"):
                    out_map[spk_id] = name
            return out_map
        except Exception:
            return {}

    # Tier 1: Cohere Free API (command-r-plus-08-2024 / command-r-08-2024)
    if cohere_key:
        for cohere_model in ["command-r-plus-08-2024", "command-r-08-2024"]:
            try:
                resp = requests.post(
                    "https://api.cohere.com/v2/chat",
                    headers={
                        "Authorization": f"Bearer {cohere_key}",
                        "Content-Type": "application/json"
                    },
                    json={
                        "model": cohere_model,
                        "messages": [{"role": "user", "content": prompt}],
                        "temperature": 0.2
                    },
                    timeout=45
                )
                if resp.status_code == 200:
                    data = resp.json()
                    content_items = data.get("message", {}).get("content", [])
                    out = "".join(c.get("text", "") for c in content_items if isinstance(c, dict))
                    mapped = parse_speaker_json(out)
                    if mapped:
                        return mapped
                else:
                    print(f"[!] Notice: Cohere ({cohere_model}) returned HTTP {resp.status_code}")
            except Exception as e:
                print(f"[!] Notice: Cohere speaker resolution error ({cohere_model}): {e}")

    # Tier 2: OpenRouter Free Models ($0.00 cost)
    if openrouter_key:
        free_or_models = [
            "nvidia/nemotron-3-ultra-550b-a55b:free",
            "google/gemma-4-31b-it:free",
            "openrouter/free"
        ]
        for or_model in free_or_models:
            try:
                resp = requests.post(
                    "https://openrouter.ai/api/v1/chat/completions",
                    headers={
                        "Authorization": f"Bearer {openrouter_key}",
                        "Content-Type": "application/json"
                    },
                    json={
                        "model": or_model,
                        "messages": [{"role": "user", "content": prompt}],
                        "temperature": 0.2,
                        "max_tokens": 1000
                    },
                    timeout=45
                )
                if resp.status_code == 200:
                    out = resp.json()["choices"][0]["message"]["content"]
                    mapped = parse_speaker_json(out)
                    if mapped:
                        return mapped
                else:
                    print(f"[!] Notice: OpenRouter ({or_model}) returned HTTP {resp.status_code}")
            except Exception as e:
                print(f"[!] Notice: OpenRouter speaker resolution error ({or_model}): {e}")

    return {}


def analyze_conversational_heuristics(
    segments: List[Dict[str, Any]],
    known_speakers: List[str]
) -> Dict[str, str]:
    """Deterministic conversational analyzer detecting self-intros and vocatives."""
    if not segments or not known_speakers:
        return {}

    name_pattern = "|".join(re.escape(n) for n in known_speakers)
    self_intro_re = re.compile(
        rf"(?:(?<!said\s)(?<!says\s)(?<!told\s)\b(?:i(?:'m| am)|this is|my name is|it(?:'s| s) me)\s+({name_pattern})\b)",
        re.IGNORECASE
    )
    direct_addr_re = re.compile(
        rf"(?:"
        rf"(?:[,\.\?!]|\b(?:hey|hi|hello|morning|thanks|thank you|sorry|appreciate|agree with|tell|ask|apologize to|here)\b)\s*,?\s*({name_pattern})\b"
        rf"|"
        rf"\b({name_pattern})\s*,\s*(?:what|can|could|do|did|would|are|you|how|let|please|i think|i know|look|see|yeah)\b"
        rf")",
        re.IGNORECASE
    )
    third_person_re = re.compile(
        rf"\b(?:about|reading|post|allegation|chats|tweets|video|expose|unmasked|story of)\s+({name_pattern})\b|"
        rf"\b({name_pattern})(?:'s|\s+chats|\s+video|\s+tweets|\s+allegations|\s+was|\s+did|\s+said)\b",
        re.IGNORECASE
    )

    talk_times = {}
    for s in segments:
        talk_times[s["speaker"]] = talk_times.get(s["speaker"], 0.0) + (s["end"] - s["start"])
    top_spk = max(talk_times.items(), key=lambda x: x[1])[0] if talk_times else None

    speaker_scores = defaultdict(lambda: defaultdict(float))

    for i, seg in enumerate(segments):
        spk = seg["speaker"]
        text = seg["text"]

        for intro in self_intro_re.findall(text):
            target = next(n for n in known_speakers if n.lower() == intro.lower())
            speaker_scores[spk][target] += 10.0

        for m in direct_addr_re.findall(text):
            found_raw = next(n for n in m if n)
            target = next(n for n in known_speakers if n.lower() == found_raw.lower())
            idx_name = text.lower().find(found_raw.lower())
            surrounding = text[max(0, idx_name - 20):idx_name + len(found_raw) + 20]
            if third_person_re.search(surrounding) and not any(k in surrounding.lower() for k in ["morning", "thanks", "apologize", "here,"]):
                continue

            if i > 0 and segments[i - 1]["speaker"] != spk:
                speaker_scores[segments[i - 1]["speaker"]][target] += 3.0
            elif top_spk and spk != top_spk:
                speaker_scores[top_spk][target] += 2.0

    mappings = {}
    assigned = set()
    for spk, scores in sorted(speaker_scores.items(), key=lambda item: max(item[1].values(), default=0.0), reverse=True):
        if not scores or not spk.lower().startswith("speaker"):
            continue
        best_name, best_score = max(scores.items(), key=lambda x: x[1])
        if best_name in assigned:
            continue
        if best_score >= 5.0:
            mappings[spk] = best_name
            assigned.add(best_name)

    return mappings


def resolve_speakers_acoustically(
    segments: List[Dict[str, Any]],
    audio_path: Optional[Path] = None,
    profiles_file: str = "voice_profiles.json",
    predecoded_audio: Optional[Any] = None,
    time_offset: float = 0.0,
    clear_encoder_cache: bool = True,
) -> Dict[str, str]:
    """
    1. Splits any merged speaker cluster where isolated turns diverge sharply in embedding space.
    2. Matches speakers against 192-dim SpeechBrain ECAPA-TDNN voiceprints in voice_profiles.json
       using in-process batched GPU/CPU inference, many-to-one cluster matching, and margin gating.
    """
    if not segments or (predecoded_audio is None and (not audio_path or not Path(audio_path).exists())):
        return {}
    prof_path = None
    for p in [Path(profiles_file), Path(__file__).resolve().parent.parent / "voice_profiles.json", Path(__file__).resolve().parent / "voice_profiles.json", Path("public/voice_profiles.json")]:
        if p.exists():
            prof_path = p
            break
    if not prof_path:
        return {}

    try:
        with open(prof_path, "r", encoding="utf-8") as f:
            prof_data = json.load(f)
    except Exception:
        return {}

    enrolled_profiles = {}
    paused_profiles = set()
    for name, p in prof_data.get("profiles", {}).items():
        if not isinstance(p, dict):
            continue
        emb = p.get("embedding")
        has_audio_ref = bool(
            p.get("sample_audio_url_cdn")
            or p.get("sample_audio_path")
            or p.get("samples")
        )
        if (has_audio_ref and p.get("identity_verified") is True
                and p.get("embedding_model") == "speechbrain/spkrec-ecapa-voxceleb"
                and isinstance(emb, list) and len(emb) == 192
                and all(isinstance(v, (int, float)) and math.isfinite(v) for v in emb)
                and any(v != 0 for v in emb)):
            enrolled_profiles[name] = emb
            if p.get("suggestions_paused") is True:
                paused_profiles.add(name)

    if not enrolled_profiles:
        return {}

    generic_spk_re = re.compile(r"^(?:chunk\d+_)?(?:speaker\b.*|multiple speakers|unknown)$", re.IGNORECASE)

    # Group candidate turns (4.2s - 16.5s) per generic speaker with crosstalk isolation & 0.4s edge trimming
    spk_candidates: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for idx, s in enumerate(segments):
        spk = s.get("speaker", "")
        spk_low = str(spk or "").strip().lower()
        if not spk_low or not generic_spk_re.match(spk_low):
            continue
        raw_start = float(s.get("start", 0))
        raw_end = float(s.get("end", 0))
        raw_dur = raw_end - raw_start
        words_n = len((s.get("text") or "").split())
        if raw_dur < 4.2 or raw_dur > 16.5 or words_n < 6:
            continue

        prev_s = segments[idx - 1] if idx > 0 else None
        next_s = segments[idx + 1] if idx < len(segments) - 1 else None
        gap_before = (raw_start - float(prev_s.get("end", 0))) if (prev_s and prev_s.get("speaker") != spk) else 2.0
        gap_after = (float(next_s.get("start", raw_end + 10)) - raw_end) if (next_s and next_s.get("speaker") != spk) else 2.0
        is_isolated = gap_before >= 0.4 and gap_after >= 0.4

        trim_pad = 0.4 if raw_dur >= 5.2 else 0.15
        trimmed_start = round(raw_start + trim_pad, 2)
        trimmed_dur = round(raw_dur - (trim_pad * 2), 2)

        words_list = s.get("words") or []
        avg_conf = (
            sum(float(w.get("confidence", 0.92)) for w in words_list) / len(words_list)
            if words_list else 0.92
        )
        if avg_conf < 0.75:
            continue

        spk_conf = float(s.get("speaker_confidence", 0.90) or 0.90)
        quality_score = (
            (20.0 if is_isolated else 0.0)
            + (avg_conf * 10.0)
            + (spk_conf * 15.0)
            - abs(trimmed_dur - 8.5)
        )
        spk_candidates[spk].append({
            "seg_idx": idx,
            "start": trimmed_start,
            "duration": trimmed_dur,
            "quality_score": quality_score,
            "speaker_confidence": spk_conf,
        })

    if not spk_candidates:
        return {}

    try:
        import numpy as np
        import soundfile as sf
        import torch
    except Exception as imp_err:
        print(f"[!] Notice: Acoustic voiceprint matching skipped ({imp_err})")
        return {}

    tmp_dir: Optional[Path] = None
    clip_items: List[Tuple[str, int, Any]] = []
    try:
        for spk, cands in spk_candidates.items():
            cands.sort(key=lambda c: c["quality_score"], reverse=True)
            picked = []
            for c in cands:
                if all(abs(c["start"] - p["start"]) >= 15.0 for p in picked):
                    picked.append(c)
                if len(picked) >= 5:
                    break
            if not picked:
                picked = cands[:3]

            low_spk_conf_cands = [
                c for c in cands
                if c not in picked and c.get("speaker_confidence", 1.0) < 0.72 and c["duration"] >= 4.5
            ][:3]
            picked.extend(low_spk_conf_cands)

            for c_idx, clip in enumerate(picked):
                if predecoded_audio is not None:
                    rel_start = max(0.0, float(clip["start"]) - float(time_offset))
                    s_i = int(rel_start * 16000)
                    e_i = min(len(predecoded_audio), int((rel_start + float(clip["duration"])) * 16000))
                    if e_i - s_i < 16000:
                        continue
                    sig = np.asarray(predecoded_audio[s_i:e_i], dtype=np.float32)
                else:
                    if tmp_dir is None:
                        tmp_dir = Path(tempfile.mkdtemp(prefix="sp_voice_match_"))
                    safe_spk = re.sub(r"[^a-zA-Z0-9_]", "_", spk)
                    out_w = tmp_dir / f"{safe_spk}_{c_idx}.wav"
                    cmd = [
                        FFMPEG_EXE, "-y",
                        "-ss", str(clip["start"]),
                        "-t", str(clip["duration"]),
                        "-i", str(audio_path),
                        "-ac", "1", "-ar", "16000",
                        str(out_w),
                    ]
                    try:
                        r = subprocess.run(cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=30)
                        if r.returncode != 0 or not out_w.exists():
                            continue
                        sig, sr = sf.read(str(out_w))
                        if sig.ndim > 1:
                            sig = np.mean(sig, axis=1)
                        sig = sig.astype(np.float32)
                        if len(sig) < sr * 1.0:
                            continue
                    except Exception:
                        continue
                peak = float(np.max(np.abs(sig)))
                if peak > 1e-6:
                    sig = (sig / peak).astype(np.float32)
                clip_items.append((spk, int(clip["seg_idx"]), sig))
    finally:
        if tmp_dir is not None:
            shutil.rmtree(tmp_dir, ignore_errors=True)

    if not clip_items:
        return {}

    matched_map: Dict[str, str] = {}
    try:
        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        classifier = _get_speechbrain_encoder(device)

        profiles_norm = {}
        for k, v in enrolled_profiles.items():
            vec = np.asarray(v, dtype=np.float32)
            n = float(np.linalg.norm(vec))
            if n > 1e-6:
                profiles_norm[k] = vec / n

        clip_items.sort(key=lambda item: len(item[2]))
        spk_embs: Dict[str, List[Tuple[int, np.ndarray]]] = defaultdict(list)
        batch_sz = 24 if device.startswith("cuda") else 16
        with torch.inference_mode():
            for b_start in range(0, len(clip_items), batch_sz):
                batch = clip_items[b_start:b_start + batch_sz]
                max_len = max(len(c) for _, _, c in batch)
                wav_batch = torch.zeros((len(batch), max_len), dtype=torch.float32)
                lens = torch.zeros(len(batch), dtype=torch.float32)
                for row_i, (_, _, sig) in enumerate(batch):
                    wav_batch[row_i, :len(sig)] = torch.from_numpy(sig)
                    lens[row_i] = float(len(sig)) / float(max_len)
                embs = classifier.encode_batch(wav_batch.to(device), wav_lens=lens.to(device)).squeeze(1).cpu().numpy()
                if embs.ndim == 1:
                    embs = embs[np.newaxis, :]
                for row_i, (spk, seg_idx, _) in enumerate(batch):
                    vec = embs[row_i]
                    en = float(np.linalg.norm(vec))
                    if en > 1e-6:
                        spk_embs[spk].append((seg_idx, vec / en))

        spk_vecs: Dict[str, np.ndarray] = {}
        split_overrides: Dict[int, str] = {}
        for spk, entries in spk_embs.items():
            embs_list = [e for _, e in entries]
            if len(embs_list) >= 3:
                mat = np.stack(embs_list, axis=0)
                c_vec = np.mean(mat, axis=0)
                cn = float(np.linalg.norm(c_vec))
                if cn > 1e-6:
                    c_vec = c_vec / cn
                sims = np.dot(mat, c_vec)
                med = float(np.median(sims))
                divergent = [i for i in range(len(embs_list)) if sims[i] < 0.36]
                if len(divergent) >= 2:
                    sub_spk = f"{spk}_B"
                    for i in divergent:
                        split_overrides[entries[i][0]] = sub_spk
                    sub_mean = np.mean([embs_list[i] for i in divergent], axis=0)
                    smn = float(np.linalg.norm(sub_mean))
                    if smn > 1e-6:
                        spk_vecs[sub_spk] = sub_mean / smn
                inliers = [embs_list[i] for i in range(len(embs_list)) if sims[i] >= max(0.45, med - 0.18)]
                if inliers:
                    embs_list = inliers
            mean_v = np.mean(embs_list, axis=0)
            mn = float(np.linalg.norm(mean_v))
            if mn > 1e-6:
                spk_vecs[spk] = mean_v / mn

        # Many-to-one matching: multiple split clusters for the same person all get labeled cleanly.
        pairs = []
        for spk, s_vec in spk_vecs.items():
            scored = []
            for p_name, p_vec in profiles_norm.items():
                scored.append((float(np.dot(s_vec, p_vec)), p_name))
            scored.sort(reverse=True)
            if scored:
                best_sim, best_name = scored[0]
                runner_up_sim = scored[1][0] if len(scored) > 1 else 0.0
                margin = best_sim - runner_up_sim
                spk_clean = str(spk).strip().lower()
                is_ambig = any(spk_clean.endswith(tag) for tag in ("multiple speakers", "unknown"))
                min_req_sim = 0.60 if is_ambig else 0.54
                req_margin = 0.03 if (best_sim >= 0.64 and not is_ambig) else 0.06
                if best_name not in paused_profiles and best_sim >= min_req_sim and margin >= req_margin:
                    pairs.append((best_sim, spk, best_name))

        pairs.sort(reverse=True)
        assigned_spks = set()
        for sim, spk, p_name in pairs:
            if spk not in assigned_spks:
                matched_map[spk] = p_name
                assigned_spks.add(spk)

        for s_idx, new_spk_tag in split_overrides.items():
            if 0 <= s_idx < len(segments) and new_spk_tag in matched_map:
                segments[s_idx].setdefault("raw_speaker", segments[s_idx].get("speaker", new_spk_tag))
                segments[s_idx]["speaker"] = new_spk_tag
                for w in (segments[s_idx].get("words") or []):
                    w["speaker"] = new_spk_tag
        if matched_map:
            print(f"[*] Acoustic Voiceprint Matching Identified: {matched_map}")
    except Exception as e:
        print(f"[!] Notice: Acoustic voiceprint matching skipped ({e})")
    finally:
        if clear_encoder_cache:
            _clear_speechbrain_encoders()

    return matched_map


def extract_generic_speaker_centroids(
    segments: List[Dict[str, Any]],
    audio_path: Optional[Path] = None,
    predecoded_audio: Optional[Any] = None,
    time_offset: float = 0.0,
    clear_encoder_cache: bool = True,
) -> Dict[str, List[float]]:
    """
    Computes one L2-normalized 192-d ECAPA centroid per unmatched generic 'Speaker N' label
    so multi-part episodes can reconcile speakers consistently across parts without reloading audio.
    """
    if not segments or (predecoded_audio is None and (not audio_path or not Path(audio_path).exists())):
        return {}
    generic_re = re.compile(r"^Speaker\s+\d+$", re.IGNORECASE)
    cands_by_spk: Dict[str, List[Tuple[float, float, float]]] = defaultdict(list)
    for idx, s in enumerate(segments):
        spk = str(s.get("speaker") or "").strip()
        if not generic_re.match(spk):
            continue
        start = float(s.get("start", 0.0))
        end = float(s.get("end", start))
        dur = end - start
        if dur < 2.0:
            continue
        prev_s = segments[idx - 1] if idx > 0 else None
        next_s = segments[idx + 1] if idx < len(segments) - 1 else None
        gap_before = (start - float(prev_s.get("end", 0.0))) if (prev_s and prev_s.get("speaker") != spk) else 2.0
        gap_after = (float(next_s.get("start", end + 10.0)) - end) if (next_s and next_s.get("speaker") != spk) else 2.0
        score = (10.0 if (gap_before >= 0.3 and gap_after >= 0.3) else 0.0) + min(dur, 12.0)
        cands_by_spk[spk].append((score, start, min(dur, 12.0)))

    if not cands_by_spk:
        return {}

    try:
        import numpy as np
        import soundfile as sf
        import torch
    except Exception:
        return {}

    audio_data = predecoded_audio
    tmp_wav_dir = None
    if audio_data is None:
        audio_data, _, tmp_wav_dir = _decode_audio_16k_mono(Path(audio_path))
    if audio_data is None:
        return {}

    sr = 16000
    clip_items: List[Tuple[str, Any]] = []
    try:
        for spk, cands in cands_by_spk.items():
            cands.sort(reverse=True)
            picked: List[Tuple[float, float, float]] = []
            for cand in cands:
                if all(abs(cand[1] - p[1]) >= 12.0 for p in picked):
                    picked.append(cand)
                if len(picked) >= 4:
                    break
            if not picked:
                picked = cands[:2]
            for _, st, dur in picked:
                rel_st = max(0.0, st - float(time_offset))
                s_i = int(rel_st * sr)
                e_i = min(len(audio_data), int((rel_st + dur) * sr))
                if e_i - s_i < sr:
                    continue
                sig = np.asarray(audio_data[s_i:e_i], dtype=np.float32)
                peak = float(np.max(np.abs(sig)))
                if peak > 1e-6:
                    sig = (sig / peak).astype(np.float32)
                clip_items.append((spk, sig))

        if not clip_items:
            return {}

        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        classifier = _get_speechbrain_encoder(device)
        clip_items.sort(key=lambda item: len(item[1]))
        embs_by_spk: Dict[str, List[Any]] = defaultdict(list)
        batch_sz = 24 if device.startswith("cuda") else 16
        with torch.inference_mode():
            for b_start in range(0, len(clip_items), batch_sz):
                batch = clip_items[b_start:b_start + batch_sz]
                max_len = max(len(c) for _, c in batch)
                wav_batch = torch.zeros((len(batch), max_len), dtype=torch.float32)
                lens = torch.zeros(len(batch), dtype=torch.float32)
                for row_i, (_, sig) in enumerate(batch):
                    wav_batch[row_i, :len(sig)] = torch.from_numpy(sig)
                    lens[row_i] = float(len(sig)) / float(max_len)
                embs = classifier.encode_batch(wav_batch.to(device), wav_lens=lens.to(device)).squeeze(1).cpu().numpy()
                if embs.ndim == 1:
                    embs = embs[np.newaxis, :]
                for row_i, (spk, _) in enumerate(batch):
                    v = embs[row_i]
                    n = float(np.linalg.norm(v))
                    if n > 1e-6:
                        embs_by_spk[spk].append(v / n)

        centroids: Dict[str, List[float]] = {}
        for spk, vecs in embs_by_spk.items():
            mean_v = np.mean(np.stack(vecs, axis=0), axis=0)
            mn = float(np.linalg.norm(mean_v))
            if mn > 1e-6:
                centroids[spk] = [float(x) for x in (mean_v / mn)]
        return centroids
    except Exception as exc:
        print(f"[!] Notice: Generic centroid extraction skipped ({exc})")
        return {}
    finally:
        if tmp_wav_dir is not None:
            shutil.rmtree(tmp_wav_dir, ignore_errors=True)
        if clear_encoder_cache:
            _clear_speechbrain_encoders()


def resolve_speakers_intelligently(
    segments: List[Dict[str, Any]],
    title: str = "",
    gemini_key: str = "",
    cohere_key: str = "",
    openrouter_key: str = "",
    audio_path: Optional[Path] = None,
    predecoded_audio: Optional[Any] = None,
    time_offset: float = 0.0,
    clear_encoder_cache: bool = True,
) -> Tuple[List[Dict[str, Any]], Dict[str, str]]:
    """Comprehensive multi-tier speaker identification (Acoustic Voiceprints)."""
    if not segments:
        return segments, {}

    raw_speakers = {str(s.get("speaker", "")).strip() for s in segments}
    if (len(segments) > 15 and len(raw_speakers) == 1
            and next(iter(raw_speakers)).lower().startswith("speaker")):
        print("[!] Speaker identification withheld: long recording has only one generic "
              "speaker cluster. Whisper transcription is not diarization.")
        return segments, {}

    if any(s.get("diarization_status") == "not_performed" for s in segments):
        return segments, {}

    # Tier 0: Neural Acoustic Voiceprint Matching (192-dim ECAPA-TDNN)
    acoustic_mappings = resolve_speakers_acoustically(
        segments=segments,
        audio_path=audio_path,
        predecoded_audio=predecoded_audio,
        time_offset=time_offset,
        clear_encoder_cache=clear_encoder_cache,
    )

    final_mappings = dict(acoustic_mappings)

    if final_mappings:
        print(f"[*] AI Speaker Resolution Identified:")
        for spk_id, name in final_mappings.items():
            print(f"    • {spk_id} -> {name}")
        for s in segments:
            if s.get("speaker_verified") or s.get("attribution", {}).get("method") == "human_verified":
                continue
            if s["speaker"] in final_mappings:
                resolved_name = final_mappings[s["speaker"]]
                s.setdefault("raw_speaker", s["speaker"])
                s["speaker"] = resolved_name
                s["attribution"] = {"method": "acoustic", "model": "speechbrain/spkrec-ecapa-voxceleb"}
                for w in (s.get("words") or []):
                    w["speaker"] = resolved_name

    return segments, final_mappings


def _decode_audio_16k_mono(audio_path: Path) -> Tuple[Optional[Any], Optional[Path], Optional[Path]]:
    """Decodes audio once to 16kHz mono float32 WAV via FFmpeg, bypassing PyAV version quirks."""
    try:
        import numpy as np
        import soundfile as sf
    except Exception:
        return None, None, None
    tmp_dir = Path(tempfile.mkdtemp(prefix="sp_wav_"))
    wav_path = tmp_dir / "cond_16k.wav"
    conv = subprocess.run(
        [FFMPEG_EXE, "-y", "-threads", "0", "-i", str(audio_path), "-ac", "1", "-ar", "16000", str(wav_path)],
        capture_output=True,
        encoding="utf-8",
        errors="replace",
        timeout=900,
    )
    if conv.returncode != 0 or not wav_path.exists():
        shutil.rmtree(tmp_dir, ignore_errors=True)
        return None, None, None
    audio_data, _ = sf.read(str(wav_path), dtype="float32")
    if audio_data.ndim > 1:
        audio_data = np.mean(audio_data, axis=1)
    return audio_data, wav_path, tmp_dir


def _diarize_segments_speechbrain(
    audio_path: Path,
    segments: List[Dict[str, Any]],
    time_offset: float = 0.0,
    predecoded_audio: Optional[Any] = None,
    clear_encoder_cache: bool = True,
) -> List[Dict[str, Any]]:
    """
    Diarizes faster-whisper segments using SpeechBrain ECAPA-TDNN embeddings
    and complete-linkage cosine clustering when multiple distinct speakers exist.
    """
    if not segments:
        return segments
    try:
        import numpy as np
        import torch
        from speechbrain.inference.speaker import EncoderClassifier  # noqa: F401
        from spacepipe_transcribe_core import (
            align_raw_speaker_tags,
            reconcile_micro_clusters,
            split_multi_turn_segments,
        )
    except Exception as imp_err:
        print(f"[!] Notice: SpeechBrain diarization unavailable ({imp_err}); keeping un-diarized segments.", flush=True)
        return segments

    segments = split_multi_turn_segments(segments, max_dur=12.0, min_pause=0.35)

    sr = 16000
    tmp_wav_dir = None
    audio_data = predecoded_audio
    if audio_data is None:
        audio_data, _, tmp_wav_dir = _decode_audio_16k_mono(audio_path)
    if audio_data is None:
        return segments

    try:
        device = "cuda:0" if torch.cuda.is_available() else "cpu"
        classifier = _get_speechbrain_encoder(device)

        # Build normalized turn windows (>= 1.8s) and sort by length for padded GPU/CPU micro-batches
        pending_chunks: List[Tuple[int, np.ndarray]] = []
        for idx, s in enumerate(segments):
            rel_start = max(0.0, float(s["start"]) - time_offset)
            rel_end = max(rel_start, float(s["end"]) - time_offset)
            if (rel_end - rel_start) < 1.8:
                continue
            s_i = int(rel_start * sr)
            e_i = min(len(audio_data), int(min(rel_end, rel_start + 12.0) * sr))
            chunk = audio_data[s_i:e_i]
            if len(chunk) < int(1.8 * sr):
                continue
            peak = float(np.max(np.abs(chunk)))
            if peak > 1e-6:
                chunk = (chunk / peak).astype(np.float32)
            pending_chunks.append((idx, chunk))

        if len(pending_chunks) < 2:
            return segments

        pending_chunks.sort(key=lambda item: len(item[1]))
        if torch.cuda.is_available():
            torch.backends.cuda.matmul.allow_tf32 = True
            torch.backends.cudnn.allow_tf32 = True
        batch_sz = 64 if device.startswith("cuda") else 16
        vec_by_seg: Dict[int, np.ndarray] = {}
        with torch.inference_mode():
            for b_start in range(0, len(pending_chunks), batch_sz):
                batch_items = pending_chunks[b_start:b_start + batch_sz]
                max_len = max(len(c) for _, c in batch_items)
                wav_batch = torch.zeros((len(batch_items), max_len), dtype=torch.float32)
                lens = torch.zeros(len(batch_items), dtype=torch.float32)
                for row_i, (_, c) in enumerate(batch_items):
                    wav_batch[row_i, :len(c)] = torch.from_numpy(c)
                    lens[row_i] = float(len(c)) / float(max_len)
                embs = classifier.encode_batch(wav_batch.to(device), wav_lens=lens.to(device)).squeeze(1).cpu().numpy()
                if embs.ndim == 1:
                    embs = embs[np.newaxis, :]
                for row_i, (seg_idx, _) in enumerate(batch_items):
                    vec = embs[row_i]
                    norm = float(np.linalg.norm(vec))
                    if norm > 1e-6:
                        vec_by_seg[seg_idx] = vec / norm

        emb_seg_indices = sorted(vec_by_seg.keys())
        emb_vectors = [vec_by_seg[idx] for idx in emb_seg_indices]

        if len(emb_vectors) < 2:
            return segments

        from scipy.cluster.hierarchy import linkage, fcluster
        from scipy.spatial.distance import squareform

        emb_mat = np.stack(emb_vectors, axis=0)
        dot_mat = np.clip(np.dot(emb_mat, emb_mat.T), -1.0, 1.0)
        dist_mat = 1.0 - dot_mat
        np.fill_diagonal(dist_mat, 0.0)
        Z = linkage(squareform(dist_mat, checks=False), method="average")
        clusters = [int(c) for c in fcluster(Z, t=0.58, criterion="distance")]

        # Merge clusters whose normalized centroids share high cosine similarity (>= 0.56)
        cluster_members: Dict[int, List[int]] = defaultdict(list)
        for pos, cid in enumerate(clusters):
            cluster_members[cid].append(pos)

        def _centroid(positions: List[int]) -> np.ndarray:
            v = np.mean(emb_mat[positions], axis=0)
            n = float(np.linalg.norm(v))
            return (v / n) if n > 1e-6 else v

        while len(cluster_members) > 1:
            cids = sorted(cluster_members.keys())
            centroids = {cid: _centroid(cluster_members[cid]) for cid in cids}
            best_pair = None
            best_sim = 0.56
            for i in range(len(cids)):
                for j in range(i + 1, len(cids)):
                    sim = float(np.dot(centroids[cids[i]], centroids[cids[j]]))
                    if sim >= best_sim:
                        best_sim = sim
                        best_pair = (cids[i], cids[j])
            if not best_pair:
                break
            keep_id, drop_id = best_pair
            cluster_members[keep_id].extend(cluster_members.pop(drop_id))

        # Reconcile fragmented micro-clusters with strict similarity & margin thresholds
        cluster_members = reconcile_micro_clusters(
            cluster_members,
            emb_mat,
            major_min_turns=20,
            strict_sim=0.52,
            tiny_max_turns=4,
            tiny_sim=0.45,
            min_margin=0.14,
        )

        # Keep remaining significant clusters (scaling gently on multi-hour parts) and map micro-fragments
        min_major_turns = max(2, min(10, len(emb_seg_indices) // 350))
        major_cids = [cid for cid, members in cluster_members.items() if len(members) >= min_major_turns]
        if len(major_cids) < 2 and min_major_turns > 2:
            major_cids = [cid for cid, members in cluster_members.items() if len(members) >= 2]
        if len(major_cids) < 2:
            return segments
        major_centroids = {cid: _centroid(cluster_members[cid]) for cid in major_cids}

        pos_to_cid: Dict[int, int] = {}
        for cid, members in cluster_members.items():
            if cid in major_centroids:
                for p in members:
                    pos_to_cid[p] = cid
            else:
                for p in members:
                    best_cid = max(major_cids, key=lambda m: float(np.dot(emb_mat[p], major_centroids[m])))
                    pos_to_cid[p] = best_cid

        # Re-number clusters 1..K in chronological order of first appearance
        remap: Dict[int, str] = {}
        assigned_idx: Dict[int, str] = {}
        for pos, seg_idx in enumerate(emb_seg_indices):
            c_int = pos_to_cid[pos]
            if c_int not in remap:
                remap[c_int] = f"Speaker {len(remap) + 1}"
            assigned_idx[seg_idx] = remap[c_int]

        # Propagate nearest clustered speaker to tiny <1.8s segments and strip not_performed flag
        last_spk = next(iter(assigned_idx.values()))
        for idx, s in enumerate(segments):
            spk = assigned_idx.get(idx)
            if spk:
                last_spk = spk
            else:
                spk = last_spk
            s["speaker"] = spk
            s.pop("diarization_status", None)
            for w in s.get("words") or []:
                w["speaker"] = spk

        align_raw_speaker_tags(segments)
        print(f"[✓] SpeechBrain diarization separated {len(remap)} speaker cluster(s) across {len(segments)} segments.")
        return segments
    except Exception as e:
        print(f"[!] Notice: SpeechBrain diarization skipped ({e})")
        return segments
    finally:
        if tmp_wav_dir is not None:
            shutil.rmtree(tmp_wav_dir, ignore_errors=True)
        if clear_encoder_cache:
            _clear_speechbrain_encoders()


def _run_batched_or_seq_whisper(model: Any, transcribe_input: Any, device: str, beam_size: int):
    """Runs BatchedInferencePipeline on GPU (batch_size 24 -> 16 -> 12 -> 8 -> 4 on OOM) or sequential fallback."""
    vad_params = {"max_speech_duration_s": 12, "min_silence_duration_ms": 350, "speech_pad_ms": 200}
    _clear_speechbrain_encoders()
    if device == "cuda":
        try:
            import torch
            torch.backends.cuda.matmul.allow_tf32 = True
            torch.backends.cudnn.allow_tf32 = True
        except Exception:
            pass
    if device == "cuda" or os.environ.get("USE_BATCHED_WHISPER") == "1":
        try:
            from faster_whisper import BatchedInferencePipeline
            batched = BatchedInferencePipeline(model=model)
            for bs in (24, 16, 12, 8, 4):
                try:
                    seg_iter, info = batched.transcribe(
                        transcribe_input,
                        beam_size=beam_size,
                        word_timestamps=True,
                        without_timestamps=False,
                        vad_filter=True,
                        vad_parameters=vad_params,
                        batch_size=bs,
                    )
                    # Materialize generator inside retry loop so CUDA OOM during inference is caught!
                    return list(seg_iter), info
                except RuntimeError as oom_err:
                    err_low = str(oom_err).lower()
                    if ("out of memory" in err_low or "cuda" in err_low) and bs > 4:
                        print(f"[!] CUDA error/OOM at batch_size={bs} ({oom_err}); retrying cleanly at smaller batch...", flush=True)
                        _release_torch_cuda_cache()
                        continue
                    if "out of memory" in err_low:
                        print(f"[!] CUDA OOM at batch_size={bs}; falling back to sequential model.transcribe...", flush=True)
                        _release_torch_cuda_cache()
                        break
                    raise
        except ImportError:
            pass
    seg_iter, info = model.transcribe(
        transcribe_input,
        beam_size=beam_size,
        word_timestamps=True,
        vad_filter=True,
        vad_parameters=vad_params,
    )
    return list(seg_iter), info


def _is_opt_in_community1_redimnet2() -> bool:
    """Returns True only when the opt-in PyAnnote Community-1 / ReDimNet2 canary lane is explicitly requested."""
    diar_eng = os.environ.get("DIARIZATION_ENGINE", "").strip().lower()
    vp_mod = os.environ.get("VOICEPRINT_MODEL", "").strip().lower()
    return (
        diar_eng in ("pyannote", "pyannote-community-1", "community-1")
        or vp_mod.startswith("redimnet2")
    )


def _diarize_segments_community1_redimnet2(
    audio_path: Path,
    segments: List[Dict[str, Any]],
    time_offset: float = 0.0,
    predecoded_audio: Optional[Any] = None,
    clear_encoder_cache: bool = True,
) -> List[Dict[str, Any]]:
    """
    Opt-in canary diarizer + voiceprint matcher:
      - PyAnnote `pyannote/speaker-diarization-community-1` in FP32 (never FP16 autocast)
      - Exclusive timeline (`exclusive_speaker_diarization`) for clean word-speaker alignment
      - Regular timeline (`speaker_diarization`) for crosstalk subtraction (>= 2.0s)
      - ReDimNet2-B6 (`vb2+vox2_v0`, `lm`) cluster-level L2-normalized centroid matching
      - Conservative 3-tier thresholds (default 0.65 auto-assign / 0.55-0.64 borderline / 0.06 margin)
      - Stable `UNKNOWN_XX` labels for unassigned/borderline clusters with review metadata
    """
    if not segments:
        return segments

    import gc
    import numpy as np
    import torch
    from pyannote.audio import Pipeline as PyannotePipeline
    import spacepipe_transcribe_core as core

    hf_token = (os.environ.get("HF_TOKEN") or "").strip()
    if not hf_token:
        print("[!] Opt-in community-1 requested without HF_TOKEN; falling back to legacy diarizer.", flush=True)
        return _diarize_segments_speechbrain(
            audio_path,
            segments,
            time_offset=time_offset,
            predecoded_audio=predecoded_audio,
            clear_encoder_cache=clear_encoder_cache,
        )

    sr = 16000
    tmp_wav_dir = None
    audio_data = predecoded_audio
    if audio_data is None:
        audio_data, _, tmp_wav_dir = _decode_audio_16k_mono(audio_path)
    if audio_data is None or len(audio_data) == 0:
        return segments

    device = "cuda" if torch.cuda.is_available() else "cpu"
    diar_model_id = os.environ.get("DIARIZATION_MODEL", "pyannote/speaker-diarization-community-1")
    rd_variant = os.environ.get("SPACEPIPE_REDIMNET2_VARIANT", core.REDIMNET2_DEFAULT_VARIANT)
    rd_dataset = os.environ.get("SPACEPIPE_REDIMNET2_DATASET") or core.REDIMNET2_DATASETS_BY_VARIANT.get(rd_variant.lower(), "vox2")
    model_ver = core.redimnet2_model_version(rd_variant)
    min_sim = float(os.environ.get("REDIMNET2_MIN_SIM", "0.65"))
    review_min_sim = float(os.environ.get("REDIMNET2_REVIEW_MIN_SIM", "0.55"))
    min_margin = float(os.environ.get("REDIMNET2_MIN_MARGIN", "0.06"))

    diar_pipe = None
    rd_model = None
    try:
        # 1. PyAnnote Community-1 in FP32 (verified safe; FP16 autocast corrupts clustering)
        diar_pipe = PyannotePipeline.from_pretrained(diar_model_id, token=hf_token).to(torch.device(device))
        for _attr in ("segmentation_batch_size", "embedding_batch_size"):
            try:
                setattr(diar_pipe, _attr, 32)
            except Exception:
                pass

        waveform = torch.from_numpy(np.asarray(audio_data, dtype=np.float32)).unsqueeze(0)
        with torch.inference_mode():
            diar_out = diar_pipe({"waveform": waveform, "sample_rate": sr})
        dual = core.normalize_pyannote_diarization(diar_out)
        del diar_pipe
        diar_pipe = None
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

        # Shift exclusive turns to global timeline for word projection
        shifted_exclusive = [
            {"start": round(time_offset + float(t["start"]), 3), "end": round(time_offset + float(t["end"]), 3), "speaker": t["speaker"]}
            for t in dual["exclusive_turns"]
        ]
        shifted_regular = [
            {"start": round(time_offset + float(t["start"]), 3), "end": round(time_offset + float(t["end"]), 3), "speaker": t["speaker"]}
            for t in dual["regular_turns"]
        ]

        projected = core.project_diarization_onto_segments(segments, shifted_exclusive)
        projected = core.split_segments_by_word_speakers(projected, min_words_for_switch=2)

        # 2. Cluster-level ReDimNet2 embeddings using REGULAR timeline to subtract all crosstalk (>= 2.0s)
        rd_model = core.load_redimnet2_encoder(variant=rd_variant, dataset=rd_dataset, device=device)
        cluster_centroids, _stats = core.extract_cluster_embeddings_from_diarization(
            audio_16k=np.asarray(audio_data, dtype=np.float32),
            regular_turns=dual["regular_turns"],
            embed_fn=lambda sl: core.extract_redimnet2_embedding(rd_model, sl, device=device, use_fp16=False),
            sample_rate=sr,
            min_duration_sec=2.0,
            max_segment_sec=12.0,
            max_segments_per_cluster=8,
        )
        del rd_model
        rd_model = None
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

        # Load matching ReDimNet2 profiles (strictly rejects ECAPA-only galleries)
        vp_candidates = []
        env_vp = os.environ.get("VOICE_PROFILES_PATH", "").strip()
        if env_vp:
            vp_candidates.append(Path(env_vp))
        vp_candidates.extend([
            Path("voice_profiles.json"),
            Path(__file__).resolve().parent.parent / "voice_profiles.json",
            Path("public/voice_profiles.json"),
        ])
        profiles_dict: Dict[str, Any] = {}
        for vp_p in vp_candidates:
            if vp_p.exists():
                try:
                    raw_vp = json.loads(vp_p.read_text(encoding="utf-8"))
                    profiles_dict = raw_vp.get("profiles", raw_vp) if isinstance(raw_vp, dict) else {}
                    break
                except Exception:
                    continue

        match_res = core.match_biometrics_detailed(
            cluster_centroids=cluster_centroids,
            enrolled_profiles=profiles_dict,
            min_similarity=min_sim,
            review_min_similarity=review_min_sim,
            min_margin=min_margin,
            require_verified=True,
            expected_embedding_model=model_ver,
        )

        speaker_remap: Dict[str, str] = dict(match_res["matches"])
        for seg in projected:
            cid = str(seg.get("raw_speaker") or seg.get("speaker") or "")
            if cid in match_res["matches"]:
                assigned = match_res["matches"][cid]
                info = match_res["match_scores"][cid]
                seg["speaker"] = assigned
                seg["attribution"] = {
                    "method": "acoustic",
                    "model": model_ver,
                    "score": info["score"],
                    "margin": info["margin"],
                    "identity_verified": True,
                }
                for w in (seg.get("words") or []):
                    w["speaker"] = assigned

        pre_labels = [str(s.get("raw_speaker") or s.get("speaker") or "") for s in projected]
        final_segments, _borderline = core.assign_stable_unknown_labels(
            projected, borderline_by_cluster=match_res["borderline"], prefix="UNKNOWN"
        )
        for old_lbl, seg in zip(pre_labels, final_segments):
            if old_lbl and old_lbl not in speaker_remap:
                speaker_remap[old_lbl] = str(seg.get("speaker") or old_lbl)
        core.attach_overlap_metadata(final_segments, shifted_regular, speaker_map=speaker_remap)

        print(
            f"[✓] Opt-in Community-1 (FP32) + {model_ver} ({rd_dataset}) finished: "
            f"{len(cluster_centroids)} cluster(s), {len(match_res['matches'])} matched, "
            f"{len(_borderline)} borderline review.",
            flush=True,
        )
        return final_segments
    finally:
        if diar_pipe is not None:
            del diar_pipe
        if rd_model is not None:
            del rd_model
        if tmp_wav_dir is not None:
            shutil.rmtree(tmp_wav_dir, ignore_errors=True)
        if clear_encoder_cache:
            _release_torch_cuda_cache()


def transcribe_pcm_array_whisper(
    decoded_audio: Any,
    audio_label: str = "audio",
    time_offset: float = 0.0,
    audio_path: Optional[Path] = None,
    cached_model: Optional[Any] = None,
    clear_encoder_cache: bool = True,
) -> Tuple[List[Dict[str, Any]], float]:
    """Transcribes + diarizes an already-decoded 16kHz mono PCM array and returns (segments, exact_pcm_duration)."""
    try:
        from faster_whisper import WhisperModel
    except ImportError:
        raise RuntimeError(
            f"Cannot transcribe {audio_label}: 'faster_whisper' is not installed in the environment."
        )
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from spacepipe_transcribe_core import compute_pcm_duration_sec

    try:
        import torch
        device = "cuda" if torch.cuda.is_available() else "cpu"
    except ImportError:
        device = "cpu"

    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE") or ("int8_float16" if device == "cuda" else "int8")
    model_size = os.environ.get("WHISPER_MODEL") or ("large-v3-turbo" if device == "cuda" else "base")
    beam_size = int(os.environ.get("WHISPER_BEAM_SIZE", "1"))

    if cached_model is not None:
        model = cached_model
    else:
        print(f"[*] Loading faster-whisper {model_size} on {device.upper()} ({compute_type}, beam_size={beam_size})...")
        try:
            model = WhisperModel(model_size, device=device, compute_type=compute_type)
        except Exception as ct_err:
            if device == "cuda" and compute_type == "int8_float16":
                print(f"[!] compute_type=int8_float16 unavailable ({ct_err}); falling back to float16...")
                model = WhisperModel(model_size, device=device, compute_type="float16")
            else:
                raise

    exact_dur = compute_pcm_duration_sec(decoded_audio, 16000)
    segments_gen, _ = _run_batched_or_seq_whisper(model, decoded_audio, device, beam_size)
    results: List[Dict[str, Any]] = []
    spk_label = "Speaker 1"

    for s in segments_gen:
        words = []
        if getattr(s, "words", None):
            for w in s.words:
                words.append({
                    "word": w.word.strip(),
                    "start": round(time_offset + float(w.start), 2),
                    "end": round(time_offset + float(w.end), 2),
                    "confidence": round(float(getattr(w, "probability", 0.92) or 0.92), 2),
                    "speaker": spk_label,
                })
        txt = (getattr(s, "text", "") or "").strip()
        if not txt:
            continue
        results.append({
            "start": round(time_offset + float(s.start), 2),
            "end": round(time_offset + float(s.end), 2),
            "speaker": spk_label,
            "diarization_status": "not_performed",
            "raw_speaker": spk_label,
            "text": txt,
            "words": words,
        })
    print(f"[✓] faster-whisper finished {len(results)} segment(s) ({exact_dur:.2f}s exact PCM)!")
    if _is_opt_in_community1_redimnet2():
        results = _diarize_segments_community1_redimnet2(
            audio_path or Path(audio_label),
            results,
            time_offset=time_offset,
            predecoded_audio=decoded_audio,
            clear_encoder_cache=clear_encoder_cache,
        )
    else:
        results = _diarize_segments_speechbrain(
            audio_path or Path(audio_label),
            results,
            time_offset=time_offset,
            predecoded_audio=decoded_audio,
            clear_encoder_cache=clear_encoder_cache,
        )
    return results, exact_dur


def transcribe_audio_chunk_whisper(
    audio_path: Path,
    time_offset: float = 0.0,
    title: str = ""
) -> List[Dict[str, Any]]:
    """Decodes an audio file once to 16kHz PCM, runs Whisper + SpeechBrain diarization cleanly."""
    print(f"[*] Transcribing {audio_path.name} via faster-whisper...")
    tmp_wav_dir = None
    decoded_audio = None
    try:
        decoded_audio, _, tmp_wav_dir = _decode_audio_16k_mono(audio_path)
        if decoded_audio is None:
            raise RuntimeError(f"FFmpeg 16kHz mono decode failed for {audio_path.name}")
        results, _ = transcribe_pcm_array_whisper(
            decoded_audio=decoded_audio,
            audio_label=audio_path.name,
            time_offset=time_offset,
            audio_path=audio_path,
        )
        return results
    except Exception as e:
        print(f"[!] faster-whisper failed: {e}")
        raise
    finally:
        del decoded_audio
        if tmp_wav_dir is not None:
            shutil.rmtree(tmp_wav_dir, ignore_errors=True)
        import gc
        gc.collect()

def process_audio_file(
    input_audio: Path,
    gemini_key: str,
    title: str,
    output_dir: Path,
    cohere_key: str = "",
    openrouter_key: str = "",
    engine: str = "whisper"
) -> Tuple[Path, Path, Path, float]:
    """Processes an audio file with compression and marathon chunking if needed."""
    file_size = input_audio.stat().st_size
    duration_sec = get_audio_duration(input_audio)
    print(f"\n[*] Audio File Inspection: {input_audio.name}")
    print(f"    • Size: {file_size / (1024*1024):.1f} MB")
    print(f"    • Duration: {format_timestamp(duration_sec)} ({duration_sec:.1f}s)")

    active_audio = input_audio

    # 1. Compression Workaround: Preserve 24kHz 64kbps vocal formants for accurate speaker separation
    if file_size > 1.5 * (1024 ** 3) or input_audio.suffix.lower() == ".wav":
        print(f"\n[⚡ Auto-Compression] Large file detected ({file_size / (1024*1024):.1f} MB).")
        print(f"[*] Re-encoding to 24kHz 64kbps mono speech stream via FFmpeg (preserving vocal timbre)...")
        compressed_audio = input_audio.parent / f"{input_audio.stem}_compressed.mp3"
        compress_cmd = [
            FFMPEG_EXE, "-y",
            "-i", str(input_audio),
            "-ac", "1",
            "-ar", "24000",
            "-b:a", "64k",
            str(compressed_audio)
        ]
        try:
            res_comp = subprocess.run(compress_cmd, capture_output=True, text=True, errors="replace")
            if res_comp.returncode == 0 and compressed_audio.exists():
                new_size = compressed_audio.stat().st_size
                pct = (1.0 - (new_size / file_size)) * 100
                print(f"[✓] Compression Complete: {new_size / (1024*1024):.1f} MB ({pct:.1f}% size reduction!)")
                active_audio = compressed_audio
                file_size = new_size
        except Exception as e:
            print(f"[!] Notice: FFmpeg compression skipped ({e}); proceeding with original audio.")

    # 2. Marathon Space Chunking: If duration > 2 hours or file_size > 120 MB
    all_segments: List[Dict[str, Any]] = []
    chunk_generic_centroids: Dict[str, List[float]] = {}

    is_marathon = duration_sec > 7200.0 or file_size > 120 * (1024 ** 2)
    if is_marathon:
        chunk_seconds = 7200  # 2-hour slices for safe CPU memory decoding
        print(f"\n[⚡ Marathon Space Workaround] Long Space detected (duration: {format_timestamp(duration_sec)}, size: {file_size / (1024*1024):.1f} MB).")
        print(f"[*] Slicing audio into 2-hour segments via FFmpeg for safe memory execution...")

        chunks_dir = input_audio.parent / "audio_chunks"
        chunks_dir.mkdir(parents=True, exist_ok=True)
        chunk_pattern = str(chunks_dir / "chunk_%03d.mp3")

        split_cmd = [
            FFMPEG_EXE, "-y",
            "-i", str(active_audio),
            "-f", "segment",
            "-segment_time", str(chunk_seconds),
            "-reset_timestamps", "1",
            "-c", "copy",
            chunk_pattern
        ]
        try:
            shutil.rmtree(chunks_dir, ignore_errors=True)
            chunks_dir.mkdir(parents=True, exist_ok=True)
            split_res = subprocess.run(split_cmd, capture_output=True, encoding="utf-8", errors="replace", timeout=900)
            chunk_files = sorted(list(chunks_dir.glob("chunk_*.mp3"))) if split_res.returncode == 0 else []

            if chunk_files:
                print(f"[✓] Successfully sliced audio into {len(chunk_files)} segment(s).")
                current_offset = 0.0
                cached_whisper = None
                try:
                    import torch
                    from faster_whisper import WhisperModel
                    w_dev = "cuda" if torch.cuda.is_available() else "cpu"
                    w_ct = os.environ.get("WHISPER_COMPUTE_TYPE") or ("int8_float16" if w_dev == "cuda" else "int8")
                    w_sz = os.environ.get("WHISPER_MODEL") or ("large-v3-turbo" if w_dev == "cuda" else "base")
                    try:
                        cached_whisper = WhisperModel(w_sz, device=w_dev, compute_type=w_ct)
                    except Exception:
                        if w_dev == "cuda" and w_ct == "int8_float16":
                            cached_whisper = WhisperModel(w_sz, device=w_dev, compute_type="float16")
                except Exception:
                    cached_whisper = None

                for idx, c_file in enumerate(chunk_files, 1):
                    c_dur = get_audio_duration(c_file)
                    print(f"\n--- Processing Chunk [{idx}/{len(chunk_files)}]: {c_file.name} ({format_timestamp(c_dur)}) ---")
                    decoded_c, _, tmp_c_dir = _decode_audio_16k_mono(c_file)
                    try:
                        if decoded_c is not None:
                            chunk_segs, exact_pcm_dur = transcribe_pcm_array_whisper(
                                decoded_audio=decoded_c,
                                audio_label=c_file.name,
                                time_offset=current_offset,
                                audio_path=c_file,
                                cached_model=cached_whisper,
                                clear_encoder_cache=False,
                            )
                            raw_chunk_centroids = extract_generic_speaker_centroids(
                                chunk_segs,
                                predecoded_audio=decoded_c,
                                time_offset=current_offset,
                                clear_encoder_cache=True,
                            )
                            for c_spk_lbl, c_vec in raw_chunk_centroids.items():
                                chunk_generic_centroids[f"Chunk{idx}_{c_spk_lbl}"] = c_vec
                        else:
                            chunk_segs = transcribe_audio_chunk_whisper(c_file, time_offset=current_offset, title=title)
                            exact_pcm_dur = c_dur if c_dur > 0 else float(chunk_seconds)
                    finally:
                        del decoded_c
                        if tmp_c_dir is not None:
                            shutil.rmtree(tmp_c_dir, ignore_errors=True)
                        import gc
                        gc.collect()
                    # Namespace chunk speaker labels so Chunk 1's Speaker 1 never collides with Chunk 2's Speaker 1
                    chunk_prefix = f"Chunk{idx}_"
                    for cs in chunk_segs:
                        c_spk = str(cs.get("speaker") or "Speaker 1")
                        if c_spk.lower().startswith("speaker"):
                            c_spk = f"{chunk_prefix}{c_spk}"
                            cs["speaker"] = c_spk
                        c_raw = str(cs.get("raw_speaker") or c_spk)
                        if c_raw.lower().startswith("speaker"):
                            cs["raw_speaker"] = f"{chunk_prefix}{c_raw}"
                        for cw in (cs.get("words") or []):
                            w_spk = str(cw.get("speaker") or c_spk)
                            if w_spk.lower().startswith("speaker"):
                                cw["speaker"] = f"{chunk_prefix}{w_spk}"
                    all_segments.extend(chunk_segs)
                    current_offset += exact_pcm_dur if exact_pcm_dur > 0 else (c_dur if c_dur > 0 else chunk_seconds)

                if current_offset > 0:
                    duration_sec = round(current_offset, 2)
                del cached_whisper
                _release_torch_cuda_cache()
                shutil.rmtree(chunks_dir, ignore_errors=True)
            else:
                all_segments = transcribe_audio_chunk_whisper(active_audio, 0.0, title)
        except Exception as e:
            print(f"[!] Slicing failed ({e}); submitting as direct audio stream.")
            all_segments = transcribe_audio_chunk_whisper(active_audio, 0.0, title)
    else:
        # Standard Single-Pass transcription
        all_segments = transcribe_audio_chunk_whisper(active_audio, 0.0, title)

    # Clean temporary compressed audio if generated
    if active_audio != input_audio and active_audio.exists():
        try:
            active_audio.unlink(missing_ok=True)
        except Exception:
            pass

    # Merge tight intra-sentence pauses (<0.6s) with the same speaker
    merged: List[Dict[str, Any]] = []
    for s in all_segments:
        text = s["text"].strip()
        if not text:
            continue
        if (
            merged
            and merged[-1]["speaker"] == s["speaker"]
            and (s["start"] - merged[-1]["end"]) < 0.6
            and not any(merged[-1]["text"].endswith(p) for p in [".", "!", "?", ".\"", "!\"", "?\""])
        ):
            merged[-1]["end"] = max(merged[-1]["end"], s["end"])
            merged[-1]["text"] += " " + text
            if "words" in s or "words" in merged[-1]:
                m_words = merged[-1].get("words", [])
                s_words = s.get("words", [])
                merged[-1]["words"] = m_words + s_words
        else:
            merged.append(s)

    all_segments = merged

    # AI Contextual & Acoustic Speaker Resolution
    all_segments, resolved_mappings = resolve_speakers_intelligently(
        segments=all_segments,
        title=title,
        gemini_key=gemini_key,
        cohere_key=cohere_key,
        openrouter_key=openrouter_key,
        audio_path=input_audio
    )

    # Reconcile remaining chunk-prefixed generic labels across 2-hour chunks using ECAPA centroids
    # before falling back to non-colliding sequential renumbering.
    chunk_turns = [
        {"speaker": str(s.get("speaker") or ""), "start": float(s.get("start", 0.0)), "end": float(s.get("end", 0.0))}
        for s in all_segments
        if re.match(r"^Chunk\d+_Speaker\b", str(s.get("speaker") or ""), re.IGNORECASE)
    ]
    chunk_generic_map: Dict[str, str] = {}
    if chunk_turns and chunk_generic_centroids:
        try:
            from spacepipe_transcribe_core import reconcile_chunk_speakers
            rec_turns, _ = reconcile_chunk_speakers(chunk_turns, chunk_generic_centroids)
            chunk_generic_map = {t["raw_speaker"]: t["speaker"] for t in rec_turns}
        except Exception as rec_err:
            print(f"[!] Notice: Cross-chunk centroid reconciliation skipped ({rec_err})")

    used_generic_nums = set()
    for s in all_segments:
        m_num = re.match(r"^Speaker\s+(\d+)$", str(s.get("speaker") or ""))
        if m_num:
            used_generic_nums.add(int(m_num.group(1)))
    for mapped_lbl in chunk_generic_map.values():
        m_num = re.match(r"^Speaker\s+(\d+)$", str(mapped_lbl or ""))
        if m_num:
            used_generic_nums.add(int(m_num.group(1)))
    next_generic_num = 1
    for s in all_segments:
        spk = str(s.get("speaker") or "")
        if re.match(r"^Chunk\d+_Speaker\b", spk, re.IGNORECASE):
            if spk not in chunk_generic_map:
                while next_generic_num in used_generic_nums:
                    next_generic_num += 1
                chunk_generic_map[spk] = f"Speaker {next_generic_num}"
                used_generic_nums.add(next_generic_num)
            clean_spk = chunk_generic_map[spk]
            s["speaker"] = clean_spk
            s["raw_speaker"] = clean_spk
            for w in (s.get("words") or []):
                w["speaker"] = clean_spk

    # Compute speaker talk time stats
    speaker_talk_time: Dict[str, float] = {}
    for s in all_segments:
        spk = s["speaker"]
        speaker_talk_time[spk] = round(speaker_talk_time.get(spk, 0.0) + (s["end"] - s["start"]), 1)

    print(f"\n[Speaker Breakdown]")
    for spk, secs in sorted(speaker_talk_time.items(), key=lambda x: x[1], reverse=True):
        print(f"  • {spk}: {format_timestamp(secs)} ({secs/60:.1f} min)")

    # Output filenames
    safe_title = _safe_asset_stem(title, fallback="transcript")

    output_dir.mkdir(parents=True, exist_ok=True)
    txt_path = output_dir / f"{safe_title}.txt"
    srt_path = output_dir / f"{safe_title}.srt"
    json_path = output_dir / f"{safe_title}.json"

    try:
        import torch
        default_w_model = "large-v3-turbo" if torch.cuda.is_available() else "base"
    except Exception:
        default_w_model = "base"
    resolved_model_name = f"faster-whisper-{os.environ.get('WHISPER_MODEL') or default_w_model}"

    # 1. Text transcript
    with open(txt_path, "w", encoding="utf-8") as f:
        f.write(f"=== TRANSCRIPT: {title} ===\n")
        f.write(f"Duration: {format_timestamp(duration_sec)}\n")
        f.write(f"Generated: {time.strftime('%Y-%m-%d %H:%M:%S UTC', time.gmtime())}\n")
        f.write(f"Engine: {resolved_model_name}\n\n")
        for s in all_segments:
            f.write(f"[{format_timestamp(s['start'])} - {format_timestamp(s['end'])}] {s['speaker']}: {s['text']}\n\n")

    # 2. SRT transcript
    with open(srt_path, "w", encoding="utf-8") as f:
        if all_segments:
            for i, s in enumerate(all_segments, 1):
                f.write(f"{i}\n{format_timestamp(s['start'], srt=True)} --> {format_timestamp(s['end'], srt=True)}\n{s['speaker']}: {s['text']}\n\n")
        else:
            f.write("1\n00:00:00,000 --> 00:00:01,000\n[Silence]\n\n")

    # 3. JSON transcript (matches exact app schema)
    payload = {
        "title": title,
        "source": input_audio.name,
        "duration_seconds": duration_sec,
        "duration_formatted": format_timestamp(duration_sec),
        "model": resolved_model_name,
        "speakers_detected": list(speaker_talk_time.keys()),
        "speaker_talk_time": speaker_talk_time,
        "voice_matching": {
            "status": "completed",
            "matched_speakers": sorted(set(resolved_mappings.values())),
        },
        "segments": all_segments
    }
    with open(json_path, "w", encoding="utf-8") as f:
        json.dump(payload, f, indent=2)

    return txt_path, srt_path, json_path, duration_sec


def main():
    parser = argparse.ArgumentParser(description="SpacePipe Cloud Audio Transcriber & Highlight Extractor")
    parser.add_argument("--release-tag", type=str, required=True, help="GitHub release tag (e.g. 20260918_1MJgNbdaAPlGL)")
    parser.add_argument("--part", type=int, default=0, help="Specific audio part (0 for all)")
    parser.add_argument("--force", action="store_true", help="Force re-transcribe even if transcript exists")
    parser.add_argument("--skip-clips", action="store_true", help="Skip highlight clip extraction")
    parser.add_argument("--engine", type=str, choices=["whisper", "auto"], default="whisper", help="Transcription engine (default: whisper)")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline", help="GitHub repo")
    args = parser.parse_args()

    print("[*] Engine set to 'whisper': running faster-whisper + SpeechBrain biometric diarization.")

    gh_token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN", "")
    gemini_key = os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY", "")
    cohere_key = os.environ.get("COHERE_API_KEY", "").strip()
    openrouter_key = os.environ.get("OPENROUTER_API_KEY", "").strip()

    headers = {
        "Accept": "application/vnd.github+json",
        "User-Agent": "SpacePipe-Transcriber"
    }
    if gh_token:
        headers["Authorization"] = f"token {gh_token}"

    rel_url = f"https://api.github.com/repos/{args.repo}/releases/tags/{args.release_tag}"
    print(f"[*] Fetching Release details for {args.release_tag}...")
    resp = requests.get(rel_url, headers=headers, timeout=60)
    if resp.status_code != 200:
        print(f"[!] Failed to fetch release {args.release_tag}: status {resp.status_code}")
        sys.exit(1)

    release_data = resp.json()
    release_body = release_data.get("body") or ""
    spk_meta = re.search(r"METADATA::SPEAKERS::(.+?)(?:\r?\n|$)", release_body)
    if not spk_meta:
        spk_meta = re.search(r"\*\*(?:Speakers|Host):\*\*\s*(.+?)(?:\r?\n|$)", release_body)
    if spk_meta:
        os.environ["EPISODE_SPEAKER_HINTS"] = spk_meta.group(1).strip()
        print(f"[*] Loaded speaker metadata hints from Release: {os.environ['EPISODE_SPEAKER_HINTS']}")

    assets = release_data.get("assets", [])
    upload_url_template = release_data.get("upload_url", "").split("{")[0]

    def _part_sort_key(asset: Dict[str, Any]) -> Tuple[int, str]:
        nm = asset.get("name", "")
        pm = re.search(r"part[_\s\-]?(\d+)", nm, re.IGNORECASE)
        return (int(pm.group(1)) if pm else 0, nm)

    audio_exts = (".mp3", ".m4a", ".wav", ".aac")
    mp3_assets = sorted(
        [
            a for a in assets
            if a["name"].lower().endswith(audio_exts)
            and not a["name"].lower().startswith("clip_")
            and not re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s_", a["name"], re.IGNORECASE)
        ],
        key=_part_sort_key,
    )
    if not mp3_assets:
        print(f"[!] No eligible audio assets (.mp3/.m4a/.wav/.aac) found in release {args.release_tag}.")
        sys.exit(0)

    if args.part > 0 and args.part <= len(mp3_assets):
        mp3_assets = [mp3_assets[args.part - 1]]

    work_dir = Path(tempfile.mkdtemp(prefix=f"spacepipe_{re.sub(r'[^a-zA-Z0-9._-]', '_', args.release_tag)}_"))
    output_dir = work_dir / "output_transcripts"
    output_dir.mkdir(parents=True, exist_ok=True)
    processed_count = 0

    try:
        for idx, mp3_asset in enumerate(mp3_assets, 1):
            mp3_name = mp3_asset["name"]
            stem = Path(mp3_name).stem
            mp3_url = mp3_asset["browser_download_url"]

            space_title = release_data.get("name") or stem
            if len(mp3_assets) > 1 and "part" in stem.lower() and "part" not in space_title.lower():
                part_m = re.search(r"part[_\s\-]?(\d+)", stem, re.IGNORECASE)
                p_suffix = f" (Part {part_m.group(1)})" if part_m else f" ({stem})"
                space_title = f"{space_title}{p_suffix}"
            safe_title = _safe_asset_stem(space_title, fallback=_safe_asset_stem(stem, fallback="transcript"))

            existing_json_asset = next((a for a in assets if a["name"] in (f"{stem}.json", f"{safe_title}.json")), None)
            existing_clips_asset = next((a for a in assets if a["name"] in (f"{stem}_clips.json", f"{safe_title}_clips.json")), None)

            if existing_json_asset and existing_clips_asset and not args.force:
                print(f"[✓] {mp3_name} already has transcript and clips. Skipping.")
                continue

            local_mp3 = work_dir / mp3_name
            print(f"\n========================================================")
            print(f"[*] [{idx}/{len(mp3_assets)}] Processing: {mp3_name}")
            print(f"[*] Downloading audio stream to runner scratch disk...")
            dl_resp = requests.get(mp3_url, headers=headers, stream=True, timeout=300)
            dl_resp.raise_for_status()
            with open(local_mp3, "wb") as f:
                for chunk in dl_resp.iter_content(chunk_size=1048576):
                    f.write(chunk)
            print(f"[✓] Download Complete: {local_mp3.stat().st_size / (1024*1024):.1f} MB")

            json_path = output_dir / f"{safe_title}.json"
            txt_path = output_dir / f"{safe_title}.txt"
            srt_path = output_dir / f"{safe_title}.srt"

            if existing_json_asset and not args.force:
                print(f"[*] Transcript already exists ({existing_json_asset['name']}). Downloading for highlight clips...")
                j_resp = requests.get(existing_json_asset["browser_download_url"], headers=headers, timeout=60)
                j_resp.raise_for_status()
                json_path.write_bytes(j_resp.content)
            else:
                txt_path, srt_path, json_path, _ = process_audio_file(
                    input_audio=local_mp3,
                    gemini_key=gemini_key,
                    title=space_title,
                    output_dir=output_dir,
                    cohere_key=cohere_key,
                    openrouter_key=openrouter_key,
                    engine=args.engine
                )

            clips_dir = work_dir / "best_saved_clips"
            shutil.rmtree(clips_dir, ignore_errors=True)
            clips_dir.mkdir(parents=True, exist_ok=True)

            skip_clips = args.skip_clips or (os.environ.get("SKIP_CLIPS", "") == "1")
            if json_path.exists() and not skip_clips:
                print(f"\n[*] Extracting AI Highlight Clips via Gemini Flash...")
                clipper_script = Path("scripts/find_and_cut_best_clips.py")
                if clipper_script.exists():
                    cmd_clips = [
                        sys.executable, str(clipper_script),
                        "--json", str(json_path),
                        "--audio", str(local_mp3),
                        "--output-dir", str(clips_dir),
                        "--limit", "5"
                    ]
                    try:
                        subprocess.run(cmd_clips, timeout=300)
                    except Exception as e:
                        print(f"[!] Notice: Clip extraction skipped: {e}")

            to_upload = [p for p in [txt_path, srt_path, json_path] if p.exists() and p.stat().st_size > 0]
            if clips_dir.exists():
                for c_file in clips_dir.glob("**/*.*"):
                    if (
                        c_file.is_file()
                        and c_file.suffix.lower() in [".mp3", ".json", ".md"]
                        and c_file.name not in ("clips_catalog.json", "CLIPS_CATALOG.md")
                        and c_file.stat().st_size > 0
                    ):
                        if c_file not in to_upload:
                            to_upload.append(c_file)

            print(f"\n[*] Uploading {len(to_upload)} asset(s) to GitHub Release {args.release_tag}...")
            if to_upload and shutil.which("gh"):
                gh_env = os.environ.copy()
                if gh_token:
                    gh_env["GH_TOKEN"] = gh_token
                subprocess.run(
                    ["gh", "release", "upload", args.release_tag, *[str(p) for p in to_upload], "--repo", args.repo, "--clobber"],
                    env=gh_env,
                    check=True,
                )
                for p in to_upload:
                    print(f"  [✓] Uploaded: {p.name}")
            else:
                cur_assets_resp = requests.get(rel_url, headers=headers, timeout=60)
                latest_assets = cur_assets_resp.json().get("assets", []) if cur_assets_resp.status_code == 200 else assets
                existing_asset_map = {a["name"]: a["id"] for a in latest_assets}
                for f_path in to_upload:
                    f_name = f_path.name
                    if f_name in existing_asset_map:
                        del_url = f"https://api.github.com/repos/{args.repo}/releases/assets/{existing_asset_map[f_name]}"
                        requests.delete(del_url, headers=headers, timeout=60)
                    safe_name = urllib.parse.quote(f_name)
                    u_headers = {"Content-Type": "application/octet-stream", "User-Agent": "SpacePipe-Transcriber"}
                    if gh_token:
                        u_headers["Authorization"] = f"token {gh_token}"
                    with open(f_path, "rb") as f_data:
                        up_resp = requests.post(f"{upload_url_template}?name={safe_name}", headers=u_headers, data=f_data, timeout=180)
                        if up_resp.status_code in [200, 201]:
                            print(f"  [✓] Uploaded: {f_name}")
                        else:
                            print(f"  [!] Failed uploading {f_name}: {up_resp.status_code}")

            local_mp3.unlink(missing_ok=True)
            shutil.rmtree(clips_dir, ignore_errors=True)
            processed_count += 1
    finally:
        shutil.rmtree(work_dir, ignore_errors=True)

    print(f"\n[🎉] Transcription Completed for {args.release_tag} ({processed_count} asset(s) processed)!")


if __name__ == "__main__":
    main()
