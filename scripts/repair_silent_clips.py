#!/usr/bin/env python3
"""
scripts/repair_silent_clips.py

Audits highlight clips in public/clips/clips_catalog.json for the FFmpeg
vbr_seek_buffer + afade bug (trailing ~30s silence or 100% silent clips)
and repairs affected clips by re-cutting from source audio with the fixed
slice_audio_clip() and re-uploading to Cloudflare R2 and GitHub Releases.

Usage:
  python scripts/repair_silent_clips.py --audit --report audit.json
  python scripts/repair_silent_clips.py --repair --report audit.json --release-tag 20261211_1BloEenrgMynLX
  python scripts/repair_silent_clips.py --repair --report audit.json --workers 6
"""

from __future__ import annotations

import argparse
import json
import math
import os
import re
import shutil
import subprocess
import sys
import tempfile
import threading
import time
import urllib.parse
import urllib.request
from collections import defaultdict
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPT_DIR = Path(__file__).resolve().parent
REPO_ROOT = SCRIPT_DIR.parent
if str(SCRIPT_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPT_DIR))

import find_and_cut_best_clips as clipper  # noqa: E402
import sync_clips_to_r2 as r2sync  # noqa: E402

CATALOG_PATH = REPO_ROOT / "public" / "clips" / "clips_catalog.json"
R2_STREAMS_PATH = REPO_ROOT / "public" / "r2_audio_streams.json"
TRANSCRIPTS_INDEX_PATH = REPO_ROOT / "public" / "transcripts" / "transcripts_summary_index.json"

_DUR_RE = re.compile(r"Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)")
_VOL_MAX_RE = re.compile(r"max_volume:\s*(-?inf|[+-]?\d+(?:\.\d+)?)\s*dB", re.IGNORECASE)
_VOL_MEAN_RE = re.compile(r"mean_volume:\s*(-?inf|[+-]?\d+(?:\.\d+)?)\s*dB", re.IGNORECASE)
_SILENCE_START_RE = re.compile(r"silence_start:\s*([0-9]+(?:\.[0-9]+)?)")
_SILENCE_END_RE = re.compile(r"silence_end:\s*([0-9]+(?:\.[0-9]+)?)\s*\|\s*silence_duration:\s*([0-9]+(?:\.[0-9]+)?)")
_PART_RE = re.compile(r"[_-]part\d+\.", re.IGNORECASE)


def _parse_db(raw: Optional[str]) -> Optional[float]:
    if not raw:
        return None
    low = raw.strip().lower()
    if low == "-inf":
        return float("-inf")
    try:
        return float(low)
    except ValueError:
        return None


import requests
from requests.adapters import HTTPAdapter

_HTTP_SESSION: Optional[requests.Session] = None


def _get_http_session() -> requests.Session:
    global _HTTP_SESSION
    if _HTTP_SESSION is None:
        s = requests.Session()
        adapter = HTTPAdapter(pool_connections=32, pool_maxsize=32, max_retries=2)
        s.mount("https://", adapter)
        s.mount("http://", adapter)
        s.headers.update({"User-Agent": "SpacePipe-Clip-Repair/1.0"})
        _HTTP_SESSION = s
    return _HTTP_SESSION


def analyze_clip_audio(url_or_path: str, catalog_duration: Optional[float] = None, timeout: float = 45.0) -> Dict[str, Any]:
    """Runs ffmpeg silencedetect + volumedetect on a clip URL (via pooled HTTP) or local path."""
    ffmpeg_bin = clipper.find_ffmpeg(validate=False) or "ffmpeg"
    raw_bytes: Optional[bytes] = None
    if url_or_path.startswith("http://") or url_or_path.startswith("https://"):
        try:
            resp = _get_http_session().get(url_or_path, timeout=timeout)
            resp.raise_for_status()
            raw_bytes = resp.content
        except Exception as exc:
            return {"status": "error", "error": f"http: {exc}"}

    cmd = [ffmpeg_bin, "-hide_banner"]
    if raw_bytes is None:
        cmd.append("-nostdin")
    cmd.extend([
        "-i", "pipe:0" if raw_bytes is not None else url_or_path,
        "-af", "silencedetect=n=-50dB:d=3.0,volumedetect",
        "-f", "null",
        "-",
    ])
    try:
        res = subprocess.run(
            cmd,
            input=raw_bytes,
            capture_output=True,
            timeout=timeout,
            env=clipper.build_subprocess_env("ffmpeg"),
        )
    except Exception as exc:
        return {"status": "error", "error": str(exc)}

    stderr = (res.stderr or b"").decode("utf-8", errors="replace") if isinstance(res.stderr, (bytes, bytearray)) else (res.stderr or "")
    if res.returncode != 0:
        tail = stderr.strip().splitlines()[-1:] or [f"rc={res.returncode}"]
        return {"status": "error", "error": tail[0][:200]}

    dur = catalog_duration
    m_dur = _DUR_RE.search(stderr)
    if m_dur:
        dur = int(m_dur.group(1)) * 3600 + int(m_dur.group(2)) * 60 + float(m_dur.group(3))

    m_max = _VOL_MAX_RE.search(stderr)
    m_mean = _VOL_MEAN_RE.search(stderr)
    max_db = _parse_db(m_max.group(1)) if m_max else None
    mean_db = _parse_db(m_mean.group(1)) if m_mean else None

    trailing_silence = 0.0
    open_start: Optional[float] = None
    for line in stderr.splitlines():
        ms = _SILENCE_START_RE.search(line)
        if ms:
            open_start = float(ms.group(1))
        me = _SILENCE_END_RE.search(line)
        if me:
            end_t = float(me.group(1))
            dur_t = float(me.group(2))
            open_start = None
            if dur and end_t >= dur - 0.5:
                trailing_silence = max(trailing_silence, dur_t)
    if open_start is not None and dur:
        trailing_silence = max(trailing_silence, max(0.0, dur - open_start))

    status = "ok"
    reason = ""
    if max_db is not None and (math.isinf(max_db) or max_db < -65.0):
        status = "silent"
        reason = f"max_volume={max_db} dB"
    elif dur and (trailing_silence >= 25.0 or (trailing_silence >= 15.0 and trailing_silence >= 0.45 * dur)):
        status = "trailing_silence"
        reason = f"trailing_silence={trailing_silence:.2f}s/{dur:.2f}s"

    return {
        "status": status,
        "reason": reason,
        "duration": round(dur, 2) if dur else None,
        "max_volume_db": None if (max_db is None or math.isinf(max_db)) else round(max_db, 2),
        "max_volume_is_neg_inf": bool(max_db is not None and math.isinf(max_db)),
        "mean_volume_db": None if (mean_db is None or math.isinf(mean_db)) else round(mean_db, 2),
        "trailing_silence_sec": round(trailing_silence, 2),
    }


def run_audit(
    catalog_path: Path,
    report_path: Path,
    workers: int = 16,
    release_tag: Optional[str] = None,
) -> Dict[str, Any]:
    clips: List[Dict[str, Any]] = json.loads(catalog_path.read_text(encoding="utf-8"))
    if release_tag:
        clips = [c for c in clips if c.get("release_tag") == release_tag]

    print(f"[*] Auditing {len(clips)} clips using {workers} threads...")
    t0 = time.time()
    results: List[Dict[str, Any]] = []
    counts = defaultdict(int)

    def _check(idx: int, clip: Dict[str, Any]) -> Dict[str, Any]:
        url = clip.get("file_path") or clip.get("download_url") or clip.get("source_release_url") or ""
        info = analyze_clip_audio(url, catalog_duration=clip.get("duration"))
        return {
            "index": idx,
            "id": clip.get("id"),
            "release_tag": clip.get("release_tag"),
            "episode": clip.get("episode"),
            "episode_date": clip.get("episode_date"),
            "title": clip.get("title"),
            "key": r2sync.extract_filename(clip),
            "start_seconds": clip.get("start_seconds"),
            "end_seconds": clip.get("end_seconds"),
            "clip_start_seconds": clip.get("clip_start_seconds"),
            "clip_end_seconds": clip.get("clip_end_seconds"),
            "pre_roll_seconds": clip.get("pre_roll_seconds"),
            "catalog_duration": clip.get("duration"),
            "source_duration_sec": clip.get("source_duration_sec"),
            "file_path": clip.get("file_path"),
            "source_release_url": clip.get("source_release_url"),
            **info,
        }

    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = [ex.submit(_check, i, c) for i, c in enumerate(clips)]
        for fut in as_completed(futs):
            row = fut.result()
            results.append(row)
            counts[row["status"]] += 1
            done += 1
            if done % 100 == 0 or done == len(clips):
                elapsed = time.time() - t0
                print(
                    f"    [{done}/{len(clips)}] ({elapsed:.1f}s) "
                    f"ok={counts['ok']} trailing_silence={counts['trailing_silence']} "
                    f"silent={counts['silent']} error={counts['error']}",
                    flush=True,
                )

    results.sort(key=lambda r: r["index"])
    broken = [r for r in results if r["status"] in ("silent", "trailing_silence")]
    broken_tags = sorted({r["release_tag"] for r in broken if r.get("release_tag")})
    payload = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "total_audited": len(results),
        "counts": dict(counts),
        "broken_count": len(broken),
        "broken_release_tags_count": len(broken_tags),
        "results": results,
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"[✓] Audit complete in {time.time() - t0:.1f}s -> {report_path}")
    print(f"    Summary: {dict(counts)} | broken_episodes={len(broken_tags)}")
    return payload


def build_source_audio_maps() -> Tuple[Dict[str, List[str]], Dict[str, List[str]]]:
    """Builds release_tag -> R2 M4A stream URLs and release_tag -> GitHub MP3 URLs."""
    r2_map: Dict[str, List[str]] = defaultdict(list)
    gh_map: Dict[str, List[str]] = defaultdict(list)

    if R2_STREAMS_PATH.exists():
        data = json.loads(R2_STREAMS_PATH.read_text(encoding="utf-8"))
        cdn_base = str(data.get("cdn_base") or r2sync.DEFAULT_CDN_BASE).rstrip("/")
        for gh_url, r2_rel in (data.get("by_url") or {}).items():
            if not isinstance(gh_url, str) or "/releases/download/" not in gh_url:
                continue
            tag = gh_url.split("/releases/download/")[1].split("/")[0]
            if gh_url not in gh_map[tag]:
                gh_map[tag].append(gh_url)
            r2_url = f"{cdn_base}/{str(r2_rel).lstrip('/')}"
            if r2_url not in r2_map[tag]:
                r2_map[tag].append(r2_url)

    if TRANSCRIPTS_INDEX_PATH.exists():
        idx_data = json.loads(TRANSCRIPTS_INDEX_PATH.read_text(encoding="utf-8"))
        entries = idx_data if isinstance(idx_data, list) else idx_data.get("episodes", [])
        for ep in entries:
            if not isinstance(ep, dict):
                continue
            tag = str(ep.get("release_tag") or "").strip()
            aurl = str(ep.get("audio_url") or "").strip()
            if tag and aurl and aurl not in gh_map[tag]:
                gh_map[tag].append(aurl)

    return r2_map, gh_map


def _fetch_episode_mp3_assets_from_gh(repo: str, tag: str) -> Tuple[Optional[str], List[str]]:
    """Queries GitHub Release assets via gh CLI to find (single_mp3_url, ordered_part_urls)."""
    try:
        res = subprocess.run(
            ["gh", "release", "view", tag, "--repo", repo, "--json", "assets"],
            capture_output=True,
            text=True,
            timeout=30,
        )
        if res.returncode != 0:
            return None, []
        assets = (json.loads(res.stdout) or {}).get("assets") or []
        clip_prefix = re.compile(r"^(?:\d+h)?\d+m\d+s_", re.IGNORECASE)
        candidates = []
        for a in assets:
            name = str(a.get("name") or "")
            url = str(a.get("url") or "")
            size = int(a.get("size") or 0)
            if name.lower().endswith(".mp3") and url and not clip_prefix.match(name):
                candidates.append((size, name, url))
        if not candidates:
            return None, []
        non_part = [c for c in candidates if not _PART_RE.search(c[1])]
        parts = [c for c in candidates if _PART_RE.search(c[1])]
        single_url = max(non_part, key=lambda x: x[0])[2] if non_part else None

        def _pnum(item: Tuple[int, str, str]) -> int:
            m = re.search(r"[_-]part(\d+)\.", item[1], re.IGNORECASE)
            return int(m.group(1)) if m else 0

        part_urls = [c[2] for c in sorted(parts, key=_pnum)]
        return single_url, part_urls
    except Exception:
        return None, []


def _fetch_episode_mp3_url_from_gh(repo: str, tag: str) -> Optional[str]:
    """Queries GitHub Release assets via gh CLI to find the main episode MP3."""
    single, parts = _fetch_episode_mp3_assets_from_gh(repo, tag)
    return single or (parts[0] if parts else None)


def _download_file(url: str, dest: Path, token: Optional[str] = None) -> bool:
    headers = {"User-Agent": "SpacePipe-Clip-Repair/1.0"}
    if token and "github.com" in url:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=300.0) as resp, open(dest, "wb") as f:
            shutil.copyfileobj(resp, f, length=1024 * 1024)
        return dest.exists() and dest.stat().st_size > 10_000
    except Exception:
        return False


def _find_all_local_copies(key: str) -> List[Path]:
    found: List[Path] = []
    for root_name in ("best_saved_clips", "public/clips"):
        root = REPO_ROOT / root_name
        if root.exists():
            for match in root.rglob(key):
                if match.is_file():
                    found.append(match)
    return found


def _upload_to_github_release(repo: str, tag: str, files: List[Path]) -> Tuple[bool, str]:
    if not files:
        return True, ""
    cmd = ["gh", "release", "upload", tag, "--repo", repo, "--clobber"] + [str(f) for f in files]
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=300)
        if res.returncode == 0:
            return True, ""
        return False, (res.stderr or res.stdout or f"rc={res.returncode}")[:300]
    except Exception as exc:
        return False, str(exc)


def _compute_cut_bounds(row: Dict[str, Any]) -> Tuple[float, float, float, float]:
    """Returns (start, end, pre_roll, trailing_pad) matching the original clip metadata."""
    cs = row.get("clip_start_seconds")
    ce = row.get("clip_end_seconds")
    if cs is not None and ce is not None and float(ce) > float(cs):
        return float(cs), float(ce), 0.0, 0.0
    st = float(row["start_seconds"])
    en = float(row["end_seconds"])
    pre = float(row.get("pre_roll_seconds") if row.get("pre_roll_seconds") is not None else 1.5)
    trail = 0.8
    return st, en, pre, trail


def _resolve_multipart_r2_part(
    part_urls: List[str],
    clip_start: float,
    clip_end: float,
    part_durations_cache: Dict[str, float],
) -> Optional[Tuple[str, float, float]]:
    """Maps an episode-level (clip_start, clip_end) to (part_url, local_offset, part_dur) for multi-part R2 streams."""
    def _part_num(u: str) -> int:
        m = re.search(r"[_-]part(\d+)\.", u, re.IGNORECASE)
        return int(m.group(1)) if m else 0

    ordered = sorted(part_urls, key=_part_num)
    cum = 0.0
    for u in ordered:
        if u not in part_durations_cache:
            d = clipper.probe_audio_duration(u)
            if not d:
                return None
            part_durations_cache[u] = d
        d = part_durations_cache[u]
        if clip_start >= cum and clip_end <= cum + d + 0.5:
            return u, cum, d
        cum += d
    return None


def repair_episode_group(
    tag: str,
    rows: List[Dict[str, Any]],
    r2_map: Dict[str, List[str]],
    gh_map: Dict[str, List[str]],
    s3_client: Any,
    bucket: str,
    repo: str,
    token: Optional[str],
    skip_r2: bool,
    skip_github: bool,
    dry_run: bool,
) -> Dict[str, Any]:
    """Repairs all broken clips belonging to a single episode release_tag."""
    stats = {
        "release_tag": tag,
        "total": len(rows),
        "repaired": 0,
        "failed": 0,
        "r2_uploaded": 0,
        "gh_uploaded": 0,
        "local_updated": 0,
        "errors": [],
    }

    if dry_run:
        return stats

    all_r2 = r2_map.get(tag, [])
    r2_single = [u for u in all_r2 if not _PART_RE.search(u)]
    r2_parts = [u for u in all_r2 if _PART_RE.search(u)]
    part_durations_cache: Dict[str, float] = {}

    source_audio: Optional[str] = None
    media_dur: Optional[float] = None
    gh_part_urls: List[str] = []
    downloaded_gh_parts: Dict[str, Tuple[Path, float]] = {}
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"repair_{tag}_"))
    try:
        if len(r2_single) == 1:
            source_audio = r2_single[0]
            media_dur = clipper.probe_audio_duration(source_audio)
        elif not r2_parts:
            gh_candidates = [u for u in gh_map.get(tag, []) if not _PART_RE.search(u)]
            if gh_candidates:
                gh_url = gh_candidates[0]
            else:
                gh_url, gh_part_urls = _fetch_episode_mp3_assets_from_gh(repo, tag)
            if gh_url:
                local_src = tmp_dir / "source_episode.mp3"
                if _download_file(gh_url, local_src, token=token):
                    source_audio = str(local_src)
                    media_dur = clipper.probe_audio_duration(source_audio)

        if not source_audio and not r2_parts and not gh_part_urls:
            stats["failed"] = len(rows)
            stats["errors"].append(f"No usable source audio found for {tag}")
            return stats

        # If single R2 stream is shorter than the clip's end timestamp, fall back to full GH MP3
        max_needed_end = max(
            (float(r.get("clip_end_seconds") or (float(r["end_seconds"]) + 0.8)) for r in rows),
            default=0.0,
        )
        if source_audio and source_audio.startswith("http") and media_dur is not None and media_dur < max_needed_end - 1.0:
            gh_candidates = [u for u in gh_map.get(tag, []) if not _PART_RE.search(u)]
            gh_url = gh_candidates[0] if gh_candidates else _fetch_episode_mp3_url_from_gh(repo, tag)
            if gh_url:
                local_src = tmp_dir / "source_episode.mp3"
                if _download_file(gh_url, local_src, token=token):
                    source_audio = str(local_src)
                    media_dur = clipper.probe_audio_duration(source_audio)

        gh_files_to_upload: List[Path] = []
        for r in rows:
            key = r["key"]
            out_file = tmp_dir / key
            st, en, pre, trail = _compute_cut_bounds(r)

            clip_src = source_audio
            clip_dur = media_dur
            clip_st, clip_en = st, en
            if not clip_src and r2_parts:
                resolved = _resolve_multipart_r2_part(
                    r2_parts,
                    max(0.0, st - pre),
                    en + trail,
                    part_durations_cache,
                )
                if resolved:
                    clip_src, part_offset, clip_dur = resolved
                    clip_st = st - part_offset
                    clip_en = en - part_offset
                else:
                    gh_url = _fetch_episode_mp3_url_from_gh(repo, tag)
                    if gh_url:
                        local_src = tmp_dir / "source_episode.mp3"
                        if not local_src.exists():
                            _download_file(gh_url, local_src, token=token)
                        if local_src.exists() and local_src.stat().st_size > 10_000:
                            source_audio = str(local_src)
                            media_dur = clipper.probe_audio_duration(source_audio)
                            clip_src, clip_dur = source_audio, media_dur
            elif not clip_src and gh_part_urls:
                # Marathon episode split into ~10h (36000s) GitHub Release MP3 parts
                target_start = max(0.0, st - pre)
                target_end = en + trail
                cum = 0.0
                for p_idx, p_url in enumerate(gh_part_urls):
                    if p_url not in downloaded_gh_parts:
                        # Estimate 36000s per 10h part so we only download parts we actually need!
                        if target_start >= cum + 36000.0 and p_idx < len(gh_part_urls) - 1:
                            cum += 36000.0
                            continue
                        p_file = tmp_dir / f"source_part{p_idx + 1}.mp3"
                        if not _download_file(p_url, p_file, token=token):
                            break
                        p_dur = clipper.probe_audio_duration(str(p_file)) or 36000.0
                        downloaded_gh_parts[p_url] = (p_file, p_dur)
                    p_file, p_dur = downloaded_gh_parts[p_url]
                    if target_start >= cum and target_end <= cum + p_dur + 0.5:
                        clip_src = str(p_file)
                        clip_dur = p_dur
                        clip_st = st - cum
                        clip_en = en - cum
                        break
                    cum += p_dur

            if not clip_src:
                stats["failed"] += 1
                stats["errors"].append(f"{key}: no source audio available")
                continue

            ok, actual_dur, err = clipper.slice_audio_clip(
                clip_src,
                clip_st,
                clip_en,
                str(out_file),
                pre_roll=pre,
                trailing_pad=trail,
                media_duration_sec=clip_dur,
            )
            # If R2 stream failed (e.g., transient HTTP error or unexpected silence), retry once with downloaded GH MP3
            if not ok and clip_src.startswith("http"):
                gh_candidates = [u for u in gh_map.get(tag, []) if not _PART_RE.search(u)]
                gh_url = gh_candidates[0] if gh_candidates else _fetch_episode_mp3_url_from_gh(repo, tag)
                if gh_url:
                    local_src = tmp_dir / "source_episode.mp3"
                    if not local_src.exists():
                        _download_file(gh_url, local_src, token=token)
                    if local_src.exists() and local_src.stat().st_size > 10_000:
                        source_audio = str(local_src)
                        media_dur = clipper.probe_audio_duration(source_audio)
                        ok, actual_dur, err = clipper.slice_audio_clip(
                            source_audio,
                            st,
                            en,
                            str(out_file),
                            pre_roll=pre,
                            trailing_pad=trail,
                            media_duration_sec=media_dur,
                        )

            if not ok:
                stats["failed"] += 1
                stats["errors"].append(f"{key}: {err}")
                continue

            # Upload to Cloudflare R2
            if not skip_r2 and s3_client is not None:
                try:
                    s3_client.put_object(
                        Bucket=bucket,
                        Key=key,
                        Body=out_file.read_bytes(),
                        ContentType="audio/mpeg",
                        CacheControl="public, max-age=3600",
                    )
                    stats["r2_uploaded"] += 1
                except Exception as exc:
                    stats["failed"] += 1
                    stats["errors"].append(f"{key} R2 upload failed: {exc}")
                    continue

            # Update any matching local copies in best_saved_clips/ or public/clips/
            for local_copy in _find_all_local_copies(key):
                try:
                    shutil.copy2(out_file, local_copy)
                    stats["local_updated"] += 1
                except Exception:
                    pass

            gh_files_to_upload.append(out_file)
            stats["repaired"] += 1

        if not skip_github and gh_files_to_upload:
            gh_ok, gh_err = _upload_to_github_release(repo, tag, gh_files_to_upload)
            if gh_ok:
                stats["gh_uploaded"] += len(gh_files_to_upload)
            else:
                stats["errors"].append(f"GH release upload failed for {tag}: {gh_err}")

        return stats
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)


def run_repair(
    report_path: Path,
    workers: int = 6,
    release_tag: Optional[str] = None,
    skip_r2: bool = False,
    skip_github: bool = False,
    dry_run: bool = False,
    repo: str = "aiandbotsgalore/copy-spaces-to-youtube-pipeline",
    state_path: Optional[Path] = None,
) -> None:
    report = json.loads(report_path.read_text(encoding="utf-8"))
    broken = [r for r in report.get("results", []) if r.get("status") in ("silent", "trailing_silence")]
    if release_tag:
        broken = [r for r in broken if r.get("release_tag") == release_tag]

    completed_tags = set()
    if state_path and state_path.exists():
        try:
            st_data = json.loads(state_path.read_text(encoding="utf-8"))
            completed_tags = set(st_data.get("completed_tags") or [])
        except Exception:
            pass

    by_tag: Dict[str, List[Dict[str, Any]]] = defaultdict(list)
    for r in broken:
        tag = r.get("release_tag")
        if tag and tag not in completed_tags:
            by_tag[tag].append(r)

    print(
        f"[*] Repairing {sum(len(v) for v in by_tag.values())} broken clips across "
        f"{len(by_tag)} episodes (already completed: {len(completed_tags)})..."
    )
    if not by_tag:
        print("[✓] Nothing left to repair.")
        return

    r2_map, gh_map = build_source_audio_maps()
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or None

    _tls = threading.local()

    def _get_thread_s3():
        if skip_r2 or dry_run:
            return None
        c = getattr(_tls, "s3", None)
        if c is None:
            endpoint = r2sync.DEFAULT_ENDPOINT or (
                f"https://{r2sync.DEFAULT_ACCOUNT_ID}.r2.cloudflarestorage.com"
                if r2sync.DEFAULT_ACCOUNT_ID
                else ""
            )
            c = r2sync.get_r2_client(
                endpoint,
                r2sync.DEFAULT_ACCESS_KEY,
                r2sync.DEFAULT_SECRET_KEY,
            )
            _tls.s3 = c
        return c

    def _run_one(tag: str, rows: List[Dict[str, Any]]) -> Dict[str, Any]:
        return repair_episode_group(
            tag,
            rows,
            r2_map,
            gh_map,
            _get_thread_s3(),
            r2sync.DEFAULT_BUCKET,
            repo,
            token,
            skip_r2,
            skip_github,
            dry_run,
        )

    totals = defaultdict(int)
    all_errors: List[str] = []
    t0 = time.time()
    done_eps = 0
    total_eps = len(by_tag)

    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {
            ex.submit(_run_one, tag, rows): tag
            for tag, rows in sorted(by_tag.items())
        }
        for fut in as_completed(futs):
            tag = futs[fut]
            res = fut.result()
            done_eps += 1
            for k in ("repaired", "failed", "r2_uploaded", "gh_uploaded", "local_updated"):
                totals[k] += res[k]
            if res["errors"]:
                all_errors.extend(res["errors"])
            elif state_path and not dry_run:
                completed_tags.add(tag)
                state_path.parent.mkdir(parents=True, exist_ok=True)
                state_path.write_text(
                    json.dumps({"completed_tags": sorted(completed_tags)}, indent=2),
                    encoding="utf-8",
                )
            if done_eps % 5 == 0 or done_eps == total_eps or res["errors"]:
                print(
                    f"    [{done_eps}/{total_eps}] ({time.time()-t0:.1f}s) tag={tag} "
                    f"repaired={totals['repaired']} failed={totals['failed']} "
                    f"r2={totals['r2_uploaded']} gh={totals['gh_uploaded']}"
                    + (f" ERR={res['errors'][0][:120]}" if res["errors"] else ""),
                    flush=True,
                )

    print("=" * 70)
    print(f"[✓] Repair finished in {time.time() - t0:.1f}s")
    print(f"    Repaired: {totals['repaired']} | Failed: {totals['failed']}")
    print(f"    R2 uploaded: {totals['r2_uploaded']} | GH uploaded: {totals['gh_uploaded']} | Local updated: {totals['local_updated']}")
    if all_errors:
        print(f"    Errors ({len(all_errors)}):")
        for e in all_errors[:25]:
            print(f"      - {e}")


def run_audit_by_r2_date(
    catalog_path: Path,
    report_path: Path,
    cutoff_iso: str = "2026-12-04T00:00:00",
    release_tag: Optional[str] = None,
) -> Dict[str, Any]:
    """Fast audit using R2 LastModified >= cutoff_iso (commit 21caa1d66 introduced the bug on 2026-12-03)."""
    clips: List[Dict[str, Any]] = json.loads(catalog_path.read_text(encoding="utf-8"))
    if release_tag:
        clips = [c for c in clips if c.get("release_tag") == release_tag]

    clip_keys = {r2sync.extract_filename(c) for c in clips}
    s3 = r2sync.get_r2_client(r2sync.DEFAULT_ENDPOINT, r2sync.DEFAULT_ACCESS_KEY, r2sync.DEFAULT_SECRET_KEY)
    lm_map: Dict[str, str] = {}
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=r2sync.DEFAULT_BUCKET):
        for obj in page.get("Contents", []):
            k = obj["Key"]
            if k in clip_keys:
                lm_map[k] = obj["LastModified"].isoformat()

    results: List[Dict[str, Any]] = []
    counts = defaultdict(int)
    for idx, clip in enumerate(clips):
        key = r2sync.extract_filename(clip)
        lm = lm_map.get(key, "")
        dur = float(clip.get("duration") or 0)
        if lm and lm >= cutoff_iso:
            status = "silent" if dur <= 30.3 else "trailing_silence"
            reason = f"uploaded_after_cutoff ({lm})"
        else:
            status = "ok"
            reason = f"uploaded_before_cutoff ({lm})"
        counts[status] += 1
        results.append({
            "index": idx,
            "id": clip.get("id"),
            "release_tag": clip.get("release_tag"),
            "episode": clip.get("episode"),
            "episode_date": clip.get("episode_date"),
            "title": clip.get("title"),
            "key": key,
            "start_seconds": clip.get("start_seconds"),
            "end_seconds": clip.get("end_seconds"),
            "clip_start_seconds": clip.get("clip_start_seconds"),
            "clip_end_seconds": clip.get("clip_end_seconds"),
            "pre_roll_seconds": clip.get("pre_roll_seconds"),
            "catalog_duration": clip.get("duration"),
            "source_duration_sec": clip.get("source_duration_sec"),
            "file_path": clip.get("file_path"),
            "source_release_url": clip.get("source_release_url"),
            "r2_last_modified": lm,
            "status": status,
            "reason": reason,
        })

    broken = [r for r in results if r["status"] in ("silent", "trailing_silence")]
    broken_tags = sorted({r["release_tag"] for r in broken if r.get("release_tag")})
    payload = {
        "generated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "method": "r2_last_modified_cutoff",
        "cutoff_iso": cutoff_iso,
        "total_audited": len(results),
        "counts": dict(counts),
        "broken_count": len(broken),
        "broken_release_tags_count": len(broken_tags),
        "results": results,
    }
    report_path.parent.mkdir(parents=True, exist_ok=True)
    report_path.write_text(json.dumps(payload, indent=2), encoding="utf-8")
    print(f"[✓] R2-date audit complete -> {report_path}")
    print(f"    Summary: {dict(counts)} | broken_episodes={len(broken_tags)}")
    return payload


def run_sync_r2_to_github(
    catalog_path: Path,
    since_iso: str = "2026-12-14T00:00:00",
    workers: int = 8,
    repo: str = "aiandbotsgalore/copy-spaces-to-youtube-pipeline",
) -> None:
    """Mirrors freshly repaired R2 clips (LastModified >= since_iso) to their GitHub Releases."""
    clips: List[Dict[str, Any]] = json.loads(catalog_path.read_text(encoding="utf-8"))
    by_key = {r2sync.extract_filename(c): c for c in clips}
    endpoint = r2sync.DEFAULT_ENDPOINT or (
        f"https://{r2sync.DEFAULT_ACCOUNT_ID}.r2.cloudflarestorage.com"
        if r2sync.DEFAULT_ACCOUNT_ID
        else ""
    )
    s3 = r2sync.get_r2_client(endpoint, r2sync.DEFAULT_ACCESS_KEY, r2sync.DEFAULT_SECRET_KEY)
    recent_keys = set()
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=r2sync.DEFAULT_BUCKET):
        for obj in page.get("Contents", []):
            k = obj["Key"]
            if k in by_key and obj["LastModified"].isoformat() >= since_iso:
                recent_keys.add(k)

    by_tag: Dict[str, List[Tuple[str, str]]] = defaultdict(list)
    for k in sorted(recent_keys):
        c = by_key[k]
        tag = c.get("release_tag")
        url = c.get("file_path") or c.get("download_url")
        if tag and url:
            by_tag[tag].append((k, url))

    print(f"[*] Mirroring {sum(len(v) for v in by_tag.values())} recently repaired R2 clips across {len(by_tag)} GitHub Releases...", flush=True)
    t0 = time.time()
    uploaded = 0
    failed = 0
    errors: List[str] = []

    def _mirror_tag(tag: str, items: List[Tuple[str, str]]) -> Tuple[int, str]:
        tmp = Path(tempfile.mkdtemp(prefix=f"mirror_{tag}_"))
        try:
            files: List[Path] = []
            sess = _get_http_session()
            for key, url in items:
                resp = sess.get(url, timeout=60)
                resp.raise_for_status()
                fp = tmp / key
                fp.write_bytes(resp.content)
                files.append(fp)
            ok, err = _upload_to_github_release(repo, tag, files)
            return (len(files), "") if ok else (0, f"{tag}: {err}")
        except Exception as exc:
            return 0, f"{tag}: {exc}"
        finally:
            shutil.rmtree(tmp, ignore_errors=True)

    done = 0
    with ThreadPoolExecutor(max_workers=workers) as ex:
        futs = {ex.submit(_mirror_tag, tag, items): tag for tag, items in sorted(by_tag.items())}
        for fut in as_completed(futs):
            n, err = fut.result()
            done += 1
            if err:
                failed += 1
                errors.append(err)
            else:
                uploaded += n
            if done % 15 == 0 or done == len(by_tag) or err:
                print(f"    [{done}/{len(by_tag)}] ({time.time()-t0:.1f}s) gh_mirrored={uploaded} failed_eps={failed}" + (f" ERR={err[:120]}" if err else ""), flush=True)

    print(f"[✓] GitHub Release mirror done in {time.time()-t0:.1f}s: {uploaded} assets updated, {failed} episode errors", flush=True)


def main() -> None:
    clipper.configure_stdio_utf8()
    parser = argparse.ArgumentParser(description="Audit and repair silent/truncated highlight clips")
    parser.add_argument("--audit", action="store_true", help="Audit clips in catalog via FFmpeg audio scan")
    parser.add_argument("--audit-by-r2-date", action="store_true", help="Fast audit using R2 LastModified >= cutoff")
    parser.add_argument("--cutoff-iso", default="2026-12-04T00:00:00", help="ISO UTC cutoff for --audit-by-r2-date")
    parser.add_argument("--repair", action="store_true", help="Re-cut and re-upload broken clips from report")
    parser.add_argument("--sync-r2-to-github", action="store_true", help="Mirror recently repaired R2 clips to GitHub Releases")
    parser.add_argument("--since-iso", default="2026-12-14T00:00:00", help="ISO UTC cutoff for --sync-r2-to-github")
    parser.add_argument("--catalog", default=str(CATALOG_PATH))
    parser.add_argument("--report", default=str(REPO_ROOT / "scratch" / "clip_silence_audit.json"))
    parser.add_argument("--state", default="", help="Optional checkpoint JSON file to resume repair")
    parser.add_argument("--release-tag", default=None, help="Limit to a single release_tag")
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--skip-r2", action="store_true")
    parser.add_argument("--skip-github", action="store_true")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--repo", default="aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    args = parser.parse_args()

    if not args.audit and not args.audit_by_r2_date and not args.repair and not args.sync_r2_to_github:
        parser.error("Specify --audit, --audit-by-r2-date, --repair, and/or --sync-r2-to-github")

    report_path = Path(args.report)
    if args.audit:
        run_audit(Path(args.catalog), report_path, workers=args.workers, release_tag=args.release_tag)
    elif args.audit_by_r2_date:
        run_audit_by_r2_date(Path(args.catalog), report_path, cutoff_iso=args.cutoff_iso, release_tag=args.release_tag)
    if args.repair:
        run_repair(
            report_path,
            workers=args.workers,
            release_tag=args.release_tag,
            skip_r2=args.skip_r2,
            skip_github=args.skip_github,
            dry_run=args.dry_run,
            repo=args.repo,
            state_path=Path(args.state) if args.state else None,
        )
    if args.sync_r2_to_github:
        run_sync_r2_to_github(
            Path(args.catalog),
            since_iso=args.since_iso,
            workers=args.workers,
            repo=args.repo,
        )


if __name__ == "__main__":
    main()
