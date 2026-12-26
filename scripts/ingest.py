#!/usr/bin/env python3
"""
SpacePipe Ingest Engine v2
Supports: Twitter/X Spaces, YouTube, Clubhouse, LinkedIn Audio, generic yt-dlp URLs,
and pre-staged GitHub Release audio uploads.

Zero external Python dependencies (stdlib only).
Requires system binaries: yt-dlp, ffmpeg, ffprobe, git.
"""

from __future__ import annotations

import concurrent.futures
import contextlib
import json
import os
import re
import secrets
import shutil
import signal
import subprocess
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.parse
import urllib.request
from dataclasses import dataclass
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Iterator

# ------------------------------------------------------------------------------
# Configuration & Constants
# ------------------------------------------------------------------------------

REPO_ROOT = Path(__file__).resolve().parent.parent
YTDLP_PLUGIN_DIR = REPO_ROOT / "scripts" / "ytdlp_plugins"

AUDIO_EXTS = (".mp3", ".m4a", ".wav", ".flac", ".ogg", ".opus", ".aac", ".mp4", ".webm", ".ts")
SEEKABLE_EXTS = {".m4a", ".mp4", ".wav", ".flac", ".ogg", ".opus", ".webm", ".mkv", ".mov"}
THUMB_EXTS = (".jpg", ".jpeg", ".png", ".webp")
CLEANABLE_WORK_EXTS = AUDIO_EXTS + THUMB_EXTS + (".part", ".ytdl", ".tmp", ".temp")

DEFAULT_AUDIO_BITRATE = "160k"
DEFAULT_LAME_QUALITY = "5"         # LAME -compression_level (0=slowest, 9=fastest)
DEFAULT_CONCURRENT_FRAGMENTS = 64  # High-speed parallel HLS/CDN fragment concurrency
DEFAULT_MAX_DURATION_SECS = 36000  # 10 hours (YouTube compliance: split >10h into <=10h parts)
DEFAULT_CHUNK_SECS = 36000         # 10 hours per split part
DEFAULT_MAX_LIVE_RECORD_SECS = 18900  # 5h 15m (leaves 45m before 6h GitHub runner limit)
DEFAULT_HANDOFF_OVERLAP_SECS = 120   # 2m overlap so next relay runner connects before current stops
DEFAULT_MAX_RELAY_PARTS = 12         # Safety ceiling: 12 x 5h15m = 63h continuous live recording
MIN_PARALLEL_ENCODE_SECS = 900     # Parallelize MP3 encode when audio >= 15 minutes
MAX_RELEASE_PAGES = 50             # Safety ceiling: 5,000 releases via API fallback

PERMANENT_ERROR_RE = re.compile(
    r"(?:"
    r"denied by access control|"
    r"replay is disabled|"
    r"this space is no longer available|"
    r"twitter space not found|"
    r"space(?:\s+\S+)?\s+(?:was\s+)?not found|"
    r"audiospacebyid.*not found|"
    r"private video|"
    r"video unavailable|"
    r"this video is no longer available|"
    r"account associated with this video has been terminated"
    r")",
    re.IGNORECASE,
)

CLIP_PREFIX_RE = re.compile(r"^(?:\d+(?:h\d+)?m\d+s_|clip_)", re.IGNORECASE)
SPACE_URL_RE = re.compile(r"(?:twitter\.com|x\.com)/i/spaces/([a-zA-Z0-9]{12,16})", re.IGNORECASE)
YT_URL_RE = re.compile(r"(?:youtu\.be/|watch\?[^#\s]*v=|shorts/)([a-zA-Z0-9_-]{11})", re.IGNORECASE)


# ------------------------------------------------------------------------------
# GitHub Actions Logging & Safe Output Helpers
# ------------------------------------------------------------------------------

def log_info(msg: str) -> None:
    print(msg, flush=True)


def log_notice(msg: str) -> None:
    print(f"::notice::{msg}", flush=True)


def log_warning(msg: str) -> None:
    print(f"::warning::{msg}", flush=True)


def log_error(msg: str) -> None:
    print(f"::error::{msg}", flush=True)


def write_github_outputs(outputs: dict[str, str]) -> None:
    """Write key/value pairs to $GITHUB_OUTPUT using unique heredoc delimiters."""
    output_path = os.environ.get("GITHUB_OUTPUT", "").strip()
    if not output_path:
        return

    with open(output_path, "a", encoding="utf-8") as fh:
        for key, value in outputs.items():
            clean_val = "" if value is None else str(value)
            delim = f"EOF_{secrets.token_hex(8)}"
            while delim in clean_val:
                delim = f"EOF_{secrets.token_hex(8)}"
            fh.write(f"{key}<<{delim}\n{clean_val}\n{delim}\n")


def sanitize_single_line(text: str, max_len: int = 240) -> str:
    collapsed = re.sub(r"[\r\n\t]+", " ", text or "").strip()
    return collapsed[:max_len]


# ------------------------------------------------------------------------------
# GitHub API Client (Redirect-Safe Auth + Retries + Link Pagination)
# ------------------------------------------------------------------------------

class _CrossHostAuthStripRedirectHandler(urllib.request.HTTPRedirectHandler):
    """Strip Authorization header when GitHub redirects asset downloads to blob storage."""

    def redirect_request(
        self,
        req: urllib.request.Request,
        fp: Any,
        code: int,
        msg: str,
        headers: Any,
        newurl: str,
    ) -> urllib.request.Request | None:
        new_req = super().redirect_request(req, fp, code, msg, headers, newurl)
        if new_req is None:
            return None
        old_host = urllib.parse.urlsplit(req.full_url).hostname
        new_host = urllib.parse.urlsplit(newurl).hostname
        if old_host != new_host:
            new_req.remove_header("Authorization")
            new_req.remove_header("authorization")
        return new_req


class GitHubClient:
    def __init__(self, repo: str, token: str) -> None:
        self.repo = repo.strip()
        self.token = token.strip()
        self._opener = urllib.request.build_opener(_CrossHostAuthStripRedirectHandler())

    @property
    def configured(self) -> bool:
        return bool(self.repo and self.token)

    def _headers(self, accept: str = "application/vnd.github+json") -> dict[str, str]:
        headers = {
            "Accept": accept,
            "X-GitHub-Api-Version": "2022-11-28",
            "User-Agent": "SpacePipe-Ingest/2.1",
        }
        if self.token:
            headers["Authorization"] = f"Bearer {self.token}"
        return headers

    def _open_with_retry(
        self,
        url: str,
        accept: str = "application/vnd.github+json",
        timeout: float = 30.0,
        attempts: int = 3,
    ) -> Any:
        last_err: Exception | None = None
        for attempt in range(1, attempts + 1):
            req = urllib.request.Request(url, headers=self._headers(accept=accept))
            try:
                return self._opener.open(req, timeout=timeout)
            except urllib.error.HTTPError as err:
                last_err = err
                if err.code in (429, 500, 502, 503, 504) and attempt < attempts:
                    retry_after = err.headers.get("Retry-After")
                    delay = float(retry_after) if retry_after and retry_after.isdigit() else float(2**attempt)
                    log_warning(f"GitHub API HTTP {err.code} on attempt {attempt}; retrying in {delay:.0f}s...")
                    time.sleep(min(delay, 30.0))
                    continue
                raise
            except (urllib.error.URLError, TimeoutError) as err:
                last_err = err
                if attempt < attempts:
                    delay = float(2**attempt)
                    log_warning(f"GitHub API network error on attempt {attempt}: {err}; retrying in {delay:.0f}s...")
                    time.sleep(delay)
                    continue
                raise
        assert last_err is not None
        raise last_err

    def get_release_by_tag(self, tag: str) -> dict[str, Any]:
        quoted_tag = urllib.parse.quote(tag, safe="")
        url = f"https://api.github.com/repos/{self.repo}/releases/tags/{quoted_tag}"
        with self._open_with_retry(url, timeout=30.0) as resp:
            return json.loads(resp.read().decode("utf-8"))

    def download_asset(self, asset: dict[str, Any], dest_path: Path) -> None:
        api_url = asset.get("url")
        dl_url = api_url or asset["browser_download_url"]
        accept = "application/octet-stream" if api_url else "*/*"
        part_path = dest_path.with_suffix(dest_path.suffix + ".part")
        try:
            with self._open_with_retry(dl_url, accept=accept, timeout=300.0) as resp, open(part_path, "wb") as fh:
                while True:
                    chunk = resp.read(1024 * 1024)
                    if not chunk:
                        break
                    fh.write(chunk)
            os.replace(part_path, dest_path)
        finally:
            if part_path.exists():
                part_path.unlink(missing_ok=True)

    def release_exists_for_source_id(self, space_id: str) -> bool:
        if not self.configured or not space_id:
            return False

        body_pattern = re.compile(rf"METADATA::SOURCE_ID::{re.escape(space_id)}(?:\s|$)")
        next_url: str | None = f"https://api.github.com/repos/{self.repo}/releases?per_page=100"
        pages = 0

        while next_url and pages < MAX_RELEASE_PAGES:
            pages += 1
            try:
                with self._open_with_retry(next_url, timeout=20.0) as resp:
                    releases = json.loads(resp.read().decode("utf-8"))
                    link_header = resp.headers.get("Link", "")
            except Exception as err:
                log_warning(f"GitHub Releases API check stopped on page {pages}: {err}")
                return False

            if not releases:
                return False

            for rel in releases:
                tag_name = rel.get("tag_name") or ""
                body = rel.get("body") or ""
                if (
                    tag_name == space_id
                    or tag_name.endswith(f"_{space_id}")
                    or body_pattern.search(body)
                ):
                    return True

            match = re.search(r'<([^>]+)>;\s*rel="next"', link_header)
            next_url = match.group(1) if match else None

        return False


# ------------------------------------------------------------------------------
# Config, Cookie, Workdir & Parallel Media Utilities
# ------------------------------------------------------------------------------

@dataclass
class Config:
    work_dir: Path
    queue_file: Path
    quarantine_file: Path
    manual_release_tag: str
    manual_url: str
    record_live: bool
    audio_bitrate: str
    lame_quality: str
    concurrent_fragments: int
    encode_workers: int
    max_duration_secs: int
    chunk_secs: int
    clean_work_dir: bool
    github_token: str
    github_repo: str
    max_live_record_secs: int = DEFAULT_MAX_LIVE_RECORD_SECS
    handoff_overlap_secs: int = DEFAULT_HANDOFF_OVERLAP_SECS
    part_number: int = 1
    max_relay_parts: int = DEFAULT_MAX_RELAY_PARTS
    ingest_workflow_file: str = "ingest.yml"
    github_ref_name: str = "master"
    relay_from_run_id: str = ""
    screen_audio_quality: bool = True
    junk_confidence_threshold: float = 0.85
    audio_format: str = "m4a"

    @classmethod
    def from_env(cls) -> Config:
        # Load default audio_format from repo config/pipeline_models.json if present
        cfg_default_fmt = "m4a"
        try:
            models_cfg = REPO_ROOT / "config" / "pipeline_models.json"
            if models_cfg.is_file():
                loaded = json.loads(models_cfg.read_text(encoding="utf-8"))
                cfg_fmt = str((loaded.get("audio_ingest") or {}).get("default_format") or "m4a").strip().lower()
                if cfg_fmt in ("mp3", "m4a"):
                    cfg_default_fmt = cfg_fmt
        except Exception:
            pass
        raw_audio_fmt = os.environ.get("AUDIO_FORMAT", cfg_default_fmt).strip().lower()
        audio_format = raw_audio_fmt if raw_audio_fmt in ("mp3", "m4a") else cfg_default_fmt

        queue_env = os.environ.get("QUEUE_FILE", "batch_queue.txt").strip() or "batch_queue.txt"
        queue_path = Path(queue_env)
        fallback_queue = Path("space_queue.txt")
        if queue_env == "batch_queue.txt" and fallback_queue.is_file():
            if not queue_path.is_file() or (
                read_next_queue_url(queue_path) is None
                and read_next_queue_url(fallback_queue) is not None
            ):
                queue_path = fallback_queue

        default_workers = min(os.cpu_count() or 1, 8)
        raw_workers = os.environ.get("ENCODE_WORKERS", str(default_workers)).strip()
        encode_workers = max(1, int(raw_workers)) if raw_workers.isdigit() else default_workers

        raw_frags = os.environ.get("CONCURRENT_FRAGMENTS", str(DEFAULT_CONCURRENT_FRAGMENTS)).strip()
        concurrent_fragments = max(1, int(raw_frags)) if raw_frags.isdigit() else DEFAULT_CONCURRENT_FRAGMENTS

        raw_live_limit = os.environ.get("MAX_LIVE_RECORD_SECS", str(DEFAULT_MAX_LIVE_RECORD_SECS)).strip()
        max_live_record_secs = int(raw_live_limit) if raw_live_limit.isdigit() else DEFAULT_MAX_LIVE_RECORD_SECS

        raw_overlap = os.environ.get("HANDOFF_OVERLAP_SECS", str(DEFAULT_HANDOFF_OVERLAP_SECS)).strip()
        handoff_overlap_secs = int(raw_overlap) if raw_overlap.isdigit() else DEFAULT_HANDOFF_OVERLAP_SECS

        raw_part = os.environ.get("PART_NUMBER", "1").strip()
        part_number = max(1, int(raw_part)) if raw_part.isdigit() else 1

        raw_max_parts = os.environ.get("MAX_RELAY_PARTS", str(DEFAULT_MAX_RELAY_PARTS)).strip()
        max_relay_parts = max(1, int(raw_max_parts)) if raw_max_parts.isdigit() else DEFAULT_MAX_RELAY_PARTS

        screen_audio_quality = os.environ.get("SCREEN_AUDIO_QUALITY", "true").strip().lower() != "false"
        raw_junk_thresh = os.environ.get("JUNK_CONFIDENCE_THRESHOLD", "0.85").strip()
        try:
            junk_confidence_threshold = max(0.5, min(0.99, float(raw_junk_thresh)))
        except ValueError:
            junk_confidence_threshold = 0.85

        return cls(
            work_dir=Path(os.environ.get("WORK_DIR", "work").strip() or "work"),
            queue_file=queue_path,
            quarantine_file=Path(
                os.environ.get("QUARANTINE_FILE", "config/quarantined_spaces.json").strip()
                or "config/quarantined_spaces.json"
            ),
            manual_release_tag=os.environ.get("MANUAL_RELEASE_TAG", "").strip(),
            manual_url=os.environ.get("MANUAL_URL", "").strip(),
            record_live=os.environ.get("RECORD_LIVE", "false").strip().lower() == "true",
            audio_bitrate=os.environ.get("AUDIO_BITRATE", DEFAULT_AUDIO_BITRATE).strip() or DEFAULT_AUDIO_BITRATE,
            lame_quality=os.environ.get("LAME_QUALITY", DEFAULT_LAME_QUALITY).strip() or DEFAULT_LAME_QUALITY,
            concurrent_fragments=concurrent_fragments,
            encode_workers=encode_workers,
            max_duration_secs=int(os.environ.get("MAX_DURATION_SECS", str(DEFAULT_MAX_DURATION_SECS))),
            chunk_secs=int(os.environ.get("CHUNK_SECS", str(DEFAULT_CHUNK_SECS))),
            clean_work_dir=os.environ.get("CLEAN_WORK_DIR", "true").strip().lower() != "false",
            github_token=os.environ.get("GITHUB_TOKEN", "").strip(),
            github_repo=os.environ.get("GITHUB_REPOSITORY", "").strip(),
            max_live_record_secs=max(0, max_live_record_secs),
            handoff_overlap_secs=max(0, handoff_overlap_secs),
            part_number=part_number,
            max_relay_parts=max_relay_parts,
            ingest_workflow_file=os.environ.get("INGEST_WORKFLOW_FILE", "ingest.yml").strip() or "ingest.yml",
            github_ref_name=os.environ.get("GITHUB_REF_NAME", "master").strip() or "master",
            relay_from_run_id=os.environ.get("RELAY_FROM_RUN_ID", "").strip(),
            screen_audio_quality=screen_audio_quality,
            junk_confidence_threshold=junk_confidence_threshold,
            audio_format=audio_format,
        )


def prepare_work_dir(work_dir: Path, clean: bool) -> None:
    work_dir.mkdir(parents=True, exist_ok=True)
    if not clean:
        return
    resolved = work_dir.resolve()
    if resolved in (Path("/"), REPO_ROOT.resolve()):
        log_warning(f"Skipping work_dir cleanup for unsafe path: {resolved}")
        return
    for entry in work_dir.iterdir():
        if entry.is_file() and entry.suffix.lower() in CLEANABLE_WORK_EXTS:
            entry.unlink(missing_ok=True)


@contextlib.contextmanager
def build_cookie_args() -> Iterator[list[str]]:
    """Yield yt-dlp cookie CLI arguments, cleaning up temporary secret files on exit."""
    local_cookies = Path("cookies.txt")
    if local_cookies.is_file():
        yield ["--cookies", str(local_cookies)]
        return

    raw_cookies = os.environ.get("TWITTER_COOKIES") or os.environ.get("COOKIES_DATA") or ""
    x_auth_token = os.environ.get("X_AUTH_TOKEN", "").strip()
    x_ct0 = os.environ.get("X_CT0", "").strip()

    content = ""
    if raw_cookies.strip():
        content = raw_cookies.rstrip("\n") + "\n"
    elif x_auth_token:
        lines = [
            "# Netscape HTTP Cookie File",
            f".x.com\tTRUE\t/\tTRUE\t1893456000\tauth_token\t{x_auth_token}",
        ]
        if x_ct0:
            lines.append(f".x.com\tTRUE\t/\tTRUE\t1893456000\tct0\t{x_ct0}")
        lines.append(f".twitter.com\tTRUE\t/\tTRUE\t1893456000\tauth_token\t{x_auth_token}")
        if x_ct0:
            lines.append(f".twitter.com\tTRUE\t/\tTRUE\t1893456000\tct0\t{x_ct0}")
        content = "\n".join(lines) + "\n"

    if not content:
        yield []
        return

    fd, tmp_name = tempfile.mkstemp(prefix="spacepipe_cookies_", suffix=".txt")
    tmp_path = Path(tmp_name)
    try:
        try:
            os.chmod(tmp_path, 0o600)
        except OSError:
            pass
        with os.fdopen(fd, "w", encoding="utf-8", newline="\n") as fh:
            fh.write(content)
        yield ["--cookies", str(tmp_path)]
    finally:
        tmp_path.unlink(missing_ok=True)


def ytdlp_base_args(cookie_args: list[str]) -> list[str]:
    args = ["yt-dlp"]
    if YTDLP_PLUGIN_DIR.is_dir():
        args.extend(["--plugin-dirs", str(YTDLP_PLUGIN_DIR)])
    args.extend(cookie_args)
    return args


def probe_duration_secs(media_path: Path) -> float | None:
    if not shutil.which("ffprobe"):
        return None
    proc = subprocess.run(
        [
            "ffprobe",
            "-v", "error",
            "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(media_path),
        ],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    raw = (proc.stdout or "").strip()
    try:
        val = float(raw)
        return val if val >= 0 else None
    except ValueError:
        return None


def find_sidecar_thumbnail(media_path: Path) -> Path | None:
    for ext in THUMB_EXTS:
        candidate = media_path.with_suffix(ext)
        if candidate.is_file() and candidate.stat().st_size > 0:
            return candidate
    return None


def _build_metadata_args(tags: dict[str, str] | None) -> list[str]:
    args: list[str] = []
    if not tags:
        return args
    for key, val in tags.items():
        if val:
            args.extend(["-metadata", f"{key}={val}"])
    return args


def probe_audio_codec(media_path: Path) -> str:
    """Return the first audio stream codec name (e.g. 'aac', 'mp3', 'opus') or empty string."""
    if not shutil.which("ffprobe"):
        return ""
    proc = subprocess.run(
        [
            "ffprobe",
            "-v", "error",
            "-select_streams", "a:0",
            "-show_entries", "stream=codec_name",
            "-of", "default=noprint_wrappers=1:nokey=1",
            str(media_path),
        ],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    return (proc.stdout or "").strip().lower()


def package_faststart_m4a(
    src_path: Path,
    dest_path: Path,
    bitrate: str = "128k",
    thumbnail_path: Path | None = None,
    metadata_tags: dict[str, str] | None = None,
) -> None:
    """
    Package audio into a fast-start .m4a (MOOV atom at start for accurate seeking).
    Native AAC streams (such as X Spaces HLS) are stream-copied losslessly (-c:a copy)
    with zero re-encoding; non-AAC inputs are encoded to AAC cleanly.
    """
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is required to package fast-start M4A.")
    t0 = time.monotonic()
    codec = probe_audio_codec(src_path)
    can_stream_copy = codec == "aac"
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "warning", "-i", str(src_path)]
    if thumbnail_path and thumbnail_path.is_file():
        cmd.extend([
            "-i", str(thumbnail_path),
            "-map", "0:a:0", "-map", "1:v:0",
            "-c:v", "copy", "-disposition:v:0", "attached_pic",
        ])
    else:
        cmd.extend(["-vn", "-map", "0:a:0"])

    if can_stream_copy:
        log_info(f"Packaging native AAC {src_path.suffix.lower()} -> fast-start .m4a (lossless stream copy)...")
        cmd.extend(["-c:a", "copy"])
        if src_path.suffix.lower() in (".ts", ".aac"):
            cmd.extend(["-bsf:a", "aac_adtstoasc"])
    else:
        log_info(f"Transcoding {codec or src_path.suffix.lower()} -> {bitrate} fast-start .m4a...")
        cmd.extend(["-c:a", "aac", "-b:a", bitrate])

    cmd.extend([
        "-movflags", "+faststart",
        "-map_metadata", "0",
        *_build_metadata_args(metadata_tags),
        str(dest_path),
    ])
    subprocess.run(cmd, stdin=subprocess.DEVNULL, check=True)
    log_info(f"Fast-start M4A ready in {time.monotonic() - t0:.1f}s (stream_copy={can_stream_copy}).")


def _encode_single_mp3(
    src_path: Path,
    dest_path: Path,
    bitrate: str,
    lame_quality: str,
    thumbnail_path: Path | None = None,
    metadata_tags: dict[str, str] | None = None,
) -> None:
    cmd = ["ffmpeg", "-y", "-hide_banner", "-loglevel", "warning", "-i", str(src_path)]
    if thumbnail_path and thumbnail_path.is_file():
        cmd.extend(["-i", str(thumbnail_path), "-map", "0:a:0", "-map", "1:v:0", "-c:v", "copy", "-disposition:v:0", "attached_pic"])
    else:
        cmd.extend(["-vn", "-map", "0:a:0"])

    cmd.extend([
        "-c:a", "libmp3lame",
        "-b:a", bitrate,
        "-compression_level", lame_quality,
        "-write_xing", "1",
        "-id3v2_version", "3",
        "-map_metadata", "0",
        *_build_metadata_args(metadata_tags),
        str(dest_path),
    ])
    subprocess.run(cmd, stdin=subprocess.DEVNULL, check=True)


def parallel_transcode_to_mp3(
    src_path: Path,
    dest_path: Path,
    bitrate: str,
    lame_quality: str,
    workers: int,
    thumbnail_path: Path | None = None,
    metadata_tags: dict[str, str] | None = None,
) -> None:
    """
    Transcode audio to CBR MP3 across all available CPU cores by pre-splitting into
    lossless `.mka` segments once (-f segment -c copy -reset_timestamps 1), encoding
    non-empty segments concurrently, and losslessly concatenating them.
    """
    if not shutil.which("ffmpeg"):
        raise RuntimeError("ffmpeg is required to transcode audio to MP3.")

    duration = probe_duration_secs(src_path)
    can_parallel = (
        workers > 1
        and duration is not None
        and duration >= MIN_PARALLEL_ENCODE_SECS
        and src_path.suffix.lower() in SEEKABLE_EXTS
    )

    t0 = time.monotonic()
    if not can_parallel:
        log_info(
            f"Encoding {src_path.suffix.lower()} -> {bitrate} CBR MP3 "
            f"(single-pass, LAME q={lame_quality})..."
        )
        _encode_single_mp3(
            src_path=src_path,
            dest_path=dest_path,
            bitrate=bitrate,
            lame_quality=lame_quality,
            thumbnail_path=thumbnail_path,
            metadata_tags=metadata_tags,
        )
        log_info(f"MP3 encode finished in {time.monotonic() - t0:.1f}s.")
        return

    assert duration is not None
    # Keep at least 10 minutes per slice to minimize seam count while saturating cores
    num_chunks = min(workers, max(2, int(duration // 600)))
    slice_secs = duration / num_chunks
    log_info(
        f"Parallel-encoding {int(duration)}s {src_path.suffix.lower()} -> {bitrate} CBR MP3 "
        f"across {num_chunks} workers (LAME q={lame_quality})..."
    )

    with tempfile.TemporaryDirectory(prefix="spacepipe_enc_", dir=str(dest_path.parent)) as tmp_dir_str:
        tmp_dir = Path(tmp_dir_str)
        segment_pattern = tmp_dir / "seg_%03d.mka"
        subprocess.run(
            [
                "ffmpeg", "-y", "-hide_banner", "-loglevel", "warning",
                "-i", str(src_path),
                "-vn", "-map", "0:a:0", "-c", "copy",
                "-f", "segment",
                "-segment_time", f"{slice_secs:.3f}",
                "-reset_timestamps", "1",
                str(segment_pattern),
            ],
            stdin=subprocess.DEVNULL,
            check=True,
        )

        # Drop any zero-byte tail segments and preserve natural numeric ordering
        raw_segments = sorted(
            (p for p in tmp_dir.glob("seg_*.mka") if p.is_file() and p.stat().st_size > 0),
            key=lambda p: p.name,
        )
        if not raw_segments:
            raise RuntimeError(f"FFmpeg segment pre-split produced no non-empty segments from {src_path}")

        chunk_paths = [tmp_dir / f"chunk_{idx:03d}.mp3" for idx in range(len(raw_segments))]

        def encode_segment(idx: int) -> None:
            seg_in = raw_segments[idx]
            seg_out = chunk_paths[idx]
            subprocess.run(
                [
                    "ffmpeg", "-y", "-hide_banner", "-loglevel", "error",
                    "-i", str(seg_in),
                    "-vn",
                    "-map", "0:a:0",
                    "-c:a", "libmp3lame",
                    "-b:a", bitrate,
                    "-compression_level", lame_quality,
                    str(seg_out),
                ],
                stdin=subprocess.DEVNULL,
                check=True,
            )

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(workers, len(raw_segments))) as pool:
            futures = [pool.submit(encode_segment, idx) for idx in range(len(raw_segments))]
            for fut in futures:
                fut.result()

        encoded_chunks = [cp for cp in chunk_paths if cp.is_file() and cp.stat().st_size > 0]
        if not encoded_chunks:
            raise RuntimeError("Parallel MP3 encode produced no valid output chunks.")

        concat_list = tmp_dir / "concat.txt"
        lines = []
        for cp in encoded_chunks:
            escaped = cp.resolve().as_posix().replace("'", "'\\''")
            lines.append(f"file '{escaped}'")
        concat_list.write_text("\n".join(lines) + "\n", encoding="utf-8")

        mux_cmd = [
            "ffmpeg", "-y", "-hide_banner", "-loglevel", "warning",
            "-f", "concat", "-safe", "0", "-i", str(concat_list),
            "-i", str(src_path),
        ]
        if thumbnail_path and thumbnail_path.is_file():
            mux_cmd.extend([
                "-i", str(thumbnail_path),
                "-map", "0:a:0",
                "-map", "2:v:0",
                "-c:a", "copy",
                "-c:v", "copy",
                "-disposition:v:0", "attached_pic",
            ])
        else:
            mux_cmd.extend(["-map", "0:a:0", "-c:a", "copy"])

        mux_cmd.extend([
            "-map_metadata", "1",
            "-write_xing", "1",
            "-id3v2_version", "3",
            *_build_metadata_args(metadata_tags),
            str(dest_path),
        ])
        subprocess.run(mux_cmd, stdin=subprocess.DEVNULL, check=True)

    log_info(f"Parallel MP3 encode + mux finished in {time.monotonic() - t0:.1f}s.")


def validate_and_split_mp3(
    mp3_path: Path,
    work_dir: Path,
    max_duration_secs: int,
    chunk_secs: int,
) -> tuple[Path, list[Path], bool]:
    """
    Verify MP3 integrity and split into YouTube-compliant parts in a single FFmpeg pass
    if duration exceeds max_duration_secs.
    Returns (primary_mp3_path, all_part_paths, was_split).
    """
    if not mp3_path.is_file() or mp3_path.stat().st_size == 0:
        raise RuntimeError(f"Generated MP3 is missing or empty: {mp3_path}")

    duration = probe_duration_secs(mp3_path)
    if duration is not None and duration <= 0:
        raise RuntimeError(f"Generated MP3 has zero/invalid duration ({duration}s): {mp3_path}")

    if duration is None or duration <= max_duration_secs:
        return mp3_path, [mp3_path], False

    if not shutil.which("ffmpeg"):
        log_warning("Audio exceeds YouTube limit but ffmpeg is unavailable; skipping split.")
        return mp3_path, [mp3_path], False

    log_warning(
        f"Audio duration ({int(duration)}s) exceeds {max_duration_secs}s. "
        f"Splitting into {chunk_secs}s YouTube-compliant parts..."
    )
    stem = mp3_path.stem
    ext = mp3_path.suffix.lower() if mp3_path.suffix.lower() in (".mp3", ".m4a") else ".mp3"
    pattern = work_dir / f"{stem}_Part%d{ext}"
    seg_cmd = [
        "ffmpeg",
        "-y",
        "-hide_banner",
        "-loglevel", "warning",
        "-i", str(mp3_path),
        "-c", "copy",
        "-map", "0:a",
        "-f", "segment",
        "-segment_time", str(chunk_secs),
        "-reset_timestamps", "1",
        "-segment_start_number", "1",
    ]
    if ext == ".m4a":
        seg_cmd.extend(["-segment_format", "mp4", "-segment_format_options", "movflags=+faststart"])
    seg_cmd.append(str(pattern))
    subprocess.run(
        seg_cmd,
        stdin=subprocess.DEVNULL,
        check=True,
    )

    part_re = re.compile(rf"^{re.escape(stem)}_Part(\d+){re.escape(ext)}$")
    parts_with_idx: list[tuple[int, Path]] = []
    for candidate in work_dir.iterdir():
        m = part_re.match(candidate.name)
        if m and candidate.is_file() and candidate.stat().st_size > 0:
            parts_with_idx.append((int(m.group(1)), candidate))

    parts_with_idx.sort(key=lambda pair: pair[0])
    parts = [p for _, p in parts_with_idx]
    if not parts:
        raise RuntimeError(f"FFmpeg segment split produced no valid {ext} parts.")

    mp3_path.unlink(missing_ok=True)
    log_info(f"Successfully split into {len(parts)} {ext} parts for YouTube compliance.")
    return parts[0], parts, True


def screen_audio_pre_upload(
    mp3_path: Path,
    *,
    title: str,
    duration_secs: float | None,
    cfg: Config,
) -> dict[str, Any]:
    """
    Phase C fast, fail-open pre-upload audio screen (30s sample: 15s early + 15s middle)
    using $0 `gemini-decision-1` to catch music loops, dead air, or broken test streams
    before uploading to Releases or burning GPU transcription time.
    """
    if not cfg.screen_audio_quality:
        return {"screened": False, "is_junk": False, "category": "spoken_conversation", "junk_confidence": 0.0, "reason": "disabled"}
    try:
        repo_root_str = str(REPO_ROOT)
        if repo_root_str not in sys.path:
            sys.path.insert(0, repo_root_str)
        try:
            from scripts.gemini_decisions_client import screen_audio_for_junk_with_decisions
        except ImportError:
            script_dir = str(Path(__file__).resolve().parent)
            if script_dir not in sys.path:
                sys.path.insert(0, script_dir)
            from gemini_decisions_client import screen_audio_for_junk_with_decisions

        return screen_audio_for_junk_with_decisions(
            mp3_path,
            title=title,
            duration_secs=duration_secs,
            confidence_threshold=cfg.junk_confidence_threshold,
        )
    except Exception as err:
        log_warning(f"Pre-upload audio screen failed open: {err}")
        return {"screened": False, "is_junk": False, "category": "spoken_conversation", "junk_confidence": 0.0, "reason": "fail_open_exception"}


# ------------------------------------------------------------------------------
# Quarantine & Duplicate Detection
# ------------------------------------------------------------------------------

def load_quarantine_items(quarantine_file: Path) -> list[dict[str, Any]]:
    if not quarantine_file.is_file():
        return []
    try:
        data = json.loads(quarantine_file.read_text(encoding="utf-8"))
        if isinstance(data, dict):
            items = data.get("quarantined_spaces", [])
            return items if isinstance(items, list) else []
        if isinstance(data, list):
            return data
    except Exception as err:
        log_warning(f"Could not parse {quarantine_file}: {err}")
    return []


def get_quarantine_reason(quarantine_file: Path, space_id: str) -> str | None:
    if not space_id:
        return None
    for item in load_quarantine_items(quarantine_file):
        if isinstance(item, dict) and item.get("space_id") == space_id:
            return str(item.get("reason") or "Quarantined space")
    return None


def add_to_quarantine(
    quarantine_file: Path,
    space_id: str,
    url: str,
    reason: str,
    push_changes: bool,
) -> None:
    if not space_id:
        return

    items = load_quarantine_items(quarantine_file)
    if any(isinstance(i, dict) and i.get("space_id") == space_id for i in items):
        return

    items.append(
        {
            "space_id": space_id,
            "url": url,
            "reason": reason,
            "quarantined_at": datetime.now(timezone.utc).isoformat(),
            "permanent": True,
        }
    )

    quarantine_file.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = quarantine_file.with_suffix(".json.tmp")
    tmp_path.write_text(
        json.dumps({"quarantined_spaces": items}, indent=2, ensure_ascii=False) + "\n",
        encoding="utf-8",
    )
    os.replace(tmp_path, quarantine_file)

    if not push_changes:
        return

    _commit_and_push_quarantine(quarantine_file, space_id)


def _commit_and_push_quarantine(quarantine_file: Path, space_id: str) -> None:
    def run_git(*git_args: str) -> subprocess.CompletedProcess[str]:
        return subprocess.run(
            ["git", *git_args],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=30,
            check=False,
        )

    branch = run_git("rev-parse", "--abbrev-ref", "HEAD").stdout.strip()
    if not branch or branch == "HEAD":
        branch = os.environ.get("GITHUB_REF_NAME", "").strip()
    if not branch:
        log_warning("Detached HEAD without GITHUB_REF_NAME; skipping quarantine git push.")
        return

    run_git("config", "user.name", "github-actions[bot]")
    run_git("config", "user.email", "github-actions[bot]@users.noreply.github.com")
    run_git("add", str(quarantine_file))

    diff = run_git("diff", "--cached", "--quiet")
    if diff.returncode == 0:
        return

    commit = run_git("commit", "-m", f"chore(dlq): auto-quarantine dead space {space_id} [skip ci]")
    if commit.returncode != 0:
        log_warning(f"Quarantine commit failed: {commit.stderr.strip()}")
        return

    for attempt in range(1, 4):
        push = run_git("push", "origin", f"HEAD:{branch}")
        if push.returncode == 0:
            return
        log_warning(f"Quarantine push attempt {attempt} failed; rebasing onto origin/{branch}...")
        pull = run_git("pull", "--rebase", "--autostash", "origin", branch)
        if pull.returncode != 0:
            run_git("rebase", "--abort")
            log_warning(f"Quarantine rebase failed: {pull.stderr.strip()}")
            return
        time.sleep(attempt)


def git_tag_exists(space_id: str) -> bool:
    if not space_id:
        return False

    suffix = f"_{space_id}"

    # 1. Local tag check
    local = subprocess.run(
        ["git", "tag", "-l", f"*_{space_id}"],
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    if any(line.strip().endswith(suffix) for line in local.stdout.splitlines()):
        return True

    # 2. Remote tag check (works even under shallow actions/checkout fetch-depth: 1)
    try:
        remote = subprocess.run(
            ["git", "ls-remote", "--tags", "origin", f"*_{space_id}"],
            capture_output=True,
            text=True,
            stdin=subprocess.DEVNULL,
            timeout=20,
            check=False,
        )
        if remote.returncode == 0:
            for line in remote.stdout.splitlines():
                parts = line.split("\t")
                if len(parts) == 2:
                    tag_ref = parts[1].removeprefix("refs/tags/").removesuffix("^{}")
                    if tag_ref.endswith(suffix) or tag_ref == space_id:
                        return True
    except subprocess.TimeoutExpired:
        log_warning("git ls-remote tag check timed out; falling back to GitHub API.")

    return False


# ------------------------------------------------------------------------------
# Flow 0: Pre-Staged Local Audio Upload Release
# ------------------------------------------------------------------------------

def process_staged_release(cfg: Config, gh: GitHubClient) -> int:
    tag = cfg.manual_release_tag
    log_info(f"Processing Staged Local Upload Release: {tag}")

    if not cfg.github_repo:
        log_error("GITHUB_REPOSITORY is required for MANUAL_RELEASE_TAG ingestion.")
        return 1

    prepare_work_dir(cfg.work_dir, cfg.clean_work_dir)

    try:
        rel = gh.get_release_by_tag(tag)
    except Exception as err:
        log_error(f"Could not fetch release for tag {tag}: {err}")
        return 1

    body = rel.get("body") or ""
    title = sanitize_single_line(rel.get("name") or tag)

    m_sid = re.search(r"METADATA::SOURCE_ID::(\S+)", body)
    space_id = m_sid.group(1) if m_sid else (tag.split("_", 1)[1] if "_" in tag else tag)

    m_date = re.search(r"METADATA::EPISODE_DATE::(\d{8})", body)
    ep_date = m_date.group(1) if m_date else (tag[:8] if len(tag) >= 8 and tag[:8].isdigit() else "")

    m_host = re.search(r"METADATA::(?:HOST|HOST_HANDLE)::(\S+)", body)
    host_handle = m_host.group(1).lstrip("@") if m_host else ""

    assets = rel.get("assets") or []
    audio_assets = [
        a for a in assets
        if (a.get("name") or "").lower().endswith(AUDIO_EXTS)
        and not CLIP_PREFIX_RE.match(a.get("name") or "")
    ]
    if not audio_assets:
        log_error(f"No audio asset found on release {tag}")
        return 1

    primary = max(audio_assets, key=lambda a: int(a.get("size") or 0))
    safe_name = os.path.basename(primary["name"])
    if not safe_name:
        log_error(f"Invalid asset filename on release {tag}")
        return 1

    raw_asset_id = str(primary["id"])
    raw_path = cfg.work_dir / safe_name

    log_info(f"Downloading staged asset '{safe_name}' (id={raw_asset_id})...")
    gh.download_asset(primary, raw_path)
    log_info(f"Downloaded staged audio file: {raw_path}")

    needs_release_upload = False
    delete_asset_id = ""

    target_ext = ".m4a" if cfg.audio_format == "m4a" else ".mp3"
    if target_ext == ".m4a":
        if raw_path.suffix.lower() not in (".m4a", ".mp3"):
            dest_audio = cfg.work_dir / f"{raw_path.stem}.m4a"
            package_faststart_m4a(
                src_path=raw_path,
                dest_path=dest_audio,
                bitrate="128k",
                metadata_tags={"title": title, "artist": host_handle, "date": ep_date},
            )
            raw_path.unlink(missing_ok=True)
            mp3_path = dest_audio
            needs_release_upload = True
            delete_asset_id = raw_asset_id
        else:
            mp3_path = raw_path
    elif raw_path.suffix.lower() != ".mp3":
        mp3_path = cfg.work_dir / f"{raw_path.stem}.mp3"
        parallel_transcode_to_mp3(
            src_path=raw_path,
            dest_path=mp3_path,
            bitrate=cfg.audio_bitrate,
            lame_quality=cfg.lame_quality,
            workers=cfg.encode_workers,
            metadata_tags={"title": title, "artist": host_handle, "date": ep_date},
        )
        raw_path.unlink(missing_ok=True)
        needs_release_upload = True
        delete_asset_id = raw_asset_id
    else:
        mp3_path = raw_path

    primary_mp3, all_parts, was_split = validate_and_split_mp3(
        mp3_path,
        cfg.work_dir,
        cfg.max_duration_secs,
        cfg.chunk_secs,
    )
    if was_split:
        needs_release_upload = True
        delete_asset_id = raw_asset_id

    write_github_outputs(
        {
            "mp3_path": str(primary_mp3),
            "part_count": str(len(all_parts)),
            "part_paths_json": json.dumps([str(p) for p in all_parts]),
            "release_tag": tag,
            "space_title": title,
            "space_id": space_id,
            "host_handle": host_handle,
            "episode_date": ep_date,
            "already_exists": "false",
            "deferred": "false",
            "needs_release_upload": "true" if needs_release_upload else "false",
            "delete_asset_id": delete_asset_id,
            "ingest_status": "staged_ready",
            "should_dequeue": "false",
        }
    )
    log_info("Done processing staged local upload.")
    return 0


# ------------------------------------------------------------------------------
# Flow 1: URL / Queue Ingestion
# ------------------------------------------------------------------------------

def read_next_queue_url(queue_file: Path) -> str | None:
    if not queue_file.is_file():
        return None
    for raw_line in queue_file.read_text(encoding="utf-8-sig").splitlines():
        line = re.sub(r"\s+#.*$", "", raw_line).strip()
        if not line or line.startswith("#"):
            continue
        token = line.split()[0]
        if token.startswith(("http://", "https://")):
            return token
        log_warning(f"Skipping non-URL line in {queue_file}: {token[:80]}")
    return None


def detect_platform(url: str) -> str:
    lower = url.lower()
    if "twitter.com" in lower or "x.com" in lower:
        return "Twitter/X Spaces"
    if "youtube.com" in lower or "youtu.be" in lower:
        return "YouTube"
    if "clubhouse.com" in lower:
        return "Clubhouse"
    if "linkedin.com" in lower:
        return "LinkedIn Audio"
    return "Generic URL (yt-dlp will attempt download)"


def extract_id_from_url(url: str) -> str:
    for pattern in (SPACE_URL_RE, YT_URL_RE):
        m = pattern.search(url)
        if m:
            return m.group(1)
    return ""


def probe_metadata(url: str, cookie_args: list[str], info_json_path: Path) -> tuple[dict[str, Any] | None, str]:
    """Single yt-dlp metadata fetch; saves JSON for download reuse and returns (meta, stderr)."""
    cmd = ytdlp_base_args(cookie_args) + [
        "--dump-single-json",
        "--no-playlist",
        "--skip-download",
        "--no-warnings",
        "--socket-timeout", "30",
        url,
    ]
    proc = subprocess.run(
        cmd,
        capture_output=True,
        text=True,
        stdin=subprocess.DEVNULL,
        check=False,
    )
    stderr_text = (proc.stderr or "").strip()
    if proc.returncode != 0 or not (proc.stdout or "").strip():
        return None, stderr_text

    try:
        data = json.loads(proc.stdout)
        if isinstance(data, dict):
            info_json_path.write_text(proc.stdout, encoding="utf-8")
            return data, stderr_text
    except json.JSONDecodeError as err:
        log_warning(f"Failed to decode yt-dlp metadata JSON: {err}")
    return None, stderr_text


def resolve_episode_date(meta: dict[str, Any] | None) -> str:
    if meta:
        for key in ("release_date", "upload_date"):
            val = str(meta.get(key) or "").strip()
            if re.fullmatch(r"\d{8}", val):
                return val
        for ts_key in ("release_timestamp", "timestamp", "epoch"):
            ts = meta.get(ts_key)
            if isinstance(ts, (int, float)) and ts > 0:
                return datetime.fromtimestamp(ts, tz=timezone.utc).strftime("%Y%m%d")
    return datetime.now(timezone.utc).strftime("%Y%m%d")


def _stop_process_tree(proc: subprocess.Popen[str]) -> None:
    """Gracefully terminates a yt-dlp process group/tree so partial live captures stay intact."""
    if proc.poll() is not None:
        return
    try:
        if os.name == "nt":
            try:
                proc.send_signal(signal.CTRL_BREAK_EVENT)
                proc.wait(timeout=8)
                return
            except Exception:
                pass
            subprocess.run(["taskkill", "/F", "/T", "/PID", str(proc.pid)], capture_output=True, check=False)
        else:
            try:
                os.killpg(proc.pid, signal.SIGTERM)
                proc.wait(timeout=8)
                return
            except subprocess.TimeoutExpired:
                os.killpg(proc.pid, signal.SIGKILL)
            except ProcessLookupError:
                return
    except Exception:
        try:
            proc.terminate()
        except Exception:
            pass


def _recover_captured_media(work_dir: Path, path_marker: Path) -> Path | None:
    """Resolves final media from yt-dlp marker, falling back to non-empty audio or .part files."""
    if path_marker.is_file():
        marker_lines = [l.strip() for l in path_marker.read_text(encoding="utf-8").splitlines() if l.strip()]
        if marker_lines:
            candidate = Path(marker_lines[-1])
            if candidate.is_file() and candidate.stat().st_size > 0:
                return candidate

    candidates: list[Path] = []
    for p in work_dir.iterdir():
        if not p.is_file() or p.stat().st_size <= 0:
            continue
        suf = p.suffix.lower()
        if suf in AUDIO_EXTS:
            candidates.append(p)
        elif suf == ".part" and p.with_suffix("").suffix.lower() in AUDIO_EXTS:
            candidates.append(p)

    if not candidates:
        return None

    chosen = sorted(candidates, key=lambda p: p.stat().st_mtime, reverse=True)[0]
    if chosen.suffix.lower() == ".part":
        final_path = chosen.with_suffix("")
        if final_path.exists():
            final_path.unlink()
        chosen.replace(final_path)
        return final_path
    return chosen


def dispatch_live_relay_continuation(
    *,
    repo: str,
    token: str,
    workflow_file: str,
    ref: str,
    space_url: str,
    next_part_number: int,
    max_live_record_secs: int,
    audio_format: str,
    relay_from_run_id: str = "",
) -> tuple[bool, str]:
    """
    Dispatches the next GitHub Actions live-recording runner (Part N+1) with a
    short overlap before Part N stops so zero audio is dropped on marathon Spaces.
    """
    if not (repo and token and space_url):
        return False, "Missing repo, token, or space_url for relay handoff."
    api_url = f"https://api.github.com/repos/{repo}/actions/workflows/{workflow_file}/dispatches"
    max_live_minutes = str(max(1, int(round(max_live_record_secs / 60)))) if max_live_record_secs > 0 else "315"
    payload = {
        "ref": ref or "master",
        "inputs": {
            "space_url": space_url,
            "record_live": True,
            "max_live_minutes": max_live_minutes,
            "part_number": str(next_part_number),
            "relay_from_run_id": str(relay_from_run_id or os.environ.get("GITHUB_RUN_ID", "")),
            "audio_format": audio_format if audio_format in ("mp3", "m4a") else "m4a",
        },
    }
    req = urllib.request.Request(
        api_url,
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "Authorization": f"Bearer {token}",
            "Accept": "application/vnd.github+json",
            "X-GitHub-Api-Version": "2022-11-28",
            "Content-Type": "application/json",
            "User-Agent": "SpacePipe-LiveRelay/1.0",
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            if resp.status in (200, 201, 202, 204):
                return True, f"Dispatched Part {next_part_number} (HTTP {resp.status})"
            return False, f"Unexpected HTTP {resp.status}"
    except Exception as exc:
        return False, str(exc)


def run_ytdlp_download(
    url: str,
    cookie_args: list[str],
    work_dir: Path,
    live_status: str,
    concurrent_fragments: int,
    episode_date: str,
    space_id: str,
    info_json_path: Path | None,
    max_live_record_secs: int = 0,
    handoff_overlap_secs: int = DEFAULT_HANDOFF_OVERLAP_SECS,
    on_live_handoff=None,
    stopped_by_limit_out: threading.Event | None = None,
) -> tuple[int, Path | None, str]:
    """
    Download native audio via yt-dlp with high fragment concurrency, skipping
    yt-dlp's single-core MP3 postprocessor so Python can encode across all cores.
    When live_status == 'is_live' and max_live_record_secs > 0, optionally fires
    `on_live_handoff()` shortly before the cap (overlapping runner startup) and
    stops capture cleanly before the limit, recovering any partial audio stream.
    """
    fd, path_marker_name = tempfile.mkstemp(prefix="spacepipe_outpath_", suffix=".txt")
    os.close(fd)
    path_marker = Path(path_marker_name)

    timer: threading.Timer | None = None
    handoff_timer: threading.Timer | None = None
    stopped_by_limit = stopped_by_limit_out if stopped_by_limit_out is not None else threading.Event()

    try:
        if live_status == "is_live":
            mode_args = ["--hls-use-mpegts", "--fragment-retries", "infinite"]
        else:
            mode_args = [
                "--concurrent-fragments", str(concurrent_fragments),
                "--fragment-retries", "8",
            ]

        if space_id:
            output_tmpl = str(work_dir / f"{episode_date}_{space_id}_%(title).120B.%(ext)s")
        else:
            output_tmpl = str(work_dir / f"{episode_date}_%(id)s_%(title).120B.%(ext)s")

        cmd = ytdlp_base_args(cookie_args) + [
            *mode_args,
            "-f", "bestaudio/best",
            "--retries", "5",
            "--socket-timeout", "30",
            "--no-playlist",
            "--no-simulate",
            "--restrict-filenames",
            "--write-thumbnail",
            "--convert-thumbnails", "jpg",
            "--print-to-file", "after_move:filepath", str(path_marker),
            "--output", output_tmpl,
        ]

        if info_json_path and info_json_path.is_file() and live_status != "is_live":
            cmd.extend(["--load-info-json", str(info_json_path)])
        else:
            cmd.append(url)

        popen_kwargs: dict[str, Any] = {
            "stdout": subprocess.PIPE,
            "stderr": subprocess.STDOUT,
            "text": True,
            "stdin": subprocess.DEVNULL,
            "bufsize": 1,
        }
        if os.name == "nt":
            popen_kwargs["creationflags"] = subprocess.CREATE_NEW_PROCESS_GROUP
        else:
            popen_kwargs["start_new_session"] = True

        captured_lines: list[str] = []
        proc = subprocess.Popen(cmd, **popen_kwargs)

        if live_status == "is_live" and max_live_record_secs > 0:
            def _on_live_limit() -> None:
                stopped_by_limit.set()
                log_warning(
                    f"Live recording reached safety time limit ({max_live_record_secs}s). "
                    "Stopping yt-dlp cleanly before runner timeout..."
                )
                _stop_process_tree(proc)

            timer = threading.Timer(float(max_live_record_secs), _on_live_limit)
            timer.daemon = True
            timer.start()

            if on_live_handoff is not None and max_live_record_secs > 10:
                overlap = min(max(1, handoff_overlap_secs), max(1, max_live_record_secs // 2))
                handoff_delay = max(1, max_live_record_secs - overlap)

                def _on_handoff() -> None:
                    if proc.poll() is not None:
                        return
                    log_info(
                        f"Live recording still active at {handoff_delay}s "
                        f"({overlap}s before stop) — triggering seamless relay handoff..."
                    )
                    try:
                        on_live_handoff()
                    except Exception as exc:
                        log_warning(f"Relay handoff callback failed: {exc}")

                handoff_timer = threading.Timer(float(handoff_delay), _on_handoff)
                handoff_timer.daemon = True
                handoff_timer.start()

        assert proc.stdout is not None
        for line in proc.stdout:
            sys.stdout.write(line)
            sys.stdout.flush()
            captured_lines.append(line)
        returncode = proc.wait()

        media_path = _recover_captured_media(work_dir, path_marker)
        if stopped_by_limit.is_set() and media_path is not None and media_path.stat().st_size > 0:
            log_info(
                f"Recovered live capture after time-limit stop: {media_path.name} "
                f"({media_path.stat().st_size} bytes); proceeding to MP3 encode & upload."
            )
            return 0, media_path, ""

        error_lines = [l.strip() for l in captured_lines if "error:" in l.lower()]
        err_summary = " ".join(error_lines[:2])
        return returncode, media_path, err_summary
    finally:
        if handoff_timer is not None:
            handoff_timer.cancel()
        if timer is not None:
            timer.cancel()
        path_marker.unlink(missing_ok=True)


def download_media_with_fallbacks(
    *,
    url: str,
    cookie_args: list[str],
    work_dir: Path,
    live_status: str,
    concurrent_fragments: int,
    episode_date: str,
    space_id: str,
    info_json_path: Path | None,
    max_live_record_secs: int,
    handoff_overlap_secs: int = DEFAULT_HANDOFF_OVERLAP_SECS,
    on_live_handoff=None,
    stopped_by_limit_out: threading.Event | None = None,
    runner=None,
    sleep_fn=time.sleep,
) -> tuple[int, Path | None, str]:
    """
    3-tier automatic retry & fallback ladder for outside-service download glitches:
      1. Fast path: cached info.json + high fragment concurrency + cookies.
      2. Transient fallback A: fresh URL (drop stale signed URLs) + reduced concurrency (4) after 3s backoff.
      3. Transient fallback B: sequential mode (concurrency=1) + cookie-less retry (recovers from expired X cookies
         on public replays) after 6s backoff.
    Stops immediately without retrying on permanent errors (deleted/private/access-denied Spaces).
    """
    dl_runner = runner or run_ytdlp_download
    extra_kw: dict[str, Any] = {}
    if runner is None:
        extra_kw = {
            "handoff_overlap_secs": handoff_overlap_secs,
            "on_live_handoff": on_live_handoff,
            "stopped_by_limit_out": stopped_by_limit_out,
        }
    used_cached_info = bool(info_json_path and info_json_path.is_file() and live_status != "is_live")
    rc, media_path, dl_error = dl_runner(
        url=url,
        cookie_args=cookie_args,
        work_dir=work_dir,
        live_status=live_status,
        concurrent_fragments=concurrent_fragments,
        episode_date=episode_date,
        space_id=space_id,
        info_json_path=info_json_path if used_cached_info else None,
        max_live_record_secs=max_live_record_secs,
        **extra_kw,
    )
    if (rc == 0 and media_path is not None) or PERMANENT_ERROR_RE.search(dl_error or ""):
        return rc, media_path, dl_error

    # Attempt 2: drop cached info.json + step down fragment concurrency to survive CDN throttling
    low_conc = min(4, max(1, concurrent_fragments))
    log_warning(f"Download attempt 1 failed transiently; retrying fresh URL with concurrent_fragments={low_conc}...")
    sleep_fn(3)
    rc, media_path, dl_error = dl_runner(
        url=url,
        cookie_args=cookie_args,
        work_dir=work_dir,
        live_status=live_status,
        concurrent_fragments=low_conc,
        episode_date=episode_date,
        space_id=space_id,
        info_json_path=None,
        max_live_record_secs=max_live_record_secs,
        **extra_kw,
    )
    if (rc == 0 and media_path is not None) or PERMANENT_ERROR_RE.search(dl_error or ""):
        return rc, media_path, dl_error

    # Attempt 3: sequential download (and drop cookies if cookies were used, in case X session expired)
    fallback_cookies = [] if cookie_args else cookie_args
    log_warning(
        "Download attempt 2 failed transiently; retrying sequential mode"
        + (" without cookies..." if cookie_args else "...")
    )
    sleep_fn(6)
    return dl_runner(
        url=url,
        cookie_args=fallback_cookies,
        work_dir=work_dir,
        live_status=live_status,
        concurrent_fragments=1,
        episode_date=episode_date,
        space_id=space_id,
        info_json_path=None,
        max_live_record_secs=max_live_record_secs,
        **extra_kw,
    )


def process_url_ingest(cfg: Config, gh: GitHubClient) -> int:
    is_queue_run = not bool(cfg.manual_url)
    dequeue_flag = "true" if is_queue_run else "false"

    # 1. Determine input source
    if cfg.manual_url:
        log_info("Using Manual URL from Workflow Input")
        target_url = cfg.manual_url
    else:
        if not cfg.queue_file.is_file():
            log_notice(f"Queue file {cfg.queue_file} not found — nothing to ingest.")
            write_github_outputs(
                {
                    "already_exists": "true",
                    "ingest_status": "empty_queue",
                    "should_dequeue": "false",
                }
            )
            return 0
        target_url = read_next_queue_url(cfg.queue_file) or ""
        if not target_url:
            log_notice(f"Queue file {cfg.queue_file} is empty — nothing to ingest.")
            write_github_outputs(
                {
                    "already_exists": "true",
                    "ingest_status": "empty_queue",
                    "should_dequeue": "false",
                    "queue_file": cfg.queue_file.name,
                }
            )
            return 0
        write_github_outputs({"queue_file": cfg.queue_file.name})

    log_info(f"Processing URL: {target_url}")
    log_info(f"Platform detected: {detect_platform(target_url)}")

    # Pre-probe Quarantine & Duplicate Checks via URL-extracted ID (avoids yt-dlp calls on known duplicates)
    pre_space_id = extract_id_from_url(target_url)
    if pre_space_id:
        log_info("--- Pre-probe quarantine & duplicate check ---")
        log_info(f"Extracted Source ID from URL: {pre_space_id}")
        q_reason = get_quarantine_reason(cfg.quarantine_file, pre_space_id)
        if q_reason:
            log_warning(f"Source {pre_space_id} is quarantined ({q_reason}) — skipping ingest.")
            write_github_outputs(
                {
                    "already_exists": "true",
                    "deferred": "false",
                    "space_id": pre_space_id,
                    "quarantined": "true",
                    "ingest_status": "quarantined",
                    "should_dequeue": dequeue_flag,
                }
            )
            return 0

        if cfg.part_number == 1 and git_tag_exists(pre_space_id):
            log_warning(f"Source {pre_space_id} is already tagged in git — skipping to avoid duplicate.")
            write_github_outputs(
                {
                    "already_exists": "true",
                    "deferred": "false",
                    "space_id": pre_space_id,
                    "ingest_status": "duplicate",
                    "should_dequeue": dequeue_flag,
                }
            )
            return 0

        if cfg.part_number == 1 and gh.configured and gh.release_exists_for_source_id(pre_space_id):
            log_warning(f"Source {pre_space_id} is already in GitHub Releases — skipping to avoid duplicate.")
            write_github_outputs(
                {
                    "already_exists": "true",
                    "deferred": "false",
                    "space_id": pre_space_id,
                    "ingest_status": "duplicate",
                    "should_dequeue": dequeue_flag,
                }
            )
            return 0

    with build_cookie_args() as cookie_args:
        fd, info_tmp_name = tempfile.mkstemp(prefix="spacepipe_info_", suffix=".json")
        os.close(fd)
        info_json_path = Path(info_tmp_name)

        try:
            # 2. Single metadata probe (replaces 3 separate yt-dlp calls)
            log_info("--- Metadata probe & duplicate check ---")
            meta, probe_stderr = probe_metadata(target_url, cookie_args, info_json_path)
            if meta is None:
                info_json_path.unlink(missing_ok=True)

            space_id = str((meta or {}).get("id") or "").strip() or pre_space_id
            host_handle = sanitize_single_line(str((meta or {}).get("uploader_id") or "")).lstrip("@")
            live_status = str((meta or {}).get("live_status") or "unknown").strip()

            # 3. Post-probe Quarantine & Duplicate Checks (if URL didn't reveal ID pre-probe)
            if space_id and space_id != pre_space_id:
                log_info(f"Source ID: {space_id}")

                q_reason = get_quarantine_reason(cfg.quarantine_file, space_id)
                if q_reason:
                    log_warning(f"Source {space_id} is quarantined ({q_reason}) — skipping ingest.")
                    write_github_outputs(
                        {
                            "already_exists": "true",
                            "deferred": "false",
                            "space_id": space_id,
                            "quarantined": "true",
                            "ingest_status": "quarantined",
                            "should_dequeue": dequeue_flag,
                        }
                    )
                    return 0

                if cfg.part_number == 1 and git_tag_exists(space_id):
                    log_warning(f"Source {space_id} is already tagged in git — skipping to avoid duplicate.")
                    write_github_outputs(
                        {
                            "already_exists": "true",
                            "deferred": "false",
                            "space_id": space_id,
                            "ingest_status": "duplicate",
                            "should_dequeue": dequeue_flag,
                        }
                    )
                    return 0

                if cfg.part_number == 1 and gh.configured:
                    if gh.release_exists_for_source_id(space_id):
                        log_warning(f"Source {space_id} is already in GitHub Releases — skipping to avoid duplicate.")
                        write_github_outputs(
                            {
                                "already_exists": "true",
                                "deferred": "false",
                                "space_id": space_id,
                                "ingest_status": "duplicate",
                                "should_dequeue": dequeue_flag,
                            }
                        )
                        return 0
                    log_info("No duplicate found — proceeding.")
                else:
                    log_notice("No GitHub context — skipping Releases API duplicate check.")
            elif not space_id:
                log_notice("Could not extract source ID — skipping duplicate check.")
            log_info("--- End duplicate check ---")

            # 4. Live Broadcast Gate
            log_info(f"Live status: {live_status} (RECORD_LIVE={str(cfg.record_live).lower()})")
            if live_status == "is_live" and not cfg.record_live:
                log_warning("Space is currently broadcasting live. Automated live ingestion is disabled.")
                log_notice("Ingestion deferred until broadcast concludes.")
                write_github_outputs(
                    {
                        "already_exists": "false",
                        "deferred": "true",
                        "space_id": space_id,
                        "ingest_status": "deferred_live",
                        "should_dequeue": "false",
                    }
                )
                return 0

            if live_status == "is_upcoming" and not cfg.record_live:
                log_warning("Space is scheduled/upcoming. Ingestion deferred until broadcast completes.")
                write_github_outputs(
                    {
                        "already_exists": "false",
                        "deferred": "true",
                        "space_id": space_id,
                        "ingest_status": "deferred_upcoming",
                        "should_dequeue": "false",
                    }
                )
                return 0

            if live_status == "is_live" and cfg.record_live:
                log_info(
                    f"Manual live capture requested: proceeding to record live broadcast "
                    f"(max_live_record_secs={cfg.max_live_record_secs})."
                )

            # 5. Prepare Work Dir & Download Native Audio
            prepare_work_dir(cfg.work_dir, cfg.clean_work_dir)
            episode_date = resolve_episode_date(meta)

            log_info(
                f"Starting download (concurrent_fragments={cfg.concurrent_fragments}, "
                f"part_number={cfg.part_number}/{cfg.max_relay_parts})..."
            )
            stopped_by_limit_evt = threading.Event()
            relay_fired_evt = threading.Event()

            def _trigger_relay_continuation() -> None:
                if relay_fired_evt.is_set():
                    return
                relay_fired_evt.set()
                next_part = cfg.part_number + 1
                if next_part > cfg.max_relay_parts:
                    log_warning(
                        f"Reached MAX_RELAY_PARTS safety ceiling ({cfg.max_relay_parts}); "
                        "not dispatching further live relay runners."
                    )
                    return
                ok_relay, relay_msg = dispatch_live_relay_continuation(
                    repo=cfg.github_repo,
                    token=cfg.github_token,
                    workflow_file=cfg.ingest_workflow_file,
                    ref=cfg.github_ref_name,
                    space_url=target_url,
                    next_part_number=next_part,
                    max_live_record_secs=cfg.max_live_record_secs,
                    audio_format=cfg.audio_format,
                )
                if ok_relay:
                    log_info(f"Seamless live relay armed: {relay_msg}")
                else:
                    log_warning(f"Could not dispatch live relay Part {next_part}: {relay_msg}")

            handoff_cb = (
                _trigger_relay_continuation
                if (live_status == "is_live" and cfg.record_live and gh.configured and cfg.max_live_record_secs > 0)
                else None
            )

            rc, raw_media_path, dl_error = download_media_with_fallbacks(
                url=target_url,
                cookie_args=cookie_args,
                work_dir=cfg.work_dir,
                live_status=live_status,
                concurrent_fragments=cfg.concurrent_fragments,
                episode_date=episode_date,
                space_id=space_id,
                info_json_path=info_json_path,
                max_live_record_secs=cfg.max_live_record_secs,
                handoff_overlap_secs=cfg.handoff_overlap_secs,
                on_live_handoff=handoff_cb,
                stopped_by_limit_out=stopped_by_limit_evt,
            )

            # 6. Verify Output & Auto-Quarantine Permanent Failures
            if rc != 0 or raw_media_path is None:
                combined_err = dl_error or probe_stderr or "Unknown download error"
                if PERMANENT_ERROR_RE.search(combined_err):
                    clean_err = re.sub(r".*ERROR:\s*(?:\[[^\]]+\])?\s*", "", combined_err, flags=re.IGNORECASE)[:120]
                    log_warning(f"Source {space_id or target_url} is permanently unavailable: {clean_err}. Quarantining.")
                    add_to_quarantine(
                        cfg.quarantine_file,
                        space_id=space_id,
                        url=target_url,
                        reason=clean_err,
                        push_changes=gh.configured,
                    )
                    write_github_outputs(
                        {
                            "already_exists": "true",
                            "space_id": space_id,
                            "quarantined": "true",
                            "ingest_status": "quarantined",
                            "should_dequeue": dequeue_flag,
                        }
                    )
                    return 0

                log_error(f"Download failed and no audio file was generated: {combined_err}")
                return 1

            log_info(f"Downloaded native audio: {raw_media_path}")

            # 7. Deterministic Metadata + Parallel Multi-Core MP3 Transcode
            raw_title = (meta or {}).get("title") or ""
            space_title = sanitize_single_line(str(raw_title))
            if not space_title:
                stem = raw_media_path.stem
                prefix = f"{episode_date}_{space_id}_" if space_id else f"{episode_date}_"
                space_title = stem.removeprefix(prefix) or stem

            thumb_path = find_sidecar_thumbnail(raw_media_path)
            target_ext = ".m4a" if cfg.audio_format == "m4a" else ".mp3"
            if target_ext == ".m4a":
                if raw_media_path.suffix.lower() == ".mp3":
                    # Native MP3 source (e.g. SoundCloud/podcast feed): avoid lossy MP3->AAC re-encode
                    mp3_path = raw_media_path
                else:
                    dest_audio = raw_media_path.with_suffix(".m4a")
                    if dest_audio == raw_media_path:
                        dest_audio = raw_media_path.with_name(f"{raw_media_path.stem}_faststart.m4a")
                    package_faststart_m4a(
                        src_path=raw_media_path,
                        dest_path=dest_audio,
                        bitrate="128k",
                        thumbnail_path=thumb_path,
                        metadata_tags={
                            "title": space_title,
                            "artist": host_handle,
                            "date": episode_date,
                        },
                    )
                    if dest_audio != raw_media_path:
                        final_m4a = raw_media_path.with_suffix(".m4a")
                        raw_media_path.unlink(missing_ok=True)
                        if dest_audio != final_m4a:
                            os.replace(dest_audio, final_m4a)
                            dest_audio = final_m4a
                    mp3_path = dest_audio
            elif raw_media_path.suffix.lower() != ".mp3":
                mp3_path = raw_media_path.with_suffix(".mp3")
                parallel_transcode_to_mp3(
                    src_path=raw_media_path,
                    dest_path=mp3_path,
                    bitrate=cfg.audio_bitrate,
                    lame_quality=cfg.lame_quality,
                    workers=cfg.encode_workers,
                    thumbnail_path=thumb_path,
                    metadata_tags={
                        "title": space_title,
                        "artist": host_handle,
                        "date": episode_date,
                    },
                )
                raw_media_path.unlink(missing_ok=True)
            else:
                mp3_path = raw_media_path

            if thumb_path and thumb_path.exists():
                thumb_path.unlink(missing_ok=True)

            log_info(f"Successfully created: {mp3_path}")

            # 7.5. Phase C Pre-Upload Junk Audio Screen (30s early+middle sample via $0 gemini-decision-1, fail-open)
            base_tag = f"{episode_date}_{space_id}" if space_id else f"{episode_date}_{int(time.time() * 1000)}"
            release_tag = f"{base_tag}_part{cfg.part_number}" if cfg.part_number > 1 else base_tag
            if cfg.part_number > 1 and f"(Part {cfg.part_number})" not in space_title:
                space_title = f"{space_title} (Part {cfg.part_number})"
            elif cfg.part_number == 1 and stopped_by_limit_evt.is_set() and "(Part 1)" not in space_title:
                space_title = f"{space_title} (Part 1)"
            mp3_duration = probe_duration_secs(mp3_path)
            screen_res = screen_audio_pre_upload(
                mp3_path,
                title=space_title,
                duration_secs=mp3_duration,
                cfg=cfg,
            )
            if screen_res.get("is_junk"):
                j_cat = str(screen_res.get("category") or "junk")
                j_conf = float(screen_res.get("junk_confidence") or 0.0)
                log_warning(
                    f"Pre-upload audio screen flagged '{space_title}' ({release_tag}) as {j_cat} "
                    f"(confidence={j_conf:.3f} >= {cfg.junk_confidence_threshold:.2f}). "
                    "Skipping release upload and GPU transcription."
                )
                mp3_path.unlink(missing_ok=True)
                write_github_outputs(
                    {
                        "already_exists": "true",
                        "deferred": "false",
                        "release_tag": release_tag,
                        "space_title": space_title,
                        "space_id": space_id,
                        "host_handle": host_handle,
                        "episode_date": episode_date,
                        "junk_screened": "true",
                        "junk_category": j_cat,
                        "junk_confidence": f"{j_conf:.3f}",
                        "needs_release_upload": "false",
                        "ingest_status": "screened_junk",
                        "should_dequeue": dequeue_flag,
                    }
                )
                return 0
            if screen_res.get("screened"):
                log_info(
                    f"Pre-upload audio screen passed: category={screen_res.get('category')} "
                    f"(junk_prob={float(screen_res.get('junk_confidence') or 0.0):.3f})."
                )

            # 8. Validate & Split if > 10h (default max_duration_secs = 36000s)
            primary_mp3, all_parts, _ = validate_and_split_mp3(
                mp3_path,
                cfg.work_dir,
                cfg.max_duration_secs,
                cfg.chunk_secs,
            )

            write_github_outputs(
                {
                    "mp3_path": str(primary_mp3),
                    "part_count": str(len(all_parts)),
                    "part_paths_json": json.dumps([str(p) for p in all_parts]),
                    "release_tag": release_tag,
                    "space_title": space_title,
                    "space_id": space_id,
                    "host_handle": host_handle,
                    "episode_date": episode_date,
                    "already_exists": "false",
                    "deferred": "false",
                    "junk_screened": "false",
                    "needs_release_upload": "true",
                    "delete_asset_id": "",
                    "ingest_status": "ingested",
                    "should_dequeue": dequeue_flag,
                }
            )
            log_info("Done.")
            return 0
        finally:
            info_json_path.unlink(missing_ok=True)


def main() -> int:
    cfg = Config.from_env()
    gh = GitHubClient(repo=cfg.github_repo, token=cfg.github_token)

    try:
        if cfg.manual_release_tag:
            return process_staged_release(cfg, gh)
        return process_url_ingest(cfg, gh)
    except Exception as err:
        log_error(f"Unhandled ingest error: {err}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
