#!/usr/bin/env python3
"""
scripts/warm_radar_slices_to_r2.py

Pre-cuts and uploads all Investigative Radar contradiction pairing audio clips
to both local `.cache/slices/` and Cloudflare R2 (`slices/slice_<hash>.mp3`)
using the exact SHA-256 slice key formula from `server/audioProxy.ts`.
"""

from __future__ import annotations

import argparse
import concurrent.futures
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.upload_slice_to_r2 import DEFAULT_BUCKET, upload_slice

KG_PATH = ROOT_DIR / "public" / "transcripts" / "investigative_knowledge_graph.json"
SUMMARY_PATH = ROOT_DIR / "public" / "transcripts" / "transcripts_summary_index.json"
SLICES_CACHE_DIR = ROOT_DIR / ".cache" / "slices"
MAX_SLICE_DURATION = 300.0
R2_CDN_BASE = (os.environ.get("R2_PUBLIC_BASE_URL") or "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev").rstrip("/")


def find_ffmpeg() -> str:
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
    return "ffmpeg"


def parse_time_window(tw: Optional[str]) -> Optional[Tuple[float, float]]:
    if not tw:
        return None
    clean = re.sub(r"[\u2013\u2014]", "-", tw).strip()
    parts = [s.strip() for s in clean.split("-")]
    if len(parts) < 2:
        return None

    def to_sec(s: str) -> float:
        m = re.match(r"^([\d.]+)\s*s?$", s, re.I)
        if m and ":" not in s:
            return float(m.group(1))
        sub = [int(n) for n in s.split(":")]
        if len(sub) == 3:
            return float(sub[0] * 3600 + sub[1] * 60 + sub[2])
        if len(sub) == 2:
            return float(sub[0] * 60 + sub[1])
        return 0.0

    try:
        st = to_sec(parts[0])
        en = to_sec(parts[1])
    except ValueError:
        return None
    if en <= st:
        return None
    return st, en


def format_time_window_from_secs(start_sec: Any, end_sec: Any) -> Optional[str]:
    if not isinstance(start_sec, (int, float)) or start_sec < 0:
        return None
    safe_end = float(end_sec) if (isinstance(end_sec, (int, float)) and end_sec > start_sec) else float(start_sec) + 12.0

    def fmt(s: float) -> str:
        t = max(0, int(s))
        h, m, sec = t // 3600, (t % 3600) // 60, t % 60
        return f"{h}:{m:02d}:{sec:02d}" if h > 0 else f"{m}:{sec:02d}"

    return f"{fmt(float(start_sec))} - {fmt(safe_end)}"


def get_slice_key(target: str, safe_start: float, safe_end: float) -> str:
    raw = f"{target}_{safe_start:.2f}_{safe_end:.2f}".encode("utf-8")
    return hashlib.sha256(raw).hexdigest()[:16]


def r2_slice_exists(slice_filename: str) -> bool:
    url = f"{R2_CDN_BASE}/slices/{slice_filename}"
    try:
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
        with urllib.request.urlopen(req, timeout=8) as resp:
            return resp.status == 200
    except Exception:
        return False


def collect_radar_slice_jobs(include_all_quotes: bool = False) -> List[Dict[str, Any]]:
    kg = json.loads(KG_PATH.read_text(encoding="utf-8"))
    summary = json.loads(SUMMARY_PATH.read_text(encoding="utf-8")) if SUMMARY_PATH.exists() else []
    audio_map = {it["release_tag"]: it["audio_url"] for it in summary if it.get("release_tag") and it.get("audio_url")}
    dur_map = {it["release_tag"]: float(it["duration_sec"]) for it in summary if it.get("release_tag") and it.get("duration_sec")}
    quotes_map = {q["quote_id"]: q for q in kg.get("quotes", []) if q.get("quote_id")}

    jobs_by_key: Dict[str, Dict[str, Any]] = {}

    def add_job(label: str, url: str, rng: Tuple[float, float], ep_duration: Optional[float] = None) -> None:
        safe_start = max(0.0, float(rng[0]))
        dur = min(MAX_SLICE_DURATION, max(0.2, float(rng[1]) - safe_start))
        safe_end = safe_start + dur
        key = get_slice_key(url, safe_start, safe_end)
        if key not in jobs_by_key:
            jobs_by_key[key] = {
                "label": label,
                "url": url,
                "start": safe_start,
                "end": safe_end,
                "duration": dur,
                "episode_duration": ep_duration,
                "key": key,
                "filename": f"slice_{key}.mp3",
            }

    for p in kg.get("contradiction_pairings", []):
        pid = p.get("pairing_id", "PAIR")
        for side in ("pre_fallout", "post_fallout"):
            meta = p.get(side) or {}
            qid = meta.get("quote_id")
            rq = quotes_map.get(qid) if qid else None
            tag = (rq or {}).get("release_tag") or meta.get("episode_tag") or ""
            tw = (rq or {}).get("time_window") or format_time_window_from_secs(meta.get("start_sec"), meta.get("end_sec"))
            url = audio_map.get(tag) or meta.get("audio_url") or ""
            rng = parse_time_window(tw)
            if url and rng:
                add_job(f"{pid}:{side}", url, rng, dur_map.get(tag))

    if include_all_quotes:
        for q in kg.get("quotes", []):
            tag = q.get("release_tag") or ""
            url = audio_map.get(tag) or ""
            rng = parse_time_window(q.get("time_window"))
            if url and rng:
                add_job(q.get("quote_id") or tag, url, rng, dur_map.get(tag))

    return list(jobs_by_key.values())


_META_CACHE: Dict[str, Tuple[str, int]] = {}


def _resolve_audio_meta(url: str) -> Optional[Tuple[str, int]]:
    if url in _META_CACHE:
        return _META_CACHE[url]
    try:
        req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
        with urllib.request.urlopen(req, timeout=15) as resp:
            final_url = resp.geturl() or url
            cl = int(resp.headers.get("Content-Length") or 0)
            if cl > 0:
                _META_CACHE[url] = (final_url, cl)
                return final_url, cl
    except Exception:
        pass
    return None


def _download_byte_range_chunk(url: str, start_sec: float, duration_sec: float, ep_duration: Optional[float]) -> Optional[bytes]:
    meta = _resolve_audio_meta(url)
    if not meta:
        return None
    final_url, total_bytes = meta
    if ep_duration and ep_duration > 30.0:
        bps = max(4000.0, min(64000.0, total_bytes / float(ep_duration)))
    else:
        bps = 20000.0
    b0 = max(0, int((start_sec - 1.0) * bps))
    b1 = min(total_bytes - 1, int((start_sec + duration_sec + 2.0) * bps))
    if b1 <= b0 + 2048:
        return None
    try:
        req = urllib.request.Request(
            final_url,
            headers={
                "User-Agent": "SpacePipe-WarmCache/1.0",
                "Range": f"bytes={b0}-{b1}",
            },
        )
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = resp.read()
        return data if len(data) > 2048 else None
    except Exception:
        return None


def warm_single_slice(job: Dict[str, Any], ffmpeg_bin: str, force: bool = False) -> Tuple[str, str]:
    SLICES_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    filename = job["filename"]
    local_path = SLICES_CACHE_DIR / filename
    r2_key = f"slices/{filename}"

    has_local = local_path.is_file() and local_path.stat().st_size > 1024
    has_r2 = False if force else r2_slice_exists(filename)

    if has_local and has_r2:
        return job["label"], "already_warm"

    if not has_local and has_r2:
        # Pull from R2 into local cache so localhost hits disk in 0ms
        try:
            req = urllib.request.Request(f"{R2_CDN_BASE}/{r2_key}", headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
            with urllib.request.urlopen(req, timeout=20) as resp:
                data = resp.read()
            if len(data) > 1024:
                local_path.write_bytes(data)
                return job["label"], "pulled_from_r2"
        except Exception:
            pass

    if not has_local:
        tmp_raw = SLICES_CACHE_DIR / f"tmp_raw_{job['key']}_{os.getpid()}.mp3"
        tmp_path = SLICES_CACHE_DIR / f"tmp_warm_{job['key']}_{os.getpid()}.mp3"
        try:
            raw_chunk = _download_byte_range_chunk(
                job["url"], job["start"], job["duration"], job.get("episode_duration")
            )
            if raw_chunk:
                tmp_raw.write_bytes(raw_chunk)
                cmd = [
                    ffmpeg_bin,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel", "error",
                    "-i", str(tmp_raw),
                    "-t", f"{job['duration']:.2f}",
                    "-vn",
                    "-sn",
                    "-dn",
                    "-c:a", "libmp3lame",
                    "-b:a", "128k",
                    "-y",
                    str(tmp_path),
                ]
            else:
                cmd = [
                    ffmpeg_bin,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel", "error",
                    "-ss", f"{job['start']:.2f}",
                    "-i", job["url"],
                    "-t", f"{job['duration']:.2f}",
                    "-vn",
                    "-sn",
                    "-dn",
                    "-c:a", "libmp3lame",
                    "-b:a", "128k",
                    "-y",
                    str(tmp_path),
                ]
            res = subprocess.run(cmd, capture_output=True, text=True, timeout=60)
            if res.returncode != 0 or not tmp_path.is_file() or tmp_path.stat().st_size <= 1024:
                err_msg = (res.stderr or "").strip()[:160]
                return job["label"], f"ffmpeg_failed ({err_msg or f'rc={res.returncode}'})"
            os.replace(tmp_path, local_path)
        except Exception as err:
            return job["label"], f"ffmpeg_error ({err})"
        finally:
            tmp_raw.unlink(missing_ok=True)
            tmp_path.unlink(missing_ok=True)

    if not has_r2:
        ok = upload_slice(str(local_path), r2_key, bucket=DEFAULT_BUCKET)
        if not ok:
            return job["label"], "cut_local_only_r2_failed"

    return job["label"], "warmed_and_uploaded"


def main() -> int:
    parser = argparse.ArgumentParser(description="Pre-warm Investigative Radar audio slices into local cache + Cloudflare R2")
    parser.add_argument("--all-quotes", action="store_true", help="Also warm Tab 2 curated quotes (not just Tab 1 pairings)")
    parser.add_argument("--workers", type=int, default=4, help="Parallel FFmpeg/R2 workers (default 4)")
    parser.add_argument("--force", action="store_true", help="Re-check and re-upload even if present in R2")
    args = parser.parse_args()

    ffmpeg_bin = find_ffmpeg()
    jobs = collect_radar_slice_jobs(include_all_quotes=args.all_quotes)
    print(f"[*] Warming {len(jobs)} Investigative Radar audio slice(s) using {args.workers} workers...", flush=True)

    counts: Dict[str, int] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futs = [pool.submit(warm_single_slice, job, ffmpeg_bin, args.force) for job in jobs]
        for fut in concurrent.futures.as_completed(futs):
            label, status = fut.result()
            bucket = status.split(" ", 1)[0]
            counts[bucket] = counts.get(bucket, 0) + 1
            print(f"  [{status}] {label}", flush=True)

    print(f"[✓] Warm-up complete: {counts}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
