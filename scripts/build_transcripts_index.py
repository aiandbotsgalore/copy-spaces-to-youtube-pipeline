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
import argparse
import shutil
import subprocess
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parent.parent))
sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from scripts.clean_transcript_index import clean_episode_segments
    from scripts.speaker_protection import (
        load_protected_overrides,
        protect_and_log_episode_speakers,
    )
except ImportError:
    from clean_transcript_index import clean_episode_segments
    from speaker_protection import (
        load_protected_overrides,
        protect_and_log_episode_speakers,
    )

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
_AUX_JSON_SUFFIXES = (
    "_clips.json",
    ".clips_manifest.json",
    ".embeddings.json",
    "_voiceprints.json",
    ".checkpoint.json",
    ".words.json",
    "_catalog.json",
)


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


def write_split_episode(episodes_dir: Path, tag: str, payload: dict) -> dict:
    """Write lightweight turn JSON + lazy compact [start, end, word] .words.json sidecar."""
    segments = payload.get("segments", [])
    slim_segments = []
    words_by_turn = []
    has_any_words = False

    for seg in segments:
        words = seg.get("words")
        if isinstance(words, list) and len(words) > 0:
            compact_words = []
            for w in words:
                if not isinstance(w, dict):
                    continue
                w_text = str(w.get("punctuated_word") or w.get("word") or "").strip()
                w_start = w.get("start")
                w_end = w.get("end")
                if w_text and isinstance(w_start, (int, float)):
                    end_val = w_end if isinstance(w_end, (int, float)) and w_end >= w_start else (w_start + 0.3)
                    compact_words.append([round(float(w_start), 3), round(float(end_val), 3), w_text])
            if compact_words:
                has_any_words = True
            words_by_turn.append(compact_words)
        else:
            words_by_turn.append([])
        slim_seg = {k: v for k, v in seg.items() if k != "words"}
        slim_segments.append(slim_seg)

    payload_sidecar = payload.get("words_sidecar") if isinstance(payload.get("words_sidecar"), str) else None
    fallback_sidecar_name = f"{tag}.words.json"
    existing_sidecar_name = None
    if payload_sidecar and (episodes_dir / payload_sidecar).exists():
        existing_sidecar_name = payload_sidecar
    elif (episodes_dir / fallback_sidecar_name).exists():
        existing_sidecar_name = fallback_sidecar_name

    preserved_existing_sidecar = (
        not has_any_words
        and bool(existing_sidecar_name)
        and (episodes_dir / existing_sidecar_name).stat().st_size > 2
    )

    slim_payload = {
        **payload,
        "segments": slim_segments,
        "has_words": has_any_words or preserved_existing_sidecar,
    }
    sidecar_path = episodes_dir / f"{tag}.words.json"
    if has_any_words:
        sidecar_name = f"{tag}.words.json"
        slim_payload["words_sidecar"] = sidecar_name
        sidecar_path.write_text(
            json.dumps(words_by_turn, separators=(",", ":"), ensure_ascii=False),
            encoding="utf-8",
        )
    elif preserved_existing_sidecar:
        slim_payload["words_sidecar"] = existing_sidecar_name
        sidecar_path = episodes_dir / existing_sidecar_name
    elif sidecar_path.exists():
        sidecar_path.unlink()

    ep_file = episodes_dir / f"{tag}.json"
    ep_file.write_text(
        json.dumps(slim_payload, separators=(",", ":"), ensure_ascii=False),
        encoding="utf-8",
    )
    return {
        "episode_file": ep_file,
        "sidecar_file": sidecar_path if (has_any_words or preserved_existing_sidecar) else None,
        "has_words": has_any_words or preserved_existing_sidecar,
    }


def _gh_env() -> dict:
    token = os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    env = os.environ.copy()
    if token:
        env["GH_TOKEN"] = token
        env["GITHUB_TOKEN"] = token
    return env


def _ensure_cached_transcript(rel_tag: str, transcript_asset: dict, is_txt_format: bool, env: dict) -> Path | None:
    """Ensures a transcript asset exists in CACHE_DIR and returns its Path without holding contents in RAM."""
    asset_id = transcript_asset.get("id")
    cache_ext = "txt" if is_txt_format else "json"
    cache_file = CACHE_DIR / f"{rel_tag}_{asset_id}.{cache_ext}"

    if cache_file.exists() and cache_file.stat().st_size > 0:
        return cache_file

    print(f"[*] Downloading transcript for {rel_tag} ({transcript_asset.get('name', '')})...", flush=True)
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
    if dl.returncode == 0 and dl.stdout:
        cache_file.write_text(dl.stdout, encoding="utf-8")
        return cache_file
    print(f"[!] Could not download asset {asset_id}: {dl.stderr}")
    return None


def _load_or_download_transcript(rel_tag: str, transcript_asset: dict, is_txt_format: bool, env: dict):
    cache_file = _ensure_cached_transcript(rel_tag, transcript_asset, is_txt_format, env)
    if cache_file is None:
        return None
    try:
        return cache_file.read_text(encoding="utf-8")
    except Exception:
        return None


def _parse_raw_segments(raw_str: str, is_txt_format: bool, rel_tag: str) -> list:
    if is_txt_format:
        return parse_txt_transcript(raw_str)

    try:
        data = json.loads(raw_str)
    except Exception as e:
        print(f"[!] JSON decode error for {rel_tag}: {e}")
        if not raw_str.strip().startswith(("{", "[")):
            return parse_txt_transcript(raw_str)
        return []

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

    segments = []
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
    return segments


def _estimate_part_duration_sec(size_bytes: int, fallback_sec: int = 36000) -> int:
    if not size_bytes or size_bytes <= 0:
        return fallback_sec
    if 719_500_000 <= size_bytes <= 720_250_000:
        return 36000
    return max(1, round(size_bytes / 20000.0))


def _build_audio_parts(eligible_mp3_assets: list) -> list:
    if len(eligible_mp3_assets) <= 1:
        return []
    part_re = re.compile(r"(?:[_\-]|\b)part\s*(\d+)(?:[._\-]|$)", re.IGNORECASE)
    numbered = []
    for idx, asset in enumerate(eligible_mp3_assets):
        name = asset.get("name", "")
        m = part_re.search(name)
        num = int(m.group(1)) if m else (idx + 1)
        numbered.append((num, name, asset))
    numbered.sort(key=lambda item: (item[0], item[1]))
    parts = []
    cursor_sec = 0
    for i, (num, name, asset) in enumerate(numbered):
        size_bytes = int(asset.get("size") or 0)
        dur = _estimate_part_duration_sec(size_bytes, 36000)
        is_last = i == len(numbered) - 1
        end_sec = (cursor_sec + dur) if (not is_last or size_bytes > 0) else None
        parts.append({
            "part": num,
            "label": f"Part {num}",
            "audio_url": asset.get("browser_download_url", ""),
            "name": name,
            "size": size_bytes,
            "start_sec": cursor_sec,
            "end_sec": end_sec,
            "duration_sec": dur,
        })
        cursor_sec += dur
    return parts


def _fetch_all_releases(env: dict) -> list:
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
    return releases


def _build_episode_record(r: dict, raw_str: str, transcript_asset: dict, is_txt_format: bool):
    rel_tag = r.get("tag_name", "")
    rel_name = r.get("name") or rel_tag
    assets = r.get("assets", [])

    segments = _parse_raw_segments(raw_str, is_txt_format, rel_tag)
    if not segments:
        return None
    if len(segments) == 1319 and rel_tag != "20260826_1AxRnZYBVdrxl":
        return None

    eligible_mp3_assets = [
        a for a in assets
        if a.get("name", "").lower().endswith((".m4a", ".mp3"))
        and not _is_clip_prefixed_asset(a.get("name", ""))
    ]
    eligible_mp3_assets.sort(key=lambda a: (0 if a.get("name", "").lower().endswith(".m4a") else 1, a.get("name", "")))
    mp3_asset = eligible_mp3_assets[0] if eligible_mp3_assets else None
    if not mp3_asset:
        mp3_asset = next((a for a in assets if a.get("name", "").lower().endswith((".m4a", ".mp3"))), None)

    body = r.get("body") or ""
    host_h = _host_handle(body)
    cleaned_segments = clean_episode_segments(segments, rel_name, host_h or "")

    if len(eligible_mp3_assets) > 1:
        t_name = transcript_asset.get("name", "") if transcript_asset else ""
        part_match = re.search(r"part[_\s\-]?(\d+)", t_name, re.IGNORECASE)
        matched_by_part = None
        if part_match:
            p_num = part_match.group(1)
            matched_by_part = next(
                (a for a in eligible_mp3_assets if re.search(rf"part[_\s\-]?{p_num}(?!\d)", a.get("name", ""), re.IGNORECASE)),
                None,
            )
        if matched_by_part:
            mp3_asset = matched_by_part
        else:
            trans_dur = max((s.get("end", 0) for s in cleaned_segments), default=0)
            if trans_dur > 0:
                def _mp3_dur_diff(a):
                    est_dur = a.get("size", 0) / 20000.0
                    return abs(est_dur - trans_dur)
                mp3_asset = min(eligible_mp3_assets, key=_mp3_dur_diff)


    date_m = re.search(r"METADATA::(?:EPISODE_DATE|DATE)::(\d{4})[-/]?(\d{2})[-/]?(\d{2})", body)
    ep_date = f"{date_m.group(1)}-{date_m.group(2)}-{date_m.group(3)}" if date_m else None
    audio_parts = _build_audio_parts(eligible_mp3_assets)
    record = {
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
    if audio_parts:
        record["audio_parts"] = audio_parts
    return record


def _build_summary_entry(ep: dict, existing_meta: dict | None = None) -> dict:
    existing_meta = existing_meta or {}
    body = ep.get("body") if ep.get("body") is not None else existing_meta.get("body", "")
    spks = sorted({s.get("speaker", "").strip() for s in ep.get("segments", []) if s.get("speaker", "").strip()})
    if not spks and isinstance(ep.get("speakers"), list):
        spks = sorted({str(s).strip() for s in ep["speakers"] if str(s).strip()})

    body_dur = _duration_sec(body) or existing_meta.get("duration_sec") or 0
    trans_max = max((s.get("end", 0) for s in ep.get("segments", [])), default=0)
    final_dur = body_dur
    if trans_max > 0 and (not body_dur or abs(body_dur - trans_max) > 1800):
        final_dur = round(trans_max)

    audio_parts = ep.get("audio_parts") or existing_meta.get("audio_parts")
    entry = {
        "release_id": ep.get("release_id") or existing_meta.get("release_id"),
        "release_tag": ep["release_tag"],
        "title": ep.get("title") or existing_meta.get("title") or ep["release_tag"],
        "published_at": ep.get("published_at") or existing_meta.get("published_at"),
        "episode_date": ep.get("episode_date") or existing_meta.get("episode_date"),
        "audio_url": ep.get("audio_url") or existing_meta.get("audio_url", ""),
        "segment_count": ep.get("segment_count") or len(ep.get("segments", [])),
        "body": body,
        "duration_sec": final_dur,
        "host_handle": _host_handle(body) or existing_meta.get("host_handle"),
        "speakers": spks,
    }
    if audio_parts:
        entry["audio_parts"] = audio_parts
    return entry


def _write_summary_and_episodes(episodes: list, existing_summary_by_tag: dict | None = None) -> tuple[int, int]:
    existing_summary_by_tag = existing_summary_by_tag or {}
    summary = []
    total_segments = 0
    overrides_by_episode = load_protected_overrides()

    EPISODES_DIR.mkdir(parents=True, exist_ok=True)
    if DIST_EPISODES_DIR.parent.exists():
        DIST_EPISODES_DIR.mkdir(parents=True, exist_ok=True)

    for ep in episodes:
        tag = ep["release_tag"]
        existing_meta = existing_summary_by_tag.get(tag, {})
        segs = ep.get("segments", [])

        existing_segs = None
        existing_ep_file = EPISODES_DIR / f"{tag}.json"
        if existing_ep_file.exists():
            try:
                existing_payload = json.loads(existing_ep_file.read_text(encoding="utf-8"))
                if isinstance(existing_payload, dict) and isinstance(existing_payload.get("segments"), list):
                    existing_segs = existing_payload["segments"]
            except Exception:
                existing_segs = None

        protect_and_log_episode_speakers(
            tag,
            segs,
            existing_segments=existing_segs,
            actor="build_transcripts_index",
            overrides_by_episode=overrides_by_episode,
        )

        total_segments += len(segs)
        ep_spks = sorted({s.get("speaker", "").strip() for s in segs if s.get("speaker", "").strip()})
        ep["speakers"] = ep_spks
        written = write_split_episode(
            EPISODES_DIR,
            tag,
            {
                "release_id": ep.get("release_id") or existing_meta.get("release_id"),
                "release_tag": tag,
                "title": ep.get("title") or existing_meta.get("title") or tag,
                "published_at": ep.get("published_at") or existing_meta.get("published_at"),
                "audio_url": ep.get("audio_url") or existing_meta.get("audio_url", ""),
                "speakers": ep_spks,
                "segments": segs,
            },
        )
        if DIST_EPISODES_DIR.exists():
            shutil.copyfile(written["episode_file"], DIST_EPISODES_DIR / f"{tag}.json")
            if written["sidecar_file"] is not None:
                shutil.copyfile(written["sidecar_file"], DIST_EPISODES_DIR / f"{tag}.words.json")
        summary.append(_build_summary_entry(ep, existing_summary_by_tag.get(tag)))

    if SUMMARY_INDEX_PATH.exists():
        try:
            existing_rows = json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8"))
            # Refuse to replace a healthy index with one that lost more than half its
            # entries (this is how the index once became "[]" and emptied the sidebar).
            if isinstance(existing_rows, list) and len(existing_rows) >= 10 and len(summary) * 2 < len(existing_rows):
                print(
                    f"[!] Guardrail: refusing to overwrite {SUMMARY_INDEX_PATH} "
                    f"({len(existing_rows)} episodes) with a much smaller list ({len(summary)})."
                )
                return 0, total_segments
            if isinstance(existing_rows, list) and len(existing_rows) > 0 and not summary:
                print(
                    f"[!] Guardrail: refusing to overwrite non-empty {SUMMARY_INDEX_PATH} "
                    f"({len(existing_rows)} episodes) with empty summary list."
                )
                return 0, total_segments
        except Exception:
            pass

    SUMMARY_INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
    with open(SUMMARY_INDEX_PATH, "w", encoding="utf-8") as f:
        json.dump(summary, f, indent=2, ensure_ascii=False)
    if DIST_SUMMARY_INDEX_PATH.parent.exists():
        shutil.copyfile(SUMMARY_INDEX_PATH, DIST_SUMMARY_INDEX_PATH)

    return len(episodes), total_segments


def run_local_split(include_tags: list[str] | None = None, sync_parts: bool = False):
    """Fast offline split of existing episode JSONs plus optional cached/GH single-tag ingestion."""
    existing_summary_by_tag = {}
    if SUMMARY_INDEX_PATH.exists():
        try:
            for item in json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8")):
                if isinstance(item, dict) and item.get("release_tag"):
                    existing_summary_by_tag[item["release_tag"]] = item
        except Exception as exc:
            print(f"[!] Could not read existing summary index: {exc}")

    env = _gh_env()
    if sync_parts:
        print("[*] Syncing multi-part MP3 metadata from GitHub Releases...")
        for rel in _fetch_all_releases(env):
            r_tag = rel.get("tag_name", "")
            if not r_tag:
                continue
            mp3s = [
                a for a in rel.get("assets", [])
                if a.get("name", "").lower().endswith((".m4a", ".mp3")) and not _is_clip_prefixed_asset(a.get("name", ""))
            ]
            audio_parts = _build_audio_parts(mp3s)
            if audio_parts and r_tag in existing_summary_by_tag:
                existing_summary_by_tag[r_tag]["audio_parts"] = audio_parts

    episodes_by_tag = {}
    for ep_path in sorted(EPISODES_DIR.glob("*.json")):
        if ep_path.name.endswith(".words.json"):
            continue
        tag = ep_path.stem
        try:
            ep_data = json.loads(ep_path.read_text(encoding="utf-8"))
        except Exception as exc:
            print(f"[!] Skipping unreadable episode {ep_path.name}: {exc}")
            continue
        if isinstance(ep_data, dict):
            ep_data.setdefault("release_tag", tag)
            episodes_by_tag[tag] = ep_data

    for tag in (include_tags or []):
        res = subprocess.run(
            ["gh", "api", f"repos/aiandbotsgalore/copy-spaces-to-youtube-pipeline/releases/tags/{tag}"],
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            env=env,
        )
        if res.returncode != 0:
            print(f"[!] Could not fetch release metadata for tag {tag}: {res.stderr}")
            continue
        release = json.loads(res.stdout)
        transcript_asset, is_txt_format = select_best_transcript_asset(release.get("assets", []), rel_tag=tag)
        if not transcript_asset:
            print(f"[!] No transcript asset found for tag {tag}")
            continue
        raw_str = _load_or_download_transcript(tag, transcript_asset, is_txt_format, env)
        if not raw_str:
            continue
        record = _build_episode_record(release, raw_str, transcript_asset, is_txt_format)
        if record:
            episodes_by_tag[tag] = record
            existing_summary_by_tag[tag] = _build_summary_entry(record)
            print(f"  [✓] Synced {tag}: {record['segment_count']} turns", flush=True)

    ordered = sorted(
        episodes_by_tag.values(),
        key=lambda e: (
            str(e.get("published_at") or existing_summary_by_tag.get(e["release_tag"], {}).get("published_at") or ""),
            str(e.get("release_tag") or ""),
        ),
        reverse=True,
    )
    ep_count, turn_count = _write_summary_and_episodes(ordered, existing_summary_by_tag)
    print(f"\n[🎉] Local split complete! {ep_count} episodes ({turn_count} turns) updated.")
    print(f"Summary index size: {SUMMARY_INDEX_PATH.stat().st_size / 1024:.1f} KB")


def sync_summary_audio_parts():
    """Fast 4s sync of multi-part MP3 metadata into transcripts_summary_index.json without rewriting episode files."""
    if not SUMMARY_INDEX_PATH.exists():
        raise FileNotFoundError(f"Missing summary index: {SUMMARY_INDEX_PATH}")
    summary = json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8"))
    by_tag = {item.get("release_tag"): item for item in summary if isinstance(item, dict) and item.get("release_tag")}
    env = _gh_env()
    print("[*] Fetching release metadata to populate multi-part audio_parts...")
    updated = 0
    for rel in _fetch_all_releases(env):
        r_tag = rel.get("tag_name", "")
        if r_tag not in by_tag:
            continue
        mp3s = [
            a for a in rel.get("assets", [])
            if a.get("name", "").lower().endswith((".m4a", ".mp3")) and not _is_clip_prefixed_asset(a.get("name", ""))
        ]
        audio_parts = _build_audio_parts(mp3s)
        if audio_parts:
            by_tag[r_tag]["audio_parts"] = audio_parts
            updated += 1
    SUMMARY_INDEX_PATH.write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
    if DIST_SUMMARY_INDEX_PATH.parent.exists():
        shutil.copyfile(SUMMARY_INDEX_PATH, DIST_SUMMARY_INDEX_PATH)
    print(f"[✓] Populated audio_parts for {updated} multi-part episodes in {SUMMARY_INDEX_PATH}.")


def main():
    parser = argparse.ArgumentParser(description="Build SpacePipe transcript indexes and split episode sidecars.")
    parser.add_argument("--local-split", action="store_true", help="Split existing local episode JSONs without scanning all GitHub releases.")
    parser.add_argument("--sync-parts", action="store_true", help="Populate multi-part audio_parts metadata from GitHub Releases.")
    parser.add_argument("--include-tag", action="append", default=[], help="Fetch/sync a specific release tag during --local-split.")
    args = parser.parse_args()

    if args.local_split:
        run_local_split(args.include_tag, sync_parts=args.sync_parts)
        return
    if args.sync_parts:
        sync_summary_audio_parts()
        return

    print("[*] Fetching all releases from GitHub API with pagination...")
    env = _gh_env()
    releases = _fetch_all_releases(env)
    print(f"[*] Found {len(releases)} total releases across repository.")

    tasks = []
    for idx_pos, r in enumerate(releases):
        rel_tag = r.get("tag_name", "")
        transcript_asset, is_txt_format = select_best_transcript_asset(r.get("assets", []), rel_tag=rel_tag)
        if transcript_asset:
            tasks.append((idx_pos, r, transcript_asset, is_txt_format))

    cache_by_pos: dict[int, Path | None] = {}
    with ThreadPoolExecutor(max_workers=8) as pool:
        future_map = {
            pool.submit(_ensure_cached_transcript, r.get("tag_name", ""), asset, is_txt, env): pos_i
            for pos_i, r, asset, is_txt in tasks
        }
        for fut in as_completed(future_map):
            pos_i = future_map[fut]
            try:
                cache_by_pos[pos_i] = fut.result()
            except Exception as exc:
                print(f"[!] Asset download worker error: {exc}")

    # Stream episodes one at a time so GitHub Actions (7 GB RAM) never OOMs on 960+ transcripts.
    existing_summary_by_tag: dict[str, dict] = {}
    if SUMMARY_INDEX_PATH.exists():
        try:
            for item in json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8")):
                if isinstance(item, dict) and item.get("release_tag"):
                    existing_summary_by_tag[item["release_tag"]] = item
        except Exception:
            pass

    overrides_by_episode = load_protected_overrides()
    EPISODES_DIR.mkdir(parents=True, exist_ok=True)
    if DIST_EPISODES_DIR.parent.exists():
        DIST_EPISODES_DIR.mkdir(parents=True, exist_ok=True)
    INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)

    summary = []
    total_segments = 0
    ep_count = 0
    tmp_index_path = INDEX_PATH.with_suffix(".json.tmp")
    with open(tmp_index_path, "w", encoding="utf-8") as idx_out:
        idx_out.write("[")
        first_item = True
        for pos_i, r, transcript_asset, is_txt_format in tasks:
            cache_file = cache_by_pos.pop(pos_i, None)
            if cache_file is None or not cache_file.exists():
                continue
            try:
                raw_str = cache_file.read_text(encoding="utf-8")
            except Exception as exc:
                print(f"[!] Could not read cached transcript {cache_file.name}: {exc}")
                continue
            if not raw_str:
                continue
            record = _build_episode_record(r, raw_str, transcript_asset, is_txt_format)
            del raw_str
            if not record:
                continue

            tag = record["release_tag"]
            existing_meta = existing_summary_by_tag.get(tag, {})
            segs = record.get("segments", [])

            existing_segs = None
            existing_ep_file = EPISODES_DIR / f"{tag}.json"
            if existing_ep_file.exists():
                try:
                    existing_payload = json.loads(existing_ep_file.read_text(encoding="utf-8"))
                    if isinstance(existing_payload, dict) and isinstance(existing_payload.get("segments"), list):
                        existing_segs = existing_payload["segments"]
                except Exception:
                    existing_segs = None

            protect_and_log_episode_speakers(
                tag,
                segs,
                existing_segments=existing_segs,
                actor="build_transcripts_index",
                overrides_by_episode=overrides_by_episode,
            )

            total_segments += len(segs)
            ep_spks = sorted({s.get("speaker", "").strip() for s in segs if s.get("speaker", "").strip()})
            record["speakers"] = ep_spks
            written = write_split_episode(
                EPISODES_DIR,
                tag,
                {
                    "release_id": record.get("release_id") or existing_meta.get("release_id"),
                    "release_tag": tag,
                    "title": record.get("title") or existing_meta.get("title") or tag,
                    "published_at": record.get("published_at") or existing_meta.get("published_at"),
                    "audio_url": record.get("audio_url") or existing_meta.get("audio_url", ""),
                    "speakers": ep_spks,
                    "segments": segs,
                },
            )
            if DIST_EPISODES_DIR.exists():
                shutil.copyfile(written["episode_file"], DIST_EPISODES_DIR / f"{tag}.json")
                if written["sidecar_file"] is not None:
                    shutil.copyfile(written["sidecar_file"], DIST_EPISODES_DIR / f"{tag}.words.json")

            summary.append(_build_summary_entry(record, existing_meta))

            # Write slimmed episode record (words live in .words.json sidecar) to search index.
            slim_record = {
                **record,
                "segments": [{k: v for k, v in s.items() if k != "words"} for s in segs],
            }
            if not first_item:
                idx_out.write(",")
            json.dump(slim_record, idx_out, ensure_ascii=False, separators=(",", ":"))
            first_item = False
            ep_count += 1
            print(f"  [✓] {record['title'][:36]:36} : {len(segs)} turns", flush=True)
            del record, slim_record, segs, existing_segs
        idx_out.write("]")

    os.replace(tmp_index_path, INDEX_PATH)
    if DIST_INDEX_PATH.parent.exists():
        shutil.copyfile(INDEX_PATH, DIST_INDEX_PATH)

    allow_summary_write = True
    if SUMMARY_INDEX_PATH.exists():
        try:
            existing_rows = json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8"))
            if isinstance(existing_rows, list) and len(existing_rows) >= 10 and len(summary) * 2 < len(existing_rows):
                print(
                    f"[!] Guardrail: refusing to overwrite {SUMMARY_INDEX_PATH} "
                    f"({len(existing_rows)} episodes) with a much smaller list ({len(summary)})."
                )
                allow_summary_write = False
            elif isinstance(existing_rows, list) and len(existing_rows) > 0 and not summary:
                print(
                    f"[!] Guardrail: refusing to overwrite non-empty {SUMMARY_INDEX_PATH} "
                    f"({len(existing_rows)} episodes) with empty summary list."
                )
                allow_summary_write = False
        except Exception:
            pass

    if allow_summary_write:
        SUMMARY_INDEX_PATH.parent.mkdir(parents=True, exist_ok=True)
        with open(SUMMARY_INDEX_PATH, "w", encoding="utf-8") as f:
            json.dump(summary, f, indent=2, ensure_ascii=False)
        if DIST_SUMMARY_INDEX_PATH.parent.exists():
            shutil.copyfile(SUMMARY_INDEX_PATH, DIST_SUMMARY_INDEX_PATH)

    print(f"\n[🎉] Complete! Saved {ep_count} episodes ({total_segments} total spoken turns) to {INDEX_PATH}.")
    print(f"Full search index size: {INDEX_PATH.stat().st_size / (1024*1024):.2f} MB")
    print(f"Summary index size: {SUMMARY_INDEX_PATH.stat().st_size / 1024:.1f} KB")


if __name__ == "__main__":
    main()
