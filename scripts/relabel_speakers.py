#!/usr/bin/env python3
"""
scripts/relabel_speakers.py

Retroactively resolves generic speaker labels ('Speaker 1', 'Speaker A', etc.)
in existing episode JSON files.

Phase B Safety Guarantee:
- NEVER blindly writes text-only speaker guesses (LLM or heuristics).
- Every candidate mapping MUST pass multimodal voice + context verification via
  $0 `gemini-decision-1` comparing the enrolled reference voice clip from
  `voice_profiles.json`, a sliced candidate audio clip from the episode, and
  3-5 surrounding transcript lines.
- Auto-applies ONLY when voice match >= 0.80 AND audio is clean (no crosstalk).
- Queues 0.50-0.79 (or crosstalk) for human review (high priority for Angela/Sav).
- Rejects < 0.50 or any unverified/missing audio.
- NEVER touches `human_verified` or `speaker_verified` segments.
"""

from __future__ import annotations

import argparse
import json
import os
import sys
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))

from scripts.gemini_decisions_client import (
    DEFAULT_DECISION_MODEL,
    extract_surrounding_transcript_lines,
    is_sensitive_review_speaker,
    load_gemini_api_key,
    load_profile_reference_audio,
    slice_remote_audio_snippet,
    verify_speaker_with_decisions,
)
from scripts.rescan_archive_speakers import queue_speaker_review_candidate
from scripts.resolve_archive_speakers import CANDIDATES_FILE, CandidateOverlay
from scripts.speaker_protection import (
    append_speaker_audit_entries,
    load_protected_overrides,
)
from scripts.transcribe_and_diarize import (
    analyze_conversational_heuristics,
    resolve_speakers_llm,
)

PROFILES_PATH = Path("voice_profiles.json")
EPISODES_DIR = Path("public/transcripts/episodes")
SUMMARY_PATH = Path("public/transcripts/transcripts_summary_index.json")


def is_segment_human_verified(seg: Dict[str, Any]) -> bool:
    """Returns True if a segment has human-verified speaker attribution."""
    if not isinstance(seg, dict):
        return False
    if seg.get("speaker_verified") is True:
        return True
    attr = seg.get("attribution")
    if isinstance(attr, dict) and attr.get("method") == "human_verified":
        return True
    return False


def load_verified_voice_profiles(profiles_path: Path = PROFILES_PATH) -> Dict[str, Dict[str, Any]]:
    """Loads identity-verified profiles from voice_profiles.json keyed by lowercase canonical name."""
    if not profiles_path.exists():
        return {}
    try:
        raw = json.loads(profiles_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    verified: Dict[str, Dict[str, Any]] = {}
    for name, prof in (raw.get("profiles") or {}).items():
        if not isinstance(prof, dict) or prof.get("identity_verified") is not True:
            continue
        if prof.get("suggestions_paused") is True:
            continue
        has_audio = bool(
            prof.get("sample_audio_mp3")
            or prof.get("sample_audio_url_cdn")
            or prof.get("sample_audio_url")
            or prof.get("sample_audio_path")
        )
        if not has_audio:
            continue
        entry = dict(prof)
        entry.setdefault("name", name)
        verified[name.strip().lower()] = entry
        # Also allow first-name lookup for unambiguous multi-word names like "Angela Maggard" -> "Angela"
        first_tok = name.strip().lower().split()[0]
        if first_tok and first_tok not in verified:
            verified.setdefault(first_tok, entry)
    return verified


def match_verified_profile(proposed_name: str, verified_profiles: Dict[str, Dict[str, Any]]) -> Optional[Dict[str, Any]]:
    """Resolves a proposed speaker name to an identity-verified voice profile, or None."""
    clean = (proposed_name or "").strip().lower()
    if not clean:
        return None
    if clean in verified_profiles:
        return verified_profiles[clean]
    # Try first token (e.g. "Angela Maggard" -> "angela")
    first = clean.split()[0]
    if first in verified_profiles:
        return verified_profiles[first]
    return None


def pick_best_candidate_segment(segments: List[Dict[str, Any]], raw_speaker: str) -> Optional[Tuple[int, Dict[str, Any]]]:
    """
    Picks the cleanest non-human-verified segment for `raw_speaker` (preferring 5-16s duration)
    to slice candidate audio for voice verification.
    """
    ideal: List[Tuple[float, int, Dict[str, Any]]] = []
    fallback: List[Tuple[float, int, Dict[str, Any]]] = []
    for idx, seg in enumerate(segments):
        if seg.get("speaker") != raw_speaker:
            continue
        if is_segment_human_verified(seg):
            continue
        st = float(seg.get("start", 0.0) or 0.0)
        en = float(seg.get("end", 0.0) or 0.0)
        dur = max(0.0, en - st)
        text_len = len(str(seg.get("text") or "").strip())
        if dur < 2.0 or text_len < 12:
            continue
        if 5.0 <= dur <= 16.0:
            ideal.append((abs(dur - 10.0), idx, seg))
        else:
            fallback.append((-min(dur, 18.0), idx, seg))
    if ideal:
        ideal.sort(key=lambda x: x[0])
        return ideal[0][1], ideal[0][2]
    if fallback:
        fallback.sort(key=lambda x: x[0])
        return fallback[0][1], fallback[0][2]
    return None


def gather_text_candidate_proposals(
    *,
    episode_id: str,
    segments: List[Dict[str, Any]],
    title: str,
    verified_profiles: Dict[str, Dict[str, Any]],
    cohere_key: str = "",
    openrouter_key: str = "",
    pending_candidates: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, str]:
    """
    Gathers candidate (raw_speaker -> proposed_name) proposals from conversational heuristics,
    pending review candidates, and optional free LLMs.
    These are NEVER applied directly — they are only inputs to voice+context verification.
    """
    proposals: Dict[str, str] = {}

    # 1. Existing pending candidates for this episode
    for cand in (pending_candidates or []):
        if cand.get("episode_id") != episode_id:
            continue
        if cand.get("status") != "pending":
            continue
        raw_spk = str(cand.get("raw_speaker") or "").strip()
        prop_name = str(cand.get("resolved_name") or "").strip()
        if raw_spk and prop_name and raw_spk.lower().startswith("speaker"):
            prof = match_verified_profile(prop_name, verified_profiles)
            if prof:
                proposals[raw_spk] = prof["name"]

    # 2. Conversational hand-off / self-intro heuristics
    try:
        heur = analyze_conversational_heuristics(segments) or {}
        for raw_spk, prop_name in heur.items():
            if raw_spk in proposals:
                continue
            prof = match_verified_profile(prop_name, verified_profiles)
            if prof:
                proposals[raw_spk] = prof["name"]
    except Exception:
        pass

    # 3. Optional free LLM text proposals (still strictly verified by audio before any write)
    if (cohere_key or openrouter_key) and not proposals:
        try:
            llm_props = resolve_speakers_llm(
                segments=segments,
                title=title,
                cohere_key=cohere_key,
                openrouter_key=openrouter_key,
            ) or {}
            for raw_spk, prop_name in llm_props.items():
                if raw_spk in proposals:
                    continue
                prof = match_verified_profile(prop_name, verified_profiles)
                if prof:
                    proposals[raw_spk] = prof["name"]
        except Exception:
            pass

    return proposals


def verify_and_apply_relabel(
    *,
    episode_id: str,
    ep_data: Dict[str, Any],
    proposals: Dict[str, str],
    verified_profiles: Dict[str, Dict[str, Any]],
    audio_url: str = "",
    episode_duration_sec: Optional[float] = None,
    gemini_key: Optional[str] = None,
    candidates_path: Path = CANDIDATES_FILE,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """
    Verifies every proposed (raw_speaker -> proposed_name) mapping with multimodal
    `gemini-decision-1` (reference voice + candidate audio slice + 3-5 surrounding lines).
    Returns detailed audit summary with auto_applied, human_review, and rejected lists.
    """
    segments = ep_data.get("segments", [])
    title = str(ep_data.get("title") or episode_id)
    result: Dict[str, Any] = {
        "episode_id": episode_id,
        "auto_applied": {},
        "human_review": [],
        "rejected": [],
        "turns_updated": 0,
        "skipped_reason": None,
    }

    if not segments:
        result["skipped_reason"] = "empty_segments"
        return result

    if any(s.get("diarization_status") == "not_performed" for s in segments):
        result["skipped_reason"] = "diarization_not_performed"
        return result

    distinct_raw = {str(s.get("speaker") or "").strip() for s in segments if s.get("speaker")}
    if len(segments) > 15 and len(distinct_raw) == 1 and next(iter(distinct_raw)).lower().startswith("speaker"):
        result["skipped_reason"] = "single_generic_cluster_unreliable"
        return result

    eff_audio_url = (audio_url or ep_data.get("audio_url") or ep_data.get("metadata", {}).get("audio_url") or "").strip()
    eff_dur = episode_duration_sec
    if eff_dur is None:
        try:
            eff_dur = float(ep_data.get("duration") or max((float(s.get("end", 0.0) or 0.0) for s in segments), default=0.0))
        except Exception:
            eff_dur = None

    key = (gemini_key if gemini_key is not None else load_gemini_api_key()).strip()

    for raw_spk, proposed_name in proposals.items():
        prof = match_verified_profile(proposed_name, verified_profiles)
        if not prof:
            result["rejected"].append({
                "raw_speaker": raw_spk,
                "proposed_name": proposed_name,
                "reason": "no_verified_voice_profile",
            })
            continue

        canonical_name = prof["name"]
        picked = pick_best_candidate_segment(segments, raw_spk)
        if not picked:
            result["rejected"].append({
                "raw_speaker": raw_spk,
                "proposed_name": canonical_name,
                "reason": "no_eligible_non_human_verified_segment",
            })
            continue

        seg_idx, seg = picked
        surrounding = extract_surrounding_transcript_lines(segments, seg_idx, radius=2)
        ref_bytes = load_profile_reference_audio(prof)
        cand_bytes = (
            slice_remote_audio_snippet(
                eff_audio_url,
                float(seg.get("start", 0.0) or 0.0),
                float(seg.get("end", 0.0) or 0.0),
                episode_duration_sec=eff_dur,
                pad_before=0.5,
                pad_after=0.5,
                max_duration=18.0,
            )
            if eff_audio_url
            else None
        )

        verdict = verify_speaker_with_decisions(
            candidate_name=canonical_name,
            raw_speaker=raw_spk,
            reference_audio_bytes=ref_bytes,
            candidate_audio_bytes=cand_bytes,
            surrounding_lines=surrounding,
            episode_id=episode_id,
            episode_title=title,
            api_key=key,
        )

        action = verdict["action"]
        if action == "auto_apply":
            ep_ov = load_protected_overrides(candidates_path=candidates_path).get(episode_id) or {}
            protected_clusters = ep_ov.get("clusters") or {}
            protected_segments = ep_ov.get("segments") or {}
            turns = 0
            blocked_turns = 0
            for idx, s in enumerate(segments):
                raw_cur = s.get("raw_speaker") or s.get("speaker")
                if (
                    is_segment_human_verified(s)
                    or idx in protected_segments
                    or raw_cur in protected_clusters
                    or s.get("speaker") in protected_clusters
                ):
                    if s.get("speaker") == raw_spk or raw_cur == raw_spk:
                        blocked_turns += 1
                    continue
                if s.get("speaker") == raw_spk:
                    turns += 1
                    if not dry_run:
                        s.setdefault("raw_speaker", raw_spk)
                        s["speaker"] = canonical_name
                        s["attribution"] = {
                            "method": "acoustic_decisions",
                            "model": verdict.get("model", DEFAULT_DECISION_MODEL),
                            "same_speaker": verdict["same_speaker"],
                            "audio_is_clean": verdict["audio_is_clean"],
                            "context_supports": verdict["context_supports"],
                        }
                        for w in (s.get("words") or []):
                            if w.get("speaker") == raw_spk:
                                w.setdefault("raw_speaker", raw_spk)
                                w["speaker"] = canonical_name
            if not dry_run:
                audit_rows = []
                if blocked_turns > 0:
                    audit_rows.append({
                        "actor": "relabel_speakers",
                        "episode_id": episode_id,
                        "action": "blocked_overwrite_preserved_human",
                        "human_speaker": str(protected_clusters.get(raw_spk) or raw_spk),
                        "attempted_speaker": canonical_name,
                        "turns": blocked_turns,
                        "reason": "Human-verified speaker label protected from automated relabel.",
                    })
                if turns > 0:
                    audit_rows.append({
                        "actor": "relabel_speakers",
                        "episode_id": episode_id,
                        "action": "automated_change",
                        "old_speaker": raw_spk,
                        "new_speaker": canonical_name,
                        "turns": turns,
                        "voice_score": verdict.get("same_speaker"),
                    })
                if audit_rows:
                    append_speaker_audit_entries(audit_rows)
            if turns > 0:
                result["auto_applied"][raw_spk] = {
                    "resolved_name": canonical_name,
                    "turns": turns,
                    "verdict": verdict,
                }
                result["turns_updated"] += turns
        elif action == "human_review":
            queued = queue_speaker_review_candidate(
                episode_id=episode_id,
                raw_speaker=raw_spk,
                proposed_name=canonical_name,
                verdict=verdict,
                source="relabel_speakers",
                sample_segment_idx=seg_idx,
                candidates_path=candidates_path,
                dry_run=dry_run,
            )
            result["human_review"].append({
                "raw_speaker": raw_spk,
                "proposed_name": canonical_name,
                "priority": queued["priority"],
                "verdict": verdict,
            })
        else:
            result["rejected"].append({
                "raw_speaker": raw_spk,
                "proposed_name": canonical_name,
                "reason": verdict.get("reason", "voice_mismatch"),
                "verdict": verdict,
            })

    return result


def main():
    parser = argparse.ArgumentParser(
        description="Retroactively verify & resolve generic speaker names using multimodal Gemini Decisions"
    )
    parser.add_argument("--limit", type=int, default=15, help="Max episodes to process in one batch")
    parser.add_argument("--episode", type=str, default="", help="Specific release tag to process")
    parser.add_argument("--dry-run", action="store_true", help="Run full audio+text verification without modifying any files")
    parser.add_argument("--probe-profile", type=str, default="", help="Optional enrolled profile name to probe against generic speakers (e.g. 'Angela' or 'Logan')")
    args = parser.parse_args()

    cohere_key = os.environ.get("COHERE_API_KEY", "")
    openrouter_key = os.environ.get("OPENROUTER_API_KEY", "")
    gemini_key = load_gemini_api_key()

    if not EPISODES_DIR.exists():
        print(f"[!] Episodes directory not found: {EPISODES_DIR}")
        return

    verified_profiles = load_verified_voice_profiles(PROFILES_PATH)
    if not verified_profiles:
        print(f"[!] No identity-verified voice profiles available in {PROFILES_PATH}; aborting safely.")
        return

    summary_data: List[Dict[str, Any]] = []
    summary_map: Dict[str, Dict[str, Any]] = {}
    if SUMMARY_PATH.exists():
        try:
            summary_data = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))
            for item in summary_data:
                tag = item.get("release_tag")
                if tag:
                    summary_map[tag] = item
        except Exception as e:
            print(f"[!] Could not load summary index: {e}")

    pending_candidates: List[Dict[str, Any]] = []
    if CANDIDATES_FILE.exists():
        try:
            pending_candidates = json.loads(CANDIDATES_FILE.read_text(encoding="utf-8")).get("candidates", [])
        except Exception:
            pending_candidates = []

    if args.episode:
        ep_files = [EPISODES_DIR / f"{args.episode}.json"]
    else:
        ep_files = sorted(
            (p for p in EPISODES_DIR.glob("*.json") if not p.name.endswith(".words.json")),
            reverse=True,
        )

    processed = 0
    updated = 0
    total_queued = 0
    total_rejected = 0

    for ep_file in ep_files:
        if not ep_file.exists():
            continue
        if processed >= args.limit:
            break

        try:
            ep_data = json.loads(ep_file.read_text(encoding="utf-8"))
        except Exception:
            continue

        segments = ep_data.get("segments", [])
        if not segments:
            continue

        speakers = sorted(list({s.get("speaker", "") for s in segments if s.get("speaker")}))
        generic_speakers = [s for s in speakers if s.lower().startswith("speaker")]
        if not generic_speakers:
            continue

        # Skip non-diarized single-cluster transcripts before consuming episode quota
        if any(s.get("diarization_status") == "not_performed" for s in segments):
            continue
        if len(segments) > 15 and len(speakers) == 1:
            continue

        tag = ep_file.stem
        title = ep_data.get("title") or tag
        sum_entry = summary_map.get(tag, {})
        audio_url = ep_data.get("audio_url") or sum_entry.get("audio_url") or ""
        if not audio_url:
            continue

        proposals = gather_text_candidate_proposals(
            episode_id=tag,
            segments=segments,
            title=title,
            verified_profiles=verified_profiles,
            cohere_key=cohere_key,
            openrouter_key=openrouter_key,
            pending_candidates=pending_candidates,
        )

        if not proposals and args.probe_profile:
            probe_prof = match_verified_profile(args.probe_profile, verified_profiles)
            if probe_prof:
                for g_spk in generic_speakers[:2]:
                    proposals[g_spk] = probe_prof["name"]

        if not proposals:
            continue

        mode_tag = "[DRY-RUN] " if args.dry_run else ""
        print(f"\n[*]{mode_tag} Verifying {tag} ('{title}') — {len(proposals)} candidate proposal(s): {proposals}", flush=True)
        processed += 1

        res = verify_and_apply_relabel(
            episode_id=tag,
            ep_data=ep_data,
            proposals=proposals,
            verified_profiles=verified_profiles,
            audio_url=audio_url,
            gemini_key=gemini_key,
            candidates_path=CANDIDATES_FILE,
            dry_run=args.dry_run,
        )

        for raw_spk, info in res["auto_applied"].items():
            v = info["verdict"]
            print(
                f"  [✓ AUTO-APPLY] {raw_spk} -> {info['resolved_name']} ({info['turns']} turns, "
                f"voice={v['same_speaker']:.2f}, clean={v['audio_is_clean']:.2f}, ctx={v['context_supports']:.2f})",
                flush=True,
            )
        for item in res["human_review"]:
            v = item["verdict"]
            total_queued += 1
            print(
                f"  [? HUMAN REVIEW ({item['priority'].upper()})] {item['raw_speaker']} -> {item['proposed_name']} "
                f"(voice={v['same_speaker']:.2f}, clean={v['audio_is_clean']:.2f}, reason={v['reason']})",
                flush=True,
            )
        for item in res["rejected"]:
            total_rejected += 1
            v = item.get("verdict") or {}
            v_str = f"voice={v.get('same_speaker', 0.0):.2f}, " if v else ""
            print(
                f"  [x REJECT] {item['raw_speaker']} -> {item['proposed_name']} ({v_str}reason={item['reason']})",
                flush=True,
            )

        if res["auto_applied"] and not args.dry_run:
            new_speaker_list = sorted(list({s.get("speaker", "") for s in segments if s.get("speaker")}))
            ep_data["speakers"] = new_speaker_list

            tmp_ep = ep_file.with_suffix(".json.tmp")
            with open(tmp_ep, "w", encoding="utf-8") as f:
                json.dump(ep_data, f, ensure_ascii=False, indent=2)
            os.replace(tmp_ep, ep_file)

            if tag in summary_map:
                summary_map[tag]["speakers"] = new_speaker_list
            updated += 1
        elif res["auto_applied"] and args.dry_run:
            updated += 1

        time.sleep(0.5)

    if updated > 0 and summary_data and not args.dry_run:
        tmp_sum = SUMMARY_PATH.with_suffix(".json.tmp")
        with open(tmp_sum, "w", encoding="utf-8") as f:
            json.dump(summary_data, f, ensure_ascii=False, indent=2)
        os.replace(tmp_sum, SUMMARY_PATH)
        print(f"\n[🎉] Updated {updated}/{processed} episode(s), queued {total_queued} for review, rejected {total_rejected}, synced {SUMMARY_PATH}!")
    else:
        mode_note = " (DRY-RUN — no files modified)" if args.dry_run else ""
        print(f"\n[*] Completed scan of {processed} episode(s): {updated} eligible for auto-apply, {total_queued} human-review, {total_rejected} rejected.{mode_note}")


if __name__ == "__main__":
    main()
