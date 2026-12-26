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
import hashlib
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
DEFAULT_DECISION_MODEL = os.environ.get("GEMINI_DECISION_MODEL", "gemini-decision-1").strip() or "gemini-decision-1"
MAX_INLINE_AUDIO_BYTES = 12 * 1024 * 1024  # 12 MB safety ceiling
R2_SLICE_CDN_BASE = (os.environ.get("R2_PUBLIC_BASE_URL") or "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev").rstrip("/")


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


def _check_cached_slice_bytes(audio_url: str, start_sec: float, end_sec: float) -> Optional[bytes]:
    """
    Checks local `.cache/slices/` and Cloudflare R2 for an already-cut exact slice matching
    `server/audioProxy.ts`'s SHA-256 slice key before invoking FFmpeg over HTTP.
    """
    safe_start = max(0.0, float(start_sec))
    dur = min(300.0, max(0.2, float(end_sec) - safe_start))
    safe_end = safe_start + dur
    key = hashlib.sha256(f"{audio_url}_{safe_start:.2f}_{safe_end:.2f}".encode("utf-8")).hexdigest()[:16]
    fname = f"slice_{key}.mp3"

    repo_root = Path(__file__).resolve().parent.parent
    local_path = repo_root / ".cache" / "slices" / fname
    if local_path.is_file():
        try:
            data = local_path.read_bytes()
            if 1024 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
                return data
        except Exception:
            pass

    try:
        req = urllib.request.Request(
            f"{R2_SLICE_CDN_BASE}/slices/{fname}",
            headers={"User-Agent": "SpacePipe-DecisionsClient/1.0"},
        )
        with urllib.request.urlopen(req, timeout=6.0) as resp:
            if resp.status == 200:
                data = resp.read()
                if 1024 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
                    return data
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
    timeout: float = 45.0,
) -> Optional[bytes]:
    """
    Fetches an accurate short MP3 snippet (up to max_duration seconds) around [start_sec, end_sec].
    1. Checks local `.cache/slices/` and Cloudflare R2 first for an instant exact cache hit.
    2. Otherwise uses accurate FFmpeg seeking (`-ss` + `-i` + `-vn` to strip cover art) — NEVER
       naive linear byte-range math, which drifts by minutes on multi-hour VBR MP3s!
    Returns raw MP3 bytes, or None if unavailable.
    """
    if not audio_url or not audio_url.startswith(("http://", "https://")):
        return None

    # 1. Instant cache check against exact server/audioProxy.ts slice keys
    cached = _check_cached_slice_bytes(audio_url, start_sec, end_sec)
    if cached:
        return cached

    ffmpeg_exe = find_ffmpeg_bin()
    if not ffmpeg_exe:
        return None

    clip_start = max(0.0, float(start_sec) - max(0.0, pad_before))
    raw_dur = max(4.0, (float(end_sec) - float(start_sec)) + pad_before + pad_after)
    clip_dur = min(max_duration, raw_dur)

    fd, out_name = tempfile.mkstemp(prefix="spacepipe_dec_out_", suffix=".mp3")
    os.close(fd)
    out_path = Path(out_name)
    try:
        cmd = [
            ffmpeg_exe,
            "-nostdin",
            "-y",
            "-loglevel",
            "error",
            "-ss",
            f"{clip_start:.2f}",
            "-i",
            audio_url,
            "-t",
            f"{clip_dur:.2f}",
            "-vn",
            "-sn",
            "-dn",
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
        res = subprocess.run(cmd, capture_output=True, timeout=max(15.0, float(timeout)))
        if res.returncode != 0 or not out_path.is_file():
            return None
        data = out_path.read_bytes()
        if 1024 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
            return data
        return None
    except Exception:
        return None
    finally:
        try:
            out_path.unlink(missing_ok=True)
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


# =============================================================================
# Phase B: Multimodal Audio + Text Speaker Verification Helpers
# =============================================================================

SPEAKER_AUTO_APPLY_THRESHOLD = 0.80
SPEAKER_REVIEW_MIN_THRESHOLD = 0.50
SPEAKER_CLEAN_AUDIO_THRESHOLD = 0.70
SENSITIVE_SPEAKER_TOKENS = ("angela", "maggard", "sav", "savannah")

_REFERENCE_AUDIO_CACHE: Dict[str, Optional[bytes]] = {}


def is_sensitive_review_speaker(speaker_name: str) -> bool:
    """Returns True for high-sensitivity subjects (Angela/Sav) that need priority human review."""
    low = (speaker_name or "").strip().lower()
    if not low:
        return False
    tokens = set(low.replace("_", " ").replace("-", " ").split())
    return bool(tokens.intersection(SENSITIVE_SPEAKER_TOKENS)) or "angela" in low or "maggard" in low


def encode_local_audio_to_mp3_bytes(
    audio_path: Path,
    *,
    max_duration: float = 20.0,
    timeout: float = 15.0,
) -> Optional[bytes]:
    """
    Converts a local audio file (WAV/MP3/M4A) into compact mono 16kHz 64kbps MP3 bytes
    capped at `max_duration` seconds for fast inline Decisions API submission.
    """
    p = Path(audio_path)
    if not p.is_file():
        return None
    ffmpeg_exe = find_ffmpeg_bin()
    if not ffmpeg_exe:
        # Fallback: if already a small MP3, send raw bytes directly
        if p.suffix.lower() == ".mp3":
            try:
                data = p.read_bytes()
                if 512 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
                    return data
            except Exception:
                return None
        return None

    fd, out_name = tempfile.mkstemp(prefix="spacepipe_dec_enc_", suffix=".mp3")
    os.close(fd)
    out_path = Path(out_name)
    try:
        cmd = [
            ffmpeg_exe,
            "-y",
            "-loglevel",
            "error",
            "-i",
            str(p),
            "-t",
            f"{max(3.0, float(max_duration)):.2f}",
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
        res = subprocess.run(cmd, capture_output=True, timeout=timeout)
        if res.returncode != 0 or not out_path.is_file():
            return None
        data = out_path.read_bytes()
        if 512 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
            return data
        return None
    except Exception:
        return None
    finally:
        try:
            out_path.unlink(missing_ok=True)
        except Exception:
            pass


def load_profile_reference_audio(
    profile: Dict[str, Any],
    *,
    repo_root: Optional[Path] = None,
    max_duration: float = 20.0,
) -> Optional[bytes]:
    """
    Loads a compact MP3 reference voice clip for an identity-verified voice_profiles.json entry.
    Prefers local public/speaker_samples files; falls back to remote CDN URL.
    """
    if not isinstance(profile, dict) or profile.get("identity_verified") is not True:
        return None

    cache_key = str(
        profile.get("name")
        or profile.get("sample_audio_url")
        or profile.get("sample_audio_mp3")
        or profile.get("sample_audio_url_cdn")
        or ""
    ).strip()
    if cache_key and cache_key in _REFERENCE_AUDIO_CACHE:
        return _REFERENCE_AUDIO_CACHE[cache_key]

    root = repo_root or Path(__file__).resolve().parent.parent
    local_candidates: List[Path] = []
    for field in ("sample_audio_path", "sample_audio_url"):
        val = str(profile.get(field) or "").strip()
        if val and not val.startswith(("http://", "https://")):
            local_candidates.append(root / "public" / val)
            local_candidates.append(root / val)
            if val.startswith("public/"):
                local_candidates.append(root / val)

    for cand in local_candidates:
        if cand.is_file():
            enc = encode_local_audio_to_mp3_bytes(cand, max_duration=max_duration)
            if enc:
                if cache_key:
                    _REFERENCE_AUDIO_CACHE[cache_key] = enc
                return enc

    # Remote fallback (R2 CDN MP3/WAV)
    for url_field in ("sample_audio_mp3", "sample_audio_url_cdn"):
        url = str(profile.get(url_field) or "").strip()
        if url.startswith(("http://", "https://")):
            data = slice_remote_audio_snippet(
                url,
                0.0,
                max_duration,
                pad_before=0.0,
                pad_after=0.0,
                max_duration=max_duration,
            )
            if data:
                if cache_key:
                    _REFERENCE_AUDIO_CACHE[cache_key] = data
                return data

    if cache_key:
        _REFERENCE_AUDIO_CACHE[cache_key] = None
    return None


def extract_surrounding_transcript_lines(
    segments: List[Dict[str, Any]],
    target_idx: int,
    *,
    radius: int = 2,
) -> List[str]:
    """Returns 3-5 surrounding transcript lines centered on target_idx for context verification."""
    if not segments:
        return []
    idx = max(0, min(len(segments) - 1, int(target_idx)))
    lo = max(0, idx - max(1, radius))
    hi = min(len(segments), idx + max(1, radius) + 1)
    lines: List[str] = []
    for i in range(lo, hi):
        seg = segments[i]
        marker = ">>" if i == idx else "  "
        st = float(seg.get("start", 0.0) or 0.0)
        spk = str(seg.get("speaker") or "Speaker").strip()
        txt = str(seg.get("text") or "").strip()
        if len(txt) > 260:
            txt = txt[:257] + "..."
        lines.append(f"{marker} [{st:7.1f}s] {spk}: {txt}")
    return lines


def verify_speaker_with_decisions(
    *,
    candidate_name: str,
    raw_speaker: str,
    reference_audio_bytes: Optional[bytes],
    candidate_audio_bytes: Optional[bytes],
    surrounding_lines: List[str],
    episode_id: str = "",
    episode_title: str = "",
    acoustic_similarity: Optional[float] = None,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Phase B multimodal voice + transcript-context speaker verification via $0 `gemini-decision-1`.
    Strict safety thresholds:
      - auto_apply: ONLY when same_speaker >= 0.80 AND audio_is_clean >= 0.70 (no crosstalk)
      - human_review: 0.50 <= same_speaker < 0.80, OR (same_speaker >= 0.80 with crosstalk/noisy audio)
      - reject: same_speaker < 0.50, or missing reference/candidate audio, or API unavailable
    Never authorizes auto-apply on text alone.
    """
    priority = "high" if is_sensitive_review_speaker(candidate_name) else "normal"

    if not reference_audio_bytes or len(reference_audio_bytes) < 512:
        return {
            "model": DEFAULT_DECISION_MODEL,
            "action": "reject",
            "same_speaker": 0.0,
            "audio_is_clean": 0.0,
            "context_supports": 0.5,
            "crosstalk_detected": False,
            "priority": priority,
            "reason": "missing_reference_audio",
        }
    if not candidate_audio_bytes or len(candidate_audio_bytes) < 512:
        return {
            "model": DEFAULT_DECISION_MODEL,
            "action": "reject",
            "same_speaker": 0.0,
            "audio_is_clean": 0.0,
            "context_supports": 0.5,
            "crosstalk_detected": False,
            "priority": priority,
            "reason": "missing_candidate_audio",
        }

    key = (api_key or load_gemini_api_key() or "").strip()
    if not key:
        return {
            "model": DEFAULT_DECISION_MODEL,
            "action": "reject",
            "same_speaker": 0.0,
            "audio_is_clean": 0.0,
            "context_supports": 0.5,
            "crosstalk_detected": False,
            "priority": priority,
            "reason": "missing_gemini_api_key",
        }

    sim_note = f" (borderline ECAPA acoustic cosine={acoustic_similarity:.3f})" if acoustic_similarity is not None else ""
    ctx_block = "\n".join(surrounding_lines) if surrounding_lines else "(no surrounding transcript context)"

    input_blocks: List[Dict[str, Any]] = [
        {
            "type": "text",
            "text": (
                f"SPEAKER IDENTITY VERIFICATION — SpacePipe Archive\n"
                f"AUDIO 1 (below) is the verified REFERENCE VOICE SAMPLE for enrolled speaker '{candidate_name}'."
            ),
        },
        {
            "type": "audio",
            "mime_type": "audio/mpeg",
            "data": base64.b64encode(reference_audio_bytes).decode("ascii"),
        },
        {
            "type": "text",
            "text": (
                f"AUDIO 2 (below) is a CANDIDATE AUDIO SLICE labeled '{raw_speaker}' from episode '{episode_id}' "
                f"('{episode_title}'){sim_note}.\n\n"
                f"Surrounding transcript lines (target line marked with >>):\n{ctx_block}"
            ),
        },
        {
            "type": "audio",
            "mime_type": "audio/mpeg",
            "data": base64.b64encode(candidate_audio_bytes).decode("ascii"),
        },
    ]

    questions: Dict[str, Dict[str, Any]] = {
        "same_speaker": {
            "type": "noul",
            "instructions": (
                f"Compare the human voice in AUDIO 1 (reference for '{candidate_name}') and AUDIO 2 (candidate '{raw_speaker}'). "
                "Are they the exact same human speaker based on vocal timbre, pitch, resonance, cadence, and speech patterns?"
            ),
            "criteria": {
                "true_description": "Clearly the same human voice matching in timbre, pitch range, accent, and vocal cadence.",
                "false_description": "Different speaker, ambiguous/unrecognizable voice, or incompatible vocal characteristics.",
            },
        },
        "audio_is_clean_single_speaker": {
            "type": "noul",
            "instructions": (
                "Is AUDIO 2 clean, intelligible speech from a single dominant speaker without crosstalk, "
                "overlapping voices, heavy music, or severe distortion?"
            ),
            "criteria": {
                "true_description": "Clean single-speaker voice clip suitable for reliable speaker identification.",
                "false_description": "Overlapping speakers/crosstalk, loud music, dead air, or garbled audio.",
            },
        },
        "context_supports_speaker": {
            "type": "noul",
            "instructions": (
                f"Are the surrounding transcript lines consistent with '{raw_speaker}' being '{candidate_name}' "
                "(e.g., direct hand-offs, self-references, or no contradiction from someone else addressing them by another name)?"
            ),
            "criteria": {
                "true_description": "Transcript context supports or is fully consistent with this speaker identity.",
                "false_description": "Transcript context contradicts this identity (e.g. another person is clearly named or speaking).",
            },
        },
    }

    answers = call_gemini_decisions(input_blocks, questions, api_key=key)
    if not answers:
        return {
            "model": DEFAULT_DECISION_MODEL,
            "action": "reject",
            "same_speaker": 0.0,
            "audio_is_clean": 0.0,
            "context_supports": 0.5,
            "crosstalk_detected": False,
            "priority": priority,
            "reason": "decisions_api_unavailable",
        }

    same_prob = round(get_noul(answers, "same_speaker", 0.0), 3)
    clean_prob = round(get_noul(answers, "audio_is_clean_single_speaker", 0.0), 3)
    ctx_prob = round(get_noul(answers, "context_supports_speaker", 0.5), 3)
    crosstalk = clean_prob < SPEAKER_CLEAN_AUDIO_THRESHOLD

    if same_prob >= SPEAKER_AUTO_APPLY_THRESHOLD and not crosstalk:
        if ctx_prob < 0.30:
            # Strong voice match but transcript explicitly contradicts identity -> queue for human check
            action = "human_review"
            reason = "voice_match_but_context_conflict"
        else:
            action = "auto_apply"
            reason = "verified_voice_and_clean_audio"
    elif same_prob >= SPEAKER_REVIEW_MIN_THRESHOLD:
        action = "human_review"
        reason = "crosstalk_or_noisy_audio" if (same_prob >= SPEAKER_AUTO_APPLY_THRESHOLD and crosstalk) else "borderline_voice_match"
    else:
        action = "reject"
        reason = "voice_mismatch"

    return {
        "model": DEFAULT_DECISION_MODEL,
        "action": action,
        "same_speaker": same_prob,
        "audio_is_clean": clean_prob,
        "context_supports": ctx_prob,
        "crosstalk_detected": crosstalk,
        "priority": priority,
        "reason": reason,
    }


# =============================================================================
# Phase C: Early Junk Audio Screening & Transcript Quality Audit Helpers
# =============================================================================

JUNK_AUDIO_FLAG_THRESHOLD = 0.85
TRANSCRIPT_RETRANSCRIBE_ALERT_THRESHOLD = 0.75
TRANSCRIPT_QUALITY_CATEGORIES = (
    "clean",
    "whisper_hallucination_loop",
    "garbled_nonsense",
    "wrong_language_or_music",
    "truncated_or_empty",
)


def build_early_middle_audio_sample(
    audio_path: Path,
    *,
    duration_secs: Optional[float] = None,
    early_secs: float = 15.0,
    middle_secs: float = 15.0,
    timeout: float = 25.0,
) -> Optional[bytes]:
    """
    Extracts a fast 30s mono 16kHz 64kbps MP3 sample from a local audio file:
    15s from early in the recording + 15s from the middle of the recording.
    Returns raw MP3 bytes, or None if FFmpeg fails (fail-open).
    """
    src = Path(audio_path)
    if not src.is_file() or src.stat().st_size < 1024:
        return None
    ffmpeg_exe = find_ffmpeg_bin()
    if not ffmpeg_exe:
        return None

    dur = float(duration_secs) if duration_secs is not None and duration_secs > 0 else None
    if dur is None:
        ffprobe_exe = shutil.which("ffprobe")
        if ffprobe_exe:
            try:
                pr = subprocess.run(
                    [
                        ffprobe_exe,
                        "-v", "error",
                        "-show_entries", "format=duration",
                        "-of", "default=noprint_wrappers=1:nokey=1",
                        str(src),
                    ],
                    capture_output=True,
                    text=True,
                    timeout=10.0,
                )
                val = float((pr.stdout or "").strip())
                if val > 0:
                    dur = val
            except Exception:
                dur = None

    with tempfile.TemporaryDirectory(prefix="spacepipe_junk_sample_") as td:
        td_path = Path(td)
        out_mp3 = td_path / "sample_30s.mp3"

        # Short audio (<= 35s): just encode up to 30s from start
        if dur is None or dur <= (early_secs + middle_secs + 5.0):
            cmd = [
                ffmpeg_exe, "-y", "-loglevel", "error",
                "-i", str(src),
                "-t", f"{early_secs + middle_secs:.2f}",
                "-ac", "1", "-ar", "16000",
                "-c:a", "libmp3lame", "-b:a", "64k",
                str(out_mp3),
            ]
            try:
                res = subprocess.run(cmd, capture_output=True, timeout=timeout)
                if res.returncode == 0 and out_mp3.is_file():
                    data = out_mp3.read_bytes()
                    if 512 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
                        return data
            except Exception:
                return None
            return None

        # Standard audio: 15s early (offset 5s or 5% of duration, max 30s) + 15s middle (centered at 50%)
        early_start = min(30.0, max(0.0, min(5.0, dur * 0.05)))
        mid_start = max(early_start + early_secs, (dur * 0.5) - (middle_secs * 0.5))
        mid_start = min(mid_start, max(0.0, dur - middle_secs))

        seg1 = td_path / "early.mp3"
        seg2 = td_path / "mid.mp3"
        try:
            for seg_out, ss, length in ((seg1, early_start, early_secs), (seg2, mid_start, middle_secs)):
                r = subprocess.run(
                    [
                        ffmpeg_exe, "-y", "-loglevel", "error",
                        "-ss", f"{ss:.2f}",
                        "-t", f"{length:.2f}",
                        "-i", str(src),
                        "-ac", "1", "-ar", "16000",
                        "-c:a", "libmp3lame", "-b:a", "64k",
                        str(seg_out),
                    ],
                    capture_output=True,
                    timeout=timeout,
                )
                if r.returncode != 0 or not seg_out.is_file() or seg_out.stat().st_size < 256:
                    return None

            concat_list = td_path / "concat.txt"
            concat_list.write_text(
                f"file '{seg1.as_posix()}'\nfile '{seg2.as_posix()}'\n",
                encoding="utf-8",
            )
            r_cat = subprocess.run(
                [
                    ffmpeg_exe, "-y", "-loglevel", "error",
                    "-f", "concat", "-safe", "0",
                    "-i", str(concat_list),
                    "-c", "copy",
                    str(out_mp3),
                ],
                capture_output=True,
                timeout=timeout,
            )
            if r_cat.returncode != 0 or not out_mp3.is_file():
                return None
            data = out_mp3.read_bytes()
            if 512 <= len(data) <= MAX_INLINE_AUDIO_BYTES:
                return data
        except Exception:
            return None

    return None


def screen_audio_for_junk_with_decisions(
    audio_path: Path,
    *,
    title: str = "",
    duration_secs: Optional[float] = None,
    confidence_threshold: float = JUNK_AUDIO_FLAG_THRESHOLD,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Phase C fast, fail-open pre-upload audio quality screen via $0 `gemini-decision-1`.
    Extracts a 30s sample (15s early + 15s middle) and flags music loops, dead air,
    or test/broken streams ONLY when confidence >= confidence_threshold (default 0.85).
    Always fails open (`is_junk=False`) if FFmpeg, API key, or Decisions API is unavailable.
    """
    fail_open = {
        "screened": False,
        "is_junk": False,
        "category": "spoken_conversation",
        "category_confidence": 0.0,
        "junk_confidence": 0.0,
        "reason": "fail_open_unavailable",
    }

    key = (api_key if api_key is not None else load_gemini_api_key()).strip()
    if not key:
        fail_open["reason"] = "missing_gemini_api_key"
        return fail_open

    sample_bytes = build_early_middle_audio_sample(audio_path, duration_secs=duration_secs)
    if not sample_bytes:
        fail_open["reason"] = "audio_sample_unavailable"
        return fail_open

    dur_label = f"{int(duration_secs)}s" if duration_secs is not None else "unknown"
    prompt_text = (
        f"PRE-UPLOAD AUDIO QUALITY SCREEN — SpacePipe Ingest\n"
        f"Title: {title or audio_path.stem}\n"
        f"Full Recording Duration: {dur_label}\n"
        f"Sample Description: 30-second audio sample (first 15s from early in recording + next 15s from middle of recording).\n"
        f"Determine whether this recording contains real spoken podcast/Space discussion, or is junk audio "
        f"(pure music loop, dead air/silence, static/corrupted stream, or accidental mic test)."
    )

    questions: Dict[str, Dict[str, Any]] = {
        "is_junk_audio": {
            "type": "noul",
            "instructions": (
                "Is this recording non-speech junk (pure music loop with no real spoken conversation, "
                "dead air/silence, severe static/corruption, or a brief mic-check/test stream) that should NOT "
                "be transcribed or published to a spoken podcast feed?"
            ),
            "criteria": {
                "true_description": "Dead air/silence, continuous instrumental or looping music without real spoken discussion, corrupted static, or trivial mic-check test stream.",
                "false_description": "Contains real human speech, podcast hosting, Twitter Space discussion, interview, or commentary (even with brief intro music or pauses).",
            },
        },
        "audio_category": {
            "type": "choice",
            "instructions": "Classify the dominant content of this 30-second early+middle audio sample.",
            "criteria": {
                "spoken_conversation": "Real human speech, conversation, monologue, interview, or commentary.",
                "music_loop": "Continuous music, hold music, DJ/radio loop, or singing with no real spoken discussion.",
                "dead_air_or_silence": "Silence, empty room tone, muted mic, or ambient background noise with no speech.",
                "test_stream_or_broken": "Accidental mic test ('testing 1 2 3'), severe digital static, or broken unreadable audio.",
            },
        },
    }

    answers = call_gemini_decisions(
        build_input_blocks(prompt_text, audio_bytes=sample_bytes, audio_mime="audio/mpeg"),
        questions,
        api_key=key,
    )
    if not answers:
        fail_open["reason"] = "decisions_api_unavailable"
        return fail_open

    junk_prob = round(get_noul(answers, "is_junk_audio", 0.0), 3)
    category, cat_conf = get_choice(answers, "audio_category", "spoken_conversation")
    flagged = bool(junk_prob >= confidence_threshold and category != "spoken_conversation")

    return {
        "model": DEFAULT_DECISION_MODEL,
        "screened": True,
        "is_junk": flagged,
        "category": category,
        "category_confidence": round(cat_conf, 3),
        "junk_confidence": junk_prob,
        "threshold": confidence_threshold,
        "reason": f"flagged_{category}" if flagged else "passed_audio_screen",
    }


def _build_transcript_audit_excerpt(ep_data: Dict[str, Any]) -> Tuple[str, Dict[str, Any]]:
    """Builds a compact early+middle+late excerpt and basic stats for transcript quality auditing."""
    segments = ep_data.get("segments") or []
    seg_count = len(segments)
    texts = [str(s.get("text") or "").strip() for s in segments if str(s.get("text") or "").strip()]
    total_words = sum(len(t.split()) for t in texts)
    unique_texts = len({t.lower() for t in texts})
    rep_ratio = round(1.0 - (unique_texts / len(texts)), 3) if texts else 1.0
    max_end = max((float(s.get("end", 0.0) or 0.0) for s in segments), default=0.0)

    stats = {
        "segment_count": seg_count,
        "non_empty_segments": len(texts),
        "total_words": total_words,
        "repetition_ratio": rep_ratio,
        "max_timestamp_sec": round(max_end, 1),
    }

    if not segments:
        return "", stats

    # Pick up to 10 early + 10 middle + 10 late segments (deduplicated, preserving order)
    indices: List[int] = []
    if seg_count <= 30:
        indices = list(range(seg_count))
    else:
        mid = seg_count // 2
        raw_idx = list(range(0, 10)) + list(range(max(0, mid - 5), min(seg_count, mid + 5))) + list(range(max(0, seg_count - 10), seg_count))
        seen = set()
        for i in raw_idx:
            if i not in seen:
                seen.add(i)
                indices.append(i)

    lines: List[str] = []
    for i in indices:
        s = segments[i]
        st = float(s.get("start", 0.0) or 0.0)
        spk = str(s.get("speaker") or "Speaker").strip()
        txt = str(s.get("text") or "").strip()
        if len(txt) > 220:
            txt = txt[:217] + "..."
        lines.append(f"[{i} @ {st:7.1f}s] {spk}: {txt}")

    return "\n".join(lines), stats


def audit_transcript_quality_with_decisions(
    ep_data: Dict[str, Any],
    *,
    release_tag: str = "",
    alert_threshold: float = TRANSCRIPT_RETRANSCRIBE_ALERT_THRESHOLD,
    api_key: Optional[str] = None,
) -> Optional[Dict[str, Any]]:
    """
    Phase C transcript quality audit via $0 `gemini-decision-1`.
    Classifies a transcript into:
      clean | whisper_hallucination_loop | garbled_nonsense | wrong_language_or_music | truncated_or_empty
    and scores `needs_retranscription` (0.01..0.99).
    Alerts only when `needs_retranscription >= alert_threshold` (default 0.75).
    """
    excerpt, stats = _build_transcript_audit_excerpt(ep_data)
    title = str(ep_data.get("title") or release_tag)

    # Fast deterministic catch for completely empty or near-empty transcripts
    if stats["non_empty_segments"] == 0 or stats["total_words"] < 15:
        return {
            "model": "deterministic_empty_check",
            "category": "truncated_or_empty",
            "category_confidence": 0.99,
            "needs_retranscription": 0.98,
            "alert": True,
            "stats": stats,
        }

    key = (api_key if api_key is not None else load_gemini_api_key()).strip()
    if not key:
        return None

    prompt_text = (
        f"TRANSCRIPT QUALITY AUDIT — SpacePipe Pipeline Sentinel\n"
        f"Episode: {release_tag} — {title}\n"
        f"Stats: segments={stats['segment_count']}, words={stats['total_words']}, "
        f"duplicate_line_ratio={stats['repetition_ratio']}, max_timestamp={stats['max_timestamp_sec']}s\n\n"
        f"--- SAMPLED TRANSCRIPT EXCERPTS (EARLY / MIDDLE / LATE) ---\n{excerpt}"
    )

    questions: Dict[str, Dict[str, Any]] = {
        "quality_category": {
            "type": "choice",
            "instructions": "Classify the overall ASR transcription quality of this episode transcript.",
            "criteria": {
                "clean": "Coherent, natural spoken English conversation (normal filler words, slang, or minor ASR typos are fine).",
                "whisper_hallucination_loop": "Repeated phantom Whisper phrases stuck in a loop (e.g. 'Thank you for watching' / 'Subtitles by...' / same sentence repeating endlessly).",
                "garbled_nonsense": "Severe word salad, phonetic gibberish, corrupted characters, or unreadable broken text.",
                "wrong_language_or_music": "Transcribed into the wrong language (e.g. random foreign glyphs/phrases on an English show) or pure musical lyric hallucinations.",
                "truncated_or_empty": "Abruptly cut off with only a tiny fragment of text relative to the episode or nearly empty.",
            },
        },
        "needs_retranscription": {
            "type": "noul",
            "instructions": (
                "Does this transcript suffer from severe ASR corruption (Whisper hallucination loops, "
                "garbled nonsense, wrong language/music hallucination, or truncation) that requires re-transcription?"
            ),
            "criteria": {
                "true_description": "Severely defective or unusable transcript that should be re-transcribed.",
                "false_description": "Usable spoken transcript (minor transcription errors, informal speech, or messy banter do NOT require re-transcription).",
            },
        },
    }

    answers = call_gemini_decisions(build_input_blocks(prompt_text), questions, api_key=key)
    if not answers:
        return None

    cat, cat_conf = get_choice(answers, "quality_category", "clean")
    if cat not in TRANSCRIPT_QUALITY_CATEGORIES:
        cat = "clean"
    retrans_prob = round(get_noul(answers, "needs_retranscription", 0.0), 3)
    should_alert = bool(retrans_prob >= alert_threshold and cat != "clean")

    return {
        "model": DEFAULT_DECISION_MODEL,
        "category": cat,
        "category_confidence": round(cat_conf, 3),
        "needs_retranscription": retrans_prob,
        "alert": should_alert,
        "stats": stats,
    }
