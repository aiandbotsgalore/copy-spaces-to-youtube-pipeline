#!/usr/bin/env python3
"""
scripts/build_transcripts_index.py

Compiles a unified, compact transcripts search index (public/transcripts/transcripts_search_index.json)
from all GitHub Release transcripts. This powers the cross-episode global search in the React web app.
Zero local disk usage for audio: only text JSON transcripts are processed.
"""

import os
import sys
import re
import json
import shutil
import subprocess
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from scripts.clean_transcript_index import clean_episode_segments
except ImportError:
    from clean_transcript_index import clean_episode_segments

INDEX_PATH = Path("public/transcripts/transcripts_search_index.json")
DIST_INDEX_PATH = Path("dist/transcripts/transcripts_search_index.json")
SUMMARY_INDEX_PATH = Path("public/transcripts/transcripts_summary_index.json")
DIST_SUMMARY_INDEX_PATH = Path("dist/transcripts/transcripts_summary_index.json")
EPISODES_DIR = Path("public/transcripts/episodes")
DIST_EPISODES_DIR = Path("dist/transcripts/episodes")
CACHE_DIR = Path(".cache/transcripts")
CACHE_DIR.mkdir(parents=True, exist_ok=True)
EPISODES_DIR.mkdir(parents=True, exist_ok=True)

CLIP_PREFIX_RE = re.compile(r"^(?:\d+h)?\d{1,3}m\d{2}s_", re.IGNORECASE)
_AUX_JSON_SUFFIXES = ("_clips.json", ".embeddings.json", "_voiceprints.json", ".checkpoint.json")


def _is_clip_prefixed_asset(name: str) -> bool:
    """Returns True only for timestamped highlight clip filenames (e.g. 05m12s_..., 03h05m09s_...)."""
    return bool(CLIP_PREFIX_RE.match(name or ""))


def select_best_transcript_asset(assets: list, rel_tag: str = ""):
    """Selects the newest non-clip transcript asset (.json preferred over .txt) by updated_at then size."""
    def _recency_key(asset: dict):
        return (
            asset.get("updated_at") or asset.get("created_at") or "",
            int(asset.get("size") or 0),
        )

    json_candidates = []
    for a in assets:
        name = a.get("name", "")
        if (
            name.endswith(".json")
            and not name.endswith(_AUX_JSON_SUFFIXES)
            and name != "clips_catalog.json"
            and not _is_clip_prefixed_asset(name)
            and a.get("size", 0) > 100
        ):
            if "20260826_1AxRnZYBVdrxl" in name and rel_tag != "20260826_1AxRnZYBVdrxl":
                continue
            json_candidates.append(a)

    if json_candidates:
        json_candidates.sort(key=_recency_key, reverse=True)
        return json_candidates[0], False

    txt_candidates = [
        a for a in assets
        if a.get("name", "").endswith(".txt")
        and not _is_clip_prefixed_asset(a.get("name", ""))
        and a.get("size", 0) > 100
    ]
    if txt_candidates:
        txt_candidates.sort(key=_recency_key, reverse=True)
        return txt_candidates[0], True

    return None, False


def _duration_sec(body):
    """Seconds from the release body's METADATA::DURATION::HH:MM:SS (or MM:SS) line; None when absent."""
    m = re.search(r"METADATA::DURATION::(\d{1,2}):(\d{2})(?::(\d{2}))?", body or "")
    if not m:
        return None
    a, b, c = int(m.group(1)), int(m.group(2)), m.group(3)
    return a * 3600 + b * 60 + int(c) if c is not None else a * 60 + b


def _host_handle(body):
    """Host handle from METADATA::HOST::<handle> or - **Host:** line; None when absent."""
    if not body:
        return None
    m = re.search(r"METADATA::HOST::@?([A-Za-z0-9_.\-]+)", body)
    if m:
        return m.group(1).strip()
    m2 = re.search(r"-\s*\*\*Host:\*\*\s*@?([^\n\r]+)", body, re.IGNORECASE)
    if m2:
        val = m2.group(1).strip()
        if val and not val.lower().startswith("unknown"):
            return val.lstrip("@").strip()
    m3 = re.search(r"Host:\s*@?([A-Za-z0-9_.\-]+)", body, re.IGNORECASE)
    if m3:
        val = m3.group(1).strip()
        if val and not val.lower().startswith("unknown"):
            return val.lstrip("@").strip()
    return None


def parse_time_to_seconds(time_str: str) -> float:
    if not time_str:
        return 0.0
    cleaned = time_str.strip().lstrip("[").rstrip("]")
    parts = cleaned.split(":")
    try:
        if len(parts) == 3:
            return float(parts[0]) * 3600 + float(parts[1]) * 60 + float(parts[2])
        if len(parts) == 2:
            return float(parts[0]) * 60 + float(parts[1])
        return float(cleaned)
    except Exception:
        return 0.0


def parse_txt_transcript(raw_text: str):
    """Parses standard timestamped text transcript [00:00:00 - 00:00:05] Speaker: text into segment dicts."""
    lines = raw_text.splitlines()
    line_regex = re.compile(
        r"^\[?(\d+:\d{2}(?::\d{2})?(?:\.\d+)?)\s*(?:-\s*(\d+:\d{2}(?::\d{2})?(?:\.\d+)?))?\]?\s*([^:\n\r]+?)\s*:\s*(.*)$"
    )
    segments = []
    current = None

    for line in lines:
        trimmed = line.strip()
        if not trimmed:
            continue
        m = line_regex.match(trimmed)
        if m:
            if current:
                segments.append(current)
            start_sec = parse_time_to_seconds(m.group(1))
            end_sec = parse_time_to_seconds(m.group(2)) if m.group(2) else (start_sec + 5.0)
            speaker = m.group(3).strip() or "Speaker"
            text = m.group(4).strip()
            current = {
                "start": round(start_sec, 2),
                "end": round(end_sec, 2),
                "speaker": speaker,
                "text": text,
            }
        elif current:
            current["text"] += " " + trimmed
        else:
            # First line without timestamp
            current = {
                "start": 0.0,
                "end": 5.0,
                "speaker": "Speaker",
                "text": trimmed,
            }

    if current:
        segments.append(current)

    return segments


def main():
    print("[*] Fetching all releases from GitHub API with pagination...")
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    env = os.environ.copy()
    if token:
        env["GH_TOKEN"] = token
        env["GITHUB_TOKEN"] = token

    cmd = ["gh", "api", "repos/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases?per_page=100", "--paginate"]
    res = subprocess.run(cmd, capture_output=True, text=True, check=True, env=env)
    releases = []
    decoder = json.JSONDecoder()
    pos = 0
    raw = res.stdout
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
    print(f"[*] Found {len(releases)} total releases across repository.")

    index = []
    total_segments = 0

    for r in releases:
        rel_tag = r.get("tag_name", "")
        rel_name = r.get("name") or rel_tag
        assets = r.get("assets", [])

        eligible_mp3_assets = [
            a for a in assets
            if a.get("name", "").endswith(".mp3")
            and not _is_clip_prefixed_asset(a.get("name", ""))
        ]
        mp3_asset = eligible_mp3_assets[0] if eligible_mp3_assets else None
        if not mp3_asset:
            mp3_asset = next((a for a in assets if a.get("name", "").endswith(".mp3")), None)

        transcript_asset, is_txt_format = select_best_transcript_asset(assets, rel_tag=rel_tag)

        if not transcript_asset:
            continue

        asset_id = transcript_asset.get("id")
        cache_ext = "txt" if is_txt_format else "json"
        cache_file = CACHE_DIR / f"{rel_tag}_{asset_id}.{cache_ext}"

        raw_str = None
        if cache_file.exists():
            try:
                with open(cache_file, "r", encoding="utf-8") as f:
                    raw_str = f.read()
            except Exception:
                pass

        if not raw_str:
            print(f"[*] Downloading transcript for {rel_tag} ({transcript_asset['name']})...", flush=True)
            dl = subprocess.run(
                [
                    "gh",
                    "api",
                    f"repos/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/assets/{asset_id}",
                    "-H",
                    "Accept: application/octet-stream",
                ],
                capture_output=True,
                text=True,
                encoding="utf-8",
                errors="replace",
                env=env,
            )
            if dl.returncode == 0:
                raw_str = dl.stdout
                with open(cache_file, "w", encoding="utf-8") as f:
                    f.write(raw_str)
            else:
                print(f"[!] Could not download asset {asset_id}: {dl.stderr}")
                continue

        segments = []

        if is_txt_format:
            segments = parse_txt_transcript(raw_str)
        else:
            try:
                data = json.loads(raw_str)
            except Exception as e:
                print(f"[!] JSON decode error for {rel_tag}: {e}")
                # Try fallback text parser only if content is NOT JSON syntax
                if not raw_str.strip().startswith(("{", "[")):
                    segments = parse_txt_transcript(raw_str)
                else:
                    segments = []
                data = None

            if data is not None:
                candidates = []
                if isinstance(data, list):
                    candidates = data
                elif isinstance(data, dict):
                    candidates = (
                        data.get("segments")
                        or data.get("utterances")
                        or (data.get("transcript") and data["transcript"].get("segments"))
                        or (data.get("data") and data["data"].get("segments"))
                        or []
                    )

                for s in candidates:
                    text = s.get("text", s.get("transcript", ""))
                    if not text:
                        continue
                    start = s.get("start") or s.get("start_time") or s.get("start_sec") or 0.0
                    end = s.get("end") or s.get("end_time") or s.get("end_sec") or (start + 5.0)
                    speaker = s.get("speaker") or s.get("speaker_label") or s.get("speaker_id") or "Speaker"
                    segments.append(
                        {
                            **s,
                            "start": start,
                            "end": end,
                            "speaker": str(speaker),
                            "text": text,
                        }
                    )

        if segments:
            # Skip known duplicate test copies
            if len(segments) == 1319 and rel_tag != "20260826_1AxRnZYBVdrxl":
                continue

            body = r.get("body") or ""
            host_h = _host_handle(body)
            cleaned_segments = clean_episode_segments(segments, rel_name, host_h or "")
            total_segments += len(cleaned_segments)

            # Smart multi-part MP3 matching: pair transcript with the exact physical part
            if len(eligible_mp3_assets) > 1:
                t_name = transcript_asset.get("name", "") if transcript_asset else ""
                part_match = re.search(r"part[_\s\-]?(\d+)", t_name, re.IGNORECASE)
                matched_by_part = None
                if part_match:
                    p_num = part_match.group(1)
                    matched_by_part = next(
                        (a for a in eligible_mp3_assets if re.search(rf"part[_\s\-]?{p_num}(?!\d)", a.get("name", ""), re.IGNORECASE)),
                        None
                    )
                if matched_by_part:
                    mp3_asset = matched_by_part
                else:
                    trans_dur = max((s.get("end", 0) for s in cleaned_segments), default=0)
                    if trans_dur > 0:
                        def _mp3_dur_diff(a):
                            # standard SpacePipe 160kbps CBR is ~20,000 bytes/sec
                            est_dur = a.get("size", 0) / 20000.0
                            return abs(est_dur - trans_dur)
                        mp3_asset = min(eligible_mp3_assets, key=_mp3_dur_diff)

            date_m = re.search(r"METADATA::(?:EPISODE_DATE|DATE)::(\d{4})[-/]?(\d{2})[-/]?(\d{2})", body)
            ep_date = f"{date_m.group(1)}-{date_m.group(2)}-{date_m.group(3)}" if date_m else None
            index.append(
                {
                    "release_id": r.get("id"),
                    "release_tag": rel_tag,
                    "title": rel_name,
                    "published_at": r.get("published_at"),
                    "episode_date": ep_date,
                    "body": body,
                    "audio_url": mp3_asset.get("browser_download_url") if mp3_asset else "",
                    "segment_count": len(cleaned_segments),
                    "segments": cleaned_segments,
                }
            )
            print(f"  [✓] {rel_name[:36]:36} : {len(cleaned_segments)} turns", flush=True)

    # Indexing preserves identities; naming is performed upstream with provenance.

    INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(INDEX_PATH, "w", encoding="utf-8") as f:
        json.dump(index, f, ensure_ascii=False)

    if DIST_INDEX_PATH.parent.exists():
        shutil.copyfile(INDEX_PATH, DIST_INDEX_PATH)

    # 1. Generate lightweight summary index (~80 KB) for instant page load
    summary = []
    for ep in index:
        spks = sorted(list(set(s.get("speaker", "").strip() for s in ep.get("segments", []) if s.get("speaker", "").strip())))
        body_dur = _duration_sec(ep.get("body", ""))
        trans_max = max((s.get("end", 0) for s in ep.get("segments", [])), default=0)
        final_dur = body_dur
        if trans_max > 0 and (not body_dur or abs(body_dur - trans_max) > 1800):
            final_dur = round(trans_max)

        summary.append({
            "release_id": ep["release_id"],
            "release_tag": ep["release_tag"],
            "title": ep["title"],
            "published_at": ep["published_at"],
            "episode_date": ep.get("episode_date"),
            "audio_url": ep.get("audio_url", ""),
            "segment_count": ep.get("segment_count", len(ep.get("segments", []))),
            "body": ep.get("body", ""),
            "duration_sec": final_dur,
            "host_handle": _host_handle(ep.get("body", "")),
            "speakers": spks,
        })

    with open(SUMMARY_INDEX_PATH, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)

    if DIST_SUMMARY_INDEX_PATH.parent.exists():
        shutil.copyfile(SUMMARY_INDEX_PATH, DIST_SUMMARY_INDEX_PATH)

    # 2. Generate per-episode transcript files for instant single-episode loading
    EPISODES_DIR.mkdir(parents=True, exist_ok=True)
    if DIST_EPISODES_DIR.parent.exists():
        DIST_EPISODES_DIR.mkdir(parents=True, exist_ok=True)

    for ep in index:
        ep_file = EPISODES_DIR / f"{ep['release_tag']}.json"
        ep_spks = sorted(list(set(s.get("speaker", "").strip() for s in ep.get("segments", []) if s.get("speaker", "").strip())))
        with open(ep_file, "w", encoding="utf-8") as f:
            json.dump({
                "release_id": ep["release_id"],
                "release_tag": ep["release_tag"],
                "title": ep["title"],
                "published_at": ep["published_at"],
                "audio_url": ep.get("audio_url", ""),
                "speakers": ep_spks,
                "segments": ep.get("segments", []),
            }, f, ensure_ascii=False)
        if DIST_EPISODES_DIR.exists():
            shutil.copyfile(ep_file, DIST_EPISODES_DIR / f"{ep['release_tag']}.json")

    print(f"\n[🎉] Complete! Saved {len(index)} episodes ({total_segments} total spoken turns) to {INDEX_PATH}.")
    print(f"Full search index size: {INDEX_PATH.stat().st_size / (1024*1024):.2f} MB")
    print(f"Summary index size: {SUMMARY_INDEX_PATH.stat().st_size / 1024:.1f} KB")


if __name__ == "__main__":
    main()
