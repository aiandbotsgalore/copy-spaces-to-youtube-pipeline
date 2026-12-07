#!/usr/bin/env python3
"""
scripts/sync_clips_catalog.py

Builds the canonical, deterministically sorted public/clips/clips_catalog.json
from all GitHub Releases + local transcript archive.

Guarantees:
- Reads ALL *_clips.json assets on every release (including multi-part releases).
- Attaches canonical id, release_tag, episode, episode_date, and source_release_url.
- Never confuses a full episode MP3 with a highlight clip MP3.
- Permanently excludes 24/7 music loops and <30s test stubs (e.g. xW_.).
- Repairs millisecond-bug timestamps, 0-100 viral scores, letter-split speakers,
  stale generic speakers (refreshed from local transcripts), and cross-episode
  metadata contamination.
- Never writes dead local relative paths or unverified R2 URLs (sync_clips_to_r2.py
  promotes verified R2 URLs using source_release_url).
- Sorts deterministically: newest recorded episode first, chronological within each episode.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

from clip_schema import (
    CLIP_SCHEMA_VERSION,
    DEFAULT_R2_CDN_BASE,
    build_quote_from_segments,
    check_snippet_alignment,
    clean_title_from_clip_filename,
    extract_episode_date_iso,
    extract_transcript_window,
    is_clip_mp3_asset_name,
    is_excluded_clip_episode,
    is_placeholder_metadata,
    make_clip_id,
    normalize_category,
    normalize_clip_speakers,
    normalize_clip_timestamps,
    normalize_segments_ms_to_s,
    normalize_viral_score,
    parse_timestamp_prefix_seconds,
    refresh_clip_from_transcript,
    sort_clips_canonical,
)

PUBLIC_CATALOG = Path("public/clips/clips_catalog.json")
SUMMARY_INDEX = Path("public/transcripts/transcripts_summary_index.json")
EPISODES_DIR = Path("public/transcripts/episodes")

_R2_CDN_BASE = (os.environ.get("R2_PUBLIC_BASE_URL") or DEFAULT_R2_CDN_BASE).rstrip("/")


def _to_r2_url(filename_or_url: str) -> str:
    fn = urllib.parse.unquote(str(filename_or_url or "").replace("\\", "/").split("/")[-1].split("?")[0])
    if fn.lower().endswith(".mp3"):
        return f"{_R2_CDN_BASE}/{urllib.parse.quote(fn)}"
    return filename_or_url


def _norm_fname(path_or_url: Any) -> str:
    raw = str(path_or_url or "").replace("\\", "/").split("/")[-1].split("?")[0]
    return urllib.parse.unquote(raw).strip().lower()


def _title_specific_fallback(clip: Dict[str, Any]) -> None:
    title = str(clip.get("title") or "Untitled moment").strip() or "Untitled moment"
    start = float(clip.get("start_seconds") or 0)
    duration = float(clip.get("duration") or 60)
    total = max(0, round(start))
    end = max(0, round(start + duration))
    clip["reason"] = f"{title} is a {round(duration)}-second highlight beginning at {total // 60}:{total % 60:02d}."
    clip["transcript_snippet"] = f"{title} ({total // 60}:{total % 60:02d}–{end // 60}:{end % 60:02d})"


def parse_clip_info(
    filename: str,
    release_title: str,
    source_release_url: str,
    release_tag: str = "",
    episode_date: Optional[str] = None,
) -> Dict[str, Any]:
    start_sec = parse_timestamp_prefix_seconds(filename) or 0.0
    title = clean_title_from_clip_filename(filename)

    item: Dict[str, Any] = {
        "schema_version": CLIP_SCHEMA_VERSION,
        "id": make_clip_id(release_tag or release_title, start_sec, filename),
        "release_tag": release_tag,
        "episode": release_title,
        "episode_date": episode_date,
        "title": title,
        "category": "Highlights",
        "start_seconds": round(start_sec, 2),
        "end_seconds": round(start_sec + 60.0, 2),
        "duration": 60.0,
        "speakers": ["Speaker"],
        "viral_score": 8,
        "reason": f"{title} is a 60-second highlight beginning at {int(start_sec // 60)}:{int(start_sec % 60):02d}.",
        "transcript_snippet": f"{title} (starting at {int(start_sec // 60)}:{int(start_sec % 60):02d})",
        "source_release_url": source_release_url,
        "file_path": source_release_url,
        "download_url": source_release_url,
    }
    return item


def fetch_all_releases(
    repo: str,
    token: Optional[str] = None,
    releases_json_path: Optional[Path] = None,
) -> List[Dict[str, Any]]:
    """Fetches all repository releases via local cache file (if passed), gh CLI, or REST API."""
    if releases_json_path and releases_json_path.exists():
        data = json.loads(releases_json_path.read_text(encoding="utf-8"))
        if isinstance(data, list):
            return data

    releases: List[Dict[str, Any]] = []
    try:
        cmd = ["gh", "api", f"repos/{repo}/releases?per_page=100", "--paginate"]
        env = os.environ.copy()
        if token:
            env["GH_TOKEN"] = token
            env["GITHUB_TOKEN"] = token
        res = subprocess.run(cmd, capture_output=True, text=True, check=True, env=env, timeout=90)
        raw = res.stdout
        decoder = json.JSONDecoder()
        pos = 0
        while pos < len(raw.strip()):
            while pos < len(raw) and raw[pos].isspace():
                pos += 1
            if pos >= len(raw):
                break
            obj, idx = decoder.raw_decode(raw[pos:])
            pos += idx
            if isinstance(obj, list):
                releases.extend(obj)
            elif isinstance(obj, dict):
                releases.append(obj)
        if releases:
            return releases
    except Exception:
        pass

    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-ClipsSync"}
    if token:
        headers["Authorization"] = f"token {token}"

    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=25.0) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
                if not batch:
                    break
                releases.extend(batch)
                if len(batch) < 100:
                    break
                page += 1
        except Exception as exc:
            print(f"[!] Notice: page {page} fetch stopped: {exc}")
            break

    return releases


def _load_summary_index(summary_path: Path) -> Dict[str, Dict[str, Any]]:
    if not summary_path.exists():
        return {}
    try:
        rows = json.loads(summary_path.read_text(encoding="utf-8"))
        if isinstance(rows, list):
            return {
                str(r["release_tag"]): r
                for r in rows
                if isinstance(r, dict) and r.get("release_tag")
            }
    except Exception:
        pass
    return {}


class _TranscriptCache:
    """Lazy, ms-normalized loader for local public/transcripts/episodes/<tag>.json."""

    def __init__(self, episodes_dir: Path):
        self.episodes_dir = episodes_dir
        self._cache: Dict[str, Tuple[List[Dict[str, Any]], Optional[float]]] = {}

    def get(self, release_tag: str) -> Tuple[List[Dict[str, Any]], Optional[float]]:
        if not release_tag:
            return [], None
        if release_tag in self._cache:
            return self._cache[release_tag]
        path = self.episodes_dir / f"{release_tag}.json"
        if not path.exists():
            self._cache[release_tag] = ([], None)
            return [], None
        try:
            payload = json.loads(path.read_text(encoding="utf-8"))
            segs = payload if isinstance(payload, list) else (payload.get("segments") or [])
            segs, _ = normalize_segments_ms_to_s(segs)
            max_end = max((float(s.get("end", 0.0) or 0.0) for s in segs), default=0.0) if segs else None
            self._cache[release_tag] = (segs, max_end if (max_end and max_end > 0) else None)
        except Exception:
            self._cache[release_tag] = ([], None)
        return self._cache[release_tag]


def _select_release_clips_json_assets(assets: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Returns ALL per-episode/per-part *_clips.json assets on a release.
    Falls back to clips_catalog.json only if no *_clips.json asset exists.
    """
    dedicated = [
        a for a in assets
        if str(a.get("name") or "").endswith("_clips.json")
        and int(a.get("size") or 0) > 2
    ]
    if dedicated:
        dedicated.sort(key=lambda a: (str(a.get("name") or "").lower(), str(a.get("updated_at") or "")))
        return dedicated
    fallback = [
        a for a in assets
        if str(a.get("name") or "") == "clips_catalog.json"
        and int(a.get("size") or 0) > 2
    ]
    return fallback


def _match_clip_mp3_asset(
    rc: Dict[str, Any],
    clip_mp3_assets: List[Dict[str, Any]],
) -> Optional[Dict[str, Any]]:
    """
    Matches a clip metadata object ONLY against genuine highlight clip MP3 assets
    on the same release (never full episode MP3s).
    """
    if not clip_mp3_assets:
        return None
    target_fname = _norm_fname(rc.get("file_path") or rc.get("download_url") or "")
    if target_fname:
        exact = next((a for a in clip_mp3_assets if _norm_fname(a.get("name")) == target_fname), None)
        if exact:
            return exact

    # Fallback: match by timestamp prefix within <= 5s ONLY among genuine clip MP3s
    try:
        rc_start = float(rc.get("start_seconds") or 0.0)
        if rc_start > 200_000.0:
            rc_start = rc_start / 1000.0
    except (TypeError, ValueError):
        return None

    candidates: List[Tuple[float, Dict[str, Any]]] = []
    for a in clip_mp3_assets:
        a_start = parse_timestamp_prefix_seconds(str(a.get("name") or ""))
        if a_start is not None:
            diff = abs(a_start - rc_start)
            if diff <= 5.0:
                candidates.append((diff, a))
    if not candidates:
        return None
    candidates.sort(key=lambda pair: pair[0])
    return candidates[0][1]


def _repair_cross_episode_mismatch(
    clip: Dict[str, Any],
    matched_fname: str,
    segments: List[Dict[str, Any]],
) -> None:
    """
    Detects and neutralizes cross-episode metadata contamination (e.g. from legacy
    backfill_clips_metadata.py copying another episode's metadata by timestamp alone).
    """
    if not segments or not matched_fname:
        return
    snippet = str(clip.get("transcript_snippet") or "")
    if is_placeholder_metadata(clip):
        return
    status, best_t, _ = check_snippet_alignment(
        snippet,
        segments,
        float(clip.get("start_seconds") or 0.0),
        float(clip.get("end_seconds") or 0.0),
    )
    if status == "mismatch":
        fn_title = clean_title_from_clip_filename(matched_fname)
        fn_start = parse_timestamp_prefix_seconds(matched_fname)
        if fn_start is not None:
            clip["start_seconds"] = round(fn_start, 2)
            dur = float(clip.get("duration") or 60.0)
            if dur <= 0 or dur > 180.0:
                dur = 60.0
            clip["end_seconds"] = round(fn_start + dur, 2)
        if fn_title and fn_title.lower() != str(clip.get("title") or "").strip().lower():
            clip["title"] = fn_title
        win = extract_transcript_window(
            segments,
            float(clip["start_seconds"]),
            float(clip["end_seconds"]),
            tolerance_sec=5.0,
        )
        quote = build_quote_from_segments(win)
        if quote:
            clip["transcript_snippet"] = quote
            clip["reason"] = f"{clip['title']} captures a {round(float(clip.get('duration') or 60))}-second exchange from this Space."
        else:
            _title_specific_fallback(clip)
        clip["needs_regeneration"] = True
    elif status == "drifted" and best_t is not None:
        # Mark drifted clips so --repair-bad-clips queues them cleanly without guessing audio cuts
        clip["needs_regeneration"] = True


def _normalize_release_clip(
    raw_clip: Dict[str, Any],
    release_tag: str,
    canonical_episode_title: str,
    episode_date: Optional[str],
    matched_asset: Dict[str, Any],
    existing_by_key: Dict[str, Dict[str, Any]],
    segments: List[Dict[str, Any]],
    ep_duration_sec: Optional[float],
) -> Dict[str, Any]:
    clip = dict(raw_clip)
    asset_name = str(matched_asset.get("name") or "")
    source_release_url = str(matched_asset.get("browser_download_url") or "")
    fname_key = _norm_fname(asset_name)

    prev = existing_by_key.get(fname_key) or existing_by_key.get(f"{release_tag.lower()}::{fname_key}")

    # Normalize timestamps first (fixes legacy ms-as-seconds before grounding)
    normalize_clip_timestamps(clip, episode_duration_sec=ep_duration_sec)

    # Canonical episode identity & date
    clip["schema_version"] = CLIP_SCHEMA_VERSION
    clip["release_tag"] = release_tag
    clip["episode"] = canonical_episode_title
    clip["episode_date"] = episode_date

    # Title cleanup (preserve real titles, fix empty/hash artifacts)
    raw_title = str(clip.get("title") or "").strip()
    if not raw_title:
        raw_title = clean_title_from_clip_filename(asset_name)
    clip["title"] = raw_title

    clip["category"] = normalize_category(clip.get("category"))
    clip["viral_score"] = normalize_viral_score(clip.get("viral_score"), fallback=8)
    clip["speakers"] = normalize_clip_speakers(clip.get("speakers")) or ["Speaker"]

    # Preserve previously repaired non-placeholder metadata if incoming release JSON is placeholder
    if prev and is_placeholder_metadata(clip) and not is_placeholder_metadata(prev):
        if str(prev.get("release_tag") or release_tag) == release_tag:
            clip["reason"] = prev.get("reason", clip.get("reason"))
            clip["transcript_snippet"] = prev.get("transcript_snippet", clip.get("transcript_snippet"))

    # Preserve calibrated Gemini Decisions scores/categories across catalog rebuilds
    # when the incoming release JSON is from an older uncalibrated run
    if prev and prev.get("decision_judge") and not clip.get("decision_judge"):
        if str(prev.get("release_tag") or release_tag) == release_tag:
            clip["viral_score"] = normalize_viral_score(prev.get("viral_score"), fallback=clip["viral_score"])
            if prev.get("category"):
                clip["category"] = normalize_category(prev.get("category"))
            clip["decision_judge"] = prev["decision_judge"]
            if "decision_audio_judged" in prev:
                clip["decision_audio_judged"] = bool(prev["decision_audio_judged"])
            if isinstance(prev.get("decision_breakdown"), dict):
                clip["decision_breakdown"] = prev["decision_breakdown"]

    # Ground speakers & placeholders from actual local transcript
    if segments:
        _repair_cross_episode_mismatch(clip, asset_name, segments)
        refresh_clip_from_transcript(clip, segments)

    if is_placeholder_metadata(clip):
        _title_specific_fallback(clip)

    # Deterministic unique ID
    clip["id"] = make_clip_id(release_tag, float(clip["start_seconds"]), asset_name)

    # Audio URL handling: ALWAYS preserve source_release_url.
    # Keep existing R2 URL ONLY if it was already verified/present in existing catalog
    # (sync_clips_to_r2.py verifies & promotes all missing clips to R2).
    clip["source_release_url"] = source_release_url
    prev_fp = str((prev or {}).get("file_path") or "")
    if prev_fp.startswith(_R2_CDN_BASE + "/") and _norm_fname(prev_fp) == fname_key:
        clip["file_path"] = prev_fp
        clip["download_url"] = prev_fp
    else:
        clip["file_path"] = source_release_url
        clip["download_url"] = source_release_url

    # Clean internal/legacy backslash paths
    if "\\" in str(clip.get("file_path") or ""):
        clip["file_path"] = str(clip["file_path"]).replace("\\", "/")
    if "\\" in str(clip.get("download_url") or ""):
        clip["download_url"] = str(clip["download_url"]).replace("\\", "/")

    return clip


def build_synced_catalog(
    releases: List[Dict[str, Any]],
    existing_clips: List[Dict[str, Any]],
    summary_by_tag: Dict[str, Dict[str, Any]],
    episodes_dir: Path = EPISODES_DIR,
    token: str = "",
    fetch_remote_json_fn: Optional[Any] = None,
) -> Tuple[List[Dict[str, Any]], Dict[str, int]]:
    """
    Pure, testable catalog builder. Rebuilds the canonical catalog from live releases,
    merging rich metadata across ALL *_clips.json assets per release and grounding against
    local transcripts.
    """
    tx_cache = _TranscriptCache(episodes_dir)
    headers = {"User-Agent": "SpacePipe-ClipsSync"}
    if token:
        headers["Authorization"] = f"token {token}"

    def _default_fetch_json(url: str) -> Any:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=20.0) as resp:
            return json.loads(resp.read().decode("utf-8"))

    fetch_json = fetch_remote_json_fn or _default_fetch_json

    existing_by_key: Dict[str, Dict[str, Any]] = {}
    for c in existing_clips:
        if not isinstance(c, dict):
            continue
        fk = _norm_fname(c.get("file_path") or c.get("download_url") or "")
        if fk:
            existing_by_key[fk] = c
            rt = str(c.get("release_tag") or "").strip().lower()
            if rt:
                existing_by_key[f"{rt}::{fk}"] = c

    entries_by_unique_key: Dict[str, Dict[str, Any]] = {}
    stats = {
        "releases_scanned": len(releases),
        "excluded_releases": 0,
        "remote_json_loaded": 0,
        "standalone_mp3_added": 0,
        "dropped_unmatched_json_rows": 0,
        "dropped_long_or_invalid": 0,
    }

    for r in releases:
        release_tag = str(r.get("tag_name") or "").strip()
        if not release_tag:
            continue
        summary = summary_by_tag.get(release_tag) or {}
        canonical_title = str(r.get("name") or summary.get("title") or release_tag).strip()
        episode_date = extract_episode_date_iso(
            release={**summary, **r},
            release_tag=release_tag,
            title=canonical_title,
        )

        segments, ep_duration_sec = tx_cache.get(release_tag)
        if ep_duration_sec is None and summary.get("duration_sec"):
            try:
                ep_duration_sec = float(summary["duration_sec"])
            except (TypeError, ValueError):
                ep_duration_sec = None

        seg_count = len(segments) if segments else (int(summary["segment_count"]) if summary.get("segment_count") else None)
        if is_excluded_clip_episode(release_tag, canonical_title, duration_sec=ep_duration_sec, segment_count=seg_count):
            stats["excluded_releases"] += 1
            continue

        assets = r.get("assets") or []
        clip_mp3_assets = [a for a in assets if is_clip_mp3_asset_name(str(a.get("name") or ""))]
        if not clip_mp3_assets:
            continue

        seen_mp3_fnames: set[str] = set()
        has_authoritative_v2_json = False
        clips_json_assets = _select_release_clips_json_assets(assets)

        for cj_asset in clips_json_assets:
            dl_url = cj_asset.get("browser_download_url")
            if not dl_url:
                continue
            try:
                remote_meta = fetch_json(dl_url)
            except Exception:
                continue
            if not isinstance(remote_meta, list):
                continue
            stats["remote_json_loaded"] += 1
            if remote_meta and any(
                isinstance(rc, dict) and int(rc.get("schema_version") or 0) >= CLIP_SCHEMA_VERSION
                for rc in remote_meta
            ):
                has_authoritative_v2_json = True

            for rc in remote_meta:
                if not isinstance(rc, dict):
                    continue
                matched_asset = _match_clip_mp3_asset(rc, clip_mp3_assets)
                if not matched_asset:
                    stats["dropped_unmatched_json_rows"] += 1
                    continue

                norm_clip = _normalize_release_clip(
                    rc,
                    release_tag=release_tag,
                    canonical_episode_title=canonical_title,
                    episode_date=episode_date,
                    matched_asset=matched_asset,
                    existing_by_key=existing_by_key,
                    segments=segments,
                    ep_duration_sec=ep_duration_sec,
                )
                if float(norm_clip.get("duration") or 0) > 600.0 or float(norm_clip.get("end_seconds") or 0) <= float(norm_clip.get("start_seconds") or 0):
                    stats["dropped_long_or_invalid"] += 1
                    continue

                fname_low = _norm_fname(matched_asset.get("name"))
                seen_mp3_fnames.add(fname_low)
                ukey = f"{release_tag.lower()}::{fname_low}"
                prev_entry = entries_by_unique_key.get(ukey)
                if prev_entry is None:
                    entries_by_unique_key[ukey] = norm_clip
                else:
                    # Prefer non-placeholder and richer metadata
                    prev_ph = is_placeholder_metadata(prev_entry)
                    curr_ph = is_placeholder_metadata(norm_clip)
                    if prev_ph and not curr_ph:
                        entries_by_unique_key[ukey] = norm_clip
                    elif not prev_ph and not curr_ph and len(str(norm_clip.get("reason") or "")) > len(str(prev_entry.get("reason") or "")):
                        entries_by_unique_key[ukey] = norm_clip

        # Standalone clip MP3s on legacy releases that had no authoritative v2 *_clips.json
        if not has_authoritative_v2_json:
            for a in clip_mp3_assets:
                fname = str(a.get("name") or "")
                fname_low = _norm_fname(fname)
                if fname_low in seen_mp3_fnames:
                    continue
                source_url = str(a.get("browser_download_url") or "")
                raw_clip = parse_clip_info(
                    fname,
                    release_title=canonical_title,
                    source_release_url=source_url,
                    release_tag=release_tag,
                    episode_date=episode_date,
                )
                norm_clip = _normalize_release_clip(
                    raw_clip,
                    release_tag=release_tag,
                    canonical_episode_title=canonical_title,
                    episode_date=episode_date,
                    matched_asset=a,
                    existing_by_key=existing_by_key,
                    segments=segments,
                    ep_duration_sec=ep_duration_sec,
                )
                ukey = f"{release_tag.lower()}::{fname_low}"
                entries_by_unique_key[ukey] = norm_clip
                seen_mp3_fnames.add(fname_low)
                stats["standalone_mp3_added"] += 1

    final_clips = sort_clips_canonical(list(entries_by_unique_key.values()))
    return final_clips, stats


def _atomic_write_text(path: Path, content: str) -> None:
    import time

    path.parent.mkdir(parents=True, exist_ok=True)
    tmp = path.parent / f".{path.name}.{os.getpid()}.tmp"
    tmp.write_text(content, encoding="utf-8", newline="\n")
    try:
        for attempt in range(5):
            try:
                os.replace(tmp, path)
                return
            except PermissionError:
                if attempt == 4:
                    # Fallback on Windows when an antivirus/watcher briefly locks rename
                    path.write_text(content, encoding="utf-8", newline="\n")
                    return
                time.sleep(0.1 * (attempt + 1))
    finally:
        try:
            if tmp.exists():
                tmp.unlink()
        except Exception:
            pass


def main() -> None:
    parser = argparse.ArgumentParser(description="Synchronize canonical highlight clips catalog from repository releases")
    parser.add_argument("--repo", default=os.environ.get("REPO", os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")))
    parser.add_argument("--token", default=os.environ.get("GH_TOKEN", os.environ.get("GITHUB_TOKEN", "")))
    parser.add_argument("--releases-json", type=str, default="", help="Optional path to pre-fetched releases.json")
    parser.add_argument("--catalog-path", type=str, default=str(PUBLIC_CATALOG))
    parser.add_argument("--commit", action="store_true", help="Auto-commit updated catalog if changes occurred")
    args = parser.parse_args()

    catalog_path = Path(args.catalog_path)
    print(f"[*] Fetching releases to scan for highlight clips from {args.repo}...")
    releases_json = Path(args.releases_json) if args.releases_json else None
    releases = fetch_all_releases(args.repo, args.token or None, releases_json_path=releases_json)
    print(f"[✓] Retrieved {len(releases)} total releases.")

    existing_clips: List[Dict[str, Any]] = []
    if catalog_path.exists():
        try:
            loaded = json.loads(catalog_path.read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                existing_clips = loaded
        except Exception:
            existing_clips = []
    print(f"[*] Loaded {len(existing_clips)} existing catalog entries for R2/metadata preservation.")

    summary_by_tag = _load_summary_index(SUMMARY_INDEX)
    final_clips, stats = build_synced_catalog(
        releases=releases,
        existing_clips=existing_clips,
        summary_by_tag=summary_by_tag,
        episodes_dir=EPISODES_DIR,
        token=args.token or "",
    )

    new_text = json.dumps(final_clips, indent=2, ensure_ascii=False) + "\n"
    try:
        old_text = catalog_path.read_text(encoding="utf-8")
    except Exception:
        old_text = None
    catalog_changed = old_text is None or old_text.strip() != new_text.strip()
    if catalog_changed:
        _atomic_write_text(catalog_path, new_text)

    print(
        f"\n[✓] Synced {catalog_path}: {len(final_clips)} canonical clips "
        f"(excluded_releases={stats['excluded_releases']}, "
        f"remote_json={stats['remote_json_loaded']}, "
        f"standalone_mp3={stats['standalone_mp3_added']}, "
        f"changed={catalog_changed})."
    )

    if args.commit and catalog_changed:
        try:
            subprocess.run(["git", "config", "user.name", "github-actions[bot]"], check=True)
            subprocess.run(["git", "config", "user.email", "github-actions[bot]@users.noreply.github.com"], check=True)
            subprocess.run(["git", "add", str(catalog_path)], check=True)
            subprocess.run(["git", "commit", "-m", f"chore(clips): sync highlight clips catalog ({len(final_clips)} clips) [skip ci]"], check=True)
            subprocess.run(["bash", "scripts/git_push_retry.sh"], check=True)
            print("[✓] Committed and pushed updated clips catalog to git repository.")
        except Exception as git_err:
            print(f"[!] Notice: Git commit/push skipped: {git_err}")


if __name__ == "__main__":
    main()
