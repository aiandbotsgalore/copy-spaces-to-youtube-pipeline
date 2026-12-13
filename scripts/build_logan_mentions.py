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
- Clamps malformed timestamps (start >= 0, end >= start) and flags giant un-split blocks
  with `apx: true` instead of inventing fake granular timestamps.
- Includes 1-2 lines of surrounding before/after context (`px`/`nx`) and context-aware
  audio boundaries (`as`/`ae`) on every conversation thread.
- Writes a fast-lane `not_in_room.json` priority slice for instant initial loading.
- Stages all outputs in a temporary directory, validates integrity, and atomically swaps
  into public/logan_mentions/ (never touching existing ai_tags.json).
- Supports incremental episode caching so unchanged episodes are skipped on rebuilds.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import random
import re
import shutil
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

BUILDER_SCHEMA_VERSION = 2
GIANT_BLOCK_CHAR_THRESHOLD = 2000
DISPLAY_EXCERPT_TARGET_CHARS = 560
SUB_MENTION_MIN_GAP_CHARS = 420
CONTEXT_LINE_MAX_CHARS = 280
MAX_AUDIO_CLIP_SEC = 120.0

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
        _replace_with_retry(tmp, target)
    finally:
        if tmp.exists():
            try:
                tmp.unlink()
            except OSError:
                pass


def _replace_with_retry(src: Path, dst: Path) -> None:
    replaced = False
    for attempt in range(5):
        try:
            os.replace(src, dst)
            replaced = True
            break
        except PermissionError:
            time.sleep(0.08 * (attempt + 1))
    if not replaced:
        data_bytes = src.read_bytes()
        with open(dst, "wb") as fh:
            fh.write(data_bytes)
            fh.flush()
            os.fsync(fh.fileno())
        src.unlink(missing_ok=True)


def _file_signature(path: Path) -> str:
    if not path.exists():
        return "missing"
    try:
        st = path.stat()
        return f"{st.st_mtime_ns}:{st.st_size}"
    except OSError:
        return "error"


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


def extract_centered_excerpt(
    text: str,
    match_start: int,
    match_end: int,
    target_chars: int = DISPLAY_EXCERPT_TARGET_CHARS,
) -> Tuple[str, bool]:
    """
    Returns (excerpt, was_trimmed) centered around [match_start, match_end],
    snapping cleanly to sentence/word boundaries so the keyword is always visible.
    """
    cleaned = text.strip()
    if len(cleaned) <= target_chars + 90:
        return cleaned, False

    half = max(120, target_chars // 2)
    win_start = max(0, match_start - half)
    win_end = min(len(cleaned), match_end + half)

    # Shift window if close to either edge so we use the full target width
    if win_start == 0:
        win_end = min(len(cleaned), target_chars)
    elif win_end == len(cleaned):
        win_start = max(0, len(cleaned) - target_chars)

    # Snap win_start forward to a sentence or word boundary (never past match_start - 40)
    if win_start > 0:
        snap_limit = max(win_start, match_start - 40)
        sent_m = re.search(r"[.!?]\s+", cleaned[win_start:snap_limit])
        if sent_m:
            win_start = win_start + sent_m.end()
        else:
            ws_pos = cleaned.find(" ", win_start, snap_limit)
            if ws_pos != -1:
                win_start = ws_pos + 1

    # Snap win_end back to a sentence or word boundary (never before match_end + 40)
    if win_end < len(cleaned):
        floor = min(win_end, match_end + 40)
        tail = cleaned[floor:win_end]
        sent_matches = list(re.finditer(r"[.!?](?:\s|$)", tail))
        if sent_matches:
            win_end = floor + sent_matches[-1].end()
        else:
            ws_pos = cleaned.rfind(" ", floor, win_end)
            if ws_pos != -1:
                win_end = ws_pos

    snippet = cleaned[win_start:win_end].strip()
    if win_start > 0:
        snippet = "…" + snippet
    if win_end < len(cleaned):
        snippet = snippet + "…"
    return snippet, True


def cluster_match_spans_in_block(
    text: str,
    mention_re: re.Pattern,
    min_gap_chars: int = SUB_MENTION_MIN_GAP_CHARS,
) -> List[Tuple[int, int]]:
    """
    Finds all regex matches inside a single segment and clusters closely spaced
    occurrences together so giant un-split blocks yield independent windows
    for separate conversations inside the block.
    """
    matches = [(m.start(), m.end()) for m in mention_re.finditer(text)]
    if not matches:
        return []
    clusters: List[Tuple[int, int]] = []
    cur_start, cur_end = matches[0]
    for ms, me in matches[1:]:
        if (ms - cur_end) <= min_gap_chars:
            cur_end = me
        else:
            clusters.append((cur_start, cur_end))
            cur_start, cur_end = ms, me
    clusters.append((cur_start, cur_end))
    return clusters


CANONICAL_SPEAKER_ALIASES: Dict[str, str] = {
    "ufo shane": "Shane",
    "dorgy meta": "Oor",
    "orr": "Oor",
    "sian": "Sine",
    "supa": "Tupa",
    "sam (tupa)": "Tupa",
    "tupacabra": "Tupa",
    "campbell": "Kimball",
    "the hollywood": "Holly",
    "hollywood": "Holly",
    "ophelia": "Ophelia",
    "mellow": "Mellow Demon",
}


def normalize_canonical_speaker(name: str) -> str:
    cleaned = str(name or "").strip() or "Unknown"
    mapped = CANONICAL_SPEAKER_ALIASES.get(cleaned.lower())
    return mapped if mapped else cleaned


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
            return normalize_canonical_speaker(str(seg_override))
        cluster_override = (overrides_for_ep.get("clusters") or {}).get(raw) or (
            overrides_for_ep.get("clusters") or {}
        ).get(current)
        if cluster_override:
            return normalize_canonical_speaker(str(cluster_override))
        ts_list = overrides_for_ep.get("timestamps") or []
        if ts_list:
            st, en = clamp_timestamps(seg.get("start"), seg.get("end"))
            for item in ts_list:
                ist = float(item.get("start", -1))
                ien = float(item.get("end", -1))
                if ien >= st and ist <= en and item.get("speaker"):
                    return normalize_canonical_speaker(str(item["speaker"]))

    # 2. Segment already marked human_verified on disk
    if seg.get("speaker_verified") is True or (
        isinstance(seg.get("attribution"), dict) and seg["attribution"].get("method") == "human_verified"
    ):
        return normalize_canonical_speaker(current)

    # 3. CandidateOverlay (auto_approved acoustic + human_verified)
    if overlay is not None:
        hydrated = overlay.get_effective_speaker(tag, raw, segment_idx=seg_idx)
        if hydrated and hydrated != raw:
            return normalize_canonical_speaker(str(hydrated))
        if current != raw:
            hydrated_cur = overlay.get_effective_speaker(tag, current, segment_idx=seg_idx)
            if hydrated_cur and hydrated_cur != current:
                return normalize_canonical_speaker(str(hydrated_cur))

    return normalize_canonical_speaker(current)


def derive_month_and_iso(tag: str, summary_row: Optional[Dict[str, Any]]) -> Tuple[str, str]:
    ep_date = str((summary_row or {}).get("episode_date") or "").strip()
    pub = str((summary_row or {}).get("published_at") or "").strip()
    tag_iso = ""
    tag_month = ""
    if len(tag) >= 8 and tag[:8].isdigit():
        tag_month = f"{tag[:4]}-{tag[4:6]}"
        tag_iso = f"{tag[:4]}-{tag[4:6]}-{tag[6:8]}T00:00:00Z"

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


def _make_context_line(seg_idx: int, seg: Dict[str, Any], speaker: str) -> Optional[Dict[str, Any]]:
    raw_tx = str(seg.get("text") or "").strip()
    if not raw_tx:
        return None
    st, en = clamp_timestamps(seg.get("start"), seg.get("end"))
    if len(raw_tx) > CONTEXT_LINE_MAX_CHARS:
        tx = raw_tx[: CONTEXT_LINE_MAX_CHARS - 1].rsplit(" ", 1)[0] + "…"
    else:
        tx = raw_tx
    return {"i": seg_idx, "s": st, "e": en, "sp": speaker, "tx": tx}


def _compute_context_aware_audio_bounds(
    t_start: float,
    t_end: float,
    prev_lines: List[Dict[str, Any]],
    next_lines: List[Dict[str, Any]],
) -> Tuple[float, float]:
    """
    Computes natural audio clip boundaries around a conversation thread:
    starts at the immediate lead-in turn if within 12s before the thread,
    ends at the immediate follow-up turn if within 15s after the thread,
    clamped safely to MAX_AUDIO_CLIP_SEC.
    """
    a_start = max(0.0, t_start - 2.0)
    if prev_lines:
        last_prev = prev_lines[-1]
        if 0.0 <= (t_start - last_prev["s"]) <= 12.0:
            a_start = max(0.0, last_prev["s"] - 0.5)

    a_end = max(t_end + 4.0, a_start + 8.0)
    if next_lines:
        first_next = next_lines[0]
        if 0.0 <= (first_next["e"] - t_end) <= 15.0:
            a_end = max(a_end, first_next["e"] + 1.0)

    if (a_end - a_start) > MAX_AUDIO_CLIP_SEC:
        a_end = a_start + MAX_AUDIO_CLIP_SEC
    return round(a_start, 2), round(a_end, 2)


def _process_episode(
    *,
    ep_path: Path,
    mention_re: re.Pattern,
    overlay: Optional[CandidateOverlay],
    ep_overrides: Optional[Dict[str, Any]],
    summary_row: Optional[Dict[str, Any]],
    thread_gap_sec: float,
) -> Optional[Dict[str, Any]]:
    tag = ep_path.stem
    try:
        ep_data = json.loads(ep_path.read_text(encoding="utf-8"))
    except Exception:
        return None
    if not isinstance(ep_data, dict):
        return None
    segs = ep_data.get("segments") or []
    if not isinstance(segs, list) or not segs:
        return None

    hit_indices: List[int] = []
    for idx, s in enumerate(segs):
        if isinstance(s, dict) and mention_re.search(str(s.get("text") or "")):
            hit_indices.append(idx)
    if not hit_indices:
        return {"has_mentions": False}

    diar_not_performed = ep_data.get("diarization_status") == "not_performed" or any(
        isinstance(s, dict) and s.get("diarization_status") == "not_performed" for s in segs
    )

    eff_speakers_all: List[str] = []
    eff_speaker_by_idx: Dict[int, str] = {}
    for idx, s in enumerate(segs):
        if not isinstance(s, dict):
            eff_speakers_all.append("Unknown")
            continue
        eff = resolve_effective_speaker(
            tag=tag,
            seg_idx=idx,
            seg=s,
            overlay=overlay,
            overrides_for_ep=ep_overrides,
        )
        eff_speakers_all.append(eff)
        eff_speaker_by_idx[idx] = eff

    room_status = classify_room_status(
        effective_speakers=eff_speakers_all,
        diarization_not_performed=diar_not_performed,
    )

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

    hit_records: List[Dict[str, Any]] = []
    id_aliases: Dict[str, str] = {}
    bad_timestamps_clamped = 0

    for idx in hit_indices:
        s = segs[idx]
        raw_st, raw_en = s.get("start"), s.get("end")
        st, en = clamp_timestamps(raw_st, raw_en)
        if raw_st != st or (raw_en is not None and raw_en != en and float(raw_en) < float(raw_st or 0)):
            bad_timestamps_clamped += 1
        eff_spk = eff_speaker_by_idx.get(idx, "Unknown")
        raw_txt = str(s.get("text") or "").strip()
        start_ms = int(round(st * 1000))
        base_key = f"{tag}:{start_ms}"

        is_giant = len(raw_txt) > GIANT_BLOCK_CHAR_THRESHOLD or (
            (en - st) > 180.0 and len(raw_txt) > 1200
        )
        spans = cluster_match_spans_in_block(raw_txt, mention_re)
        if not spans:
            continue

        if not is_giant or len(spans) == 1:
            m_start, m_end = spans[0]
            excerpt, trimmed = extract_centered_excerpt(raw_txt, m_start, m_end)
            rec: Dict[str, Any] = {
                "k": base_key,
                "i": idx,
                "s": st,
                "e": en,
                "sp": eff_spk,
                "tx": excerpt,
                "sf": is_logan_speaker(eff_spk),
                "gr": is_short_greeting_line(raw_txt),
                "co": m_start,
            }
            if trimmed:
                rec["fl"] = len(raw_txt)
            if is_giant:
                rec["apx"] = True
            hit_records.append(rec)
        else:
            # Giant un-split speaker block with multiple separate mentions:
            # First cluster keeps the canonical base_key so existing bookmarks/notes never break.
            # Additional clusters get deterministic sub-keys linked back via `pk` + id_aliases.
            for sub_i, (m_start, m_end) in enumerate(spans):
                excerpt, trimmed = extract_centered_excerpt(raw_txt, m_start, m_end)
                sub_key = base_key if sub_i == 0 else f"{base_key}:m{sub_i}"
                rec = {
                    "k": sub_key,
                    "i": idx,
                    "s": st,
                    "e": en,
                    "sp": eff_spk,
                    "tx": excerpt,
                    "sf": is_logan_speaker(eff_spk),
                    "gr": False,
                    "co": m_start,
                    "fl": len(raw_txt),
                    "apx": True,
                }
                if sub_i > 0:
                    rec["pk"] = base_key
                    id_aliases[sub_key] = base_key
                hit_records.append(rec)

    hit_records.sort(key=lambda h: (h["s"], h["i"], h.get("co", 0)))

    # Group back-to-back hits within thread_gap_sec into conversation threads
    # Exception: separate clusters inside a giant un-split block stay distinct conversations
    # so the AI and user can inspect each topic separately without losing source linkage.
    grouped: List[List[Dict[str, Any]]] = []
    cur_group = [hit_records[0]]
    for h in hit_records[1:]:
        prev_h = cur_group[-1]
        same_giant_split = (
            h["i"] == prev_h["i"] and bool(h.get("apx")) and h["k"] != prev_h["k"]
        )
        if not same_giant_split and (h["s"] - prev_h["e"]) <= thread_gap_sec:
            cur_group.append(h)
        else:
            grouped.append(cur_group)
            cur_group = [h]
    grouped.append(cur_group)

    ep_threads: List[Dict[str, Any]] = []
    for grp in grouped:
        t_start = grp[0]["s"]
        t_end = max(h["e"] for h in grp)
        first_hit = grp[0]
        thread_id = first_hit["k"]
        thread_spks = list(dict.fromkeys(h["sp"] for h in grp))
        all_self = all(h["sf"] for h in grp)
        greeting_only = all(h["gr"] for h in grp)
        any_apx = any(bool(h.get("apx")) for h in grp)

        first_seg_idx = min(h["i"] for h in grp)
        last_seg_idx = max(h["i"] for h in grp)

        prev_lines: List[Dict[str, Any]] = []
        for p_idx in range(max(0, first_seg_idx - 2), first_seg_idx):
            seg_obj = segs[p_idx]
            if isinstance(seg_obj, dict):
                line = _make_context_line(p_idx, seg_obj, eff_speaker_by_idx.get(p_idx, "Unknown"))
                if line:
                    prev_lines.append(line)

        next_lines: List[Dict[str, Any]] = []
        for n_idx in range(last_seg_idx + 1, min(len(segs), last_seg_idx + 3)):
            seg_obj = segs[n_idx]
            if isinstance(seg_obj, dict):
                line = _make_context_line(n_idx, seg_obj, eff_speaker_by_idx.get(n_idx, "Unknown"))
                if line:
                    next_lines.append(line)

        a_start, a_end = _compute_context_aware_audio_bounds(t_start, t_end, prev_lines, next_lines)

        compact_hits: List[Dict[str, Any]] = []
        for h in grp:
            ch: Dict[str, Any] = {
                "k": h["k"],
                "i": h["i"],
                "s": h["s"],
                "e": h["e"],
                "sp": h["sp"],
                "tx": h["tx"],
                "sf": h["sf"],
            }
            if h.get("co"):
                ch["co"] = h["co"]
            if h.get("fl"):
                ch["fl"] = h["fl"]
            if h.get("apx"):
                ch["apx"] = True
            if h.get("pk"):
                ch["pk"] = h["pk"]
            compact_hits.append(ch)

        thread_obj: Dict[str, Any] = {
            "id": thread_id,
            "ep": tag,
            "m": month_key,
            "p": published_at,
            "r": room_status,
            "s": t_start,
            "e": t_end,
            "as": a_start,
            "ae": a_end,
            "sp": thread_spks,
            "sf": all_self,
            "gr": greeting_only,
            "h": compact_hits,
        }
        if any_apx:
            thread_obj["apx"] = True
        if prev_lines:
            thread_obj["px"] = prev_lines
        if next_lines:
            thread_obj["nx"] = next_lines
        ep_threads.append(thread_obj)

    return {
        "has_mentions": True,
        "room_status": room_status,
        "ep_meta": ep_meta_entry,
        "threads": ep_threads,
        "total_hits": len(hit_records),
        "bad_timestamps_clamped": bad_timestamps_clamped,
        "id_aliases": id_aliases,
    }


def _validate_staged_output(
    staging_dir: Path,
    manifest: Dict[str, Any],
    *,
    previous_manifest: Optional[Dict[str, Any]],
    allow_shrink: bool = False,
) -> None:
    """Validates every staged shard, fast-lane slice, and count invariant before live swap."""
    shard_threads = 0
    shard_hits = 0
    seen_files: set[str] = set()

    for m_info in manifest.get("months") or []:
        files = m_info.get("files") or ([m_info["file"]] if m_info.get("file") else [])
        m_threads = 0
        for fname in files:
            if fname in seen_files:
                continue
            seen_files.add(fname)
            fpath = staging_dir / fname
            if not fpath.is_file():
                raise ValueError(f"Staged validation failed: missing shard {fname}")
            rows = json.loads(fpath.read_text(encoding="utf-8"))
            if not isinstance(rows, list):
                raise ValueError(f"Staged validation failed: shard {fname} is not a JSON list")
            m_threads += len(rows)
            shard_threads += len(rows)
            shard_hits += sum(len(t.get("h") or []) for t in rows)
        if m_threads != m_info.get("threads"):
            raise ValueError(
                f"Staged validation failed: month {m_info.get('month')} count mismatch "
                f"({m_threads} != {m_info.get('threads')})"
            )

    if shard_threads != manifest.get("total_threads"):
        raise ValueError(
            f"Staged validation failed: total_threads mismatch ({shard_threads} != {manifest.get('total_threads')})"
        )
    if shard_hits != manifest.get("total_hits"):
        raise ValueError(
            f"Staged validation failed: total_hits mismatch ({shard_hits} != {manifest.get('total_hits')})"
        )

    # Validate fast-lane priority slice
    fast_file = manifest.get("priority_slice_file")
    if fast_file:
        fp = staging_dir / fast_file
        if not fp.is_file():
            raise ValueError(f"Staged validation failed: missing priority slice {fast_file}")
        fast_rows = json.loads(fp.read_text(encoding="utf-8"))
        expected_absent = (manifest.get("room_thread_counts") or {}).get("absent_named_roster", 0)
        if not isinstance(fast_rows, list) or len(fast_rows) != expected_absent:
            raise ValueError(
                f"Staged validation failed: priority slice count mismatch "
                f"({len(fast_rows) if isinstance(fast_rows, list) else -1} != {expected_absent})"
            )

    # Guard against accidental catastrophic shrink vs previous live manifest
    if previous_manifest and not allow_shrink:
        prev_hits = int(previous_manifest.get("total_hits") or 0)
        new_hits = int(manifest.get("total_hits") or 0)
        if prev_hits >= 100 and new_hits < int(prev_hits * 0.5):
            raise ValueError(
                f"Staged validation aborted swap: hit count dropped from {prev_hits} to {new_hits} "
                f"(>50% shrink). Pass --allow-shrink if intentional."
            )


def build_logan_mentions_index(
    *,
    episodes_dir: Path = DEFAULT_EPISODES_DIR,
    summary_path: Path = DEFAULT_SUMMARY_PATH,
    candidates_path: Path = DEFAULT_CANDIDATES_PATH,
    overrides_path: Path = DEFAULT_OVERRIDES_PATH,
    out_dir: Path = DEFAULT_OUT_DIR,
    thread_gap_sec: float = 60.0,
    max_threads_per_shard: int = 2000,
    keywords: Optional[List[str]] = None,
    incremental: bool = True,
    allow_shrink: bool = False,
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

    # Load incremental build cache (invalidated cleanly if global inputs or config change)
    global_sig = hashlib.sha256(
        json.dumps(
            {
                "v": BUILDER_SCHEMA_VERSION,
                "pat": mention_re.pattern,
                "gap": thread_gap_sec,
                "sum": _file_signature(summary_path),
                "cand": _file_signature(candidates_path),
                "ov": _file_signature(overrides_path),
            },
            sort_keys=True,
        ).encode("utf-8")
    ).hexdigest()[:16]

    cache_path = (
        ROOT_DIR / ".cache" / "logan_mentions_build_cache.json"
        if out_dir.resolve() == DEFAULT_OUT_DIR.resolve()
        else out_dir / ".build_cache.json"
    )
    ep_cache: Dict[str, Any] = {}
    if incremental and cache_path.is_file():
        try:
            raw_cache = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(raw_cache, dict) and raw_cache.get("global_sig") == global_sig:
                ep_cache = raw_cache.get("episodes") or {}
        except Exception:
            ep_cache = {}

    next_ep_cache: Dict[str, Any] = {}
    cache_hits = 0
    reprocessed = 0

    all_threads: List[Dict[str, Any]] = []
    episodes_meta: Dict[str, Dict[str, Any]] = {}
    speaker_stats: Dict[str, Dict[str, int]] = {}
    all_id_aliases: Dict[str, str] = {}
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
    approx_timing_threads = 0

    for ep_path in episode_files:
        tag = ep_path.stem
        ep_sig = _file_signature(ep_path)
        cached_entry = ep_cache.get(tag)
        if (
            incremental
            and isinstance(cached_entry, dict)
            and cached_entry.get("sig") == ep_sig
            and isinstance(cached_entry.get("result"), dict)
        ):
            res = cached_entry["result"]
            cache_hits += 1
        else:
            res = _process_episode(
                ep_path=ep_path,
                mention_re=mention_re,
                overlay=overlay,
                ep_overrides=protected_overrides.get(tag),
                summary_row=summary_by_tag.get(tag),
                thread_gap_sec=thread_gap_sec,
            )
            reprocessed += 1

        if res is None:
            continue
        next_ep_cache[tag] = {"sig": ep_sig, "result": res}

        if not res.get("has_mentions"):
            continue

        episodes_with_mentions += 1
        room_status = res["room_status"]
        room_episode_counts[room_status] += 1
        episodes_meta[tag] = res["ep_meta"]
        total_hits += int(res.get("total_hits") or 0)
        bad_timestamps_clamped += int(res.get("bad_timestamps_clamped") or 0)
        all_id_aliases.update(res.get("id_aliases") or {})

        for thread_obj in res.get("threads") or []:
            all_threads.append(thread_obj)
            room_thread_counts[room_status] += 1
            if thread_obj.get("apx"):
                approx_timing_threads += 1
            for spk in thread_obj.get("sp") or []:
                st_entry = speaker_stats.setdefault(spk, {"threads": 0, "hits": 0})
                st_entry["threads"] += 1
            for h in thread_obj.get("h") or []:
                st_entry = speaker_stats.setdefault(h["sp"], {"threads": 0, "hits": 0})
                st_entry["hits"] += 1

    # True chronological order: published_at -> release_tag -> start_sec -> char_offset
    all_threads.sort(key=lambda t: (t["p"], t["ep"], t["s"], (t["h"][0].get("co", 0) if t.get("h") else 0)))

    by_month: Dict[str, List[Dict[str, Any]]] = {}
    not_in_room_threads: List[Dict[str, Any]] = []
    for th in all_threads:
        by_month.setdefault(th["m"], []).append(th)
        if th["r"] == "absent_named_roster":
            not_in_room_threads.append(th)

    # Read previous live manifest (if any) for shrink safety check
    previous_manifest: Optional[Dict[str, Any]] = None
    live_manifest_path = out_dir / "manifest.json"
    if live_manifest_path.is_file():
        try:
            previous_manifest = json.loads(live_manifest_path.read_text(encoding="utf-8"))
        except Exception:
            previous_manifest = None

    # Stage all generated artifacts into a fresh temporary directory first
    out_dir.mkdir(parents=True, exist_ok=True)
    staging_dir = out_dir / f".staging_{os.getpid()}_{random.randint(1000, 9999)}"
    staging_dir.mkdir(parents=True, exist_ok=True)

    try:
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
                atomic_write_json(staging_dir / fname, m_threads, compact=True)
            else:
                for part_idx, start_i in enumerate(range(0, len(m_threads), max_threads_per_shard), 1):
                    fname = f"{month_key}_p{part_idx:02d}.json"
                    shard_files.append(fname)
                    written_files.add(fname)
                    atomic_write_json(
                        staging_dir / fname,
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

        # Write priority fast-lane slice (Not in Speaker List)
        priority_slice_file = "not_in_room.json"
        written_files.add(priority_slice_file)
        atomic_write_json(staging_dir / priority_slice_file, not_in_room_threads, compact=True)

        # Write ID alias map for traceability across giant-block sub-mention splits
        id_map_file = "id_aliases.json"
        written_files.add(id_map_file)
        atomic_write_json(
            staging_dir / id_map_file,
            {"version": BUILDER_SCHEMA_VERSION, "aliases": all_id_aliases},
            compact=True,
        )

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
            "version": BUILDER_SCHEMA_VERSION,
            "generated_at": datetime.now(timezone.utc).isoformat(),
            "pattern": mention_re.pattern,
            "thread_gap_sec": thread_gap_sec,
            "priority_slice_file": priority_slice_file,
            "id_aliases_file": id_map_file,
            "total_episodes_scanned": len(episode_files),
            "episodes_with_mentions": episodes_with_mentions,
            "total_hits": total_hits,
            "total_threads": len(all_threads),
            "non_self_threads": sum(1 for t in all_threads if not t["sf"]),
            "greeting_only_threads": sum(1 for t in all_threads if t["gr"]),
            "approx_timing_threads": approx_timing_threads,
            "ai_tagged_threads": ai_tagged_count,
            "room_thread_counts": room_thread_counts,
            "room_episode_counts": room_episode_counts,
            "months": months_summary,
            "speakers": speakers_ranked,
            "episodes": episodes_meta,
        }
        atomic_write_json(staging_dir / "manifest.json", manifest, compact=True)

        # Validate entire staged snapshot BEFORE mutating live output directory
        _validate_staged_output(
            staging_dir,
            manifest,
            previous_manifest=previous_manifest,
            allow_shrink=allow_shrink,
        )

        # Atomic swap: shards & priority slice first, manifest.json last so live readers stay consistent
        for fname in sorted(written_files):
            _replace_with_retry(staging_dir / fname, out_dir / fname)
        _replace_with_retry(staging_dir / "manifest.json", out_dir / "manifest.json")

        # Remove stale shards no longer produced (never touch manifest.json, ai_tags.json, or hidden cache)
        keep_names = written_files | {"manifest.json", "ai_tags.json", ".build_cache.json"}
        for existing in out_dir.glob("*.json"):
            if existing.name not in keep_names:
                try:
                    existing.unlink()
                except OSError:
                    pass

        # Save incremental cache after live swap succeeds
        atomic_write_json(
            cache_path,
            {"global_sig": global_sig, "episodes": next_ep_cache},
            compact=True,
        )
    finally:
        if staging_dir.exists():
            shutil.rmtree(staging_dir, ignore_errors=True)

    elapsed = time.monotonic() - t0
    print(
        f"[✓] Built Logan Mentions index v{BUILDER_SCHEMA_VERSION} in {elapsed:.1f}s "
        f"(reprocessed={reprocessed}, cached={cache_hits}): "
        f"{total_hits:,} hits -> {len(all_threads):,} threads across {episodes_with_mentions} episodes "
        f"({len(months_summary)} months + {priority_slice_file}, "
        f"{approx_timing_threads} approximate-timing threads, {bad_timestamps_clamped} timestamps clamped)."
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
    parser.add_argument("--thread-gap-sec", type=float, default=60.0)
    parser.add_argument("--max-threads-per-shard", type=int, default=2000)
    parser.add_argument("--keywords", nargs="*", default=None, help="Optional extra nicknames to match alongside Logan.")
    parser.add_argument("--full-rebuild", action="store_true", help="Ignore incremental cache and rebuild all episodes.")
    parser.add_argument("--allow-shrink", action="store_true", help="Allow >50% hit-count drop during validation.")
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
        incremental=not args.full_rebuild,
        allow_shrink=args.allow_shrink,
    )


if __name__ == "__main__":
    main()
