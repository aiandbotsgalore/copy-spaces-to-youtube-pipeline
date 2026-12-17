#!/usr/bin/env python3
"""
scripts/fix_overlap_gemini.py

Slices a short audio window from a Space recording (via fast ffmpeg HTTP range seek)
and uses Gemini multimodal audio understanding to cleanly separate overlapping /
interrupting speakers and transcribe every word verbatim with turn timestamps.
"""

from __future__ import annotations

import argparse
import base64
import json
import os
import shutil
import subprocess
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple
from urllib.parse import urlparse

import requests


SUMMARY_INDEX_PATH = Path("public/transcripts/transcripts_summary_index.json")


def load_env() -> None:
    for fn in [".env.local", ".env"]:
        p = Path(fn)
        if p.exists():
            for line in p.read_text(encoding="utf-8").splitlines():
                s = line.strip()
                if s and not s.startswith("#") and "=" in s:
                    k, v = s.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip("'").strip('"')
                    if k not in os.environ and v:
                        os.environ[k] = v


def format_hms(sec: float) -> str:
    sec = max(0.0, float(sec))
    h = int(sec // 3600)
    m = int((sec % 3600) // 60)
    s = int(sec % 60)
    return f"{h:02d}:{m:02d}:{s:02d}"


def parse_hms_duration(val: Any) -> Optional[float]:
    if isinstance(val, (int, float)) and val > 0:
        return float(val)
    if isinstance(val, str):
        parts = val.strip().split(":")
        try:
            nums = [float(p) for p in parts]
        except ValueError:
            return None
        if len(nums) == 3:
            return nums[0] * 3600.0 + nums[1] * 60.0 + nums[2]
        if len(nums) == 2:
            return nums[0] * 60.0 + nums[1]
        if len(nums) == 1 and nums[0] > 0:
            return nums[0]
    return None


def lookup_episode_meta(tag: str) -> Dict[str, Any]:
    if not SUMMARY_INDEX_PATH.exists():
        return {}
    raw = json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8"))
    eps = raw if isinstance(raw, list) else raw.get("episodes", [])
    for ep in eps:
        if isinstance(ep, dict) and ep.get("release_tag") == tag:
            dur = (
                parse_hms_duration(ep.get("duration_sec"))
                or parse_hms_duration(ep.get("duration_seconds"))
                or parse_hms_duration(ep.get("duration"))
            )
            return {
                "audio_url": ep.get("audio_url"),
                "duration_sec": dur,
            }
    return {}


def lookup_audio_url(tag: str) -> Optional[str]:
    return lookup_episode_meta(tag).get("audio_url")


def parse_id3v2_size(head_bytes: bytes) -> int:
    if len(head_bytes) >= 10 and head_bytes[:3] == b"ID3":
        size = (
            ((head_bytes[6] & 0x7F) << 21)
            | ((head_bytes[7] & 0x7F) << 14)
            | ((head_bytes[8] & 0x7F) << 7)
            | (head_bytes[9] & 0x7F)
        )
        return size + 10
    return 0


def probe_mp3_bitrate(head_path: Path) -> Optional[float]:
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        res = subprocess.run(
            [
                ffprobe,
                "-v",
                "error",
                "-show_entries",
                "format=bit_rate,duration:stream=bit_rate",
                "-of",
                "json",
                str(head_path),
            ],
            capture_output=True,
            text=True,
            timeout=15,
        )
        if res.returncode != 0:
            return None
        info = json.loads(res.stdout or "{}")
        for s in info.get("streams") or []:
            br = s.get("bit_rate")
            if br and float(br) > 0:
                return float(br)
        br = (info.get("format") or {}).get("bit_rate")
        if br and float(br) > 0:
            return float(br)
    except Exception:
        pass
    return None


def resolve_remote_head(url: str) -> Tuple[str, int, str]:
    try:
        r = requests.head(
            url,
            allow_redirects=True,
            timeout=20,
            headers={"User-Agent": "SpacePipe/1.0", "Accept-Encoding": "identity"},
        )
        resolved = r.url or url
        content_len = int(r.headers.get("Content-Length", "0") or 0)
        accept_ranges = (r.headers.get("Accept-Ranges") or "").lower()
        return resolved, content_len, accept_ranges
    except Exception:
        return url, 0, ""


def _ffmpeg_trim_to_mp3(ffmpeg: str, src: str, ss: float, dur: float, out_path: Path) -> None:
    cmd = [
        ffmpeg,
        "-y",
        "-nostdin",
        "-hide_banner",
        "-loglevel",
        "error",
        "-ss",
        f"{ss:.2f}",
        "-i",
        src,
        "-t",
        f"{dur:.2f}",
        "-vn",
        "-ac",
        "1",
        "-ar",
        "16000",
        "-b:a",
        "64k",
        str(out_path),
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, timeout=180)
    if res.returncode != 0 or not out_path.exists() or out_path.stat().st_size < 1000:
        raise RuntimeError(f"ffmpeg slice failed ({res.returncode}): {res.stderr.strip()}")


def slice_audio_clip(
    audio_url: str,
    clip_start: float,
    clip_dur: float,
    out_path: Path,
    total_duration_sec: Optional[float] = None,
) -> None:
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg not found on PATH")

    is_http = audio_url.startswith(("http://", "https://"))
    resolved, content_length, accept_ranges = resolve_remote_head(audio_url) if is_http else (audio_url, 0, "")
    orig_path = urlparse(audio_url).path.lower() if is_http else audio_url.lower()
    url_path = urlparse(resolved).path.lower() if is_http else audio_url.lower()
    is_mp3 = orig_path.endswith(".mp3") or url_path.endswith(".mp3") or ".mp3" in resolved.lower()

    if is_http and is_mp3 and content_length > 65536 and "bytes" in accept_ranges:
        with tempfile.TemporaryDirectory(prefix="sp_range_") as rtmp:
            rtmp_dir = Path(rtmp)
            head_path = rtmp_dir / "head.mp3"
            head_resp = requests.get(
                resolved,
                headers={"User-Agent": "SpacePipe/1.0", "Range": "bytes=0-65535"},
                timeout=20,
            )
            if head_resp.status_code not in (200, 206):
                raise RuntimeError(f"Range head request failed: HTTP {head_resp.status_code}")
            head_bytes = head_resp.content
            head_path.write_bytes(head_bytes)

            id3_size = parse_id3v2_size(head_bytes)
            bit_rate = probe_mp3_bitrate(head_path)
            cbr_bps = float(bit_rate) / 8.0 if bit_rate and 32000.0 <= float(bit_rate) <= 320000.0 else None
            avg_bps = (
                (content_length - id3_size) / total_duration_sec
                if total_duration_sec and total_duration_sec > 60.0 and content_length > id3_size
                else None
            )

            bytes_per_sec = cbr_bps or avg_bps or 16000.0

            lead_buf = 10.0
            trail_buf = 10.0
            actual_lead = min(lead_buf, clip_start)
            b_start = max(0, min(content_length - 2048, id3_size + int((clip_start - actual_lead) * bytes_per_sec)))
            b_end = min(content_length - 1, max(b_start + 1024, id3_size + int((clip_start + clip_dur + trail_buf) * bytes_per_sec)))

            slice_resp = None
            last_status = 0
            last_body = ""
            target_url = resolved
            for attempt in range(3):
                slice_resp = requests.get(
                    target_url,
                    headers={"User-Agent": "SpacePipe/1.0", "Range": f"bytes={b_start}-{b_end}"},
                    timeout=60,
                )
                last_status = slice_resp.status_code
                if last_status in (200, 206):
                    break
                last_body = (slice_resp.text or "")[:160].strip()
                if last_status in (429, 500, 501, 502, 503, 504) and attempt < 2:
                    import time as _time
                    _time.sleep(1.0 * (attempt + 1))
                    target_url, _, _ = resolve_remote_head(audio_url)
                    continue
                break

            if slice_resp is None or slice_resp.status_code not in (200, 206):
                raise RuntimeError(
                    f"Range slice request failed: HTTP {last_status} (bytes={b_start}-{b_end}): {last_body}"
                )

            raw_slice_path = rtmp_dir / "raw_slice.mp3"
            raw_slice_path.write_bytes(slice_resp.content)
            _ffmpeg_trim_to_mp3(ffmpeg, str(raw_slice_path), actual_lead, clip_dur, out_path)
            return

    _ffmpeg_trim_to_mp3(ffmpeg, resolved, clip_start, clip_dur, out_path)


def analyze_overlap_with_gemini(
    mp3_bytes: bytes,
    clip_dur: float,
    preferred_model: Optional[str] = None,
    context_before: Optional[List[Dict[str, str]]] = None,
    context_after: Optional[List[Dict[str, str]]] = None,
    speaker_hints: Optional[List[str]] = None,
) -> Dict[str, Any]:
    api_key = (os.environ.get("GEMINI_API_KEY") or os.environ.get("GOOGLE_API_KEY") or "").strip()
    if not api_key:
        raise RuntimeError("Missing GEMINI_API_KEY or GOOGLE_API_KEY in environment/.env")

    models = [preferred_model] if preferred_model else []
    for m in ["gemini-3-flash-preview", "gemini-3.5-flash", "gemini-3.5-flash-lite", "gemini-3.8-flash"]:
        if m not in models:
            models.append(m)

    ctx_parts: List[str] = []
    if context_before:
        lines = "\n".join(
            f"- {str(it.get('speaker') or 'Speaker')}: \"{str(it.get('text') or '')[:220]}\""
            for it in context_before[-2:]
        )
        ctx_parts.append(f"Context immediately BEFORE this clip:\n{lines}")
    if context_after:
        lines = "\n".join(
            f"- {str(it.get('speaker') or 'Speaker')}: \"{str(it.get('text') or '')[:220]}\""
            for it in context_after[:2]
        )
        ctx_parts.append(f"Context immediately AFTER this clip:\n{lines}")
    if speaker_hints:
        clean_hints = [str(h).strip()[:240] for h in speaker_hints[:12] if str(h).strip()]
        if clean_hints:
            ctx_parts.append(
                "Known speakers & spelling reference:\n" + "\n".join(f"- {h}" for h in clean_hints)
            )
    ctx_block = ("\n" + "\n\n".join(ctx_parts) + "\n") if ctx_parts else ""

    prompt = f"""You are an expert forensic audio transcriber and speaker diarizer analyzing a {clip_dur:.1f}-second clip from a live Twitter Space conversation where multiple people interrupt or talk over each other.
{ctx_block}
Instructions:
1. Listen carefully to vocal timbre, pitch, cadence, and conversational turn-taking. Distinguish EVERY distinct speaker consistently across the entire clip as "Voice A", "Voice B", "Voice C", etc. If a voice clearly matches a speaker named in the surrounding context above, note it in "voice_profile".
2. When two or more people speak at the same time or interrupt mid-sentence, DO NOT merge them into one turn and DO NOT drop the interrupter's words. Emit a separate turn for each speaker with accurate start/end offsets (in seconds from 0.0 to {clip_dur:.1f}) and set "overlaps_previous": true when they jump in over the previous speaker.
3. Transcribe every spoken word verbatim (including slang, profanity, false starts, and quick 1-3 word interjections). Never summarize or skip content.

Return strictly valid JSON matching this schema:
{{
  "speakers_detected": <integer>,
  "overlap_summary": "<brief 1-sentence note on who interrupted whom>",
  "turns": [
    {{
      "speaker": "Voice A",
      "voice_profile": "<short vocal description, e.g. calm male mid-register>",
      "start_offset_sec": <float>,
      "end_offset_sec": <float>,
      "overlaps_previous": <boolean>,
      "text": "<exact verbatim words>"
    }}
  ]
}}"""

    audio_b64 = base64.b64encode(mp3_bytes).decode("ascii")
    payload = {
        "contents": [
            {
                "parts": [
                    {"inlineData": {"mimeType": "audio/mp3", "data": audio_b64}},
                    {"text": prompt},
                ]
            }
        ],
        "generationConfig": {
            "temperature": 0.1,
            "responseMimeType": "application/json",
        },
    }

    last_err: Optional[Exception] = None
    for model_name in models:
        try:
            url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
            resp = requests.post(
                url,
                params={"key": api_key},
                json=payload,
                timeout=35,
            )
            if resp.status_code in (400, 404, 429, 500, 502, 503, 504):
                last_err = RuntimeError(f"{model_name}: HTTP {resp.status_code} {resp.text[:200]}")
                continue
            resp.raise_for_status()
            data = resp.json()
            txt = (
                ((data.get("candidates") or [{}])[0].get("content") or {})
                .get("parts", [{}])[0]
                .get("text", "")
                .strip()
            )
            if not txt:
                raise RuntimeError(f"Empty response from {model_name}")
            parsed = json.loads(txt)
            parsed["_model_used"] = model_name
            return parsed
        except (requests.RequestException, ValueError, RuntimeError) as exc:
            last_err = exc
            continue

    raise RuntimeError(f"All Gemini models failed: {last_err}")


def main() -> int:
    load_env()
    parser = argparse.ArgumentParser(description="Separate overlapping speakers in a clip using Gemini Audio")
    parser.add_argument("--tag", help="Episode release_tag (looks up audio_url in transcripts_summary_index.json)")
    parser.add_argument("--audio-url", help="Direct audio URL (overrides --tag lookup)")
    parser.add_argument("--start", type=float, required=True, help="Start timestamp in seconds")
    parser.add_argument("--end", type=float, required=True, help="End timestamp in seconds")
    parser.add_argument("--pad", type=float, default=1.5, help="Padding seconds on each side (default: 1.5)")
    parser.add_argument("--duration", type=float, help="Optional episode total duration in seconds for VBR estimation")
    parser.add_argument("--context-json", help="Optional path to JSON file with contextBefore / contextAfter arrays")
    parser.add_argument("--model", help="Preferred Gemini model name")
    parser.add_argument("--json-out", help="Optional path to save raw JSON result")
    args = parser.parse_args()

    meta = lookup_episode_meta(args.tag) if args.tag else {}
    audio_url = args.audio_url or meta.get("audio_url")
    total_duration_sec = args.duration or meta.get("duration_sec")
    if not audio_url:
        raise SystemExit("Provide --audio-url or a valid --tag present in transcripts_summary_index.json")

    context_before = None
    context_after = None
    speaker_hints = None
    if args.context_json and Path(args.context_json).exists():
        try:
            ctx = json.loads(Path(args.context_json).read_text(encoding="utf-8"))
            if isinstance(ctx, dict):
                context_before = ctx.get("contextBefore")
                context_after = ctx.get("contextAfter")
                speaker_hints = ctx.get("speakerHints")
        except Exception:
            pass

    clip_start = max(0.0, args.start - args.pad)
    clip_end = max(clip_start + 1.0, args.end + args.pad)
    clip_dur = clip_end - clip_start

    with tempfile.TemporaryDirectory(prefix="sp_overlap_") as tmp:
        mp3_path = Path(tmp) / "clip.mp3"
        print(f"[*] Slicing {clip_dur:.1f}s ({format_hms(clip_start)} - {format_hms(clip_end)}) via HTTP range + ffmpeg...")
        slice_audio_clip(audio_url, clip_start, clip_dur, mp3_path, total_duration_sec=total_duration_sec)
        mp3_bytes = mp3_path.read_bytes()
        print(f"[✓] Sliced {len(mp3_bytes) / 1024:.1f} KB MP3. Sending to Gemini Audio...")

        result = analyze_overlap_with_gemini(
            mp3_bytes,
            clip_dur,
            preferred_model=args.model,
            context_before=context_before,
            context_after=context_after,
            speaker_hints=speaker_hints,
        )

    turns = result.get("turns") or []
    for t in turns:
        t["abs_start_sec"] = round(clip_start + float(t.get("start_offset_sec") or 0.0), 2)
        t["abs_end_sec"] = round(clip_start + float(t.get("end_offset_sec") or 0.0), 2)
        t["abs_start_hms"] = format_hms(t["abs_start_sec"])
        t["abs_end_hms"] = format_hms(t["abs_end_sec"])
    result["ok"] = True
    result["model"] = result.get("_model_used")
    result["clip_start_sec"] = round(clip_start, 2)
    result["clip_end_sec"] = round(clip_end, 2)

    print(f"\n[✓] Model: {result.get('_model_used')} | Speakers detected: {result.get('speakers_detected')} | Turns: {len(turns)}")
    if result.get("overlap_summary"):
        print(f"    Summary: {result['overlap_summary']}\n")

    for t in turns:
        ov = " [OVERLAP]" if t.get("overlaps_previous") else ""
        vp = f" ({t.get('voice_profile')})" if t.get("voice_profile") else ""
        print(f"[{t['abs_start_hms']} - {t['abs_end_hms']}] {t.get('speaker')}{vp}{ov}:")
        print(f"  {t.get('text')}\n")

    if args.json_out:
        Path(args.json_out).write_text(json.dumps(result, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"[✓] Saved JSON to {args.json_out}")

    return 0


if __name__ == "__main__":
    sys.exit(main())
