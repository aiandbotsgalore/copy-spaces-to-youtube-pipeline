#!/usr/bin/env python3
"""
find_and_cut_best_clips.py - AI Best Moments & Highlight Clipper

Scans Twitter Space transcripts using multi-provider AI highlight discovery
(Inception Mercury-3 -> Cohere v2 -> Gemini REST -> Antigravity CLI -> OpenRouter
-> word-boundary heuristic fallback) to locate funny, wild, and viral exchanges,
normalizes millisecond/unsorted transcripts, verifies audio boundaries with ffprobe/ffmpeg,
and publishes atomic catalogs + GitHub Release assets.

Usage:
  # Scan a specific episode:
  python scripts/find_and_cut_best_clips.py --json "output_transcripts/<file>.json" --audio "work/<file>.mp3" --limit 5

  # Process a GitHub Release directly:
  python scripts/find_and_cut_best_clips.py --release-tag "<tag>" --limit 5

  # Scan all available episodes in output_transcripts/:
  python scripts/find_and_cut_best_clips.py --all --limit 3
"""

import os
import re
import sys
import time
import math
import json
import signal
import random
import hashlib
import argparse
import statistics
import subprocess
import unicodedata
from contextlib import contextmanager
from dataclasses import dataclass
from datetime import datetime, timezone
from email.utils import parsedate_to_datetime
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

import requests
import shutil


def configure_stdio_utf8() -> None:
    """Reconfigure stdout/stderr to UTF-8 on Windows consoles without failing."""
    for stream in (sys.stdout, sys.stderr):
        try:
            if hasattr(stream, "reconfigure"):
                stream.reconfigure(encoding="utf-8", errors="replace")
        except Exception:
            pass


configure_stdio_utf8()


def _env_float(name: str, default: float) -> float:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = float(raw)
        return val if math.isfinite(val) and val > 0 else default
    except ValueError:
        return default


def _env_int(name: str, default: int) -> int:
    raw = (os.environ.get(name) or "").strip()
    if not raw:
        return default
    try:
        val = int(raw)
        return val if val > 0 else default
    except ValueError:
        return default


@dataclass(frozen=True)
class ClipperConfig:
    pre_roll_seconds: float = 1.5
    trailing_pad_seconds: float = 0.8
    fade_seconds: float = 0.3
    min_clip_seconds: float = 20.0
    max_clip_seconds: float = 90.0
    min_buildable_seconds: float = 3.0
    window_size: int = 1500
    window_overlap: int = 100
    max_prompt_chars: int = 24000
    http_connect_timeout: float = 10.0
    http_read_timeout: float = 90.0
    download_read_timeout: float = 180.0
    agy_timeout: float = 120.0
    gh_view_timeout: float = 60.0
    gh_upload_timeout: float = 300.0
    ffmpeg_timeout: float = 60.0
    ffprobe_timeout: float = 20.0
    discovery_deadline_seconds: float = 600.0
    dedup_start_gap_seconds: float = 15.0
    dedup_overlap_ratio: float = 0.5
    vbr_seek_buffer_seconds: float = 30.0
    output_duration_tolerance_seconds: float = 0.5
    provider_order: Tuple[str, ...] = ("inception", "cohere", "gemini_api", "agy", "openrouter")


def get_config() -> ClipperConfig:
    """Returns runtime configuration with validated environment overrides."""
    raw_order = (os.environ.get("CLIPPER_PROVIDER_ORDER") or "").strip()
    if raw_order:
        order = tuple(p.strip().lower() for p in raw_order.split(",") if p.strip())
    else:
        order = ClipperConfig.provider_order
    return ClipperConfig(
        max_prompt_chars=_env_int("CLIPPER_MAX_PROMPT_CHARS", ClipperConfig.max_prompt_chars),
        discovery_deadline_seconds=_env_float(
            "CLIPPER_DISCOVERY_DEADLINE_SEC", ClipperConfig.discovery_deadline_seconds
        ),
        provider_order=order or ClipperConfig.provider_order,
    )


ALLOWED_ENV_KEYS = frozenset({
    "OPENROUTER_API_KEY",
    "COHERE_API_KEY",
    "INCEPTION_API_KEY",
    "DIRECTOR_API_KEY",
    "INCEPTION_BASE_URL",
    "GEMINI_API_KEY",
    "GOOGLE_API_KEY",
    "GH_TOKEN",
    "GITHUB_TOKEN",
    "FFMPEG_PATH",
    "FFPROBE_PATH",
    "CLIPPER_PROVIDER_ORDER",
    "CLIPPER_DISCOVERY_DEADLINE_SEC",
    "CLIPPER_MAX_PROMPT_CHARS",
    "CLIPPER_AGY_MODEL",
})


def get_env_secret(name: str) -> Optional[str]:
    """Reads an environment variable, treating empty or whitespace-only values as unset."""
    val = (os.environ.get(name) or "").strip()
    return val if val else None


def _strip_inline_comment(raw_val: str) -> str:
    in_single = False
    in_double = False
    for idx, ch in enumerate(raw_val):
        if ch == "'" and not in_double:
            in_single = not in_single
        elif ch == '"' and not in_single:
            in_double = not in_double
        elif ch == "#" and not in_single and not in_double and (idx == 0 or raw_val[idx - 1].isspace()):
            return raw_val[:idx].strip()
    return raw_val.strip()


def load_env_files(paths: Tuple[Path, ...] = (Path(".env.local"), Path(".env"))) -> List[str]:
    """Strictly loads allowlisted keys from dotenv files; returns warnings for malformed lines."""
    warnings: List[str] = []
    for p in paths:
        if not p.exists():
            continue
        try:
            lines = p.read_text(encoding="utf-8").splitlines()
        except Exception as exc:
            msg = f"[!] Warning reading {p}: {exc}"
            warnings.append(msg)
            print(msg, flush=True)
            continue

        for line_no, raw_line in enumerate(lines, 1):
            line = raw_line.strip()
            if not line or line.startswith("#"):
                continue
            if line.startswith("export "):
                line = line[7:].strip()
            if "=" not in line:
                msg = f"[!] Ignoring malformed env line {p}:{line_no} ({line[:40]})"
                warnings.append(msg)
                continue
            k, v = line.split("=", 1)
            key = k.strip()
            if not re.fullmatch(r"[A-Za-z_][A-Za-z0-9_]*", key):
                msg = f"[!] Ignoring invalid env key at {p}:{line_no} ({key[:40]})"
                warnings.append(msg)
                continue
            if key not in ALLOWED_ENV_KEYS:
                continue
            cleaned = _strip_inline_comment(v.strip())
            if len(cleaned) >= 2 and cleaned[0] == cleaned[-1] and cleaned[0] in ('"', "'"):
                cleaned = cleaned[1:-1]
            cleaned = cleaned.strip()
            if cleaned and not (os.environ.get(key) or "").strip():
                os.environ[key] = cleaned
    return warnings


load_env_files()

_SAFE_SUBPROCESS_ENV_KEYS = (
    "PATH",
    "SYSTEMROOT",
    "COMSPEC",
    "TEMP",
    "TMP",
    "LOCALAPPDATA",
    "APPDATA",
    "USERPROFILE",
    "HOME",
    "LANG",
    "LC_ALL",
    "PYTHONIOENCODING",
    "SSL_CERT_FILE",
    "REQUESTS_CA_BUNDLE",
)


def build_subprocess_env(purpose: str, token: Optional[str] = None) -> Dict[str, str]:
    """Builds a minimal environment for child processes without leaking unrelated secrets."""
    env: Dict[str, str] = {}
    for k in _SAFE_SUBPROCESS_ENV_KEYS:
        val = os.environ.get(k)
        if val is not None:
            env[k] = val
    if purpose == "gh":
        tok = (token or get_env_secret("GH_TOKEN") or get_env_secret("GITHUB_TOKEN") or "").strip()
        if tok:
            env["GH_TOKEN"] = tok
            env["GITHUB_TOKEN"] = tok
    return env


def _validate_binary(candidate: Optional[str]) -> Optional[str]:
    if not candidate:
        return None
    try:
        res = subprocess.run(
            [candidate, "-version"],
            capture_output=True,
            text=True,
            timeout=5,
            env=build_subprocess_env("ffmpeg"),
        )
        if res.returncode == 0:
            return candidate
    except Exception:
        return None
    return None


def find_ffmpeg(validate: bool = False) -> Optional[str]:
    """Finds a usable ffmpeg binary from FFMPEG_PATH, PATH, imageio_ffmpeg, or legacy fallbacks."""
    candidates: List[str] = []
    override = get_env_secret("FFMPEG_PATH")
    if override:
        candidates.append(override)
    which_ff = shutil.which("ffmpeg")
    if which_ff:
        candidates.append(which_ff)
    try:
        import imageio_ffmpeg  # type: ignore

        img_ff = imageio_ffmpeg.get_ffmpeg_exe()
        if img_ff:
            candidates.append(img_ff)
    except Exception:
        pass
    for legacy in (
        r"C:\Program Files\ShareX\ffmpeg.exe",
        r"C:\Users\Logan\Downloads\ytdlp-gui-windows-64\ffmpeg.exe",
        r"C:\Users\Logan\Documents\twitterspacedownloader\ffmpeg.exe",
    ):
        if os.path.exists(legacy):
            candidates.append(legacy)

    seen = set()
    for cand in candidates:
        if cand in seen:
            continue
        seen.add(cand)
        if not validate:
            if os.path.exists(cand) or shutil.which(cand):
                return cand
        else:
            ok = _validate_binary(cand)
            if ok:
                return ok
    return None


def find_ffprobe(validate: bool = False) -> Optional[str]:
    """Finds a usable ffprobe binary from FFPROBE_PATH, PATH, or sibling of ffmpeg."""
    candidates: List[str] = []
    override = get_env_secret("FFPROBE_PATH")
    if override:
        candidates.append(override)
    which_fp = shutil.which("ffprobe")
    if which_fp:
        candidates.append(which_fp)
    ff_bin = find_ffmpeg(validate=False)
    if ff_bin:
        ff_path = Path(ff_bin)
        sibling = ff_path.with_name("ffprobe.exe" if ff_path.suffix.lower() == ".exe" else "ffprobe")
        if sibling.exists():
            candidates.append(str(sibling))

    seen = set()
    for cand in candidates:
        if cand in seen:
            continue
        seen.add(cand)
        if not validate:
            if os.path.exists(cand) or shutil.which(cand):
                return cand
        else:
            ok = _validate_binary(cand)
            if ok:
                return ok
    return None


WINDOWS_RESERVED_NAMES = {
    "con", "prn", "aux", "nul", "com1", "com2", "com3", "com4", "com5",
    "com6", "com7", "com8", "com9", "lpt1", "lpt2", "lpt3", "lpt4", "lpt5",
    "lpt6", "lpt7", "lpt8", "lpt9",
}

_REPO_SLUG_RE = re.compile(r"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$")
_RELEASE_TAG_RE = re.compile(r"^[A-Za-z0-9_.+-]+$")


def validate_repo_slug(repo: str) -> str:
    """Validates owner/repo format to prevent path or URL injection."""
    clean = (repo or "").strip()
    if not _REPO_SLUG_RE.fullmatch(clean) or ".." in clean:
        raise ValueError(f"Invalid repository slug: {repo!r}")
    return clean


def validate_release_tag(tag: str) -> str:
    """Validates a GitHub release tag to prevent path traversal or URL smuggling."""
    clean = (tag or "").strip()
    if not clean or clean in {".", ".."} or ".." in clean or not _RELEASE_TAG_RE.fullmatch(clean):
        raise ValueError(f"Invalid release tag: {tag!r}")
    return clean


def safe_path_under_root(root: Path, untrusted_name: str) -> Path:
    """Validates an untrusted asset basename and guarantees resolution stays within root."""
    if not isinstance(untrusted_name, str) or not untrusted_name:
        raise ValueError("Empty asset name")
    if "\x00" in untrusted_name or "/" in untrusted_name or "\\" in untrusted_name:
        raise ValueError(f"Invalid path separator or NUL in asset name: {untrusted_name!r}")
    if ":" in untrusted_name or untrusted_name in {".", ".."} or ".." in untrusted_name:
        raise ValueError(f"Unsafe asset name: {untrusted_name!r}")
    root_resolved = root.resolve()
    target = (root_resolved / untrusted_name).resolve()
    if not target.is_relative_to(root_resolved) or target == root_resolved:
        raise ValueError(f"Asset escapes target root: {untrusted_name!r}")
    return target


def sanitize_filename(
    name: str,
    max_len: int = 50,
    fallback: str = "clip",
    preserve_extension: bool = True,
) -> str:
    """Sanitizes strings for Windows/URL filesystem safety (stem + reserved names + control chars)."""
    text = unicodedata.normalize("NFKC", str(name or ""))
    text = "".join(ch for ch in text if unicodedata.category(ch) not in {"Cc", "Cf"})

    ext = ""
    stem = text
    if preserve_extension:
        raw_stem, raw_ext = os.path.splitext(text)
        if raw_stem and re.fullmatch(r"\.[A-Za-z0-9]{1,8}", raw_ext):
            stem = raw_stem
            ext = raw_ext

    clean = stem.replace("&", "and").replace("'", "").replace('"', "")
    clean = re.sub(r'[\\/*?:"<>|!,.;#%`]', "", clean)
    clean = re.sub(r"\s+", "_", clean).strip(" ._")
    if not clean:
        clean = fallback
    if clean.lower() in WINDOWS_RESERVED_NAMES:
        clean = f"{clean}_safe"

    if ext:
        max_stem = max(1, max_len - len(ext))
        return f"{clean[:max_stem]}{ext}"
    return clean[:max_len]


def build_clip_filename(
    episode_id: str,
    start_seconds: float,
    end_seconds: float,
    title: str,
    out_dir: Optional[Path] = None,
) -> str:
    """Builds a collision-safe clip filename preserving the leading timestamp prefix."""
    ts_label = format_seconds_to_timestamp(start_seconds)
    digest_input = f"{episode_id}|{start_seconds:.2f}|{end_seconds:.2f}|{title}".encode("utf-8", "replace")
    short_hash = hashlib.sha256(digest_input).hexdigest()[:6]

    max_title_len = 50
    if out_dir is not None:
        reserved = len(str(out_dir.resolve())) + 1 + len(ts_label) + 1 + 1 + len(short_hash) + 4
        budget = 240 - reserved
        max_title_len = max(8, min(50, budget))

    title_clean = sanitize_filename(title, max_len=max_title_len, fallback="clip", preserve_extension=False)
    return f"{ts_label}_{title_clean}_{short_hash}.mp3"


def format_seconds_to_timestamp(sec: float) -> str:
    """Formats seconds to HHmMMs or MMmSSs."""
    hours = int(sec // 3600)
    minutes = int((sec % 3600) // 60)
    seconds = int(sec % 60)
    if hours > 0:
        return f"{hours:02d}h{minutes:02d}m{seconds:02d}s"
    return f"{minutes:02d}m{seconds:02d}s"


def format_seconds_display(sec: float) -> str:
    """Formats seconds to HH:MM:SS or MM:SS."""
    hours = int(sec // 3600)
    minutes = int((sec % 3600) // 60)
    seconds = int(sec % 60)
    if hours > 0:
        return f"{hours:02d}:{minutes:02d}:{seconds:02d}"
    return f"{minutes:02d}:{seconds:02d}"


def normalize_category(cat: str) -> str:
    c = (cat or "").strip().lower()
    if "humor" in c or "banter" in c:
        return "Humor & Banter"
    if "story" in c or "stories" in c or "wild" in c:
        return "Wild Stories"
    if "rant" in c:
        return "Passionate Rants"
    if "quote" in c or "golden" in c:
        return "Golden Quotes"
    if "highlight" in c:
        return "Highlights"
    return cat.strip() if cat else "Highlights"


def build_highlight_prompt(limit: int, category_filter: Optional[str], transcript_text: str) -> str:
    """Shared prompt builder across all AI highlight discovery providers."""
    filter_instruction = ""
    if category_filter and category_filter.lower() != "all":
        filter_instruction = f"\nFocus specifically on moments fitting the category: '{category_filter}'."
    return (
        "You are an expert audio podcast producer and viral clip curator.\n"
        f"Your task is to analyze this Twitter Space transcript and locate the top {limit} very BEST, FUNNIEST, "
        "and most entertaining moments to extract as standalone highlight clips.\n\n"
        "Target Criteria:\n"
        "1. Humor & Banter: Absurd jokes, hilarious comedic timing, witty roasts, self-deprecating banter, contagious laughs.\n"
        "2. Wild Stories: Bizarre encounters, unbelievable personal stories, crazy anecdotes.\n"
        "3. Passionate Rants: Intense, animated, high-energy arguments or hot takes.\n"
        "4. Golden Quotes: Unforgettable one-liners or mind-bending observations.\n\n"
        "Guidelines:\n"
        "- Each clip must be between 20 seconds and 90 seconds long (self-contained, with complete context).\n"
        "- Crucial: Ensure 'start_seconds' begins 1.5 to 2.0 seconds BEFORE the natural opening words of the quote/setup "
        "and 'end_seconds' ends 1.0 second after the punchline or natural resolution. Never cut mid-sentence.\n"
        "- Categories must be one of: 'Humor & Banter', 'Wild Stories', 'Passionate Rants', 'Golden Quotes'.\n"
        "- Rank by viral/entertainment appeal."
        f"{filter_instruction}\n\n"
        'Return ONLY a valid JSON object with a single "clips" array containing dictionaries with keys:\n'
        '"title", "category", "start_seconds", "end_seconds", "speakers", "viral_score", "reason", "transcript_snippet".\n\n'
        f"Transcript:\n{transcript_text}"
    )


def extract_json_payload(raw_text: str) -> Any:
    """Extracts the first JSON object or array from raw text, tolerating BOM, code fences, and prose."""
    if not isinstance(raw_text, str):
        raise ValueError("Provider response is not text")
    cleaned = raw_text.lstrip("\ufeff").strip()
    if not cleaned:
        raise ValueError("Empty provider response")

    fenced = re.findall(r"```(?:json)?\s*([\s\S]*?)\s*```", cleaned, flags=re.IGNORECASE)
    candidates = [block.strip() for block in fenced if block.strip()] + [cleaned]

    decoder = json.JSONDecoder()
    for cand in candidates:
        try:
            return json.loads(cand)
        except json.JSONDecodeError:
            pass
        for idx, ch in enumerate(cand):
            if ch in "{[":
                try:
                    obj, _ = decoder.raw_decode(cand[idx:])
                    return obj
                except json.JSONDecodeError:
                    continue
    raise ValueError("No valid JSON object or array found in provider response")


def _normalize_speakers(raw_speakers: Any) -> List[str]:
    if isinstance(raw_speakers, list):
        out: List[str] = []
        for item in raw_speakers:
            if isinstance(item, dict):
                val = str(item.get("name") or item.get("speaker") or "").strip()
            else:
                val = str(item or "").strip()
            if val and val not in out:
                out.append(val)
        return out
    if isinstance(raw_speakers, str):
        return [s.strip() for s in raw_speakers.split(",") if s.strip()]
    return []


def parse_and_clean_clips(
    raw_clips: Any,
    min_clip_sec: float = 20.0,
    max_clip_sec: float = 90.0,
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    provider_name: str = "",
) -> Tuple[List[Dict[str, Any]], List[str]]:
    """Validates and normalizes raw JSON clip candidates independently, isolating bad siblings."""
    if isinstance(raw_clips, dict) and "clips" in raw_clips:
        raw_clips = raw_clips.get("clips")
    if not isinstance(raw_clips, list):
        return [], ["clips payload is not a list"]

    effective_min = 5.0 if relaxed_short else min_clip_sec
    clean_clips: List[Dict[str, Any]] = []
    reasons: List[str] = []

    for idx, cl in enumerate(raw_clips):
        if not isinstance(cl, dict):
            reasons.append(f"item[{idx}]: not an object")
            continue
        if "start_seconds" not in cl or "end_seconds" not in cl:
            reasons.append(f"item[{idx}]: missing start_seconds/end_seconds")
            continue
        try:
            start_s = float(cl["start_seconds"])
            end_s = float(cl["end_seconds"])
        except (ValueError, TypeError):
            reasons.append(f"item[{idx}]: non-numeric timestamp")
            continue

        if not (math.isfinite(start_s) and math.isfinite(end_s)):
            reasons.append(f"item[{idx}]: non-finite timestamp")
            continue
        if start_s < 0 or end_s <= start_s:
            reasons.append(f"item[{idx}]: invalid range ({start_s}..{end_s})")
            continue

        if media_duration_sec is not None and math.isfinite(media_duration_sec) and media_duration_sec > 0:
            if start_s >= media_duration_sec:
                reasons.append(f"item[{idx}]: start beyond media duration")
                continue
            end_s = min(end_s, media_duration_sec)

        dur = end_s - start_s
        if dur < effective_min or dur > max_clip_sec:
            reasons.append(f"item[{idx}]: duration {dur:.1f}s outside [{effective_min:.0f}s, {max_clip_sec:.0f}s]")
            continue

        try:
            raw_score = float(cl.get("viral_score", 8))
            viral_score = int(round(raw_score)) if math.isfinite(raw_score) else 8
        except (ValueError, TypeError):
            viral_score = 8
        viral_score = max(1, min(10, viral_score))

        item: Dict[str, Any] = {
            "title": str(cl.get("title") or "Highlight Clip").strip() or "Highlight Clip",
            "category": normalize_category(str(cl.get("category") or "Humor & Banter")),
            "start_seconds": round(start_s, 3),
            "end_seconds": round(end_s, 3),
            "speakers": _normalize_speakers(cl.get("speakers")),
            "viral_score": viral_score,
            "reason": str(cl.get("reason") or "Entertaining dialogue").strip(),
            "transcript_snippet": str(cl.get("transcript_snippet") or "").strip(),
        }
        if provider_name:
            item["provider"] = provider_name
        clean_clips.append(item)

    return clean_clips, reasons


class ProviderHealth:
    """Tracks per-run provider health, circuit breakers, and discovery deadline."""

    def __init__(self, deadline_sec: float = 600.0):
        self.deadline_monotonic = time.monotonic() + max(1.0, deadline_sec)
        self._tripped: Dict[str, str] = {}
        self._consecutive_failures: Dict[str, int] = {}
        self.attempts: List[Dict[str, Any]] = []

    def remaining_seconds(self) -> float:
        return max(0.0, self.deadline_monotonic - time.monotonic())

    def is_expired(self) -> bool:
        return time.monotonic() >= self.deadline_monotonic

    def is_available(self, provider: str) -> bool:
        return (provider not in self._tripped) and (not self.is_expired())

    def record_success(self, provider: str) -> None:
        self._consecutive_failures[provider] = 0
        self.attempts.append({"provider": provider, "status": "ok"})

    def record_failure(self, provider: str, category: str, detail: str = "") -> None:
        self.attempts.append({"provider": provider, "status": category, "detail": detail[:120]})
        if category == "permanent":
            self._tripped[provider] = detail[:120] or "permanent error"
            return
        count = self._consecutive_failures.get(provider, 0) + 1
        self._consecutive_failures[provider] = count
        if count >= 2:
            self._tripped[provider] = f"tripped after {count} {category} failures"


def _parse_retry_after(header_val: Optional[str]) -> Optional[float]:
    if not header_val:
        return None
    raw = header_val.strip()
    try:
        secs = float(raw)
        return max(0.0, min(30.0, secs)) if math.isfinite(secs) else None
    except ValueError:
        pass
    try:
        dt = parsedate_to_datetime(raw)
        if dt.tzinfo is None:
            dt = dt.replace(tzinfo=timezone.utc)
        delta = (dt - datetime.now(timezone.utc)).total_seconds()
        return max(0.0, min(30.0, delta))
    except Exception:
        return None


def _http_post_json(
    url: str,
    headers: Dict[str, str],
    payload: Dict[str, Any],
    connect_timeout: float = 10.0,
    read_timeout: float = 90.0,
    max_retries: int = 2,
    health: Optional[ProviderHealth] = None,
) -> Tuple[Optional[Dict[str, Any]], str]:
    """POST JSON with bounded retries, Retry-After support, and error classification."""
    retryable_codes = {408, 409, 429, 500, 502, 503, 504}
    last_status = "retryable"

    for attempt in range(max_retries + 1):
        if health and health.is_expired():
            return None, "retryable"
        eff_read = min(read_timeout, max(1.0, health.remaining_seconds())) if health else read_timeout
        try:
            resp = requests.post(
                url,
                headers=headers,
                json=payload,
                timeout=(connect_timeout, eff_read),
            )
        except requests.RequestException as exc:
            last_status = "retryable"
            print(f"[!] HTTP request error (attempt {attempt + 1}/{max_retries + 1}): {type(exc).__name__}", flush=True)
            if attempt < max_retries:
                delay = min(15.0, (2 ** attempt) + random.uniform(0.1, 0.6))
                time.sleep(delay)
                continue
            return None, last_status

        code = getattr(resp, "status_code", 0)
        if code == 200:
            try:
                return resp.json(), "ok"
            except Exception:
                return None, "malformed"

        preview = (getattr(resp, "text", "") or "")[:150]
        if code in (401, 403, 400, 404, 422):
            print(f"[!] Provider permanent error ({code}): {preview}", flush=True)
            return None, "permanent"

        if code == 429:
            last_status = "quota"
        elif code in retryable_codes:
            last_status = "retryable"
        else:
            last_status = "permanent"
            print(f"[!] Provider HTTP ({code}): {preview}", flush=True)
            return None, last_status

        print(f"[!] Provider transient HTTP ({code}, attempt {attempt + 1}/{max_retries + 1}): {preview}", flush=True)
        if attempt < max_retries:
            ra = _parse_retry_after((getattr(resp, "headers", None) or {}).get("Retry-After"))
            delay = ra if ra is not None else min(20.0, (2 ** attempt) * 1.5 + random.uniform(0.1, 0.8))
            if health:
                delay = min(delay, max(0.0, health.remaining_seconds() - 1.0))
            if delay > 0:
                time.sleep(delay)

    return None, last_status


def call_openrouter_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    health: Optional[ProviderHealth] = None,
) -> List[Dict[str, Any]]:
    """Calls OpenRouter free-tier models with shared retry policy and tolerant parsing."""
    api_key = get_env_secret("OPENROUTER_API_KEY")
    if not api_key:
        return []

    cfg = get_config()
    prompt = build_highlight_prompt(limit, category_filter, transcript_text)
    models_to_try = [
        "nvidia/nemotron-3-ultra-550b-a55b:free",
        "google/gemma-4-31b-it:free",
        "openrouter/free",
    ]
    headers = {
        "Authorization": f"Bearer {api_key}",
        "Content-Type": "application/json",
    }

    for model_name in models_to_try:
        if health and health.is_expired():
            break
        print(f"[*] Analyzing highlights with OpenRouter ({model_name})...", flush=True)
        payload = {
            "model": model_name,
            "messages": [{"role": "user", "content": prompt}],
            "max_tokens": 2000,
            "temperature": 0.3,
        }
        data, status = _http_post_json(
            "https://openrouter.ai/api/v1/chat/completions",
            headers=headers,
            payload=payload,
            connect_timeout=cfg.http_connect_timeout,
            read_timeout=cfg.http_read_timeout,
            health=health,
        )
        if status != "ok" or not isinstance(data, dict):
            if health:
                health.record_failure("openrouter", status, model_name)
            if status == "permanent":
                break
            continue

        choices = data.get("choices")
        if not isinstance(choices, list) or not choices:
            if health:
                health.record_failure("openrouter", "malformed", "missing choices")
            continue
        content = ((choices[0] or {}).get("message") or {}).get("content") or ""
        try:
            parsed = extract_json_payload(content)
            clean_clips, reasons = parse_and_clean_clips(
                parsed,
                min_clip_sec=cfg.min_clip_seconds,
                max_clip_sec=cfg.max_clip_seconds,
                media_duration_sec=media_duration_sec,
                relaxed_short=relaxed_short,
                provider_name=f"openrouter:{model_name}",
            )
            if reasons:
                print(f"[!] OpenRouter skipped {len(reasons)} invalid candidate(s): {reasons[0]}", flush=True)
            if clean_clips:
                if health:
                    health.record_success("openrouter")
                print(f"[✓] OpenRouter ({model_name}) extracted {len(clean_clips)} moments!", flush=True)
                return clean_clips
            if health:
                health.record_failure("openrouter", "malformed", "zero valid clips")
        except Exception as exc:
            print(f"[!] OpenRouter parse error with {model_name}: {exc}", flush=True)
            if health:
                health.record_failure("openrouter", "malformed", str(exc))

    return []


def normalize_transcript_payload(
    data: Any,
    default_title: str = "Episode",
    media_duration_sec: Optional[float] = None,
) -> Tuple[str, List[Dict[str, Any]], Dict[str, Any]]:
    """Normalizes heterogeneous transcript schemas, scales ms->s safely, sorts, and drops invalid spans."""
    ep_title = default_title
    raw_segments: List[Any] = []
    if isinstance(data, list):
        raw_segments = data
    elif isinstance(data, dict):
        ep_title = str(data.get("title") or default_title).strip() or default_title
        for key in ("segments", "utterances", "chunks"):
            cand = data.get(key)
            if isinstance(cand, list) and cand:
                raw_segments = cand
                break
        if not raw_segments:
            nested_t = data.get("transcript")
            nested_d = data.get("data")
            if isinstance(nested_t, dict) and isinstance(nested_t.get("segments"), list):
                raw_segments = nested_t["segments"]
            elif isinstance(nested_d, dict) and isinstance(nested_d.get("segments"), list):
                raw_segments = nested_d["segments"]

    parsed: List[Dict[str, Any]] = []
    stats = {
        "raw_count": len(raw_segments),
        "dropped_invalid": 0,
        "dropped_inverted": 0,
        "unit_scaled": "none",
        "was_unsorted": False,
    }

    for s in raw_segments:
        if not isinstance(s, dict):
            stats["dropped_invalid"] += 1
            continue
        txt = str(s.get("text") if s.get("text") is not None else (s.get("transcript") or "")).strip()
        if not txt and isinstance(s.get("words"), list):
            parts = []
            for w in s["words"]:
                if isinstance(w, dict):
                    parts.append(str(w.get("word") or w.get("text") or ""))
                elif isinstance(w, str):
                    parts.append(w)
            txt = " ".join(p for p in parts if p).strip()
        if not txt:
            stats["dropped_invalid"] += 1
            continue

        raw_st = s.get("start")
        if raw_st is None:
            raw_st = s.get("start_time") if s.get("start_time") is not None else s.get("start_sec")
        raw_en = s.get("end")
        if raw_en is None:
            raw_en = s.get("end_time") if s.get("end_time") is not None else s.get("end_sec")

        try:
            st = float(raw_st if raw_st is not None else 0.0)
            en = float(raw_en if raw_en is not None else (st + 3.0))
        except (ValueError, TypeError):
            stats["dropped_invalid"] += 1
            continue

        if not (math.isfinite(st) and math.isfinite(en)) or st < 0 or en < 0:
            stats["dropped_invalid"] += 1
            continue
        if en < st:
            stats["dropped_inverted"] += 1
            continue

        spk = str(s.get("speaker") or s.get("speaker_label") or s.get("speaker_id") or "Speaker").strip() or "Speaker"
        parsed.append({"start": st, "end": en, "speaker": spk, "text": txt})

    if parsed:
        raw_max_end = max(seg["end"] for seg in parsed)
        durations = [seg["end"] - seg["start"] for seg in parsed if seg["end"] > seg["start"]]
        integer_ratio = sum(
            1 for seg in parsed if float(seg["start"]).is_integer() and float(seg["end"]).is_integer()
        ) / len(parsed)
        scale_ms = False
        if media_duration_sec is not None and math.isfinite(media_duration_sec) and media_duration_sec > 0:
            if raw_max_end > media_duration_sec * 10.0 and (raw_max_end / 1000.0) <= media_duration_sec * 1.5:
                scale_ms = True
        elif (
            len(durations) >= 2
            and integer_ratio >= 0.9
            and statistics.median(durations) > 500.0
            and raw_max_end > 10_000.0
        ):
            scale_ms = True

        if scale_ms:
            for seg in parsed:
                seg["start"] = seg["start"] / 1000.0
                seg["end"] = seg["end"] / 1000.0
            stats["unit_scaled"] = "ms_to_s"

        if any(parsed[i]["start"] < parsed[i - 1]["start"] for i in range(1, len(parsed))):
            stats["was_unsorted"] = True
            parsed.sort(key=lambda seg: (seg["start"], seg["end"]))

    return ep_title, parsed, stats


def build_transcript_windows(
    segments: List[Dict[str, Any]],
    max_turns: int = 1500,
    overlap_turns: int = 100,
    max_chars: int = 24000,
) -> List[Dict[str, Any]]:
    """Splits normalized segments into turn- and character-budgeted windows shared across all providers."""
    if not segments:
        return []

    formatted_lines: List[str] = []
    truncated_lines = 0
    per_line_cap = max(120, max_chars - 64)
    for seg in segments:
        line = f"[{seg['start']:.1f}s - {seg['end']:.1f}s] {seg['speaker']}: {seg['text']}"
        if len(line) > per_line_cap:
            line = line[:per_line_cap - 3] + "..."
            truncated_lines += 1
        formatted_lines.append(line)

    windows: List[Dict[str, Any]] = []
    n = len(formatted_lines)
    idx = 0
    while idx < n:
        end_idx = idx
        char_count = 0
        lines_buf: List[str] = []
        while end_idx < n and (end_idx - idx) < max_turns:
            line = formatted_lines[end_idx]
            added = len(line) + (1 if lines_buf else 0)
            if lines_buf and (char_count + added) > max_chars:
                break
            lines_buf.append(line)
            char_count += added
            end_idx += 1

        windows.append({
            "start_idx": idx,
            "end_idx": end_idx,
            "text": "\n".join(lines_buf),
            "truncated_lines": truncated_lines,
        })
        if end_idx >= n:
            break
        step = max(1, (end_idx - idx) - max(0, min(overlap_turns, (end_idx - idx) // 3)))
        idx += step

    return windows


def deduplicate_candidates(
    candidates: List[Dict[str, Any]],
    limit: int,
    start_gap_sec: float = 15.0,
    overlap_ratio: float = 0.5,
) -> List[Dict[str, Any]]:
    """Selects highest-scoring non-overlapping clip candidates."""
    ordered = sorted(candidates, key=lambda x: float(x.get("viral_score", 5)), reverse=True)
    selected: List[Dict[str, Any]] = []
    for cand in ordered:
        c_start = float(cand.get("start_seconds", 0.0))
        c_end = float(cand.get("end_seconds", 0.0))
        c_ep = str(cand.get("episode") or "")
        c_dur = max(0.01, c_end - c_start)

        duplicate = False
        for prev in selected:
            if c_ep and prev.get("episode") and str(prev.get("episode")) != c_ep:
                continue
            p_start = float(prev.get("start_seconds", 0.0))
            p_end = float(prev.get("end_seconds", 0.0))
            p_dur = max(0.01, p_end - p_start)
            inter = max(0.0, min(c_end, p_end) - max(c_start, p_start))
            if (inter / min(c_dur, p_dur)) >= overlap_ratio or abs(c_start - p_start) < start_gap_sec:
                duplicate = True
                break
        if not duplicate:
            selected.append(cand)
        if len(selected) >= limit:
            break
    return selected


_LAUGHTER_RE = re.compile(
    r"\b(?:haha+|lol|lmao|rofl|giggle|laugh(?:ing)?|crying|chuckle|wheeze)\b",
    re.IGNORECASE,
)
_WILD_RE = re.compile(
    r"\b(?:wild|crazy|insane|unbelievable|holy|shit|fuck(?:ing)?|ridiculous|hilarious|bullshit|no\s+way)\b",
    re.IGNORECASE,
)


def extract_heuristic_highlights(
    segments: List[Dict[str, Any]],
    limit: int = 5,
    max_duration_sec: Optional[float] = None,
) -> List[Dict[str, Any]]:
    """Word-boundary, density- and gap-aware heuristic fallback grounded in actual segment spans."""
    if not segments or limit <= 0:
        return []

    clean_segs = [
        s for s in segments
        if isinstance(s, dict)
        and math.isfinite(float(s.get("start", 0.0)))
        and math.isfinite(float(s.get("end", 0.0)))
        and float(s.get("end", 0.0)) >= float(s.get("start", 0.0)) >= 0.0
        and str(s.get("text") or "").strip()
    ]
    if not clean_segs:
        return []

    scored_windows: List[Dict[str, Any]] = []
    for i in range(len(clean_segs)):
        w_start = float(clean_segs[i]["start"])
        curr_text: List[str] = []
        speakers: List[str] = []
        raw_hits = 0.0
        word_count = 0
        prev_end = w_start
        max_gap = 0.0

        for j in range(i, min(len(clean_segs), i + 20)):
            seg = clean_segs[j]
            s_st = float(seg["start"])
            w_end = float(seg["end"])
            if max_duration_sec and max_duration_sec > 0:
                w_end = min(w_end, max_duration_sec)
            if j > i:
                max_gap = max(max_gap, max(0.0, s_st - prev_end))
            prev_end = w_end

            dur = w_end - w_start
            txt = str(seg["text"]).strip()
            spk = str(seg.get("speaker") or "Speaker").strip() or "Speaker"
            if spk not in speakers:
                speakers.append(spk)
            curr_text.append(f"{spk}: {txt}")
            words = txt.split()
            word_count += len(words)

            raw_hits += len(_LAUGHTER_RE.findall(txt)) * 5.0
            raw_hits += len(_WILD_RE.findall(txt)) * 3.5
            raw_hits += min(4, txt.count("!")) * 1.5
            raw_hits += min(4, txt.count("?")) * 0.75

            if dur > 75.0:
                break
            if 25.0 <= dur <= 75.0 and word_count >= 12:
                density = min(3.0, word_count / max(1.0, dur))
                speaker_bonus = 3.5 if len(speakers) > 1 else 0.0
                gap_penalty = max(0.0, (max_gap - 8.0) * 0.6)
                norm_score = (raw_hits / max(1.0, math.sqrt(word_count / 12.0))) + density + speaker_bonus - gap_penalty
                scored_windows.append({
                    "start_seconds": round(w_start, 2),
                    "end_seconds": round(w_end, 2),
                    "score": norm_score,
                    "speakers": list(speakers),
                    "text": " ".join(curr_text),
                })

    if not scored_windows:
        first_start = float(clean_segs[0]["start"])
        last_end = float(clean_segs[-1]["end"])
        if max_duration_sec and max_duration_sec > 0:
            last_end = min(last_end, max_duration_sec)
        span = last_end - first_start
        if span < 3.0:
            return []
        if span < 20.0:
            combined_txt = " ".join(f"{s.get('speaker', 'Speaker')}: {s['text']}" for s in clean_segs)
            spks = list(dict.fromkeys(str(s.get("speaker") or "Speaker") for s in clean_segs))
            scored_windows.append({
                "start_seconds": round(first_start, 2),
                "end_seconds": round(last_end, 2),
                "score": 5.0,
                "speakers": spks,
                "text": combined_txt,
            })
        else:
            chunk_len = min(60.0, max(20.0, span / max(1, limit)))
            count = min(limit, max(1, int(span // chunk_len)))
            for k in range(count):
                s = first_start + k * chunk_len
                e = min(last_end, s + chunk_len)
                if e - s < 5.0:
                    continue
                sub = [seg for seg in clean_segs if float(seg["end"]) >= s and float(seg["start"]) <= e]
                if not sub:
                    continue
                spks = list(dict.fromkeys(str(seg.get("speaker") or "Speaker") for seg in sub))
                snippet_txt = " ".join(f"{seg.get('speaker', 'Speaker')}: {seg['text']}" for seg in sub)
                scored_windows.append({
                    "start_seconds": round(s, 2),
                    "end_seconds": round(e, 2),
                    "score": 5.0,
                    "speakers": spks,
                    "text": snippet_txt,
                })

    candidates: List[Dict[str, Any]] = []
    for idx, w in enumerate(scored_windows, 1):
        words = [wd for wd in w["text"].split() if not wd.endswith(":")]
        first_few_words = " ".join(words[:6]).replace('"', "") if words else f"Moment {idx}"
        candidates.append({
            "title": first_few_words[:40] or f"Moment {idx}",
            "category": "Humor & Banter" if _LAUGHTER_RE.search(w["text"]) else "Wild Stories",
            "start_seconds": w["start_seconds"],
            "end_seconds": w["end_seconds"],
            "speakers": w["speakers"],
            "viral_score": min(10, max(6, int(round(6 + (w["score"] / 4.0))))),
            "reason": "High-energy dialogue and rapid exchange",
            "transcript_snippet": (w["text"][:180] + "...") if len(w["text"]) > 180 else w["text"],
            "provider": "heuristic",
        })
    return deduplicate_candidates(candidates, limit=limit, start_gap_sec=15.0, overlap_ratio=0.5)


def find_agy_cli() -> Optional[str]:
    """Locates the Antigravity CLI (agy) binary on PATH or in local AppData."""
    agy_on_path = shutil.which("agy")
    if agy_on_path:
        return agy_on_path
    local_app_data = os.environ.get("LOCALAPPDATA")
    if local_app_data:
        p = Path(local_app_data) / "agy" / "bin" / "agy.exe"
        if p.exists():
            return str(p)
    return None


def _kill_process_tree(proc: subprocess.Popen) -> None:
    """Terminates a subprocess and any child processes cleanly across Windows and POSIX."""
    try:
        if os.name == "nt":
            subprocess.run(
                ["taskkill", "/T", "/F", "/PID", str(proc.pid)],
                capture_output=True,
                timeout=10,
            )
        else:
            os.killpg(os.getpgid(proc.pid), signal.SIGKILL)
    except Exception:
        try:
            proc.kill()
        except Exception:
            pass


def call_cohere_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    health: Optional[ProviderHealth] = None,
) -> List[Dict[str, Any]]:
    """Analyzes transcript with Cohere v2 Chat API using shared retry policy and tolerant parsing."""
    cohere_key = get_env_secret("COHERE_API_KEY")
    if not cohere_key:
        return []

    cfg = get_config()
    prompt = build_highlight_prompt(limit, category_filter, transcript_text)
    headers = {
        "Authorization": f"Bearer {cohere_key}",
        "Content-Type": "application/json",
    }

    for cohere_model in ("command-a-03-2025", "command-r-plus-08-2024", "command-r-08-2024"):
        if health and health.is_expired():
            break
        print(f"[*] Analyzing highlights with Cohere ({cohere_model})...", flush=True)
        payload = {
            "model": cohere_model,
            "messages": [{"role": "user", "content": prompt}],
            "temperature": 0.3,
        }
        data, status = _http_post_json(
            "https://api.cohere.com/v2/chat",
            headers=headers,
            payload=payload,
            connect_timeout=cfg.http_connect_timeout,
            read_timeout=cfg.http_read_timeout,
            health=health,
        )
        if status != "ok" or not isinstance(data, dict):
            if health:
                health.record_failure("cohere", status, cohere_model)
            if status == "permanent":
                break
            continue

        content_items = (data.get("message") or {}).get("content", [])
        if isinstance(content_items, list):
            content = "".join(c.get("text", "") for c in content_items if isinstance(c, dict)).strip()
        else:
            content = str(content_items or "").strip()

        try:
            parsed = extract_json_payload(content)
            clean_clips, reasons = parse_and_clean_clips(
                parsed,
                min_clip_sec=cfg.min_clip_seconds,
                max_clip_sec=cfg.max_clip_seconds,
                media_duration_sec=media_duration_sec,
                relaxed_short=relaxed_short,
                provider_name=f"cohere:{cohere_model}",
            )
            if reasons:
                print(f"[!] Cohere skipped {len(reasons)} invalid candidate(s): {reasons[0]}", flush=True)
            if clean_clips:
                if health:
                    health.record_success("cohere")
                print(f"[✓] Cohere ({cohere_model}) extracted {len(clean_clips)} moments!", flush=True)
                return clean_clips
            if health:
                health.record_failure("cohere", "malformed", "zero valid clips")
        except Exception as exc:
            print(f"[!] Cohere parse error with {cohere_model}: {exc}", flush=True)
            if health:
                health.record_failure("cohere", "malformed", str(exc))

    return []


def call_gemini_api_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    health: Optional[ProviderHealth] = None,
) -> List[Dict[str, Any]]:
    """Calls Google Gemini REST generateContent directly using GEMINI_API_KEY / GOOGLE_API_KEY."""
    api_key = get_env_secret("GEMINI_API_KEY") or get_env_secret("GOOGLE_API_KEY")
    if not api_key:
        return []

    cfg = get_config()
    prompt = build_highlight_prompt(limit, category_filter, transcript_text)
    headers = {
        "Content-Type": "application/json",
        "x-goog-api-key": api_key,
    }
    payload = {
        "contents": [{"role": "user", "parts": [{"text": prompt}]}],
        "generationConfig": {
            "temperature": 0.3,
            "responseMimeType": "application/json",
        },
    }

    for model_name in ("gemini-2.5-flash", "gemini-2.5-flash-lite"):
        if health and health.is_expired():
            break
        print(f"[*] Analyzing highlights with Gemini API ({model_name})...", flush=True)
        url = f"https://generativelanguage.googleapis.com/v1beta/models/{model_name}:generateContent"
        data, status = _http_post_json(
            url,
            headers=headers,
            payload=payload,
            connect_timeout=cfg.http_connect_timeout,
            read_timeout=cfg.http_read_timeout,
            health=health,
        )
        if status != "ok" or not isinstance(data, dict):
            if health:
                health.record_failure("gemini_api", status, model_name)
            if status == "permanent":
                break
            continue

        candidates = data.get("candidates")
        if not isinstance(candidates, list) or not candidates:
            if health:
                health.record_failure("gemini_api", "malformed", "missing candidates")
            continue
        parts = ((candidates[0] or {}).get("content") or {}).get("parts") or []
        content = "".join(str(p.get("text") or "") for p in parts if isinstance(p, dict)).strip()
        try:
            parsed = extract_json_payload(content)
            clean_clips, reasons = parse_and_clean_clips(
                parsed,
                min_clip_sec=cfg.min_clip_seconds,
                max_clip_sec=cfg.max_clip_seconds,
                media_duration_sec=media_duration_sec,
                relaxed_short=relaxed_short,
                provider_name=f"gemini_api:{model_name}",
            )
            if reasons:
                print(f"[!] Gemini API skipped {len(reasons)} invalid candidate(s): {reasons[0]}", flush=True)
            if clean_clips:
                if health:
                    health.record_success("gemini_api")
                print(f"[✓] Gemini API ({model_name}) extracted {len(clean_clips)} moments!", flush=True)
                return clean_clips
            if health:
                health.record_failure("gemini_api", "malformed", "zero valid clips")
        except Exception as exc:
            print(f"[!] Gemini API parse error with {model_name}: {exc}", flush=True)
            if health:
                health.record_failure("gemini_api", "malformed", str(exc))

    return []


def call_agy_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    health: Optional[ProviderHealth] = None,
) -> List[Dict[str, Any]]:
    """Analyzes transcript via Antigravity CLI stream-json stdin (off argv) with process-tree cleanup."""
    agy_bin = find_agy_cli()
    if not agy_bin:
        return []

    cfg = get_config()
    bounded_text = transcript_text[: cfg.max_prompt_chars]
    prompt = build_highlight_prompt(limit, category_filter, bounded_text)
    ndjson_in = json.dumps({"event": "user", "message": {"content": prompt}}, ensure_ascii=False) + "\n"

    timeout_sec = int(min(cfg.agy_timeout, max(10.0, health.remaining_seconds()))) if health else int(cfg.agy_timeout)
    cmd = [
        agy_bin,
        "--input-format", "stream-json",
        "--output-format", "stream-json",
        "--disable-slash-commands",
        "--print-timeout", f"{max(10, timeout_sec - 5)}s",
    ]
    agy_model = get_env_secret("CLIPPER_AGY_MODEL")
    if agy_model:
        cmd.extend(["--model", agy_model])

    popen_kwargs: Dict[str, Any] = {
        "stdin": subprocess.PIPE,
        "stdout": subprocess.PIPE,
        "stderr": subprocess.PIPE,
        "text": True,
        "encoding": "utf-8",
        "errors": "replace",
        "env": build_subprocess_env("agy"),
    }
    if os.name == "nt":
        popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
    else:
        popen_kwargs["start_new_session"] = True

    proc: Optional[subprocess.Popen] = None
    try:
        print("[*] Analyzing highlights with Antigravity CLI (stdin stream-json)...", flush=True)
        proc = subprocess.Popen(cmd, **popen_kwargs)
        stdout_raw, stderr_raw = proc.communicate(input=ndjson_in, timeout=timeout_sec)
        stdout_capped = (stdout_raw or "")[:524288]
        stderr_capped = (stderr_raw or "")[:65536]

        if proc.returncode != 0:
            print(f"[!] Antigravity CLI exit code {proc.returncode}: {stderr_capped[:200]}", flush=True)
            if health:
                health.record_failure("agy", "retryable", f"exit {proc.returncode}")
            return []

        result_obj = None
        for line in stdout_capped.splitlines():
            line_s = line.strip()
            if not line_s:
                continue
            try:
                ev = json.loads(line_s)
            except json.JSONDecodeError:
                continue
            if isinstance(ev, dict) and ev.get("event") == "result":
                result_obj = ev.get("result")

        if not isinstance(result_obj, dict) or result_obj.get("status") != "SUCCESS":
            err_msg = (result_obj or {}).get("error", "missing result event") if isinstance(result_obj, dict) else "no result"
            print(f"[!] Antigravity CLI error result: {str(err_msg)[:200]}", flush=True)
            if health:
                health.record_failure("agy", "retryable", str(err_msg))
            return []

        raw_payload = result_obj.get("structured_output")
        if raw_payload is None:
            raw_payload = extract_json_payload(str(result_obj.get("response") or ""))

        clean_clips, reasons = parse_and_clean_clips(
            raw_payload,
            min_clip_sec=cfg.min_clip_seconds,
            max_clip_sec=cfg.max_clip_seconds,
            media_duration_sec=media_duration_sec,
            relaxed_short=relaxed_short,
            provider_name="agy",
        )
        if reasons:
            print(f"[!] Antigravity CLI skipped {len(reasons)} invalid candidate(s): {reasons[0]}", flush=True)
        if clean_clips:
            if health:
                health.record_success("agy")
            print(f"[✓] Antigravity CLI extracted {len(clean_clips)} moments!", flush=True)
            return clean_clips
        if health:
            health.record_failure("agy", "malformed", "zero valid clips")
    except subprocess.TimeoutExpired:
        print(f"[!] Antigravity CLI timed out after {timeout_sec}s; terminating process tree...", flush=True)
        if proc is not None:
            _kill_process_tree(proc)
        if health:
            health.record_failure("agy", "retryable", "timeout")
    except Exception as exc:
        print(f"[!] Antigravity CLI error: {exc}", flush=True)
        if proc is not None:
            _kill_process_tree(proc)
        if health:
            health.record_failure("agy", "retryable", str(exc))

    return []


def call_inception_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    health: Optional[ProviderHealth] = None,
) -> List[Dict[str, Any]]:
    """Analyzes transcript with Inception Labs (mercury-3) via OpenAI-compatible endpoint."""
    inc_key = get_env_secret("INCEPTION_API_KEY") or get_env_secret("DIRECTOR_API_KEY")
    if not inc_key:
        return []

    cfg = get_config()
    inc_base = (get_env_secret("INCEPTION_BASE_URL") or "https://api.inceptionlabs.ai/v1").rstrip("/")
    prompt = build_highlight_prompt(limit, category_filter, transcript_text)

    print("[*] Analyzing highlights with Inception Labs (mercury-3)...", flush=True)
    data, status = _http_post_json(
        f"{inc_base}/chat/completions",
        headers={
            "Authorization": f"Bearer {inc_key}",
            "Content-Type": "application/json",
        },
        payload={
            "model": "mercury-3",
            "messages": [{"role": "user", "content": prompt}],
            "temperature": 0.3,
            "max_tokens": 4096,
        },
        connect_timeout=cfg.http_connect_timeout,
        read_timeout=cfg.http_read_timeout,
        health=health,
    )
    if status != "ok" or not isinstance(data, dict):
        if health:
            health.record_failure("inception", status, "mercury-3")
        return []

    choices = data.get("choices")
    if not isinstance(choices, list) or not choices:
        if health:
            health.record_failure("inception", "malformed", "missing choices")
        return []
    content = str(((choices[0] or {}).get("message") or {}).get("content") or "").strip()
    try:
        parsed = extract_json_payload(content)
        clean_clips, reasons = parse_and_clean_clips(
            parsed,
            min_clip_sec=cfg.min_clip_seconds,
            max_clip_sec=cfg.max_clip_seconds,
            media_duration_sec=media_duration_sec,
            relaxed_short=relaxed_short,
            provider_name="inception:mercury-3",
        )
        if reasons:
            print(f"[!] Inception skipped {len(reasons)} invalid candidate(s): {reasons[0]}", flush=True)
        if clean_clips:
            if health:
                health.record_success("inception")
            print(f"[✓] Inception Labs (mercury-3) extracted {len(clean_clips)} moments!", flush=True)
            return clean_clips
        if health:
            health.record_failure("inception", "malformed", "zero valid clips")
    except Exception as exc:
        print(f"[!] Inception parse error with mercury-3: {exc}", flush=True)
        if health:
            health.record_failure("inception", "malformed", str(exc))

    return []


def call_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
    provider: str = "auto",
    media_duration_sec: Optional[float] = None,
    relaxed_short: bool = False,
    health: Optional[ProviderHealth] = None,
) -> List[Dict[str, Any]]:
    """Health-aware multi-tier AI highlight discovery dispatcher."""
    cfg = get_config()
    p_norm = (provider or "auto").strip().lower()

    dispatch_map = {
        "inception": call_inception_highlight_discovery,
        "mercury": call_inception_highlight_discovery,
        "cohere": call_cohere_highlight_discovery,
        "gemini_api": call_gemini_api_highlight_discovery,
        "gemini-api": call_gemini_api_highlight_discovery,
        "agy": call_agy_highlight_discovery,
        "openrouter": call_openrouter_highlight_discovery,
    }

    if p_norm == "heuristic":
        return []
    if p_norm == "gemini":
        for sub_name in ("gemini_api", "agy"):
            if health and not health.is_available(sub_name):
                continue
            clips = dispatch_map[sub_name](
                transcript_text,
                limit=limit,
                category_filter=category_filter,
                media_duration_sec=media_duration_sec,
                relaxed_short=relaxed_short,
                health=health,
            )
            if clips:
                return clips
        return []
    if p_norm in dispatch_map:
        return dispatch_map[p_norm](
            transcript_text,
            limit=limit,
            category_filter=category_filter,
            media_duration_sec=media_duration_sec,
            relaxed_short=relaxed_short,
            health=health,
        )

    for tier in cfg.provider_order:
        fn = dispatch_map.get(tier)
        if not fn:
            continue
        canon = "inception" if tier == "mercury" else ("gemini_api" if tier == "gemini-api" else tier)
        if health and not health.is_available(canon):
            continue
        clips = fn(
            transcript_text,
            limit=limit,
            category_filter=category_filter,
            media_duration_sec=media_duration_sec,
            relaxed_short=relaxed_short,
            health=health,
        )
        if clips:
            return clips

    return []


def call_gemini_highlight_discovery(
    transcript_text: str,
    limit: int = 5,
    category_filter: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """Backwards-compatible wrapper routing to call_highlight_discovery."""
    return call_highlight_discovery(transcript_text, limit=limit, category_filter=category_filter, provider="auto")


def to_repo_relative_posix(path_value: str | Path) -> str:
    """Converts a path inside cwd to a portable repo-relative POSIX path."""
    p = Path(path_value)
    try:
        rel = os.path.relpath(p.resolve(), Path.cwd().resolve())
        if not rel.startswith(".."):
            return rel.replace("\\", "/")
    except Exception:
        pass
    return str(p).replace("\\", "/")


def _replace_with_retry(src: Path, dst: Path, attempts: int = 5) -> None:
    """Atomically replaces dst with src, retrying briefly on transient Windows file locks."""
    for idx in range(attempts):
        try:
            os.replace(src, dst)
            return
        except PermissionError:
            if idx == attempts - 1:
                raise
            time.sleep(0.05 * (idx + 1))


def atomic_write_text(path: Path, content: str) -> None:
    """Atomically writes UTF-8 text via sibling temp file, fsync, and os.replace."""
    target = Path(path)
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp_name = f".{target.name}.{os.getpid()}.{time.monotonic_ns()}.tmp"
    tmp_path = target.parent / tmp_name
    try:
        with open(tmp_path, "w", encoding="utf-8", newline="\n") as f:
            f.write(content)
            f.flush()
            os.fsync(f.fileno())
        _replace_with_retry(tmp_path, target)
    except Exception:
        try:
            if tmp_path.exists():
                tmp_path.unlink()
        except Exception:
            pass
        raise


def atomic_write_json(path: Path, data: Any) -> None:
    """Atomically writes formatted JSON."""
    atomic_write_text(path, json.dumps(data, indent=2, ensure_ascii=False))


@contextmanager
def catalog_file_lock(catalog_path: Path, timeout_sec: float = 15.0):
    """Cross-platform OS-level advisory lock around catalog read-merge-write cycles."""
    lock_path = Path(f"{catalog_path}.lock")
    lock_path.parent.mkdir(parents=True, exist_ok=True)
    deadline = time.monotonic() + max(1.0, timeout_sec)
    fh = open(lock_path, "a+", encoding="utf-8")
    locked = False
    try:
        while True:
            try:
                if os.name == "nt":
                    import msvcrt

                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_NBLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fh.fileno(), fcntl.LOCK_EX | fcntl.LOCK_NB)
                locked = True
                break
            except OSError:
                if time.monotonic() >= deadline:
                    raise TimeoutError(f"Timed out waiting for catalog lock: {lock_path}")
                time.sleep(0.05)

        fh.seek(0)
        fh.truncate()
        fh.write(f"pid={os.getpid()} ts={time.time():.0f}\n")
        fh.flush()
        yield
    finally:
        if locked:
            try:
                if os.name == "nt":
                    import msvcrt

                    fh.seek(0)
                    msvcrt.locking(fh.fileno(), msvcrt.LK_UNLCK, 1)
                else:
                    import fcntl

                    fcntl.flock(fh.fileno(), fcntl.LOCK_UN)
            except OSError:
                pass
        fh.close()


def probe_audio_duration(audio_path: str) -> Optional[float]:
    """Probes media duration in seconds using ffprobe."""
    ffprobe_bin = find_ffprobe(validate=False)
    if not ffprobe_bin or not audio_path:
        return None
    cfg = get_config()
    cmd = [
        ffprobe_bin,
        "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        str(audio_path),
    ]
    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=cfg.ffprobe_timeout,
            env=build_subprocess_env("ffmpeg"),
        )
        if res.returncode != 0:
            return None
        val = float((res.stdout or "").strip().splitlines()[0])
        return val if math.isfinite(val) and val > 0 else None
    except Exception:
        return None


def slice_audio_clip(
    audio_path: str,
    start: float,
    end: float,
    out_path: str,
    pre_roll: float = 1.5,
    trailing_pad: float = 0.8,
    media_duration_sec: Optional[float] = None,
) -> Tuple[bool, Optional[float], str]:
    """Slices an audio segment using hybrid VBR seek, bounds clamping, and ffprobe verification."""
    cfg = get_config()
    if not (math.isfinite(start) and math.isfinite(end) and math.isfinite(pre_roll) and math.isfinite(trailing_pad)):
        return False, None, "non-finite timestamp"
    if start < 0 or end <= start:
        return False, None, f"invalid clip bounds ({start}..{end})"

    if media_duration_sec is None:
        media_duration_sec = probe_audio_duration(audio_path)

    safe_start = max(0.0, start - pre_roll)
    requested_end = end + trailing_pad
    if media_duration_sec is not None and math.isfinite(media_duration_sec) and media_duration_sec > 0:
        if safe_start >= media_duration_sec:
            return False, None, f"clip start {safe_start:.2f}s beyond media bounds ({media_duration_sec:.2f}s)"
        requested_end = min(requested_end, media_duration_sec)

    duration = requested_end - safe_start
    if duration < cfg.min_buildable_seconds:
        return False, None, f"clamped clip too short ({duration:.2f}s < {cfg.min_buildable_seconds:.1f}s)"

    ffmpeg_bin = find_ffmpeg(validate=True) or find_ffmpeg(validate=False)
    if not ffmpeg_bin:
        return False, None, "ffmpeg binary not found"

    out_target = Path(out_path)
    out_target.parent.mkdir(parents=True, exist_ok=True)
    tmp_out = out_target.parent / f".tmp_{out_target.stem}_{os.getpid()}{out_target.suffix}"

    fade_len = min(cfg.fade_seconds, duration / 8.0)
    fade_out_start = max(0.0, duration - fade_len)
    af_filter = f"afade=t=in:ss=0:d={fade_len:.2f},afade=t=out:st={fade_out_start:.2f}:d={fade_len:.2f}"

    cmd = [ffmpeg_bin, "-y", "-nostdin"]
    vbr_buf = cfg.vbr_seek_buffer_seconds
    if safe_start > vbr_buf:
        cmd.extend(["-ss", f"{safe_start - vbr_buf:.3f}", "-i", audio_path, "-ss", f"{vbr_buf:.3f}"])
    else:
        cmd.extend(["-i", audio_path, "-ss", f"{safe_start:.3f}"])
    cmd.extend([
        "-t", f"{duration:.3f}",
        "-af", af_filter,
        "-c:a", "libmp3lame",
        "-b:a", "192k",
        str(tmp_out),
    ])

    try:
        res = subprocess.run(
            cmd,
            capture_output=True,
            text=True,
            timeout=cfg.ffmpeg_timeout,
            env=build_subprocess_env("ffmpeg"),
        )
        if res.returncode != 0:
            err_tail = (res.stderr or "").strip().splitlines()[-1:] or ["ffmpeg failed"]
            if tmp_out.exists():
                tmp_out.unlink()
            return False, None, err_tail[0][:200]

        if not tmp_out.exists() or tmp_out.stat().st_size == 0:
            if tmp_out.exists():
                tmp_out.unlink()
            return False, None, "ffmpeg produced empty output"

        actual_dur = probe_audio_duration(str(tmp_out))
        if actual_dur is not None:
            min_acceptable = max(2.0, min(duration - cfg.output_duration_tolerance_seconds, 0.7 * duration))
            if actual_dur < min_acceptable:
                tmp_out.unlink()
                return False, actual_dur, f"truncated output ({actual_dur:.2f}s < {min_acceptable:.2f}s expected)"

        _replace_with_retry(tmp_out, out_target)
        return True, actual_dur or round(duration, 2), ""
    except Exception as exc:
        try:
            if tmp_out.exists():
                tmp_out.unlink()
        except Exception:
            pass
        print(f"    [!] Error slicing clip {out_path}: {exc}")
        return False, None, str(exc)


_MD_ESCAPE_RE = re.compile(r"([\\`*_\[\]<>|#])")


def escape_markdown(text: Any) -> str:
    """Escapes Markdown/HTML metacharacters and flattens newlines for safe catalog rendering."""
    flat = re.sub(r"[\r\n]+", " ", str(text or "")).strip()
    return _MD_ESCAPE_RE.sub(r"\\\1", flat)


def update_markdown_catalog(catalog_file: str, all_clips: List[Dict[str, Any]]) -> None:
    """Generates and atomically writes an escaped Markdown catalog of saved highlight clips."""
    lines = [
        "# 🎙️ SpacePipe Highlights & Best Moments",
        "",
        "> Curated moments of humor, banter, wild stories, and golden quotes from archived Twitter Spaces.",
        f"> **Total Highlights Extracted:** {len(all_clips)}",
        "",
        "---",
        "",
    ]

    by_category: Dict[str, List[Dict[str, Any]]] = {}
    for clip in all_clips:
        if not isinstance(clip, dict):
            continue
        cat = str(clip.get("category") or "Highlights")
        by_category.setdefault(cat, []).append(clip)

    for cat, clips in by_category.items():
        lines.append(f"## 📂 {escape_markdown(cat)} ({len(clips)})")
        lines.append("")
        for idx, c in enumerate(clips, 1):
            try:
                v_score = max(1, min(10, int(round(float(c.get("viral_score", 5))))))
            except (ValueError, TypeError):
                v_score = 5
            stars = "⭐" * min(5, max(1, (v_score + 1) // 2))
            try:
                dur_val = float(c.get("duration") or 0.0)
            except (ValueError, TypeError):
                dur_val = 0.0
            dur_str = f"{dur_val:.1f}s"

            start_val = float(c.get("start_seconds", 0.0) or 0.0)
            end_val = float(c.get("end_seconds", start_val) or start_val)
            ts_str = f"{format_seconds_display(start_val)} - {format_seconds_display(end_val)}"

            spks = _normalize_speakers(c.get("speakers"))
            speakers_str = escape_markdown(", ".join(spks)) if spks else "Unknown"

            rel_path = str(c.get("file_path") or "").replace("\\", "/")
            safe_link = rel_path.replace(" ", "%20")
            base_name = escape_markdown(os.path.basename(rel_path) or "clip.mp3")

            lines.append(f"### {idx}. {escape_markdown(c.get('title', 'Highlight Clip'))}  {stars}")
            lines.append(f"* **Source Episode:** `{escape_markdown(c.get('episode', 'Unknown'))}`")
            lines.append(f"* **Timestamp:** `{ts_str}` ({dur_str})")
            lines.append(f"* **Speakers:** **{speakers_str}**")
            lines.append(f"* **Viral Score:** `{v_score}/10`")
            lines.append(f"* **Why It's Great:** {escape_markdown(c.get('reason', ''))}")
            lines.append(f"* **Audio File:** [`{base_name}`]({safe_link})")
            lines.append("")
            lines.append(f"> \"{escape_markdown(c.get('transcript_snippet', ''))}\"")
            lines.append("")
            lines.append("---")
            lines.append("")

    atomic_write_text(Path(catalog_file), "\n".join(lines))


def load_validated_catalog(catalog_path: Path) -> List[Dict[str, Any]]:
    """Loads and validates clips_catalog.json entries, returning [] on missing or corrupt files."""
    if not catalog_path.exists():
        return []
    try:
        raw = json.loads(catalog_path.read_text(encoding="utf-8"))
    except Exception as exc:
        print(f"[!] Warning reading catalog {catalog_path}: {exc}", flush=True)
        return []
    if not isinstance(raw, list):
        print(f"[!] Warning: {catalog_path} is not a JSON list; ignoring invalid root.", flush=True)
        return []

    valid: List[Dict[str, Any]] = []
    for item in raw:
        if not isinstance(item, dict):
            continue
        try:
            st = float(item.get("start_seconds", 0.0))
            en = float(item.get("end_seconds", 0.0))
            if math.isfinite(st) and math.isfinite(en) and st >= 0 and en > st:
                valid.append(item)
        except (ValueError, TypeError):
            continue
    return valid


def _clip_catalog_identity(clip: Dict[str, Any]) -> str:
    fp = Path(str(clip.get("file_path") or "")).name.lower()
    if fp.endswith(".mp3"):
        return f"file:{fp}"
    dl = Path(str(clip.get("download_url") or "")).name.lower()
    if dl.endswith(".mp3"):
        return f"file:{dl}"
    ep = str(clip.get("episode") or "").strip().lower()
    st = round(float(clip.get("start_seconds", 0.0) or 0.0), 1)
    en = round(float(clip.get("end_seconds", 0.0) or 0.0), 1)
    return f"span:{ep}|{st}|{en}"


def merge_clip_catalogs(
    existing: List[Dict[str, Any]],
    incoming: List[Dict[str, Any]],
    replace_episodes: Optional[set] = None,
) -> List[Dict[str, Any]]:
    """Merges clip catalogs deterministically by filename or episode+span identity."""
    norm_replace = {str(ep).strip().lower() for ep in (replace_episodes or set()) if str(ep).strip()}
    merged_map: Dict[str, Dict[str, Any]] = {}

    for c in existing:
        if not isinstance(c, dict):
            continue
        ep_norm = str(c.get("episode") or "").strip().lower()
        if norm_replace and ep_norm in norm_replace:
            continue
        merged_map[_clip_catalog_identity(c)] = c

    for nc in incoming:
        if not isinstance(nc, dict):
            continue
        merged_map[_clip_catalog_identity(nc)] = nc

    return list(merged_map.values())


def merge_into_public_catalog(
    new_clips: List[Dict[str, Any]],
    public_clips_dir: str = "public/clips",
    replace_episodes: Optional[set] = None,
) -> None:
    """Safely merges newly extracted clips into the public catalog with file locking and atomic writes."""
    if not new_clips:
        return
    pub_dir = Path(public_clips_dir)
    pub_dir.mkdir(parents=True, exist_ok=True)
    catalog_path = pub_dir / "clips_catalog.json"

    with catalog_file_lock(catalog_path):
        existing_clips = load_validated_catalog(catalog_path)
        merged = merge_clip_catalogs(existing_clips, new_clips, replace_episodes=replace_episodes)
        atomic_write_json(catalog_path, merged)
        print(f"    Safely merged {len(new_clips)} clips into public catalog (Total: {len(merged)} clips): {catalog_path}")
        update_markdown_catalog(str(pub_dir / "CLIPS_CATALOG.md"), merged)


def sync_output_to_public_clips(
    output_dir: Path,
    public_clips_dir: Path,
    new_clips: List[Dict[str, Any]],
    replace_episodes: Optional[set] = None,
) -> None:
    """Non-destructively syncs clips from output_dir to public_clips_dir without deleting existing files."""
    out_resolved = output_dir.resolve()
    pub_resolved = public_clips_dir.resolve()
    pub_resolved.mkdir(parents=True, exist_ok=True)

    if out_resolved != pub_resolved and out_resolved.exists():
        for src in out_resolved.rglob("*"):
            if not src.is_file():
                continue
            rel = src.relative_to(out_resolved)
            if rel.name in {"clips_catalog.json", "CLIPS_CATALOG.md", "clips_catalog.json.lock"} or rel.name.startswith(".tmp_"):
                continue
            dst = pub_resolved / rel
            dst.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(src, dst)

    if new_clips:
        merge_into_public_catalog(new_clips, str(pub_resolved), replace_episodes=replace_episodes)
    elif out_resolved == pub_resolved:
        cat_path = pub_resolved / "clips_catalog.json"
        if cat_path.exists():
            update_markdown_catalog(str(pub_resolved / "CLIPS_CATALOG.md"), load_validated_catalog(cat_path))


def process_single_episode_detailed(
    json_path: str,
    audio_path: str,
    output_dir: str = "best_saved_clips",
    limit: int = 5,
    category: Optional[str] = None,
    provider: str = "auto",
) -> Tuple[List[Dict[str, Any]], int, str]:
    """Analyzes an episode transcript, slices validated clips, and returns (clips, failed_slices, provider_used)."""
    print(f"\n[*] Processing episode:")
    print(f"    Transcript: {json_path}")
    print(f"    Audio:      {audio_path}")
    print(f"    Provider:   {provider}")

    cfg = get_config()
    media_duration_sec = probe_audio_duration(audio_path)
    with open(json_path, "r", encoding="utf-8") as f:
        data = json.load(f)

    ep_title, segments, norm_stats = normalize_transcript_payload(
        data,
        default_title=Path(json_path).stem,
        media_duration_sec=media_duration_sec,
    )
    if norm_stats["unit_scaled"] != "none":
        print(f"    [*] Normalized transcript timestamps ({norm_stats['unit_scaled']}).", flush=True)
    if norm_stats["was_unsorted"] or norm_stats["dropped_inverted"]:
        print(
            f"    [*] Cleaned transcript (sorted={norm_stats['was_unsorted']}, dropped_inverted={norm_stats['dropped_inverted']}).",
            flush=True,
        )

    if not segments:
        print("[!] No segments found in transcript JSON.")
        return [], 0, "none"

    windows = build_transcript_windows(
        segments,
        max_turns=cfg.window_size,
        overlap_turns=cfg.window_overlap,
        max_chars=cfg.max_prompt_chars,
    )
    span_total = max(0.0, segments[-1]["end"] - segments[0]["start"])
    relaxed_short = span_total < cfg.min_clip_seconds
    health = ProviderHealth(deadline_sec=cfg.discovery_deadline_seconds)

    highlights: List[Dict[str, Any]] = []
    if len(windows) == 1:
        print(f"[*] Sending {len(segments)} dialogue turns to highlight discovery (provider: {provider})...")
        highlights = call_highlight_discovery(
            windows[0]["text"],
            limit=limit,
            category_filter=category,
            provider=provider,
            media_duration_sec=media_duration_sec,
            relaxed_short=relaxed_short,
            health=health,
        )
    else:
        print(f"[*] Transcript has {len(segments)} turns ({len(windows)} char-budgeted windows)...")
        all_candidates: List[Dict[str, Any]] = []
        per_window_limit = max(2, math.ceil(limit / len(windows)) + 1)
        for w_idx, win in enumerate(windows):
            if health.is_expired():
                print("[!] Discovery deadline reached; proceeding with collected candidates.", flush=True)
                break
            print(f"  [Window {w_idx + 1}/{len(windows)}] Analyzing turns {win['start_idx']}-{win['end_idx']}...")
            try:
                cand = call_highlight_discovery(
                    win["text"],
                    limit=per_window_limit,
                    category_filter=category,
                    provider=provider,
                    media_duration_sec=media_duration_sec,
                    relaxed_short=relaxed_short,
                    health=health,
                )
                all_candidates.extend(cand)
            except Exception as w_err:
                print(f"  [!] Window {w_idx + 1} notice: {w_err}")
            if w_idx + 1 < len(windows):
                time.sleep(0.5)

        highlights = deduplicate_candidates(
            all_candidates,
            limit=limit,
            start_gap_sec=cfg.dedup_start_gap_seconds,
            overlap_ratio=cfg.dedup_overlap_ratio,
        )

    if not highlights:
        print("[*] External AI highlight discovery returned no moments. Falling back to dialogue heuristic highlight extraction...", flush=True)
        highlights = extract_heuristic_highlights(segments, limit=limit, max_duration_sec=media_duration_sec)

    print(f"[✓] Identified {len(highlights)} top moments!")

    saved_clips: List[Dict[str, Any]] = []
    failed_slices = 0
    providers_seen: List[str] = []
    for idx, h in enumerate(highlights, 1):
        cat_clean = sanitize_filename(h.get("category", "Highlights"), preserve_extension=False)
        cat_dir = os.path.join(output_dir, cat_clean)
        duration = round(h["end_seconds"] - h["start_seconds"], 2)

        clip_filename = build_clip_filename(
            ep_title,
            h["start_seconds"],
            h["end_seconds"],
            h.get("title", f"Clip_{idx}"),
            out_dir=Path(cat_dir),
        )
        out_clip_path = os.path.join(cat_dir, clip_filename)

        print(f"  [{idx}/{len(highlights)}] Slicing: \"{h['title']}\" ({duration:.1f}s) -> {cat_clean}/{clip_filename}")
        success, actual_dur, slice_err = slice_audio_clip(
            audio_path,
            h["start_seconds"],
            h["end_seconds"],
            out_clip_path,
            pre_roll=cfg.pre_roll_seconds,
            trailing_pad=cfg.trailing_pad_seconds,
            media_duration_sec=media_duration_sec,
        )
        if success:
            h["episode"] = ep_title
            h["duration"] = round(actual_dur, 2) if actual_dur else duration
            if media_duration_sec is not None:
                h["source_duration_sec"] = round(media_duration_sec, 2)
            h["file_path"] = to_repo_relative_posix(out_clip_path)
            if h.get("provider") and h["provider"] not in providers_seen:
                providers_seen.append(str(h["provider"]))
            saved_clips.append(h)
        else:
            failed_slices += 1
            print(f"    [!] Failed slicing clip {idx}: {slice_err}", flush=True)

    provider_used = ",".join(providers_seen) if providers_seen else "none"
    return saved_clips, failed_slices, provider_used


def process_single_episode(
    json_path: str,
    audio_path: str,
    output_dir: str = "best_saved_clips",
    limit: int = 5,
    category: Optional[str] = None,
    provider: str = "auto",
) -> List[Dict[str, Any]]:
    """Backwards-compatible wrapper returning saved clip dictionaries."""
    clips, _, _ = process_single_episode_detailed(
        json_path, audio_path, output_dir=output_dir, limit=limit, category=category, provider=provider
    )
    return clips


@dataclass
class EpisodeResult:
    tag: str
    status: str  # "success" | "skipped" | "partial" | "failed"
    clips: List[Dict[str, Any]]
    clips_attempted: int = 0
    clips_failed: int = 0
    upload_ok: bool = True
    provider_used: str = "none"
    error: str = ""


def sha256_file(path: Path) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def _http_get_with_retry(
    url: str,
    headers: Dict[str, str],
    stream: bool = False,
    read_timeout: float = 90.0,
    max_retries: int = 2,
) -> requests.Response:
    cfg = get_config()
    retryable_codes = {408, 409, 429, 500, 502, 503, 504}
    last_exc: Optional[Exception] = None
    for attempt in range(max_retries + 1):
        try:
            resp = requests.get(
                url,
                headers=headers,
                stream=stream,
                timeout=(cfg.http_connect_timeout, read_timeout),
            )
            if resp.status_code in retryable_codes and attempt < max_retries:
                ra = _parse_retry_after((getattr(resp, "headers", None) or {}).get("Retry-After"))
                time.sleep(ra if ra is not None else min(15.0, (2 ** attempt) * 1.5))
                continue
            resp.raise_for_status()
            return resp
        except Exception as exc:
            last_exc = exc
            if attempt < max_retries:
                time.sleep(min(15.0, (2 ** attempt) * 1.2))
                continue
            raise
    assert last_exc is not None
    raise last_exc


def _download_asset_to_tmp(asset: Dict[str, Any], tmp_path: Path, headers: Dict[str, str], read_timeout: float) -> Path:
    name = str(asset.get("name") or "")
    target = safe_path_under_root(tmp_path, name)
    dl_url = asset.get("browser_download_url") or asset.get("url")
    if not dl_url:
        raise ValueError(f"Asset {name!r} missing download URL")

    resp = _http_get_with_retry(str(dl_url), headers=headers, stream=True, read_timeout=read_timeout)
    with open(target, "wb") as f:
        for chunk in resp.iter_content(chunk_size=1048576):
            if chunk:
                f.write(chunk)
    expected_size = int(asset.get("size") or 0)
    actual_size = target.stat().st_size
    if expected_size > 0 and actual_size != expected_size:
        raise ValueError(f"Asset {name!r} size mismatch ({actual_size} != {expected_size})")
    return target


def select_and_download_transcript(
    assets: List[Dict[str, Any]],
    tmp_path: Path,
    headers: Dict[str, str],
) -> Tuple[Optional[Dict[str, Any]], Optional[Path]]:
    """Selects and validates a transcript JSON asset from release assets, skipping non-transcript sidecars."""
    cfg = get_config()
    clip_json_re = re.compile(r"^(?:\d+h)?\d{1,3}m\d{2}s_", re.IGNORECASE)
    json_candidates = [
        a for a in assets
        if str(a.get("name", "")).endswith(".json")
        and not str(a.get("name", "")).endswith(
            ("_clips.json", ".clips_manifest.json", ".embeddings.json", "_voiceprints.json", ".checkpoint.json")
        )
        and a.get("name") != "clips_catalog.json"
        and not clip_json_re.match(str(a.get("name", "")))
    ]
    json_candidates.sort(
        key=lambda a: (a.get("updated_at") or a.get("created_at") or "", int(a.get("size") or 0)),
        reverse=True,
    )

    for cand in json_candidates:
        local_path = _download_asset_to_tmp(cand, tmp_path, headers, read_timeout=cfg.http_read_timeout)
        try:
            payload = json.loads(local_path.read_text(encoding="utf-8"))
            _, segs, _ = normalize_transcript_payload(payload)
            if segs:
                return cand, local_path
            print(f"    [!] Skipping JSON without transcript segments: {cand.get('name')}", flush=True)
        except Exception as exc:
            print(f"    [!] Skipping invalid JSON asset {cand.get('name')}: {exc}", flush=True)
        try:
            local_path.unlink()
        except Exception:
            pass
    return None, None


def select_primary_mp3_asset(assets: List[Dict[str, Any]], expected_stem: str = "") -> Optional[Dict[str, Any]]:
    """Selects the primary episode MP3 asset deterministically."""
    clip_prefix_re = re.compile(r"^(?:(\d+)h)?(\d+)m(\d+)s_", re.IGNORECASE)
    mp3s = [
        a for a in assets
        if str(a.get("name", "")).endswith(".mp3") and not clip_prefix_re.match(str(a.get("name", "")))
    ]
    if not mp3s:
        return None
    stem_norm = expected_stem.lower()

    def sort_key(a: Dict[str, Any]) -> Tuple[int, int, int, str]:
        name = str(a.get("name") or "")
        n_low = name.lower()
        stem_match = 1 if (stem_norm and stem_norm in n_low) else 0
        part1 = 1 if ("part_1" in n_low or "part 1" in n_low or "(part 1)" in n_low) else 0
        size = int(a.get("size") or 0)
        return (stem_match, part1, size, name)

    mp3s.sort(key=sort_key, reverse=True)
    return mp3s[0]


def upload_release_assets(
    repo: str,
    release_tag: str,
    release_id: Any,
    files: List[Path],
    token: Optional[str] = None,
) -> Tuple[bool, str]:
    """Uploads release assets via gh CLI or checked REST API, verifying remote presence & sizes."""
    import urllib.parse

    repo = validate_repo_slug(repo)
    release_tag = validate_release_tag(release_tag)
    cfg = get_config()
    tok = (token or get_env_secret("GH_TOKEN") or get_env_secret("GITHUB_TOKEN") or "").strip()

    if shutil.which("gh"):
        try:
            up_cmd = ["gh", "release", "upload", release_tag, *[str(p) for p in files], "--repo", repo, "--clobber"]
            subprocess.run(
                up_cmd,
                capture_output=True,
                text=True,
                check=True,
                timeout=cfg.gh_upload_timeout,
                env=build_subprocess_env("gh", tok),
            )
            return True, ""
        except Exception as up_err:
            print(f"[!] Notice: gh release upload failed ({up_err}). Attempting checked REST upload...", flush=True)

    if not release_id:
        return False, "missing release_id for REST upload"

    api_headers = {
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "SpacePipe-HighlightClipper",
    }
    if tok:
        api_headers["Authorization"] = f"token {tok}"

    assets_url = f"https://api.github.com/repos/{repo}/releases/{release_id}/assets"
    try:
        cur_resp = _http_get_with_retry(assets_url, headers=api_headers, read_timeout=cfg.http_read_timeout)
        cur_assets = cur_resp.json()
        existing_by_name = {
            str(a.get("name")): a.get("id")
            for a in (cur_assets if isinstance(cur_assets, list) else [])
            if isinstance(a, dict) and a.get("name")
        }

        upload_url_base = f"https://uploads.github.com/repos/{repo}/releases/{release_id}/assets"
        for f_path in files:
            f_name = f_path.name
            if f_name in existing_by_name and existing_by_name[f_name]:
                del_url = f"https://api.github.com/repos/{repo}/releases/assets/{existing_by_name[f_name]}"
                del_resp = requests.delete(del_url, headers=api_headers, timeout=(cfg.http_connect_timeout, 30.0))
                if del_resp.status_code not in (200, 204, 404):
                    del_resp.raise_for_status()

            u_headers = {
                "Content-Type": "audio/mpeg" if f_name.endswith(".mp3") else "application/json",
                "User-Agent": "SpacePipe-HighlightClipper",
            }
            if tok:
                u_headers["Authorization"] = f"token {tok}"

            post_url = f"{upload_url_base}?name={urllib.parse.quote(f_name, safe='')}"
            with open(f_path, "rb") as f_data:
                data_bytes = f_data.read()
            up_resp = requests.post(
                post_url,
                headers=u_headers,
                data=data_bytes,
                timeout=(cfg.http_connect_timeout, cfg.download_read_timeout),
            )
            up_resp.raise_for_status()

        verify_resp = _http_get_with_retry(assets_url, headers=api_headers, read_timeout=cfg.http_read_timeout)
        verified_assets = {
            str(a.get("name")): int(a.get("size") or 0)
            for a in (verify_resp.json() if isinstance(verify_resp.json(), list) else [])
            if isinstance(a, dict)
        }
        for f_path in files:
            expected_sz = f_path.stat().st_size
            if verified_assets.get(f_path.name) != expected_sz:
                return False, f"uploaded asset verification mismatch for {f_path.name}"
        return True, ""
    except Exception as exc:
        return False, str(exc)


def _cleanup_stale_episode_files(manifest_path: Path, output_dir: Path) -> None:
    """Removes stale local/public clip MP3s referenced by an episode's prior manifest (never touches angela/)."""
    if not manifest_path.exists():
        return
    try:
        old = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception:
        return
    if not isinstance(old, dict):
        return
    pub_dir = Path("public") / "clips"
    angela_dir = (pub_dir / "angela").resolve()
    for asset in old.get("assets", []):
        if not isinstance(asset, dict):
            continue
        rel = str(asset.get("rel_path") or "")
        if not rel or not rel.endswith(".mp3"):
            continue
        for root in (output_dir, pub_dir):
            cand = (root / rel).resolve()
            if not cand.is_relative_to(root.resolve()):
                continue
            if cand.is_relative_to(angela_dir):
                continue
            try:
                if cand.is_file():
                    cand.unlink()
            except Exception:
                pass


def process_release(
    release_tag: str,
    repo: str = "aiandbotsgalore/copy-spaces-to-youtube-pipeline",
    output_dir: str = "best_saved_clips",
    limit: int = 5,
    category: Optional[str] = None,
    force: bool = False,
    token: Optional[str] = None,
    provider: str = "auto",
) -> EpisodeResult:
    """Fetches transcript & audio from a GitHub Release, slices verified clips, and uploads assets."""
    import tempfile
    import urllib.parse

    try:
        repo = validate_repo_slug(repo)
        release_tag = validate_release_tag(release_tag)
    except ValueError as val_err:
        print(f"[!] {val_err}", flush=True)
        return EpisodeResult(tag=str(release_tag), status="failed", clips=[], upload_ok=False, error=str(val_err))

    cfg = get_config()
    tok = (token or get_env_secret("GH_TOKEN") or get_env_secret("GITHUB_TOKEN") or "").strip() or None
    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-HighlightClipper"}
    if tok:
        headers["Authorization"] = f"token {tok}"

    print("\n========================================================")
    print(f"[*] Processing Release: {release_tag} (Provider: {provider})")
    print("========================================================")

    release_data: Optional[Dict[str, Any]] = None
    if shutil.which("gh"):
        try:
            gh_cmd = ["gh", "release", "view", release_tag, "--repo", repo, "--json", "name,assets,url,id"]
            r_proc = subprocess.run(
                gh_cmd,
                capture_output=True,
                text=True,
                check=True,
                timeout=cfg.gh_view_timeout,
                env=build_subprocess_env("gh", tok),
            )
            release_data = json.loads(r_proc.stdout)
        except Exception:
            release_data = None

    if release_data is None:
        rel_api = f"https://api.github.com/repos/{repo}/releases/tags/{urllib.parse.quote(release_tag, safe='')}"
        try:
            resp = _http_get_with_retry(rel_api, headers=headers, read_timeout=cfg.http_read_timeout)
            release_data = resp.json()
        except Exception as fetch_err:
            print(f"[!] Could not fetch release {release_tag}: {fetch_err}", flush=True)
            return EpisodeResult(tag=release_tag, status="failed", clips=[], upload_ok=False, error=str(fetch_err))

    assets = release_data.get("assets", []) if isinstance(release_data, dict) else []
    has_clips_json = any(str(a.get("name", "")).endswith("_clips.json") or a.get("name") == "clips_catalog.json" for a in assets)
    has_clip_mp3 = any(
        str(a.get("name", "")).endswith(".mp3") and re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s_", str(a.get("name", "")))
        for a in assets
    )
    if (has_clips_json or has_clip_mp3) and not force:
        print(f"[✓] Release {release_tag} already has highlight clips. Skipping.")
        return EpisodeResult(tag=release_tag, status="skipped", clips=[], upload_ok=True)

    with tempfile.TemporaryDirectory() as tmp_dir:
        tmp_path = Path(tmp_dir)
        try:
            json_asset, local_json = select_and_download_transcript(assets, tmp_path, headers)
        except Exception as dl_err:
            print(f"[!] Failed downloading transcript for {release_tag}: {dl_err}", flush=True)
            return EpisodeResult(tag=release_tag, status="failed", clips=[], upload_ok=False, error=str(dl_err))

        if not json_asset or not local_json:
            print(f"[!] No valid transcript JSON found in release {release_tag}. Skipping.")
            return EpisodeResult(tag=release_tag, status="skipped", clips=[], upload_ok=True, error="no valid transcript")

        ep_stem = Path(str(json_asset["name"])).stem
        mp3_asset = select_primary_mp3_asset(assets, expected_stem=ep_stem)
        if not mp3_asset:
            print(f"[!] No primary MP3 audio found in release {release_tag}. Skipping.")
            return EpisodeResult(tag=release_tag, status="skipped", clips=[], upload_ok=True, error="no primary mp3")

        try:
            print(f"[*] Downloading audio ({mp3_asset.get('size', 0)/(1024*1024):.1f} MB): {mp3_asset['name']}...")
            local_mp3 = _download_asset_to_tmp(mp3_asset, tmp_path, headers, read_timeout=cfg.download_read_timeout)
            print(f"[✓] Audio downloaded: {local_mp3.stat().st_size / (1024*1024):.1f} MB")
        except Exception as mp3_err:
            print(f"[!] Failed downloading audio for {release_tag}: {mp3_err}", flush=True)
            return EpisodeResult(tag=release_tag, status="failed", clips=[], upload_ok=False, error=str(mp3_err))

        transcript_sha = sha256_file(local_json)
        audio_sha = sha256_file(local_mp3)
        out_root = Path(output_dir)
        manifest_path = out_root / f"{ep_stem}.clips_manifest.json"
        if not force and manifest_path.exists():
            try:
                old_manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
                if (
                    isinstance(old_manifest, dict)
                    and old_manifest.get("transcript_sha256") == transcript_sha
                    and old_manifest.get("audio_sha256") == audio_sha
                ):
                    print(f"[✓] Local manifest matches transcript & audio SHA for {release_tag}. Skipping.")
                    return EpisodeResult(tag=release_tag, status="skipped", clips=[], upload_ok=True)
            except Exception:
                pass

        if force:
            _cleanup_stale_episode_files(manifest_path, out_root)

        clips_work_dir = tmp_path / "clips_out"
        clips_work_dir.mkdir(parents=True, exist_ok=True)
        clips, failed_slices, provider_used = process_single_episode_detailed(
            str(local_json),
            str(local_mp3),
            str(clips_work_dir),
            limit=limit,
            category=category,
            provider=provider,
        )

        if not clips:
            print(f"[!] No clips were extracted for {release_tag}.")
            return EpisodeResult(
                tag=release_tag,
                status="failed",
                clips=[],
                clips_attempted=failed_slices,
                clips_failed=failed_slices,
                upload_ok=False,
                provider_used=provider_used,
                error="no clips extracted",
            )

        # Copy sliced MP3s to persistent output_dir FIRST and rewrite file_path to portable repo-relative POSIX paths
        out_root.mkdir(parents=True, exist_ok=True)
        files_to_upload: List[Path] = []
        manifest_assets: List[Dict[str, Any]] = []
        copied_mp3s: List[Path] = []

        for c_file in sorted(clips_work_dir.glob("**/*.mp3")):
            if not c_file.is_file() or c_file.stat().st_size == 0:
                continue
            dest_mp3 = out_root / c_file.parent.name / c_file.name
            dest_mp3.parent.mkdir(parents=True, exist_ok=True)
            shutil.copy2(c_file, dest_mp3)
            copied_mp3s.append(dest_mp3)
            rel_under_out = f"{c_file.parent.name}/{c_file.name}"
            persistent_posix = to_repo_relative_posix(dest_mp3)
            for clip_obj in clips:
                if Path(str(clip_obj.get("file_path") or "")).name == c_file.name:
                    clip_obj["file_path"] = persistent_posix
            manifest_assets.append({
                "name": c_file.name,
                "rel_path": rel_under_out,
                "size": dest_mp3.stat().st_size,
                "sha256": sha256_file(dest_mp3),
            })

        ep_clips_json = out_root / f"{ep_stem}_clips.json"
        atomic_write_json(ep_clips_json, clips)

        manifest_data = {
            "release_tag": release_tag,
            "episode_stem": ep_stem,
            "transcript_sha256": transcript_sha,
            "audio_sha256": audio_sha,
            "provider_used": provider_used,
            "created_at": datetime.now(timezone.utc).isoformat(),
            "assets": manifest_assets,
        }
        atomic_write_json(manifest_path, manifest_data)

        files_to_upload = [ep_clips_json, manifest_path, *copied_mp3s]
        print(f"\n[*] Uploading {len(files_to_upload)} clip assets to GitHub Release {release_tag}...")
        upload_ok, upload_err = upload_release_assets(repo, release_tag, release_data.get("id"), files_to_upload, token=tok)
        if upload_ok:
            print(f"[✓] Successfully uploaded {len(files_to_upload)} highlight clip assets to {release_tag}!")
        else:
            print(f"[!] Release upload failed for {release_tag}: {upload_err}", flush=True)

        status = "success" if (upload_ok and failed_slices == 0) else "partial"
        if not upload_ok:
            status = "failed"
        return EpisodeResult(
            tag=release_tag,
            status=status,
            clips=clips,
            clips_attempted=len(clips) + failed_slices,
            clips_failed=failed_slices,
            upload_ok=upload_ok,
            provider_used=provider_used,
            error=upload_err,
        )


def main():
    parser = argparse.ArgumentParser(description="Find and cut highlight clips from Twitter Spaces transcripts")
    parser.add_argument("--json", type=str, help="Path to transcript JSON file")
    parser.add_argument("--audio", type=str, help="Path to matching audio MP3 file")
    parser.add_argument("--release-tag", type=str, help="Release tag (e.g. 20261023_1yGBePgdOgoKN) to extract and upload clips for")
    parser.add_argument("--batch-missing", type=int, default=0, help="Process up to N transcribed episodes that are missing clips")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline", help="GitHub repository")
    parser.add_argument("--force", action="store_true", help="Force regenerate clips and bypass manifest/release skip checks")
    parser.add_argument("--all", action="store_true", help="Scan all transcripts in output_transcripts/ with matching audio in work/")
    parser.add_argument("--output-dir", type=str, default="best_saved_clips", help="Output directory for saved clips (default: best_saved_clips)")
    parser.add_argument("--limit", type=int, default=5, help="Number of highlights to extract per episode (default: 5)")
    parser.add_argument("--category", type=str, default=None, help="Filter for specific category (e.g. 'humor', 'stories', 'rants')")
    parser.add_argument(
        "--provider",
        choices=["auto", "inception", "mercury", "cohere", "gemini", "gemini-api", "agy", "openrouter", "heuristic"],
        default="auto",
        help="AI provider for highlight clip extraction (default: auto)",
    )

    args = parser.parse_args()

    if args.limit <= 0:
        print("[!] --limit must be >= 1.")
        sys.exit(2)
    if args.batch_missing < 0:
        print("[!] --batch-missing must be >= 0.")
        sys.exit(2)
    out_dir_path = Path(args.output_dir)
    if out_dir_path.exists() and not out_dir_path.is_dir():
        print(f"[!] --output-dir is not a directory: {args.output_dir}")
        sys.exit(2)
    out_dir_path.mkdir(parents=True, exist_ok=True)

    run_id = hashlib.sha256(f"{time.time_ns()}-{os.getpid()}".encode("utf-8")).hexdigest()[:8]
    print(f"[*] SpacePipe Highlight Clipper run_id={run_id}")

    index_path = out_dir_path / "clips_catalog.json"
    existing_local_clips = load_validated_catalog(index_path)
    new_extracted_clips: List[Dict[str, Any]] = []
    replace_episodes: set = set()
    results: List[EpisodeResult] = []

    if args.release_tag:
        res = process_release(
            args.release_tag,
            repo=args.repo,
            output_dir=args.output_dir,
            limit=args.limit,
            category=args.category,
            force=args.force,
            provider=args.provider,
        )
        results.append(res)
        new_extracted_clips.extend(res.clips)
        if args.force:
            for c in res.clips:
                if c.get("episode"):
                    replace_episodes.add(str(c["episode"]))

    elif args.batch_missing > 0:
        try:
            repo_clean = validate_repo_slug(args.repo)
        except ValueError as err:
            print(f"[!] {err}")
            sys.exit(2)

        print(f"[*] Scanning for up to {args.batch_missing} transcribed episodes missing clips...")
        status_file = Path("public/transcripts/transcription_status.json")
        missing_tags = []
        if status_file.exists():
            try:
                s_data = json.loads(status_file.read_text(encoding="utf-8"))
                missing_tags = [item["tag"] for item in s_data.get("missing_clips", []) if isinstance(item, dict) and item.get("tag")]
            except Exception:
                pass
        if not missing_tags:
            repo_root = str(Path(__file__).resolve().parent.parent)
            if repo_root not in sys.path:
                sys.path.insert(0, repo_root)
            from scripts.batch_transcribe_queue import fetch_all_releases, analyze_releases

            rel_list = fetch_all_releases(repo_clean)
            analysis = analyze_releases(rel_list)
            missing_tags = [item["tag"] for item in analysis.get("missing_clips", [])]

        targets = missing_tags[: args.batch_missing]
        print(f"[*] Found {len(targets)} candidate episode(s) to process: {', '.join(targets)}")
        for t in targets:
            try:
                res = process_release(
                    t,
                    repo=repo_clean,
                    output_dir=args.output_dir,
                    limit=args.limit,
                    category=args.category,
                    force=args.force,
                    provider=args.provider,
                )
                results.append(res)
                new_extracted_clips.extend(res.clips)
                if args.force:
                    for c in res.clips:
                        if c.get("episode"):
                            replace_episodes.add(str(c["episode"]))
            except Exception as exc:
                print(f"[!] Error processing release {t}: {exc}")
                results.append(EpisodeResult(tag=t, status="failed", clips=[], upload_ok=False, error=str(exc)))

    elif args.json and args.audio:
        json_file = Path(args.json)
        audio_file = Path(args.audio)
        if not json_file.is_file() or not audio_file.is_file():
            print(f"[!] --json and --audio must point to existing files ({args.json}, {args.audio}).")
            sys.exit(2)

        clips, failed_slices, provider_used = process_single_episode_detailed(
            args.json, args.audio, args.output_dir, args.limit, args.category, provider=args.provider
        )
        new_extracted_clips.extend(clips)
        if args.force:
            for c in clips:
                if c.get("episode"):
                    replace_episodes.add(str(c["episode"]))

        ep_stem = json_file.stem
        ep_clips_file = out_dir_path / f"{ep_stem}_clips.json"
        atomic_write_json(ep_clips_file, clips)
        print(f"    Saved episode clips metadata: {ep_clips_file.resolve()}")
        ep_status = "success" if (clips and failed_slices == 0) else ("partial" if clips else "failed")
        results.append(
            EpisodeResult(
                tag=ep_stem,
                status=ep_status,
                clips=clips,
                clips_attempted=len(clips) + failed_slices,
                clips_failed=failed_slices,
                upload_ok=True,
                provider_used=provider_used,
            )
        )

    elif args.all:
        transcript_dir = Path("output_transcripts")
        work_dir = Path("work")
        if not transcript_dir.is_dir():
            print(f"[!] {transcript_dir} not found.")
            sys.exit(1)

        json_files = sorted(transcript_dir.glob("*.json"))
        print(f"[*] Found {len(json_files)} transcripts in {transcript_dir}.")

        for jf in json_files:
            stem = jf.stem
            matching_mp3 = None
            if work_dir.is_dir():
                for cand in sorted(work_dir.glob("*.mp3")):
                    if stem in cand.stem or cand.stem in stem:
                        matching_mp3 = str(cand)
                        break

            if matching_mp3:
                clips, failed_slices, provider_used = process_single_episode_detailed(
                    str(jf), matching_mp3, args.output_dir, args.limit, args.category, provider=args.provider
                )
                new_extracted_clips.extend(clips)
                ep_status = "success" if (clips and failed_slices == 0) else ("partial" if clips else "failed")
                results.append(
                    EpisodeResult(
                        tag=stem,
                        status=ep_status,
                        clips=clips,
                        clips_attempted=len(clips) + failed_slices,
                        clips_failed=failed_slices,
                        upload_ok=True,
                        provider_used=provider_used,
                    )
                )
            else:
                print(f"[!] No matching MP3 found in {work_dir}/ for {jf.name}. Skipping.")

    else:
        parser.print_help()
        sys.exit(1)

    with catalog_file_lock(index_path):
        latest_local = load_validated_catalog(index_path) or existing_local_clips
        all_extracted_clips = merge_clip_catalogs(latest_local, new_extracted_clips, replace_episodes=replace_episodes)
        atomic_write_json(index_path, all_extracted_clips)
        catalog_md = out_dir_path / "CLIPS_CATALOG.md"
        update_markdown_catalog(str(catalog_md), all_extracted_clips)

    if Path("public").exists():
        public_clips = Path("public") / "clips"
        sync_output_to_public_clips(
            out_dir_path,
            public_clips,
            new_extracted_clips,
            replace_episodes=replace_episodes,
        )
        print(f"    Synchronized to web UI: {public_clips.resolve()}")

    for r in results:
        print(
            f"[SUMMARY run_id={run_id}] episode={r.tag} status={r.status} "
            f"saved={len(r.clips)} failed_slices={r.clips_failed} upload_ok={r.upload_ok} provider={r.provider_used}"
            + (f" error={r.error}" if r.error else "")
        )

    had_failure = any(r.status in {"failed", "partial"} or not r.upload_ok for r in results)
    if had_failure:
        print(f"\n[!] Run {run_id} finished with failures/partial results.")
        print(f"    Saved clips directory: {out_dir_path.resolve()}")
        sys.exit(1)

    print(f"\n[✓] Run {run_id} completed cleanly!")
    print(f"    Saved clips directory: {out_dir_path.resolve()}")
    print(f"    Interactive catalog:   {catalog_md.resolve()}")


if __name__ == "__main__":
    main()
