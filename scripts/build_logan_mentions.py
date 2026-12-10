#!/usr/bin/env python3
"""
scripts/build_logan_mentions.py

Builds a fast, sharded, 100%-complete chronological index of every mention of "Logan"
across all transcripts under public/transcripts/episodes/*.json.

Invariants:
- 100% READ-ONLY on public/transcripts/episodes/*.json, transcripts_summary_index.json,
  speaker_candidates.json, and speaker_overrides.json.
- ZERO false-positive deletion: every match of the Logan pattern is preserved verbatim.
- Hydrates effective speaker labels via CandidateOverlay + speaker_overrides.json.
- Clamps malformed timestamps (start >= 0, end >= start).
- Writes atomically ONLY under public/logan_mentions/ (manifest.json + YYYY-MM.json shards).
- Preserves any existing public/logan_mentions/ai_tags.json untouched.
"""

from __future__ import annotations

import argparse
import json
import os
import random
import re
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = Path(__file__).resolve().parent
for _p in (str(ROOT_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from resolve_archive_speakers import CandidateOverlay, is_generic_speaker
from speaker_protection import load_protected_overrides

DEFAULT_EPISODES_DIR = ROOT_DIR / "public" / "transcripts" / "episodes"
DEFAULT_SUMMARY_PATH = ROOT_DIR / "public" / "transcripts" / "transcripts_summary_index.json"
DEFAULT_CANDIDATES_PATH = ROOT_DIR / "public" / "transcripts" / "speaker_candidates.json"
DEFAULT_OVERRIDES_PATH = ROOT_DIR / "public" / "transcripts" / "speaker_overrides.json"
DEFAULT_OUT_DIR = ROOT_DIR / "public" / "logan_mentions"

DEFAULT_LOGAN_PATTERN = r"\blogan(?:'s|s)?\b"
GREETING_FILLER_RE = re.compile(
    r"^\s*(?:(?:hey|hi|hello|yo|what'?s\s+up|sup|thanks|thank\s+you|bye|goodbye|welcome|"
    r"good\s+morning|good\s+night|good\s+evening|yeah|yes|yep|no|nope|okay|ok|oh|um|uh|"
    r"wait|sorry|please|go\s+ahead|alright|all\s+right|love\s+you|miss\s+you|shout\s*out\s+to)"
    r"[\s,!?.]*)*logan(?:'s|s)?[\s,!?.]*$",
    re.IGNORECASE,
)


def atomic_write_json(target: Path, payload: Any, *, compact: bool = True) -> None:
    """Atomic cross-platform JSON write via temp file + fsync + os.replace."""
    target.parent.mkdir(parents=True, exist_ok=True)
    tmp = target.parent / f".tmp_{target.name}_{os.getpid()}_{random.randint(1000, 9999)}"
    try:
        with open(tmp, "w", encoding="utf-8") as fh:
            if compact:
                json.dump(payload, fh, ensure_ascii=False, separators=(",", ":"))
            else:
                json.dump(payload, fh, ensure_ascii=False, indent=2)
            fh.flush()
            os.fsync(fh.fileno())
        replaced = False
        for attempt in range(5):
            try:
                os.replace(tmp, target)
                replaced = True
                break
            except PermissionError:
                time.sleep(0.08 * (attempt + 1))
        if not replaced:
            # Windows fallback when an active reader (e.g. Vite static serve / AV) blocks rename
            data_bytes = tmp.read_bytes()
            with open(target, "wb") as dst:
                dst.write(data_bytes)
                dst.flush()
                os.fsync(dst.fileno())
            tmp.unlink(missing_ok=True)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def compile_mention_regex(keywords: Optional[List[str]] = None) -> re.Pattern:
    if not keywords:
        return re.compile(DEFAULT_LOGAN_PATTERN, re.IGNORECASE)
    parts = [DEFAULT_LOGAN_PATTERN]
    for kw in keywords:
        cleaned = str(kw or "").strip()
        if cleaned and cleaned.lower() != "logan":
            parts.append(r"\b" + re.escape(cleaned) + r"(?:'s|s)?\b")
    return re.compile("|".join(parts), re.IGNORECASE)


def clamp_timestamps(start_raw: Any, end_raw: Any) -> Tuple[float, float]:
    try:
        start = float(start_raw)
        if not (start == start) or start < 0.0:  # NaN or negative
            start = 0.0
    except (TypeError, ValueError):
        start = 0.0
    try:
        end = float(end_raw) if end_raw is not None else start
        if not (end == end) or end < start:
            end = start
    except (TypeError, ValueError):
        end = start
    return round(start, 2), round(end, 2)


def is_logan_speaker(name: str) -> bool:
    return bool(re.search(r"\blogan\b", str(name or ""), re.IGNORECASE))


def is_short_greeting_line(text: str) -> bool:
    cleaned = str(text or "").strip()
    if not cleaned:
        return True
    if GREETING_FILLER_RE.match(cleaned):
        return True
    words = re.findall(r"[A-Za-z0-9']+", cleaned)
    return len(words) <= 1


def resolve_effective_speaker(
    *,
    tag: str,
    seg_idx: int,
    seg: Dict[str, Any],
    overlay: Optional[CandidateOverlay],
    overrides_for_ep: Optional[Dict[str, Any]],
) -> str:
    raw = str(seg.get("raw_speaker") or seg.get("speaker") or "Unknown").strip() or "Unknown"
    current = str(seg.get("speaker") or raw).strip() or "Unknown"

    # 1. Explicit human-verified overrides (speaker_overrides.json / human_verified candidates)
    if overrides_for_ep:
        seg_override = (overrides_for_ep.get("segments") or {}).get(seg_idx)
        if seg_override:
            return str(seg_override).strip()
        cluster_override = (overrides_for_ep.get("clusters") or {}).get(raw) or (
            overrides_for_ep.get("clusters") or {}
        ).get(current)
        if cluster_override:
            return str(cluster_override).strip()
        ts_list = overrides_for_ep.get("timestamps") or []
        if ts_list:
            st, en = clamp_timestamps(seg.get("start"), seg.get("end"))
            for item in ts_list:
                ist = float(item.get("start", -1))
                ien = float(item.get("end", -1))
                if ien >= st and ist <= en and item.get("speaker"):
                    return str(item["speaker"]).strip()

    # 2. Segment already marked human_verified on disk
    if seg.get("speaker_verified") is True or (
        isinstance(seg.get("attribution"), dict) and seg["attribution"].get("method") == "human_verified"
    ):
        return current

    # 3. CandidateOverlay (auto_approved acoustic + human_verified)
    if overlay is not None:
        hydrated = overlay.get_effective_speaker(tag, raw, segment_idx=seg_idx)
        if hydrated and hydrated != raw:
            return str(hydrated).strip()
        if current != raw:
            hydrated_cur = overlay.get_effective_speaker(tag, current, segment_idx=seg_idx)
            if hydrated_cur and hydrated_cur != current:
                return str(hydrated_cur).strip()

    return current


def derive_month_and_iso(tag: str, summary_row: Optional[Dict[str, Any]]) -> Tuple[str, str]:
    ep_date = str((summary_row or {}).get("episode_date") or "").strip()
    pub = str((summary_row or {}).get("published_at") or "").strip()
    tag_iso = ""
    tag_month = ""
    if len(tag) >= 8 and tag[:8].isdigit():
        tag_month = f"{tag[:4]}-{tag[4:6]}"
        tag_iso = f"{tag[:4]}-{tag[4:6]}-{tag[6:8]}T00:00:00Z"

    # Prefer explicit episode_date if available, else tag date when it predates upload published_at
    if len(ep_date) >= 10 and ep_date[4] == "-" and ep_date[7] == "-":
        sort_iso = pub if pub.startswith(ep_date[:10]) else f"{ep_date[:10]}T00:00:00Z"
        return ep_date[:7], sort_iso
    if pub and len(pub) >= 7 and pub[4] == "-":
        if tag_month and tag_month < pub[:7]:
            return tag_month, tag_iso
        return pub[:7], pub
    if tag_month:
        return tag_month, tag_iso
    return "unknown", "1970-01-01T00:00:00Z"


def classify_room_status(
    *,
    effective_speakers: List[str],
    diarization_not_performed: bool,
) -> str:
    unique_spks = [s for s in dict.fromkeys(effective_speakers) if s]
    if any(is_logan_speaker(s) for s in unique_spks):
        return "logan_present"
    if diarization_not_performed:
        return "unidentified_roster"
    named_others = [s for s in unique_spks if not is_generic_speaker(s)]
    if not named_others:
        return "unidentified_roster"
    return "absent_named_roster"


def build_logan_mentions_index(
    *,
    episodes_dir: Path = DEFAULT_EPISODES_DIR,
    summary_path: Path = DEFAULT_SUMMARY_PATH,
    candidates_path: Path = DEFAULT_CANDIDATES_PATH,
    overrides_path: Path = DEFAULT_OVERRIDES_PATH,
    out_dir: Path = DEFAULT_OUT_DIR,
    thread_gap_sec: float = 45.0,
    max_threads_per_shard: int = 2500,
    keywords: Optional[List[str]] = None,
) -> Dict[str, Any]:
    t0 = time.monotonic()
    mention_re = compile_mention_regex(keywords)

    summary_by_tag: Dict[str, Dict[str, Any]] = {}
    if summary_path.exists():
        try:
            rows = json.loads(summary_path.read_text(encoding="utf-8"))
            if isinstance(rows, list):
                for r in rows:
                    if isinstance(r, dict) and r.get("release_tag"):
                        summary_by_tag[str(r["release_tag"])] = r
        except Exception as exc:
            print(f"[!] Warning: could not parse {summary_path}: {exc}")

    overlay: Optional[CandidateOverlay] = None
    if candidates_path.exists():
        try:
            cand_data = json.loads(candidates_path.read_text(encoding="utf-8"))
            if isinstance(cand_data, dict):
                overlay = CandidateOverlay(cand_data)
        except Exception as exc:
            print(f"[!] Warning: could not load CandidateOverlay: {exc}")

    protected_overrides = load_protected_overrides(
        overrides_path=overrides_path,
        candidates_path=candidates_path,
    )

    episode_files = sorted(
        p for p in episodes_dir.glob("*.json") if not p.name.endswith(".words.json")
    )

    all_threads: List[Dict[str, Any]] = []
    episodes_meta: Dict[str, Dict[str, Any]] = {}
    speaker_stats: Dict[str, Dict[str, int]] = {}
    room_thread_counts = {
        "absent_named_roster": 0,
        "unidentified_roster": 0,
        "logan_present": 0,
    }
    room_episode_counts = {
        "absent_named_roster": 0,
        "unidentified_roster": 0,
        "logan_present": 0,
    }

    total_hits = 0
    episodes_with_mentions = 0
    bad_timestamps_clamped = 0

    for ep_path in episode_files:
        tag = ep_path.stem
        try:
            ep_data = json.loads(ep_path.read_text(encoding="utf-8"))
        except Exception:
            continue
        if not isinstance(ep_data, dict):
            continue
        segs = ep_data.get("segments") or []
        if not isinstance(segs, list) or not segs:
            continue

        # Fast pre-scan before hydrating speakers for every segment
        hit_indices: List[int] = []
        for idx, s in enumerate(segs):
            if isinstance(s, dict) and mention_re.search(str(s.get("text") or "")):
                hit_indices.append(idx)
        if not hit_indices:
            continue

        episodes_with_mentions += 1
        ep_overrides = protected_overrides.get(tag)
        summary_row = summary_by_tag.get(tag)

        diar_not_performed = ep_data.get("diarization_status") == "not_performed" or any(
            isinstance(s, dict) and s.get("diarization_status") == "not_performed" for s in segs
        )

        # Hydrate full episode speaker roster (read-only) to determine true room presence
        eff_speakers_all: List[str] = []
        eff_speaker_by_idx: Dict[int, str] = {}
        hit_set = set(hit_indices)
        for idx, s in enumerate(segs):
            if not isinstance(s, dict):
                continue
            eff = resolve_effective_speaker(
                tag=tag,
                seg_idx=idx,
                seg=s,
                overlay=overlay,
                overrides_for_ep=ep_overrides,
            )
            eff_speakers_all.append(eff)
            if idx in hit_set:
                eff_speaker_by_idx[idx] = eff

        room_status = classify_room_status(
            effective_speakers=eff_speakers_all,
            diarization_not_performed=diar_not_performed,
        )
        room_episode_counts[room_status] += 1

        month_key, published_at = derive_month_and_iso(tag, summary_row)
        ep_title = str((summary_row or {}).get("title") or ep_data.get("title") or tag)
        audio_url = str((summary_row or {}).get("audio_url") or ep_data.get("audio_url") or "")
        audio_parts = (summary_row or {}).get("audio_parts") or []
        host_handle = (summary_row or {}).get("host_handle")

        ep_meta_entry: Dict[str, Any] = {
            "t": ep_title,
            "p": published_at,
            "a": audio_url,
            "r": room_status,
            "n": len(segs),
        }
        if host_handle:
            ep_meta_entry["h"] = host_handle
        if isinstance(audio_parts, list) and audio_parts:
            ep_meta_entry["ap"] = audio_parts
        episodes_meta[tag] = ep_meta_entry

        # Normalize hit records & clamp any malformed timestamps
        hit_records: List[Dict[str, Any]] = []
        for idx in hit_indices:
            s = segs[idx]
            raw_st, raw_en = s.get("start"), s.get("end")
            st, en = clamp_timestamps(raw_st, raw_en)
            if raw_st != st or (raw_en is not None and raw_en != en and float(raw_en) < float(raw_st or 0)):
                bad_timestamps_clamped += 1
            eff_spk = eff_speaker_by_idx.get(idx, "Unknown")
            txt = str(s.get("text") or "").strip()
            start_ms = int(round(st * 1000))
            hit_records.append(
                {
                    "k": f"{tag}:{start_ms}",
                    "i": idx,
                    "s": st,
                    "e": en,
                    "sp": eff_spk,
                    "tx": txt,
                    "sf": is_logan_speaker(eff_spk),
                    "gr": is_short_greeting_line(txt),
                }
            )

        # Sort hits inside episode by timestamp ascending before grouping
        hit_records.sort(key=lambda h: (h["s"], h["i"]))
        total_hits += len(hit_records)

        # Group back-to-back hits within thread_gap_sec
        grouped: List[List[Dict[str, Any]]] = []
        cur_group = [hit_records[0]]
        for h in hit_records[1:]:
            if (h["s"] - cur_group[-1]["e"]) <= thread_gap_sec:
                cur_group.append(h)
            else:
                grouped.append(cur_group)
                cur_group = [h]
        grouped.append(cur_group)

        for grp in grouped:
            t_start = grp[0]["s"]
            t_end = max(h["e"] for h in grp)
            first_ms = int(round(t_start * 1000))
            thread_spks = list(dict.fromkeys(h["sp"] for h in grp))
            all_self = all(h["sf"] for h in grp)
            greeting_only = all(h["gr"] for h in grp)

            thread_obj = {
                "id": f"{tag}:{first_ms}",
                "ep": tag,
                "m": month_key,
                "p": published_at,
                "r": room_status,
                "s": t_start,
                "e": t_end,
                "sp": thread_spks,
                "sf": all_self,
                "gr": greeting_only,
                "h": [
                    {
                        "k": h["k"],
                        "i": h["i"],
                        "s": h["s"],
                        "e": h["e"],
                        "sp": h["sp"],
                        "tx": h["tx"],
                        "sf": h["sf"],
                    }
                    for h in grp
                ],
            }
            all_threads.append(thread_obj)
            room_thread_counts[room_status] += 1

            for spk in thread_spks:
                st_entry = speaker_stats.setdefault(spk, {"threads": 0, "hits": 0})
                st_entry["threads"] += 1
            for h in grp:
                st_entry = speaker_stats.setdefault(h["sp"], {"threads": 0, "hits": 0})
                st_entry["hits"] += 1

    # True chronological order: published_at -> release_tag -> start_sec
    all_threads.sort(key=lambda t: (t["p"], t["ep"], t["s"]))

    # Partition into monthly shards
    by_month: Dict[str, List[Dict[str, Any]]] = {}
    for th in all_threads:
        by_month.setdefault(th["m"], []).append(th)

    out_dir.mkdir(parents=True, exist_ok=True)
    months_summary: List[Dict[str, Any]] = []
    written_files: set[str] = set()

    for month_key in sorted(by_month.keys()):
        m_threads = by_month[month_key]
        m_hits = sum(len(t["h"]) for t in m_threads)
        m_absent = sum(1 for t in m_threads if t["r"] == "absent_named_roster")
        m_unid = sum(1 for t in m_threads if t["r"] == "unidentified_roster")
        m_non_self = sum(1 for t in m_threads if not t["sf"])

        shard_files: List[str] = []
        if len(m_threads) <= max_threads_per_shard:
            fname = f"{month_key}.json"
            shard_files.append(fname)
            written_files.add(fname)
            atomic_write_json(out_dir / fname, m_threads, compact=True)
        else:
            for part_idx, start_i in enumerate(range(0, len(m_threads), max_threads_per_shard), 1):
                fname = f"{month_key}_p{part_idx:02d}.json"
                shard_files.append(fname)
                written_files.add(fname)
                atomic_write_json(
                    out_dir / fname,
                    m_threads[start_i : start_i + max_threads_per_shard],
                    compact=True,
                )

        months_summary.append(
            {
                "month": month_key,
                "file": shard_files[0],
                "files": shard_files,
                "threads": len(m_threads),
                "hits": m_hits,
                "non_self_threads": m_non_self,
                "absent_named_threads": m_absent,
                "unidentified_threads": m_unid,
            }
        )

    # Remove stale YYYY-MM.json shards no longer produced (never touch manifest.json or ai_tags.json)
    for existing in out_dir.glob("*.json"):
        if existing.name in ("manifest.json", "ai_tags.json"):
            continue
        if existing.name not in written_files:
            try:
                existing.unlink()
            except OSError:
                pass

    # Build top speaker leaderboard (prioritizing named speakers + top generic speakers)
    speakers_ranked = sorted(
        (
            {
                "name": name,
                "threads": stats["threads"],
                "hits": stats["hits"],
                "is_generic": is_generic_speaker(name),
                "is_self": is_logan_speaker(name),
            }
            for name, stats in speaker_stats.items()
        ),
        key=lambda x: (x["is_generic"], -x["threads"], -x["hits"], x["name"].lower()),
    )

    # Count existing AI tags if ai_tags.json already exists
    ai_tagged_count = 0
    ai_tags_path = out_dir / "ai_tags.json"
    if ai_tags_path.exists():
        try:
            raw_ai = json.loads(ai_tags_path.read_text(encoding="utf-8"))
            if isinstance(raw_ai, dict):
                tags_map = raw_ai.get("tags") if isinstance(raw_ai.get("tags"), dict) else raw_ai
                ai_tagged_count = len(tags_map)
        except Exception:
            pass

    manifest = {
        "version": 1,
        "generated_at": datetime.now(timezone.utc).isoformat(),
        "pattern": mention_re.pattern,
        "thread_gap_sec": thread_gap_sec,
        "total_episodes_scanned": len(episode_files),
        "episodes_with_mentions": episodes_with_mentions,
        "total_hits": total_hits,
        "total_threads": len(all_threads),
        "non_self_threads": sum(1 for t in all_threads if not t["sf"]),
        "greeting_only_threads": sum(1 for t in all_threads if t["gr"]),
        "ai_tagged_threads": ai_tagged_count,
        "room_thread_counts": room_thread_counts,
        "room_episode_counts": room_episode_counts,
        "months": months_summary,
        "speakers": speakers_ranked,
        "episodes": episodes_meta,
    }
    atomic_write_json(out_dir / "manifest.json", manifest, compact=True)

    elapsed = time.monotonic() - t0
    print(
        f"[✓] Built Logan Mentions index in {elapsed:.1f}s: "
        f"{total_hits:,} hits -> {len(all_threads):,} threads across {episodes_with_mentions} episodes "
        f"({len(months_summary)} monthly shards, {bad_timestamps_clamped} timestamps clamped)."
    )
    print(
        f"    Rooms: absent_named={room_episode_counts['absent_named_roster']} eps "
        f"({room_thread_counts['absent_named_roster']:,} threads), "
        f"unidentified={room_episode_counts['unidentified_roster']} eps "
        f"({room_thread_counts['unidentified_roster']:,} threads), "
        f"logan_present={room_episode_counts['logan_present']} eps "
        f"({room_thread_counts['logan_present']:,} threads)."
    )
    return manifest


def main() -> None:
    parser = argparse.ArgumentParser(description="Build sharded chronological Logan Mentions index.")
    parser.add_argument("--episodes-dir", type=Path, default=DEFAULT_EPISODES_DIR)
    parser.add_argument("--summary-path", type=Path, default=DEFAULT_SUMMARY_PATH)
    parser.add_argument("--candidates-path", type=Path, default=DEFAULT_CANDIDATES_PATH)
    parser.add_argument("--overrides-path", type=Path, default=DEFAULT_OVERRIDES_PATH)
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--thread-gap-sec", type=float, default=45.0)
    parser.add_argument("--max-threads-per-shard", type=int, default=2500)
    parser.add_argument("--keywords", nargs="*", default=None, help="Optional extra nicknames to match alongside Logan.")
    args = parser.parse_args()

    build_logan_mentions_index(
        episodes_dir=args.episodes_dir,
        summary_path=args.summary_path,
        candidates_path=args.candidates_path,
        overrides_path=args.overrides_path,
        out_dir=args.out_dir,
        thread_gap_sec=args.thread_gap_sec,
        max_threads_per_shard=args.max_threads_per_shard,
        keywords=args.keywords,
    )


if __name__ == "__main__":
    main()
