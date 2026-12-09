#!/usr/bin/env python3
"""
scripts/speaker_protection.py

Single source of truth for:
1. Protecting human-verified speaker corrections so NO automated run (index rebuild,
   re-transcription, re-diarization, acoustic rescan, or relabeler) can ever overwrite them.
2. Recording an append-only audit log (`public/transcripts/speaker_label_audit.jsonl`)
   for EVERY automated speaker-label change AND every blocked overwrite attempt.

Protected human sources (merged deterministically):
  - `public/transcripts/speaker_overrides.json` (durable ledger saved by the Studio UI / API)
  - `public/transcripts/speaker_candidates.json` (entries with `status == "human_verified"`)
  - Existing on-disk episode segments marked `speaker_verified: true` or `attribution.method == "human_verified"`
"""
from __future__ import annotations

import json
import os
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

DEFAULT_OVERRIDES_PATH = Path("public/transcripts/speaker_overrides.json")
DEFAULT_CANDIDATES_PATH = Path("public/transcripts/speaker_candidates.json")
DEFAULT_AUDIT_LOG_PATH = Path("public/transcripts/speaker_label_audit.jsonl")


def is_segment_human_locked(seg: Any) -> bool:
    """Returns True if a segment is explicitly marked human-verified / locked."""
    if not isinstance(seg, dict):
        return False
    if seg.get("speaker_verified") is True:
        return True
    attr = seg.get("attribution")
    if isinstance(attr, dict) and attr.get("method") == "human_verified":
        return True
    return False


def _now_iso() -> str:
    return datetime.now(timezone.utc).isoformat()


def load_protected_overrides(
    *,
    overrides_path: Path = DEFAULT_OVERRIDES_PATH,
    candidates_path: Path = DEFAULT_CANDIDATES_PATH,
) -> Dict[str, Dict[str, Any]]:
    """
    Loads all protected human corrections indexed by episode_id:
      {
        episode_id: {
          "clusters": { raw_speaker: resolved_name },
          "segments": { segment_idx_int: resolved_name },
          "timestamps": [ { "start": float, "end": float, "speaker": str } ],
        }
      }
    """
    merged: Dict[str, Dict[str, Any]] = {}

    def _bucket(ep_id: str) -> Dict[str, Any]:
        return merged.setdefault(ep_id, {"clusters": {}, "segments": {}, "timestamps": []})

    # 1. Load human_verified entries from speaker_candidates.json (lower precedence than explicit overrides file)
    if candidates_path.exists():
        try:
            raw_cand = json.loads(candidates_path.read_text(encoding="utf-8"))
            for c in (raw_cand.get("candidates") or []):
                if not isinstance(c, dict) or c.get("status") != "human_verified":
                    continue
                ep_id = str(c.get("episode_id") or "").strip()
                resolved = str(c.get("resolved_name") or "").strip()
                if not ep_id or not resolved:
                    continue
                b = _bucket(ep_id)
                scope = c.get("scope") or "cluster"
                if scope == "segment" and isinstance(c.get("segment_idx"), int):
                    b["segments"][int(c["segment_idx"])] = resolved
                elif c.get("raw_speaker"):
                    b["clusters"][str(c["raw_speaker"]).strip()] = resolved
        except Exception:
            pass

    # 2. Load explicit durable overrides from speaker_overrides.json (highest precedence)
    if overrides_path.exists():
        try:
            raw_ov = json.loads(overrides_path.read_text(encoding="utf-8"))
            episodes_map = raw_ov.get("episodes") if isinstance(raw_ov, dict) else None
            if isinstance(episodes_map, dict):
                for ep_id, entry in episodes_map.items():
                    if not isinstance(entry, dict):
                        continue
                    b = _bucket(str(ep_id).strip())
                    for raw_spk, resolved in (entry.get("clusters") or {}).items():
                        if raw_spk and resolved:
                            b["clusters"][str(raw_spk).strip()] = str(resolved).strip()
                    for idx_key, resolved in (entry.get("segments") or {}).items():
                        try:
                            idx_int = int(idx_key)
                        except (TypeError, ValueError):
                            continue
                        if resolved:
                            b["segments"][idx_int] = str(resolved).strip()
                    for ts_item in (entry.get("timestamps") or []):
                        if isinstance(ts_item, dict) and ts_item.get("speaker"):
                            try:
                                b["timestamps"].append({
                                    "start": float(ts_item["start"]),
                                    "end": float(ts_item["end"]),
                                    "speaker": str(ts_item["speaker"]).strip(),
                                })
                            except (TypeError, ValueError):
                                pass
        except Exception:
            pass

    return merged


def save_human_override(
    episode_id: str,
    *,
    resolved_name: str,
    raw_speaker: Optional[str] = None,
    segment_idx: Optional[int] = None,
    start_sec: Optional[float] = None,
    end_sec: Optional[float] = None,
    overrides_path: Path = DEFAULT_OVERRIDES_PATH,
) -> Dict[str, Any]:
    """Durably records a human speaker correction to speaker_overrides.json (atomic write)."""
    data: Dict[str, Any] = {"version": 1, "updated_at": _now_iso(), "episodes": {}}
    if overrides_path.exists():
        try:
            loaded = json.loads(overrides_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("episodes"), dict):
                data = loaded
        except Exception:
            pass

    ep_entry = data["episodes"].setdefault(episode_id, {"clusters": {}, "segments": {}, "timestamps": []})
    clean_name = str(resolved_name or "").strip()
    if segment_idx is not None:
        ep_entry.setdefault("segments", {})[str(int(segment_idx))] = clean_name
        if start_sec is not None and end_sec is not None:
            ts_list = ep_entry.setdefault("timestamps", [])
            ts_list = [
                t for t in ts_list
                if not (abs(float(t.get("start", -999)) - float(start_sec)) <= 0.5 and abs(float(t.get("end", -999)) - float(end_sec)) <= 0.5)
            ]
            ts_list.append({"start": round(float(start_sec), 2), "end": round(float(end_sec), 2), "speaker": clean_name})
            ep_entry["timestamps"] = ts_list
    elif raw_speaker:
        ep_entry.setdefault("clusters", {})[str(raw_speaker).strip()] = clean_name

    data["updated_at"] = _now_iso()
    overrides_path.parent.mkdir(parents=True, exist_ok=True)
    tmp = overrides_path.with_suffix(f".json.tmp.{os.getpid()}")
    tmp.write_text(json.dumps(data, indent=2, ensure_ascii=False) + "\n", encoding="utf-8")
    os.replace(tmp, overrides_path)
    return ep_entry


def append_speaker_audit_entries(
    entries: List[Dict[str, Any]],
    *,
    audit_log_path: Path = DEFAULT_AUDIT_LOG_PATH,
) -> int:
    """Appends structured JSONL audit records for automated speaker changes or blocked overwrites."""
    if not entries:
        return 0
    # Prevent unrelated pytest unit tests from polluting the live repo audit log when using the default path.
    if os.environ.get("PYTEST_CURRENT_TEST") and audit_log_path == DEFAULT_AUDIT_LOG_PATH:
        return 0
    audit_log_path.parent.mkdir(parents=True, exist_ok=True)
    with open(audit_log_path, "a", encoding="utf-8") as fh:
        for entry in entries:
            rec = dict(entry)
            rec.setdefault("timestamp", _now_iso())
            fh.write(json.dumps(rec, ensure_ascii=False) + "\n")
    return len(entries)


def _match_timestamp_lock(seg: Dict[str, Any], ts_locks: List[Dict[str, Any]], tol_sec: float = 0.6) -> Optional[str]:
    if not ts_locks:
        return None
    try:
        st = float(seg.get("start", 0.0) or 0.0)
        en = float(seg.get("end", 0.0) or 0.0)
    except (TypeError, ValueError):
        return None
    for lock in ts_locks:
        if abs(st - float(lock["start"])) <= tol_sec and abs(en - float(lock["end"])) <= tol_sec:
            return str(lock["speaker"])
    return None


def _apply_human_lock_to_segment(seg: Dict[str, Any], locked_name: str) -> None:
    prev = seg.get("speaker")
    if prev and prev != locked_name:
        seg.setdefault("raw_speaker", prev)
    seg["speaker"] = locked_name
    seg["speaker_verified"] = True
    attr = seg.get("attribution") if isinstance(seg.get("attribution"), dict) else {}
    attr = dict(attr)
    attr["method"] = "human_verified"
    attr.setdefault("source", "protected_override")
    seg["attribution"] = attr
    for w in (seg.get("words") or []):
        if isinstance(w, dict):
            if w.get("speaker") and w.get("speaker") != locked_name:
                w.setdefault("raw_speaker", w.get("speaker"))
            w["speaker"] = locked_name


def protect_and_log_episode_speakers(
    episode_id: str,
    new_segments: List[Dict[str, Any]],
    existing_segments: Optional[List[Dict[str, Any]]] = None,
    *,
    actor: str,
    overrides_by_episode: Optional[Dict[str, Dict[str, Any]]] = None,
    overrides_path: Path = DEFAULT_OVERRIDES_PATH,
    candidates_path: Path = DEFAULT_CANDIDATES_PATH,
    audit_log_path: Optional[Path] = DEFAULT_AUDIT_LOG_PATH,
) -> Dict[str, Any]:
    """
    Enforces human speaker-label immutability on `new_segments` in place and logs:
      1. Every blocked automated attempt to overwrite a human-protected label.
      2. Every automated label change compared to `existing_segments`.

    Returns summary counts: {protected_restored, blocked_overwrites, automated_changes, audit_written}.
    """
    if overrides_by_episode is None:
        overrides_by_episode = load_protected_overrides(
            overrides_path=overrides_path,
            candidates_path=candidates_path,
        )

    ep_ov = overrides_by_episode.get(episode_id) or {"clusters": {}, "segments": {}, "timestamps": []}
    cluster_locks: Dict[str, str] = dict(ep_ov.get("clusters") or {})
    segment_locks: Dict[int, str] = dict(ep_ov.get("segments") or {})
    ts_locks: List[Dict[str, Any]] = list(ep_ov.get("timestamps") or [])

    # Also harvest existing on-disk human_verified segments so on-disk locks survive even without overrides file
    existing_by_idx: Dict[int, Dict[str, Any]] = {}
    if isinstance(existing_segments, list):
        for idx, ex in enumerate(existing_segments):
            if not isinstance(ex, dict):
                continue
            existing_by_idx[idx] = ex
            if is_segment_human_locked(ex):
                spk = str(ex.get("speaker") or "").strip()
                if spk:
                    segment_locks.setdefault(idx, spk)
                    if ex.get("start") is not None and ex.get("end") is not None:
                        try:
                            ts_locks.append({
                                "start": float(ex["start"]),
                                "end": float(ex["end"]),
                                "speaker": spk,
                            })
                        except (TypeError, ValueError):
                            pass

    protected_restored = 0
    blocked_groups: Dict[Tuple[str, str], List[int]] = {}
    auto_change_groups: Dict[Tuple[str, str], List[int]] = {}

    for idx, seg in enumerate(new_segments):
        if not isinstance(seg, dict):
            continue
        incoming_spk = str(seg.get("speaker") or "").strip()
        raw_spk = str(seg.get("raw_speaker") or incoming_spk).strip()

        # Check precedence: exact segment lock -> timestamp lock -> cluster lock -> existing raw match
        locked_name = segment_locks.get(idx)
        if not locked_name:
            locked_name = _match_timestamp_lock(seg, ts_locks)
        if not locked_name:
            locked_name = cluster_locks.get(raw_spk) or cluster_locks.get(incoming_spk)

        if locked_name:
            if incoming_spk != locked_name:
                blocked_groups.setdefault((locked_name, incoming_spk or "<empty>"), []).append(idx)
                protected_restored += 1
            _apply_human_lock_to_segment(seg, locked_name)
            continue

        # Not human-locked: detect if this automated run changed the speaker vs existing on-disk segment
        ex = existing_by_idx.get(idx)
        if ex is not None:
            ex_spk = str(ex.get("speaker") or "").strip()
            if ex_spk and incoming_spk and ex_spk != incoming_spk:
                # Verify same turn roughly by timestamp before logging drift
                try:
                    if abs(float(ex.get("start", 0)) - float(seg.get("start", 0))) <= 1.0:
                        auto_change_groups.setdefault((ex_spk, incoming_spk), []).append(idx)
                except (TypeError, ValueError):
                    auto_change_groups.setdefault((ex_spk, incoming_spk), []).append(idx)

    audit_records: List[Dict[str, Any]] = []
    for (kept_name, attempted_name), idxs in blocked_groups.items():
        audit_records.append({
            "actor": actor,
            "episode_id": episode_id,
            "action": "blocked_overwrite_preserved_human",
            "human_speaker": kept_name,
            "attempted_speaker": attempted_name,
            "turns": len(idxs),
            "sample_segments": idxs[:10],
            "reason": "Human-verified speaker correction is immutable and cannot be overwritten by automation.",
        })

    for (old_spk, new_spk), idxs in auto_change_groups.items():
        audit_records.append({
            "actor": actor,
            "episode_id": episode_id,
            "action": "automated_change",
            "old_speaker": old_spk,
            "new_speaker": new_spk,
            "turns": len(idxs),
            "sample_segments": idxs[:10],
        })

    audit_written = 0
    if audit_log_path is not None and audit_records:
        audit_written = append_speaker_audit_entries(audit_records, audit_log_path=audit_log_path)

    return {
        "protected_restored": protected_restored,
        "blocked_overwrites": sum(len(v) for v in blocked_groups.values()),
        "automated_changes": sum(len(v) for v in auto_change_groups.values()),
        "audit_written": audit_written,
    }
