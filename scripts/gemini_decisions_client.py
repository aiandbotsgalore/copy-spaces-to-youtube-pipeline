#!/usr/bin/env python3
"""
scripts/gemini_decisions_client.py

Shared stdlib-only client for Google's Gemini Decisions API (`gemini-decision-1`).
Zero external Python dependencies (uses urllib.request, json, base64, subprocess).

Supports:
- Multimodal text + inline base64 audio bytes + HTTPS audio URIs
- Optional FFmpeg HTTP byte-range audio snippet slicing (fetches only 10-35s of audio
  from a remote release/R2 MP3 without downloading the full episode)
- Automatic bounded retries on 429/5xx with safe fail-open returns (`None` if unavailable)
"""

from __future__ import annotations

import base64
import json
import os
import random
import shutil
import subprocess
import tempfile
import time
import urllib.error
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

DECISIONS_ENDPOINT = "https://generativelanguage.googleapis.com/v1beta/decisions"
DEFAULT_DECISION_MODEL = "gemini-decision-1"
MAX_INLINE_AUDIO_BYTES = 12 * 1024 * 1024  # 12 MB safety ceiling


def _load_dotenv_value(keys: Tuple[str, ...], repo_root: Optional[Path] = None) -> str:
    root = repo_root or Path(__file__).resolve().parent.parent
    for fname in (".env.local", ".env"):
        env_path = root / fname
        if not env_path.is_file():
            continue
        try:
            for raw_line in env_path.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = raw_line.strip()
                if not line or line.startswith("#") or "=" not in line:
                    continue
                k, v = line.split("=", 1)
                if k.strip() in keys:
                    val = v.strip().strip('"').strip("'")
                    if val:
                        return val
        except Exception:
            continue
    return ""


def load_gemini_api_key(repo_root: Optional[Path] = None) -> str:
    """
    Resolves GEMINI_API_KEY / GOOGLE_API_KEY.
    Checks local .env.local / .env first (so updated local keys take effect without restarting shells),
    then falls back to process environment (used in GitHub Actions / CI).
    """
    from_file = _load_dotenv_value(("GEMINI_API_KEY", "GOOGLE_API_KEY"), repo_root=repo_root)
    if from_file:
        return from_file
    for env_key in ("GEMINI_API_KEY", "GOOGLE_API_KEY"):
        val = (os.environ.get(env_key) or "").strip()
        if val:
            return val
    return ""


def find_ffmpeg_bin() -> Optional[str]:
    cand = shutil.which("ffmpeg")
    if cand:
        return cand
    for p in (
        r"C:\Program Files\ShareX\ffmpeg.exe",
        r"C:\Users\Logan\Downloads\ytdlp-gui-windows-64\ffmpeg.exe",
        r"C:\Users\Logan\Documents\twitterspacedownloader\ffmpeg.exe",
    ):
        if os.path.exists(p):
            return p
    return None


_RESOLVED_AUDIO_CACHE: Dict[str, Tuple[str, int]] = {}


def _resolve_remote_audio_meta(audio_url: str, timeout: float = 10.0) -> Optional[Tuple[str, int]]:
    """Resolves final redirected URL and Content-Length once per audio URL."""
    cached = _RESOLVED_AUDIO_CACHE.get(audio_url)
    if cached is not None:
        return cached
    try:
        req = urllib.request.Request(
            audio_url,
            method="HEAD",
            headers={"User-Agent": "SpacePipe-DecisionsClient/1.0"},
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            final_url = resp.geturl() or audio_url
            clen = int(resp.headers.get("Content-Length") or 0)
            if clen > 0:
                _RESOLVED_AUDIO_CACHE[audio_url] = (final_url, clen)
                return final_url, clen
    except Exception:
        pass
    return None


def slice_remote_audio_snippet(
    audio_url: str,
    start_sec: float,
    end_sec: float,
    *,
    episode_duration_sec: Optional[float] = None,
    pad_before: float = 1.5,
    pad_after: float = 1.5,
    max_duration: float = 35.0,
    timeout: float = 15.0,
) -> Optional[bytes]:
    """
    Fetches a short MP3 snippet (up to max_duration seconds) around [start_sec, end_sec]
    using fast HTTP byte-range requests (~1s) + local FFmpeg frame cleanup so we never
    download multi-hour episode MP3s or trigger slow FFmpeg linear HTTP scanning.
    Returns raw MP3 bytes, or None if unavailable.
    """
    if not audio_url or not audio_url.startswith(("http://", "https://")):
        return None
    ffmpeg_exe = find_ffmpeg_bin()
    if not ffmpeg_exe:
        return None

    clip_start = max(0.0, float(start_sec) - max(0.0, pad_before))
    raw_dur = max(4.0, (float(end_sec) - float(start_sec)) + pad_before + pad_after)
    clip_dur = min(max_duration, raw_dur)

    meta = _resolve_remote_audio_meta(audio_url, timeout=min(10.0, timeout))
    if not meta:
        return None
    final_url, total_bytes = meta

    # Estimate bytes/sec from episode duration when known, else default 160kbps (~20 KB/s)
    if episode_duration_sec and episode_duration_sec > 30.0:
        bps = total_bytes / float(episode_duration_sec)
        bps = max(4000.0, min(64000.0, bps))
    else:
        bps = 20000.0

    # Add small byte margin on both sides so MP3 frame sync is always clean
    b0 = max(0, int((clip_start - 1.0) * bps))
    b1 = min(total_bytes - 1, int((clip_start + clip_dur + 2.0) * bps))
    if b1 <= b0 + 2048:
        return None

    try:
        req = urllib.request.Request(
            final_url,
            headers={
                "User-Agent": "SpacePipe-DecisionsClient/1.0",
                "Range": f"bytes={b0}-{b1}",
            },
        )
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            raw_chunk = resp.read()
        if len(raw_chunk) < 2048:
            return None
    except Exception:
        return None

    fd1, raw_name = tempfile.mkstemp(prefix="spacepipe_dec_raw_", suffix=".mp3")
    fd2, out_name = tempfile.mkstemp(prefix="spacepipe_dec_out_", suffix=".mp3")
    os.close(fd1)
    os.close(fd2)
    raw_path = Path(raw_name)
    out_path = Path(out_name)
    try:
        raw_path.write_bytes(raw_chunk)
        cmd = [
            ffmpeg_exe,
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(raw_path),
            "-t",
            f"{clip_dur:.2f}",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-c:a",
            "libmp3lame",
            "-b:a",
            "64k",
            str(out_path),
        ]
        res = subprocess.run(cmd, capture_output=True, timeout=min(12.0, timeout))
        if res.returncode != 0 or not out_path.is_file():
            return None
        data = out_path.read_bytes()
        if 1024 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
            return data
        return None
    except Exception:
        return None
    finally:
        for p in (raw_path, out_path):
            try:
                p.unlink(missing_ok=True)
            except Exception:
                pass


def build_input_blocks(
    text: str,
    *,
    audio_bytes: Optional[bytes] = None,
    audio_uri: Optional[str] = None,
    audio_mime: str = "audio/mpeg",
    extra_blocks: Optional[List[Dict[str, Any]]] = None,
) -> List[Dict[str, Any]]:
    """Builds a valid Decisions API multimodal input block array."""
    blocks: List[Dict[str, Any]] = []
    clean_text = (text or "").strip()
    if clean_text:
        blocks.append({"type": "text", "text": clean_text})
    if audio_bytes and 512 <= len(audio_bytes) <= MAX_INLINE_AUDIO_BYTES:
        blocks.append({
            "type": "audio",
            "mime_type": audio_mime,
            "data": base64.b64encode(audio_bytes).decode("ascii"),
        })
    elif audio_uri and audio_uri.startswith(("https://", "http://")):
        blocks.append({
            "type": "audio",
            "mime_type": audio_mime,
            "uri": audio_uri,
        })
    if extra_blocks:
        blocks.extend(extra_blocks)
    return blocks


def call_gemini_decisions(
    input_blocks: Any,
    questions: Dict[str, Dict[str, Any]],
    *,
    api_key: Optional[str] = None,
    model: str = DEFAULT_DECISION_MODEL,
    timeout: float = 25.0,
    max_retries: int = 2,
) -> Optional[Dict[str, Any]]:
    """
    Calls POST /v1beta/decisions and returns the parsed `answers` dict, or None on error.
    Fails open cleanly so callers can degrade gracefully without crashing pipelines.
    """
    key = (api_key or load_gemini_api_key() or "").strip()
    if not key or not input_blocks or not questions:
        return None

    payload = {
        "model": model,
        "input": input_blocks,
        "questions": questions,
    }
    raw_body = json.dumps(payload, ensure_ascii=False).encode("utf-8")
    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": key,
        "User-Agent": "SpacePipe-DecisionsClient/1.0",
    }

    for attempt in range(max_retries + 1):
        req = urllib.request.Request(DECISIONS_ENDPOINT, data=raw_body, headers=headers, method="POST")
        try:
            with urllib.request.urlopen(req, timeout=timeout) as resp:
                data = json.loads(resp.read().decode("utf-8"))
            answers = data.get("answers")
            return answers if isinstance(answers, dict) else None
        except urllib.error.HTTPError as err:
            code = getattr(err, "code", 0)
            if code in (400, 401, 403, 404, 422):
                # Permanent or content-blocked error — log concise reason and fail open
                try:
                    body_preview = err.read().decode("utf-8", errors="ignore")[:180].replace("\n", " ")
                except Exception:
                    body_preview = str(err)
                print(f"  [!] Gemini Decisions HTTP {code}: {body_preview}", flush=True)
                return None
            if code in (429, 500, 502, 503, 504) and attempt < max_retries:
                retry_hdr = (err.headers or {}).get("Retry-After") if getattr(err, "headers", None) else None
                delay = None
                if retry_hdr:
                    try:
                        delay = max(1.0, min(30.0, float(retry_hdr)))
                    except ValueError:
                        delay = None
                if delay is None:
                    delay = min(20.0, (2 ** attempt) * 1.5 + random.uniform(0.1, 0.7))
                time.sleep(delay)
                continue
            return None
        except Exception:
            if attempt < max_retries:
                time.sleep(min(10.0, (2 ** attempt) + random.uniform(0.1, 0.5)))
                continue
            return None

    return None


def get_noul(answers: Optional[Dict[str, Any]], key: str, default: float = 0.5) -> float:
    """Safely reads a yes/no probability (0.01..0.99) from Decisions API answers."""
    if not isinstance(answers, dict):
        return default
    ans = answers.get(key)
    if not isinstance(ans, dict):
        return default
    try:
        return float(ans.get("noul", default))
    except (TypeError, ValueError):
        return default


def get_choice(answers: Optional[Dict[str, Any]], key: str, default: str = "") -> Tuple[str, float]:
    """Safely reads (winning_choice, confidence) from Decisions API answers."""
    if not isinstance(answers, dict):
        return default, 0.0
    ans = answers.get(key)
    if not isinstance(ans, dict):
        return default, 0.0
    choice = str(ans.get("choice") or default)
    try:
        conf = float(ans.get("confidence", 0.0))
    except (TypeError, ValueError):
        conf = 0.0
    return choice, conf


def get_score(answers: Optional[Dict[str, Any]], key: str, max_level: float = 4.0, default: float = 0.0) -> Tuple[float, float]:
    """Safely reads (raw_score, normalized_0_to_1) from Decisions API answers."""
    if not isinstance(answers, dict):
        return default, (default / max_level if max_level > 0 else 0.0)
    ans = answers.get(key)
    if not isinstance(ans, dict):
        return default, (default / max_level if max_level > 0 else 0.0)
    try:
        val = float(ans.get("score", default))
    except (TypeError, ValueError):
        val = default
    norm = max(0.0, min(1.0, val / max_level)) if max_level > 0 else 0.0
    return val, norm
