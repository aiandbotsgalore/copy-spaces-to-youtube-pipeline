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
import urllib.error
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


MARATHON_PART_SECONDS = 36000.0


def resolve_marathon_part_target(url: str, start_sec: float) -> Tuple[str, float]:
    """Remaps >=10h offsets on `_Part1.mp3` marathon releases to `_PartN.mp3` + local offset."""
    if start_sec < MARATHON_PART_SECONDS:
        return url, start_sec
    if not re.search(r"_Part1\.mp3(?:[?#].*)?$", url, re.I):
        return url, start_sec
    part_idx = int(start_sec // MARATHON_PART_SECONDS) + 1
    local_start = start_sec - (part_idx - 1) * MARATHON_PART_SECONDS
    rewritten = re.sub(r"_Part1(\.mp3)(?=[?#]|$)", f"_Part{part_idx}\\1", url, flags=re.I)
    return rewritten, local_start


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
        dl_url, local_start = resolve_marathon_part_target(url, safe_start)
        if key not in jobs_by_key:
            jobs_by_key[key] = {
                "label": label,
                "url": url,
                "download_url": dl_url,
                "start": safe_start,
                "local_start": local_start,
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


def _download_episode_mp3(url: str, dest: Path, connections: int = 8) -> bool:
    """
    Downloads a remote episode MP3 once to a local temp path using parallel HTTP Range
    chunks (bit-for-bit identical full MP3, ~6-10x faster than single-stream GitHub Release download).
    """
    try:
        head_req = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
        with urllib.request.urlopen(head_req, timeout=20) as hresp:
            final_url = hresp.geturl() or url
            total_bytes = int(hresp.headers.get("Content-Length") or 0)
            accept_ranges = str(hresp.headers.get("Accept-Ranges") or "").lower()

        if total_bytes >= 8 * 1024 * 1024 and "bytes" in accept_ranges and connections > 1:
            chunk_size = 8 * 1024 * 1024  # 8 MB ranges
            ranges: List[Tuple[int, int]] = []
            offset = 0
            while offset < total_bytes:
                end = min(total_bytes - 1, offset + chunk_size - 1)
                ranges.append((offset, end))
                offset = end + 1

            # Pre-allocate file cleanly
            with open(dest, "wb") as fh:
                fh.truncate(total_bytes)

            url_holder = [final_url]

            def _refresh_signed_url() -> str:
                r = urllib.request.Request(url, method="HEAD", headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
                with urllib.request.urlopen(r, timeout=20) as hr:
                    fresh = hr.geturl() or url
                url_holder[0] = fresh
                return fresh

            def _fetch_range(r: Tuple[int, int]) -> int:
                b0, b1 = r
                expected = (b1 - b0) + 1
                for attempt in range(4):
                    try:
                        req = urllib.request.Request(
                            url_holder[0],
                            headers={"User-Agent": "SpacePipe-WarmCache/1.0", "Range": f"bytes={b0}-{b1}"},
                        )
                        with urllib.request.urlopen(req, timeout=60) as resp:
                            data = resp.read()
                        if len(data) == expected:
                            with open(dest, "r+b") as fh:
                                fh.seek(b0)
                                fh.write(data)
                            return expected
                    except urllib.error.HTTPError as herr:
                        if herr.code in (401, 403, 410) and attempt < 3:
                            try:
                                _refresh_signed_url()
                                continue
                            except Exception:
                                pass
                        if attempt == 3:
                            raise
                    except Exception:
                        if attempt == 3:
                            raise
                raise RuntimeError(f"Short read on range {b0}-{b1}")

            written = 0
            with concurrent.futures.ThreadPoolExecutor(max_workers=connections) as pool:
                futs = [pool.submit(_fetch_range, r) for r in ranges]
                for fut in concurrent.futures.as_completed(futs):
                    written += fut.result()

            if written == total_bytes and dest.stat().st_size == total_bytes:
                return True

        # Fallback: single-stream download
        req = urllib.request.Request(url, headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
        with urllib.request.urlopen(req, timeout=180) as resp, open(dest, "wb") as fh:
            while True:
                chunk = resp.read(1024 * 1024)
                if not chunk:
                    break
                fh.write(chunk)
        return dest.is_file() and dest.stat().st_size > 4096
    except Exception:
        dest.unlink(missing_ok=True)
        return False


def warm_episode_group(
    url: str,
    jobs: List[Dict[str, Any]],
    ffmpeg_bin: str,
    force: bool = False,
) -> List[Tuple[str, str]]:
    """
    Downloads an episode MP3 ONCE to a local temp file, cuts every needed slice using
    100% frame-accurate output-seeking (`-i local.mp3 -ss <start> -t <dur>` — zero VBR drift),
    uploads each slice to Cloudflare R2, and deletes the temp MP3.
    """
    SLICES_CACHE_DIR.mkdir(parents=True, exist_ok=True)
    results: List[Tuple[str, str]] = []
    need_cut: List[Dict[str, Any]] = []

    for job in jobs:
        filename = job["filename"]
        local_path = SLICES_CACHE_DIR / filename
        r2_key = f"slices/{filename}"
        min_valid_bytes = max(5000, int(float(job.get("duration") or 0) * 4000)) if float(job.get("duration") or 0) >= 1.0 else 1024
        has_local = local_path.is_file() and local_path.stat().st_size > min_valid_bytes
        has_r2 = False if (force or (local_path.is_file() and not has_local)) else r2_slice_exists(filename)

        if has_local and has_r2:
            results.append((job["label"], "already_warm"))
            continue
        if not has_local and has_r2:
            try:
                req = urllib.request.Request(f"{R2_CDN_BASE}/{r2_key}", headers={"User-Agent": "SpacePipe-WarmCache/1.0"})
                with urllib.request.urlopen(req, timeout=20) as resp:
                    data = resp.read()
                if len(data) > min_valid_bytes:
                    local_path.write_bytes(data)
                    results.append((job["label"], "pulled_from_r2"))
                    continue
            except Exception:
                pass
        if has_local and not has_r2:
            ok = upload_slice(str(local_path), r2_key, bucket=DEFAULT_BUCKET)
            results.append((job["label"], "uploaded_existing" if ok else "r2_failed"))
            continue
        need_cut.append(job)

    if not need_cut:
        return results

    url_hash = hashlib.sha256(url.encode("utf-8")).hexdigest()[:12]
    ep_tmp = SLICES_CACHE_DIR / f"tmp_ep_{url_hash}_{os.getpid()}.mp3"
    try:
        print(f"  [↓] Downloading source episode once for {len(need_cut)} exact slice(s): {url.split('/')[-1]}", flush=True)
        if not _download_episode_mp3(url, ep_tmp):
            for job in need_cut:
                results.append((job["label"], "download_failed"))
            return results

        for job in need_cut:
            filename = job["filename"]
            local_path = SLICES_CACHE_DIR / filename
            r2_key = f"slices/{filename}"
            tmp_out = SLICES_CACHE_DIR / f"tmp_warm_{job['key']}_{os.getpid()}.mp3"
            try:
                # Output-seeking (-ss AFTER -i) on the local MP3 counts exact audio frames:
                # 100% sample-accurate with ZERO VBR MP3 drift!
                cmd = [
                    ffmpeg_bin,
                    "-nostdin",
                    "-hide_banner",
                    "-loglevel", "error",
                    "-i", str(ep_tmp),
                    "-ss", f"{job.get('local_start', job['start']):.2f}",
                    "-t", f"{job['duration']:.2f}",
                    "-vn",
                    "-sn",
                    "-dn",
                    "-c:a", "libmp3lame",
                    "-b:a", "128k",
                    "-y",
                    str(tmp_out),
                ]
                res = subprocess.run(cmd, capture_output=True, text=True, timeout=360)
                min_valid_bytes = max(5000, int(float(job.get("duration") or 0) * 4000)) if float(job.get("duration") or 0) >= 1.0 else 1024
                if res.returncode != 0 or not tmp_out.is_file() or tmp_out.stat().st_size <= min_valid_bytes:
                    err_msg = (res.stderr or "").strip()[:160]
                    results.append((job["label"], f"ffmpeg_failed ({err_msg or f'rc={res.returncode}'})"))
                    continue
                os.replace(tmp_out, local_path)
                ok = upload_slice(str(local_path), r2_key, bucket=DEFAULT_BUCKET)
                results.append((job["label"], "warmed_exact_and_uploaded" if ok else "cut_local_only_r2_failed"))
            except Exception as err:
                results.append((job["label"], f"ffmpeg_error ({err})"))
            finally:
                tmp_out.unlink(missing_ok=True)
    finally:
        ep_tmp.unlink(missing_ok=True)

    return results


def main() -> int:
    parser = argparse.ArgumentParser(description="Pre-warm exact frame-accurate Investigative Radar slices into local cache + Cloudflare R2")
    parser.add_argument("--all-quotes", action="store_true", help="Also warm Tab 2 curated quotes (not just Tab 1 pairings)")
    parser.add_argument("--workers", type=int, default=2, help="Parallel episode download/slice workers (default 2)")
    parser.add_argument("--force", action="store_true", help="Re-check and re-upload even if present in R2")
    args = parser.parse_args()

    ffmpeg_bin = find_ffmpeg()
    jobs = collect_radar_slice_jobs(include_all_quotes=args.all_quotes)

    # Group jobs by source episode download_url and sort shortest episodes first for fast progress
    by_url: Dict[str, List[Dict[str, Any]]] = {}
    for job in jobs:
        by_url.setdefault(job.get("download_url") or job["url"], []).append(job)

    sorted_groups = sorted(
        by_url.items(),
        key=lambda item: float(item[1][0].get("episode_duration") or 999999.0),
    )

    print(
        f"[*] Warming {len(jobs)} exact frame-accurate Radar slice(s) across {len(sorted_groups)} source episode(s)...",
        flush=True,
    )

    counts: Dict[str, int] = {}
    with concurrent.futures.ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futs = [pool.submit(warm_episode_group, url, ep_jobs, ffmpeg_bin, args.force) for url, ep_jobs in sorted_groups]
        for fut in concurrent.futures.as_completed(futs):
            for label, status in fut.result():
                bucket = status.split(" ", 1)[0]
                counts[bucket] = counts.get(bucket, 0) + 1
                print(f"  [{status}] {label}", flush=True)

    print(f"[✓] Exact warm-up complete: {counts}", flush=True)
    return 0


if __name__ == "__main__":
    sys.exit(main())
