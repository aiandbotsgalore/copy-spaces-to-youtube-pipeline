#!/usr/bin/env python3
"""
scripts/batch_transcribe_queue.py

Discovers all untranscribed episodes across the GitHub repository,
sorts them chronologically in order of MOST RECENTLY RELEASED to OLDEST,
and executes Modal Cloud GPU transcription sequentially or in batches.
"""

import os
import sys
import re
import json
import time
import argparse
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import List, Dict, Any, Optional
import urllib.request

# Ensure repository root and scripts dir are in path
sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))

from clip_schema import (
    check_snippet_alignment,
    is_bad_heuristic_title,
    is_excluded_clip_episode,
    is_placeholder_metadata,
    normalize_segments_ms_to_s,
)

try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

MONTH_NAMES = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"]
MODAL_PREFERRED_MIN_BYTES = 150 * 1024 * 1024  # ~2.5+ hours of MP3/M4A audio


def is_modal_preferred_episode(item: Dict[str, Any]) -> bool:
    """Returns True when an episode is multi-part or large enough (>=150 MiB) that Modal GPU is preferred over ZeroGPU if Kaggle stalls."""
    return (
        int(item.get("mp3_count") or 1) > 1
        or int(item.get("total_audio_bytes") or 0) >= MODAL_PREFERRED_MIN_BYTES
    )


def fetch_active_transcribe_tags(repo: str, github_token: Optional[str] = None) -> set[str]:
    """Returns release tags that currently have an active/queued transcribe_episode.yml workflow run."""
    cmd = [
        "gh", "run", "list",
        "--repo", repo,
        "--workflow", "transcribe_episode.yml",
        "--limit", "20",
        "--json", "status,displayTitle",
    ]
    env = os.environ.copy()
    if github_token:
        env["GH_TOKEN"] = github_token
        env["GITHUB_TOKEN"] = github_token
    try:
        res = subprocess.run(cmd, capture_output=True, text=True, timeout=20, env=env)
        if res.returncode != 0 or not res.stdout.strip():
            return set()
        runs = json.loads(res.stdout)
    except Exception:
        return set()

    active_statuses = {"in_progress", "queued", "pending", "waiting", "requested"}
    active_tags: set[str] = set()
    for run in runs if isinstance(runs, list) else []:
        if not isinstance(run, dict):
            continue
        if str(run.get("status") or "").lower() not in active_statuses:
            continue
        title = str(run.get("displayTitle") or "")
        for tag_match in re.findall(r"\b(\d{8}_[A-Za-z0-9_]+)\b", title):
            active_tags.add(tag_match)
    return active_tags


def get_episode_recorded_timestamp(rel: Dict[str, Any]) -> tuple[int, str]:
    """
    Extracts the true live recorded timestamp (ms) and display string for a release.
    Priority identically matching utils/dates.ts:
      1. METADATA::EPISODE_DATE:: or METADATA::DATE::
      2. **Recorded:** field
      3. Tag name YYYYMMDD prefix
      4. Release name date regex
      5. Fallback to published_at / created_at
    """
    body = rel.get("body") or ""

    # 1. METADATA::EPISODE_DATE:: or METADATA::DATE::
    m = re.search(r"METADATA::(?:EPISODE_DATE|DATE)::(\d{4})[-/]?(\d{2})[-/]?(\d{2})", body)
    if m:
        try:
            y, mth, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if 2000 <= y <= 2099 and 1 <= mth <= 12 and 1 <= d <= 31:
                dt = datetime(y, mth, d, 12, 0, 0, tzinfo=timezone.utc)
                return int(dt.timestamp() * 1000), f"{MONTH_NAMES[mth - 1]} {d}, {y}"
        except Exception:
            pass

    # 2. **Recorded:**
    m = re.search(r"\*\*Recorded:\*\*\s*(\d{4})[-/]?(\d{2})[-/]?(\d{2})", body)
    if m:
        try:
            y, mth, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if 2000 <= y <= 2099 and 1 <= mth <= 12 and 1 <= d <= 31:
                dt = datetime(y, mth, d, 12, 0, 0, tzinfo=timezone.utc)
                return int(dt.timestamp() * 1000), f"{MONTH_NAMES[mth - 1]} {d}, {y}"
        except Exception:
            pass

    # 3. tag_name prefix YYYYMMDD (e.g. 20260909_1pKkOXAZPMZKj)
    tag = rel.get("tag_name") or ""
    m = re.match(r"^(?:v)?(\d{4})[-_]?(\d{2})[-_]?(\d{2})", tag)
    if m:
        try:
            y, mth, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if 2000 <= y <= 2099 and 1 <= mth <= 12 and 1 <= d <= 31:
                dt = datetime(y, mth, d, 12, 0, 0, tzinfo=timezone.utc)
                return int(dt.timestamp() * 1000), f"{MONTH_NAMES[mth - 1]} {d}, {y}"
        except Exception:
            pass

    # 4. Release name date regex
    name = rel.get("name") or ""
    m = re.search(r"\b(\d{4})[-/](\d{2})[-/](\d{2})\b", name)
    if m:
        try:
            y, mth, d = int(m.group(1)), int(m.group(2)), int(m.group(3))
            if 2000 <= y <= 2099 and 1 <= mth <= 12 and 1 <= d <= 31:
                dt = datetime(y, mth, d, 12, 0, 0, tzinfo=timezone.utc)
                return int(dt.timestamp() * 1000), f"{MONTH_NAMES[mth - 1]} {d}, {y}"
        except Exception:
            pass

    # 5. Fallback to published_at / created_at
    fallback = rel.get("published_at") or rel.get("created_at") or datetime.now(timezone.utc).isoformat()
    try:
        dt = datetime.fromisoformat(fallback.replace("Z", "+00:00"))
        return int(dt.timestamp() * 1000), f"{MONTH_NAMES[dt.month - 1]} {dt.day}, {dt.year}"
    except Exception:
        return 0, "Unknown Date"


def fetch_all_releases(repo: str, github_token: Optional[str] = None) -> List[Dict[str, Any]]:
    """Fetches all repository releases with pagination using gh api or requests."""
    print(f"[*] Fetching releases for {repo}...")
    # 1. Try gh api if available
    cmd = ["gh", "api", f"repos/{repo}/releases?per_page=100", "--paginate"]
    env = os.environ.copy()
    if github_token:
        env["GH_TOKEN"] = github_token
        env["GITHUB_TOKEN"] = github_token

    try:
        res = subprocess.run(cmd, capture_output=True, text=True, check=True, env=env)
        raw = res.stdout
        releases = []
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
            print(f"[✓] Retrieved {len(releases)} total releases via gh CLI.")
            return releases
    except Exception:
        pass

    # 2. Fallback: direct HTTP requests via urllib with pagination
    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-BatchQueue"}
    if github_token:
        headers["Authorization"] = f"token {github_token}"

    releases = []
    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
                if not batch:
                    break
                releases.extend(batch)
                if len(batch) < 100:
                    break
                page += 1
        except urllib.error.HTTPError as e:
            print(f"[!] Warning: HTTP release fetch stopped on page {page}: {e}")
            if e.code in (401, 403) and page == 1 and not releases:
                raise RuntimeError(
                    f"GitHub REST API rejected release fetch with HTTP {e.code} ({e.reason}). "
                    "Check that RELEASE_UPLOAD_PAT / GH_TOKEN is valid and not expired."
                ) from e
            break
        except Exception as e:
            print(f"[!] Warning: HTTP release fetch stopped on page {page}: {e}")
            break

    print(f"[✓] Retrieved {len(releases)} total releases via GitHub REST API.")
    return releases


def is_music_loop_title(title: str) -> bool:
    """Identifies 24/7 continuous music loop streams by title pattern (never by raw size/part count)."""
    t = (title or "").strip().lower()
    return bool(re.search(
        r"(?:^|[_\s/\-])24[_/\-\s]?7(?:$|[_\s/\-])|music[_\s-]+till[_\s-]+next|radio[_\s-]+loop|nonstop[_\s-]+music",
        t,
    ))


def _has_active_release_lock(assets: List[Dict[str, Any]], stale_hours: float = 4.0) -> bool:
    """Checks if release has an active lock based on updated_at age (< stale_hours)."""
    for a in assets or []:
        if a.get("name") in (".transcribing.lock", "default.transcribing.lock", "spacepipe.transcribing.lock"):
            ts = str(a.get("updated_at") or a.get("created_at") or "").strip()
            if not ts:
                return True
            try:
                dt = datetime.fromisoformat(ts.replace("Z", "+00:00"))
                if dt.tzinfo is None:
                    dt = dt.replace(tzinfo=timezone.utc)
                return (datetime.now(timezone.utc) - dt).total_seconds() < (stale_hours * 3600.0)
            except Exception:
                return True
    return False


def analyze_releases(releases: List[Dict[str, Any]], since_date: str = "2026-10-27") -> Dict[str, Any]:
    """Identifies transcribed vs untranscribed episodes and prioritizes recent episodes (since Oct 27, 2026) first."""
    transcribed = []
    untranscribed = []
    no_audio = []

    cutoff_ms = 0
    if since_date and since_date.lower() not in ("all", "none", "0"):
        try:
            parts = [int(p) for p in since_date.split("-")]
            cutoff_dt = datetime(parts[0], parts[1], parts[2], 0, 0, 0, tzinfo=timezone.utc)
            cutoff_ms = int(cutoff_dt.timestamp() * 1000)
        except Exception:
            cutoff_ms = int(datetime(2026, 10, 27, 0, 0, 0, tzinfo=timezone.utc).timestamp() * 1000)

    for rel in releases:
        tag = rel.get("tag_name", "")
        name = rel.get("name") or tag
        assets = rel.get("assets", [])

        audio_exts = (".mp3", ".m4a", ".wav", ".aac")
        mp3_assets = [
            a for a in assets
            if a.get("name", "").lower().endswith(audio_exts)
            and not a.get("name", "").lower().startswith("clip_")
            and not re.match(r"^\d+(?:h\d+)?m\d+s_", a.get("name", ""))
        ]
        if not mp3_assets:
            mp3_assets = [a for a in assets if a.get("name", "").lower().endswith(audio_exts)]

        has_audio = len(mp3_assets) > 0
        transcript_assets = [
            a for a in assets 
            if (
                a.get("name", "").endswith(".json")
                and not a.get("name", "").endswith(("_clips.json", ".embeddings.json", "_voiceprints.json", ".checkpoint.json"))
                and a.get("name") != "clips_catalog.json"
            )
            or a.get("name", "").endswith(".txt")
        ]
        has_transcript = any(a.get("size", 0) > 100 for a in transcript_assets)

        clip_assets = [
            a for a in assets 
            if ((a.get("name", "").endswith("_clips.json") or a.get("name") == "clips_catalog.json") and a.get("size", 0) > 100)
            or (a.get("name", "").endswith(".mp3") and not re.match(r"^20\d{6}_", a.get("name", "")) and re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s", a.get("name", "")))
        ]
        has_clips = len(clip_assets) > 0

        timestamp_ms, date_display = get_episode_recorded_timestamp(rel)

        published_at = rel.get("published_at") or rel.get("created_at") or ""
        pub_ts = 0
        if published_at:
            try:
                pub_dt = datetime.fromisoformat(published_at.replace("Z", "+00:00"))
                pub_ts = int(pub_dt.timestamp() * 1000)
            except Exception:
                pub_ts = 0

        # Recent check: either recorded on/after cutoff OR published on/after cutoff
        is_recent = False
        if cutoff_ms > 0:
            is_recent = (timestamp_ms >= cutoff_ms) or (pub_ts >= cutoff_ms)

        total_audio_bytes = sum(a.get("size", 0) for a in mp3_assets)
        is_placeholder = tag.startswith("test-placeholder") or "placeholder" in name.lower() or total_audio_bytes < 5000
        music_loop = is_music_loop_title(name)
        locked = _has_active_release_lock(assets)

        info = {
            "tag": tag,
            "name": name,
            "timestamp_ms": timestamp_ms,
            "pub_ts": pub_ts,
            "published_at": published_at,
            "is_recent": is_recent,
            "is_music_loop": music_loop,
            "is_locked": locked,
            "date_display": date_display,
            "mp3_count": len(mp3_assets),
            "total_audio_bytes": total_audio_bytes,
            "has_audio": has_audio and not is_placeholder,
            "has_transcript": has_transcript,
            "has_clips": has_clips,
        }

        if not has_audio or is_placeholder:
            no_audio.append(info)
        elif has_transcript:
            transcribed.append(info)
        else:
            untranscribed.append(info)

    # Missing clips: non-excluded, non-music transcribed episodes that have no highlight clips generated yet
    missing_clips = [
        item for item in transcribed
        if not item["has_clips"]
        and not item.get("is_music_loop")
        and not is_excluded_clip_episode(item["tag"], item["name"])
    ]

    # Load known failure history to deprioritize stubborn poison pills (>= 3 failures)
    status_file = Path("public/transcripts/transcription_status.json")
    failed_history = {}
    if status_file.exists():
        try:
            with open(status_file, "r", encoding="utf-8") as f:
                prev_data = json.load(f)
                failed_history = prev_data.get("failed_episodes", {})
        except Exception:
            pass

    # Separate recent episodes (since Oct 27, 2026) from older backlog, moving 24/7 music loops behind all real shows
    recent_untranscribed = [item for item in untranscribed if item.get("is_recent") and not item.get("is_music_loop")]
    backlog_untranscribed = [item for item in untranscribed if not item.get("is_recent") and not item.get("is_music_loop")]
    music_loop_untranscribed = [item for item in untranscribed if item.get("is_music_loop")]

    # Sort each partition strictly from most recent recorded Space date -> oldest
    recent_untranscribed.sort(
        key=lambda x: (x["timestamp_ms"] if x["timestamp_ms"] > 0 else x.get("pub_ts", 0), x.get("pub_ts", 0)),
        reverse=True,
    )
    backlog_untranscribed.sort(
        key=lambda x: (x["timestamp_ms"] if x["timestamp_ms"] > 0 else x.get("pub_ts", 0), x.get("pub_ts", 0)),
        reverse=True,
    )
    music_loop_untranscribed.sort(
        key=lambda x: (x["timestamp_ms"] if x["timestamp_ms"] > 0 else x.get("pub_ts", 0), x.get("pub_ts", 0)),
        reverse=True,
    )
    transcribed.sort(key=lambda x: x["timestamp_ms"], reverse=True)
    missing_clips.sort(key=lambda x: x["timestamp_ms"], reverse=True)

    # For recent episodes, clear stale failure history (e.g. from previous Modal 429 credit issues)
    for item in recent_untranscribed:
        tag = item["tag"]
        if tag in failed_history:
            del failed_history[tag]

    # Separate healthy untranscribed from repeated failures (>= 3 attempts) for backlog
    healthy_backlog = []
    deprioritized_backlog = []
    for item in backlog_untranscribed:
        attempts = failed_history.get(item["tag"], {}).get("attempts", 0)
        if attempts >= 3:
            deprioritized_backlog.append(item)
        else:
            healthy_backlog.append(item)

    # Ordered untranscribed: Recent real shows -> healthy backlog -> deprioritized -> 24/7 music loops
    ordered_untranscribed = recent_untranscribed + healthy_backlog + deprioritized_backlog + music_loop_untranscribed

    return {
        "total_releases": len(releases),
        "transcribed": transcribed,
        "untranscribed": ordered_untranscribed,
        "music_loop_untranscribed": music_loop_untranscribed,
        "missing_clips": missing_clips,
        "no_audio": no_audio,
        "failed_history": failed_history,
        "recent_untranscribed": recent_untranscribed,
        "since_date": since_date,
    }


def save_status_manifest(
    analysis: Dict[str, Any],
    failed_history: Optional[Dict[str, Any]] = None,
    include_music_loops: bool = False,
):
    """Saves live progress summary to public/transcripts/transcription_status.json."""
    status_file = Path("public/transcripts/transcription_status.json")
    status_file.parent.mkdir(parents=True, exist_ok=True)

    active_untranscribed = (
        list(analysis["untranscribed"])
        if include_music_loops
        else [i for i in analysis["untranscribed"] if not i.get("is_music_loop")]
    )
    music_loop_count = len(analysis.get("music_loop_untranscribed", []))
    total_with_audio = len(analysis["transcribed"]) + len(active_untranscribed)
    pct = round((len(analysis["transcribed"]) / total_with_audio * 100), 1) if total_with_audio else 100.0

    history = failed_history if failed_history is not None else analysis.get("failed_history", {})
    recent_untranscribed = analysis.get("recent_untranscribed", [])

    fatal_error = None
    data = {
        "last_updated": datetime.now(timezone.utc).isoformat(),
        "total_episodes_with_audio": total_with_audio,
        "transcribed_count": len(analysis["transcribed"]),
        "untranscribed_count": len(active_untranscribed),
        "excluded_music_loops_count": music_loop_count,
        "recent_untranscribed_count": len(recent_untranscribed),
        "focus_mode": "recent_only" if recent_untranscribed else "backlog",
        "recent_cutoff": analysis.get("since_date", "2026-10-27"),
        "percent_complete": pct,
        "auto_chain_active": len(active_untranscribed) > 0 and not fatal_error,
        "is_queue_complete": len(active_untranscribed) == 0,
        "fatal_error": fatal_error,
        "failed_episodes": history,
        "next_in_queue": [
            {
                "tag": item["tag"],
                "name": item["name"],
                "date": item["date_display"],
                "is_recent": item.get("is_recent", False),
                "mp3_count": int(item.get("mp3_count") or 1),
                "total_audio_bytes": int(item.get("total_audio_bytes") or 0),
            }
            for item in active_untranscribed[:20]
        ]
    }
    with open(status_file, "w", encoding="utf-8") as f:
        json.dump(data, f, indent=2)
    recent_msg = f", {len(recent_untranscribed)} recent since Oct 27" if recent_untranscribed else " (all recent finished!)"
    print(f"[✓] Status manifest updated: {status_file} ({pct}% complete, {len(active_untranscribed)} remaining{recent_msg})")


def find_bad_clip_release_tags(
    catalog_path: Path = Path("public/clips/clips_catalog.json"),
    episodes_dir: Path = Path("public/transcripts/episodes"),
) -> List[Dict[str, Any]]:
    """
    Scans the canonical clips catalog and returns release tags whose clips need clean
    regeneration (heuristic 'Speaker ...' titles, drifted/cross-episode quotes, placeholders,
    or legacy ms-bug episodes).
    """
    if not catalog_path.exists():
        return []
    try:
        clips = json.loads(catalog_path.read_text(encoding="utf-8"))
    except Exception:
        return []
    if not isinstance(clips, list):
        return []

    by_tag: Dict[str, Dict[str, Any]] = {}
    tx_cache: Dict[str, List[Dict[str, Any]]] = {}

    for c in clips:
        if not isinstance(c, dict):
            continue
        tag = str(c.get("release_tag") or "").strip()
        if not tag or is_excluded_clip_episode(tag, str(c.get("episode") or "")):
            continue

        reasons: List[str] = []
        if is_bad_heuristic_title(c.get("title")):
            reasons.append("heuristic_title")
        if is_placeholder_metadata(c):
            reasons.append("placeholder")
        if c.get("needs_regeneration"):
            reasons.append("flagged_regeneration")
        if tag == "20260823_1YGNrbvMDlQGw":
            reasons.append("legacy_ms_bug")

        if not reasons and episodes_dir.exists():
            if tag not in tx_cache:
                ep_file = episodes_dir / f"{tag}.json"
                if ep_file.exists():
                    try:
                        raw = json.loads(ep_file.read_text(encoding="utf-8"))
                        segs = raw if isinstance(raw, list) else (raw.get("segments") or [])
                        segs, _ = normalize_segments_ms_to_s(segs)
                        tx_cache[tag] = segs
                    except Exception:
                        tx_cache[tag] = []
                else:
                    tx_cache[tag] = []
            segs = tx_cache[tag]
            if segs:
                status, _, _ = check_snippet_alignment(
                    str(c.get("transcript_snippet") or ""),
                    segs,
                    float(c.get("start_seconds") or 0.0),
                    float(c.get("end_seconds") or 0.0),
                )
                if status in ("drifted", "mismatch"):
                    reasons.append(f"transcript_{status}")

        if reasons:
            entry = by_tag.setdefault(tag, {
                "tag": tag,
                "name": str(c.get("episode") or tag),
                "date_display": str(c.get("episode_date") or "Unknown Date"),
                "reasons": set(),
                "bad_clip_count": 0,
            })
            entry["reasons"].update(reasons)
            entry["bad_clip_count"] += 1

    out = []
    for entry in by_tag.values():
        entry["reasons"] = sorted(entry["reasons"])
        out.append(entry)
    out.sort(key=lambda x: (x["date_display"], x["tag"]), reverse=True)
    return out


def main():
    parser = argparse.ArgumentParser(description="Batch Transcribe Episodes in order from newest to oldest")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline", help="GitHub repo")
    parser.add_argument("--limit", type=int, default=10, help="Number of episodes to transcribe (0 for all)")
    parser.add_argument(
        "--engine",
        type=str,
        choices=["zerogpu", "whisper", "modal"],
        default="zerogpu",
        help="Transcription engine (default: zerogpu; pass 'modal' explicitly for paid Modal GPU)",
    )
    parser.add_argument("--since", type=str, default="2026-10-27", help="Prioritize episodes since date (YYYY-MM-DD, default: 2026-10-27). Pass 'all' to disable filter.")
    parser.add_argument("--missing-clips", action="store_true", help="Process transcribed episodes that are missing highlight clips")
    parser.add_argument("--repair-bad-clips", action="store_true", help="Regenerate episodes whose existing clips have heuristic titles, drift, placeholders, or cross-episode corruption")
    parser.add_argument("--free-only", action="store_true", help="Use $0 free-tier AI providers only and stop cleanly on rate limit (default for clip backfill)")
    parser.add_argument("--dry-run", action="store_true", help="Preview queue and exit without dispatching jobs")
    parser.add_argument("--emit-matrix", action="store_true", help="Outputs next batch as JSON array to GITHUB_OUTPUT for GitHub Actions matrix jobs")
    parser.add_argument("--include-music-loops", action="store_true", help="Include demoted 24/7 music loop streams")
    parser.add_argument("--tags", type=str, default="", help="Comma-separated list of specific release tags to target")
    parser.add_argument(
        "--skip-completed-tags",
        action="store_true",
        help="With --tags, skip any tag that already has a transcript asset on its GitHub release",
    )
    parser.add_argument(
        "--skip-active-workflow-tags",
        action="store_true",
        help="Skip episodes that already have an in_progress or queued transcribe_episode.yml run (prevents Kaggle/Modal races)",
    )
    parser.add_argument("--shard-index", type=int, default=0, help="0-based shard index for parallel workers")
    parser.add_argument("--num-shards", type=int, default=1, help="Total number of parallel shards")
    parser.add_argument("--skip-index-rebuild", action="store_true", help="Skip full build_transcripts_index.py rebuild after batch")
    parser.add_argument("--token", type=str, default=os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN"))
    args = parser.parse_args()

    releases = fetch_all_releases(args.repo, args.token)
    if not releases:
        print("[!] No releases found.")
        sys.exit(1)

    analysis = analyze_releases(releases, since_date=args.since)
    save_status_manifest(analysis, include_music_loops=args.include_music_loops)

    active_pending = (
        analysis["untranscribed"]
        if args.include_music_loops
        else [i for i in analysis["untranscribed"] if not i.get("is_music_loop")]
    )
    total_with_audio = len(analysis["transcribed"]) + len(active_pending)
    pct = (len(analysis["transcribed"]) / total_with_audio * 100) if total_with_audio else 100.0
    recent_pending = analysis.get("recent_untranscribed", [])
    music_count = len(analysis.get("music_loop_untranscribed", []))

    print("\n" + "=" * 65)
    print("           EPISODE TRANSCRIPTION STATUS & QUEUE               ")
    print("=" * 65)
    print(f"  • Total Releases:           {analysis['total_releases']}")
    print(f"  • Episodes with Audio:      {total_with_audio}")
    print(f"  • Already Transcribed:      {len(analysis['transcribed'])} ({pct:.1f}%)")
    print(f"  • Untranscribed Remaining:  {len(active_pending)} ({music_count} excluded 24/7 loop(s))")
    print(f"  • Untranscribed Recent:     {len(recent_pending)} (since {args.since})")
    print(f"  • Transcribed Missing Clips:{len(analysis['missing_clips'])}")
    print("=" * 65)

    explicit_tags = [t.strip() for t in (args.tags or "").split(",") if t.strip()]
    is_clip_job = args.missing_clips or args.repair_bad_clips
    if args.repair_bad_clips:
        bad_entries = find_bad_clip_release_tags()
        by_tag_all = {item["tag"]: item for item in (analysis["transcribed"] + analysis["untranscribed"])}
        queue = []
        for b in bad_entries:
            info = dict(by_tag_all.get(b["tag"]) or {
                "tag": b["tag"],
                "name": b["name"],
                "date_display": b["date_display"],
                "total_audio_bytes": 0,
                "mp3_count": 1,
            })
            info["repair_reasons"] = b["reasons"]
            queue.append(info)
        if not queue:
            print("\n[🎉] No bad/drifted/heuristic clip releases found to regenerate!")
            sys.exit(0)
        print(f"\n[🔧] REPAIR BAD CLIPS MODE: Found {len(queue)} release(s) needing clean regeneration.")
    elif args.missing_clips:
        queue = analysis["missing_clips"]
        if not queue:
            print("\n[🎉] All transcribed episodes already have highlight clips generated!")
            sys.exit(0)
    elif explicit_tags:
        if args.skip_completed_tags:
            transcribed_tags = {item["tag"] for item in analysis["transcribed"]}
            by_untranscribed = {item["tag"]: item for item in analysis["untranscribed"]}
            skipped_done = [t for t in explicit_tags if t in transcribed_tags]
            if skipped_done:
                print(f"\n[✓] Skipping already-transcribed tag(s): {', '.join(skipped_done)}")
            queue = [by_untranscribed[t] for t in explicit_tags if t in by_untranscribed]
            skipped_missing = [t for t in explicit_tags if t not in transcribed_tags and t not in by_untranscribed]
            if skipped_missing:
                print(f"[!] Skipping tag(s) not found in untranscribed audio releases: {', '.join(skipped_missing)}")
            print(f"[🎯] EXPLICIT TAGS MODE (untranscribed only): Targeting {len(queue)} remaining episode(s).")
        else:
            by_tag = {item["tag"]: item for item in (analysis["untranscribed"] + analysis["transcribed"])}
            queue = [by_tag[t] for t in explicit_tags if t in by_tag]
            print(f"\n[🎯] EXPLICIT TAGS MODE: Targeting {len(queue)} requested episode(s).")
    else:
        if recent_pending:
            print(f"\n[🎯] FOCUS MODE: Prioritizing {len(recent_pending)} real episode(s) since {args.since} (demoted {music_count} 24/7 loop(s)).\n")
            queue = list(recent_pending)
        else:
            print(f"\n[✓] All recent real episodes since {args.since} are transcribed! Processing historical backlog.\n")
            queue = [item for item in analysis["untranscribed"] if args.include_music_loops or not item.get("is_music_loop")]
        if args.include_music_loops and recent_pending:
            queue = queue + list(analysis.get("music_loop_untranscribed", []))
        queue = [item for item in queue if not item.get("is_locked")]

    if args.skip_active_workflow_tags and queue and not is_clip_job:
        active_wf_tags = fetch_active_transcribe_tags(args.repo, args.token)
        if active_wf_tags:
            skipped_active = [item["tag"] for item in queue if item["tag"] in active_wf_tags]
            if skipped_active:
                print(
                    f"[Skip] Skipping {len(skipped_active)} episode(s) already active in transcribe_episode.yml: "
                    f"{', '.join(skipped_active)}"
                )
                queue = [item for item in queue if item["tag"] not in active_wf_tags]

    if not queue:
        print("\n[🎉] No matching untranscribed episodes in queue!")
        if args.emit_matrix:
            github_output = os.environ.get("GITHUB_OUTPUT")
            if github_output:
                try:
                    with open(github_output, "a", encoding="utf-8") as f:
                        f.write("matrix=[]\n")
                        f.write("has_items=false\n")
                        f.write("count=0\n")
                        f.write("remaining_tags=\n")
                        f.write("modal_preferred_tags=\n")
                except Exception as e:
                    print(f"[!] Notice: Failed to write GITHUB_OUTPUT: {e}")
        sys.exit(0)

    if args.num_shards > 1:
        queue = [item for idx_q, item in enumerate(queue) if (idx_q % args.num_shards) == args.shard_index]
        print(f"[*] Shard filter ({args.shard_index}/{args.num_shards}): {len(queue)} item(s)")

    to_process = queue if args.limit <= 0 else queue[:args.limit]

    print(f"[*] Processing Order: Most Recently Released -> Oldest")
    print(f"[*] Batch size for this run: {len(to_process)} episode(s)\n")

    for i, item in enumerate(to_process, 1):
        mb = item["total_audio_bytes"] / (1024 * 1024)
        print(f"  {i:2d}. [{item['date_display']}] {item['tag']} - {item['name']} ({mb:.1f} MB, {item['mp3_count']} part(s))")

    if args.emit_matrix:
        matrix_tags = [item["tag"] for item in to_process]
        modal_pref_tags = [item["tag"] for item in to_process if is_modal_preferred_episode(item)]
        matrix_json = json.dumps(matrix_tags)
        print(f"\n[Matrix Batch Output]: {matrix_json}")
        github_output = os.environ.get("GITHUB_OUTPUT")
        if github_output:
            try:
                with open(github_output, "a", encoding="utf-8") as f:
                    f.write(f"matrix={matrix_json}\n")
                    f.write(f"has_items={'true' if matrix_tags else 'false'}\n")
                    f.write(f"count={len(matrix_tags)}\n")
                    f.write(f"remaining_tags={','.join(matrix_tags)}\n")
                    f.write(f"modal_preferred_tags={','.join(modal_pref_tags)}\n")
                print(f"[✓] Wrote matrix output to GITHUB_OUTPUT: count={len(matrix_tags)}")
            except Exception as e:
                print(f"[!] Notice: Failed to write GITHUB_OUTPUT: {e}")
        sys.exit(0)

    if args.dry_run:
        github_output = os.environ.get("GITHUB_OUTPUT")
        if github_output:
            remaining_count = len(queue)
            has_more = remaining_count > 0
            try:
                with open(github_output, "a", encoding="utf-8") as f:
                    f.write(f"has_more={'true' if has_more else 'false'}\n")
                    f.write(f"remaining_count={remaining_count}\n")
                    f.write(f"transcribed_count={len(analysis['transcribed'])}\n")
                    f.write(f"success_count=0\n")
            except Exception as e:
                print(f"[!] Notice: Failed to write GITHUB_OUTPUT: {e}")
        print("\n[✓] Dry-run complete. Exiting without dispatching transcription jobs.")
        sys.exit(0)

    # Execute transcription for each item in the batch sequentially
    print("\n" + "=" * 65)
    print("          STARTING CLOUD WHISPER TRANSCRIPTION BATCH         ")
    print("=" * 65)

    success_count = 0
    failed_items = []

    for idx, item in enumerate(to_process, 1):
        tag = item["tag"]
        name = item["name"]
        action_verb = "Regenerating clips for" if args.repair_bad_clips else ("Extracting clips for" if args.missing_clips else "Transcribing")
        print(f"\n>>> [{idx}/{len(to_process)}] {action_verb}: {tag} ({name})...")

        if is_clip_job:
            cmd = [
                sys.executable,
                "scripts/find_and_cut_best_clips.py",
                "--release-tag", tag,
                "--repo", args.repo,
                "--limit", "5",
                "--free-only",
            ]
            if args.repair_bad_clips:
                cmd.append("--force")
        elif args.engine == "zerogpu":
            cmd = [sys.executable, "scripts/cloud_transcribe_client.py", "--release-tag", tag, "--repo", args.repo]
        elif args.engine == "modal":
            cmd = [sys.executable, "scripts/modal_transcribe_client.py", "--release-tag", tag, "--repo", args.repo]
        else:
            cmd = [sys.executable, "scripts/transcribe_and_diarize.py", "--release-tag", tag, "--repo", args.repo, "--engine", args.engine]
        start_time = time.time()
        recent_lines: List[str] = []
        try:
            proc = subprocess.Popen(
                cmd,
                stdout=subprocess.PIPE,
                stderr=subprocess.STDOUT,
                text=True,
                bufsize=1,
                errors="replace"
            )
            if proc.stdout:
                for line in iter(proc.stdout.readline, ""):
                    line_clean = line.rstrip()
                    if line_clean:
                        recent_lines.append(line_clean)
                        if len(recent_lines) > 25:
                            recent_lines.pop(0)
                        print(f"    [{tag}] {line_clean}", flush=True)
                proc.stdout.close()
            ret_code = proc.wait()
            elapsed = time.time() - start_time
            combined_output = "\n".join(recent_lines)
            if is_clip_job and "status=rate_limited" in combined_output:
                print(f"[⏳] Free-tier AI provider rate-limited on {tag}; stopping batch cleanly to resume next run.", flush=True)
                break
            if ret_code == 0:
                print(f"[✓] Completed {tag} in {elapsed:.1f}s!", flush=True)
                success_count += 1
            else:
                error_summary = f"Process exited with code {ret_code}"
                if "Modal Transcription Error" in combined_output:
                    m = re.search(r"Modal Transcription Error:\s*(.+)", combined_output)
                    error_summary = m.group(1)[:120] if m else "Modal Transcription Error"
                elif recent_lines:
                    error_summary = recent_lines[-1][:120]

                print(f"[!] Failed transcribing {tag} ({error_summary}) after {elapsed:.1f}s.", flush=True)
                failed_items.append({"tag": tag, "error": error_summary})
        except Exception as e:
            elapsed = time.time() - start_time
            print(f"[!] Error processing {tag}: {e}. Continuing queue...", flush=True)
            failed_items.append({"tag": tag, "error": str(e)})

    # Update failure history
    failed_history = analysis.get("failed_history", {})
    for f in failed_items:
        t = f["tag"]
        prev = failed_history.get(t, {"attempts": 0})
        failed_history[t] = {
            "attempts": prev.get("attempts", 0) + 1,
            "last_error": str(f["error"]),
            "last_attempt": datetime.now(timezone.utc).isoformat()
        }
    for item in to_process:
        if item["tag"] not in [f["tag"] for f in failed_items]:
            failed_history.pop(item["tag"], None)

    # Post-batch tasks: rebuild search index and sync clips
    if is_clip_job:
        print("\n[*] Syncing highlight clips catalog...")
        try:
            subprocess.run([sys.executable, "scripts/sync_clips_catalog.py", "--repo", args.repo], check=False)
            print("[✓] Clips catalog sync complete!")
        except Exception as e:
            print(f"[!] Notice: sync_clips_catalog.py failed: {e}")

    if not args.skip_index_rebuild:
        print("\n[*] Rebuilding transcript search index with all newly uploaded transcripts...")
        try:
            subprocess.run([sys.executable, "scripts/build_transcripts_index.py"], check=True)
            print("[✓] Search index rebuild complete!")
        except Exception as e:
            print(f"[!] Notice: build_transcripts_index.py failed: {e}")

    # Re-analyze to update status file
    fresh_analysis = analysis
    try:
        fresh_releases = fetch_all_releases(args.repo, args.token)
        fresh_analysis = analyze_releases(fresh_releases, since_date=args.since)
        save_status_manifest(fresh_analysis, failed_history)
    except Exception as e:
        print(f"[!] Notice: failed to update final status manifest: {e}")

    # Emit outputs to GitHub Actions runner
    remaining_count = len(fresh_analysis["missing_clips"] if args.missing_clips else fresh_analysis["untranscribed"])
    # Crucial safeguard: only auto-chain if at least one episode was successfully transcribed
    has_more = (remaining_count > 0) and (success_count > 0)
    github_output = os.environ.get("GITHUB_OUTPUT")
    if github_output:
        try:
            with open(github_output, "a", encoding="utf-8") as f:
                f.write(f"has_more={'true' if has_more else 'false'}\n")
                f.write(f"remaining_count={remaining_count}\n")
                f.write(f"transcribed_count={len(fresh_analysis['transcribed'])}\n")
                f.write(f"success_count={success_count}\n")
            print(f"[✓] Emitted GitHub Action outputs: has_more={has_more}, remaining_count={remaining_count}, success_count={success_count}")
        except Exception as e:
            print(f"[!] Notice: Failed to write GITHUB_OUTPUT: {e}")

    print("\n" + "=" * 65)
    print("                    BATCH TRANSCRIPTION SUMMARY                 ")
    print("=" * 65)
    print(f"  • Successfully Transcribed: {success_count} / {len(to_process)}")
    print(f"  • Remaining Untranscribed:  {remaining_count}")
    print(f"  • Auto-Chain Eligible:      {'Yes (has_more=true)' if has_more else 'No (queue complete!)'}")
    if failed_items:
        print(f"  • Failed: {len(failed_items)}")
        for f in failed_items:
            print(f"      - {f['tag']}: {f['error']}")
    print("=" * 65 + "\n")


if __name__ == "__main__":
    main()
