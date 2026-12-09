#!/usr/bin/env python3
"""
scripts/rescan_archive_speakers.py

Retroactively scans historical Twitter Space transcripts to identify and properly label
an enrolled speaker (e.g. Rose) across all previous episodes for 100% free.

Supports two complementary scan engines:
1. Acoustic Voiceprint Matcher (Tier 0):
   Streams small (5-10s) audio clips via HTTP byte-range requests directly from GitHub release MP3s.
   Computes 192-dim SpeechBrain ECAPA-TDNN embeddings and compares against voice_profiles.json.
2. Conversational Hand-off Matcher (Tier 1):
   Analyzes dialogue transitions (self-introductions, direct mic hand-offs, e.g. "Go ahead Rose")
   to identify generic speaker IDs without audio.
"""

import os
import sys
import re
import json
import time
import shutil
import argparse
import subprocess
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parents[1]
if str(ROOT_DIR) not in sys.path:
    sys.path.insert(0, str(ROOT_DIR))
sys.path.insert(0, str(ROOT_DIR / "spaces" / "zerogpu-transcriber"))
from spacepipe_transcribe_core import match_biometrics_1to1, valid_embedding
from scripts.gemini_decisions_client import (
    DEFAULT_DECISION_MODEL,
    encode_local_audio_to_mp3_bytes,
    extract_surrounding_transcript_lines,
    is_sensitive_review_speaker,
    load_gemini_api_key,
    load_profile_reference_audio,
    verify_speaker_with_decisions,
)
from scripts.resolve_archive_speakers import (
    CANDIDATES_FILE,
    CandidateOverlay,
    atomic_json_write,
)

PROFILES_PATH = Path("voice_profiles.json")
SUMMARY_PATH = Path("public/transcripts/transcripts_summary_index.json")
EPISODES_DIR = Path("public/transcripts/episodes")
BORDERLINE_ACOUSTIC_LOW = 0.54
BORDERLINE_ACOUSTIC_HIGH = 0.68


def find_ffmpeg() -> str:
    cand = shutil.which("ffmpeg")
    if cand:
        return cand
    for p in [
        r"C:\Program Files\ShareX\ffmpeg.exe",
        r"C:\Users\Logan\Downloads\ytdlp-gui-windows-64\ffmpeg.exe",
        r"C:\Users\Logan\Documents\twitterspacedownloader\ffmpeg.exe",
    ]:
        if os.path.exists(p):
            return p
    return "ffmpeg"


FFMPEG_EXE = find_ffmpeg()


def load_profile_embedding(speaker_name: str) -> Optional[List[float]]:
    if not PROFILES_PATH.exists():
        return None
    try:
        with open(PROFILES_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        profile = data.get("profiles", {}).get(speaker_name)
        has_audio_ref = bool(
            isinstance(profile, dict)
            and (
                profile.get("sample_audio_url_cdn")
                or profile.get("sample_audio_path")
                or profile.get("samples")
            )
        )
        if (has_audio_ref and profile.get("identity_verified") is True
                and profile.get("embedding_model") == "speechbrain/spkrec-ecapa-voxceleb"
                and isinstance(profile.get("embedding"), list) and len(profile["embedding"]) == 192
                and valid_embedding(profile["embedding"]) is not None):
            return profile["embedding"]
    except Exception as e:
        print(f"[!] Error reading voice profile for {speaker_name}: {e}")
    return None


def slice_candidate_clip(
    audio_url: str,
    start_sec: float,
    dur_sec: float,
    out_wav: str,
    episode_duration_sec: Optional[float] = None,
) -> bool:
    """Streams a frame-accurate small audio clip via FFmpeg without VBR byte-range drift."""
    try:
        cmd = [
            FFMPEG_EXE, "-nostdin", "-y", "-loglevel", "error",
            "-ss", str(max(0.0, float(start_sec))),
            "-i", audio_url,
            "-t", str(max(1.0, float(dur_sec))),
            "-vn",
            "-ar", "16000",
            "-ac", "1",
            "-c:a", "pcm_s16le",
            out_wav
        ]
        r = subprocess.run(cmd, capture_output=True, timeout=60)
        return r.returncode == 0 and os.path.exists(out_wav) and os.path.getsize(out_wav) > 4000
    except Exception:
        return False


def compute_audio_embedding(clip_paths: List[str], classifier) -> Optional[List[float]]:
    """Computes a 192-dim average embedding using an initialized SpeechBrain classifier."""
    try:
        import torch
        import soundfile as sf
        import numpy as np

        embs = []
        for cp in clip_paths:
            sig, sr = sf.read(cp)
            if len(sig.shape) > 1:
                sig = np.mean(sig, axis=1)
            sig_t = torch.tensor(sig, dtype=torch.float32).unsqueeze(0)
            with torch.no_grad():
                emb = classifier.encode_batch(sig_t).squeeze().cpu().numpy()
            norm = np.linalg.norm(emb)
            if norm > 1e-6:
                embs.append(emb / norm)

        if not embs:
            return None
        mean_emb = np.mean(embs, axis=0)
        final_norm = np.linalg.norm(mean_emb)
        if final_norm > 1e-6:
            return (mean_emb / final_norm).tolist()
    except Exception as e:
        print(f"[!] Embedding computation notice: {e}")
    return None


def cosine_similarity(v1: List[float], v2: List[float]) -> float:
    dot = sum(a * b for a, b in zip(v1, v2))
    norm1 = sum(a * a for a in v1) ** 0.5
    norm2 = sum(b * b for b in v2) ** 0.5
    if norm1 < 1e-6 or norm2 < 1e-6:
        return 0.0
    return dot / (norm1 * norm2)


def scan_conversational_heuristics(segments, target_speaker):
    """Dialogue cannot authorize automatic identity assignment."""
    return None


def queue_speaker_review_candidate(
    *,
    episode_id: str,
    raw_speaker: str,
    proposed_name: str,
    verdict: Dict[str, Any],
    source: str = "rescan_archive_speakers",
    acoustic_similarity: Optional[float] = None,
    sample_segment_idx: Optional[int] = None,
    candidates_path: Path = CANDIDATES_FILE,
    dry_run: bool = False,
) -> Dict[str, Any]:
    """
    Queues a borderline (0.50-0.79) or crosstalk speaker match for human review in
    speaker_candidates.json with status='pending' (never auto-hydrates, never overwrites human_verified).
    """
    priority = "high" if is_sensitive_review_speaker(proposed_name) else verdict.get("priority", "normal")
    cand: Dict[str, Any] = {
        "id": f"dec_rev_{episode_id}_{raw_speaker.replace(' ', '_')}_{proposed_name.replace(' ', '_')}",
        "episode_id": episode_id,
        "scope": "cluster",
        "raw_speaker": raw_speaker,
        "resolved_name": proposed_name,
        "status": "pending",
        "confidence": round(float(verdict.get("same_speaker", 0.0)), 3),
        "acoustic_conflict": bool(verdict.get("crosstalk_detected", False)),
        "acoustic_verified": False,
        "attribution_method": "decisions_human_review_queue",
        "priority": priority,
        "sensitive_subject": is_sensitive_review_speaker(proposed_name),
        "source": source,
        "sample_segment_idx": sample_segment_idx,
        "acoustic_similarity": round(float(acoustic_similarity), 4) if acoustic_similarity is not None else None,
        "decision_verification": verdict,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
    }
    if not dry_run:
        if candidates_path.exists():
            try:
                data = json.loads(candidates_path.read_text(encoding="utf-8"))
            except Exception:
                data = {"candidates": []}
        else:
            data = {"candidates": []}
        overlay = CandidateOverlay(data)
        overlay.add_or_update(cand)
        overlay.raw_data["updated_at"] = cand["updated_at"]
        overlay.raw_data["total_candidates"] = len(overlay.raw_data.get("candidates", []))
        atomic_json_write(candidates_path, overlay.raw_data, create_backup=True)
    return cand


def verify_borderline_acoustic_match(
    *,
    episode_id: str,
    episode_title: str,
    segments: List[Dict[str, Any]],
    raw_speaker: str,
    candidate_name: str,
    profile: Dict[str, Any],
    clip_paths: List[str],
    sample_seg_idx: int,
    similarity: float,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Double-checks a borderline ECAPA acoustic match (0.54-0.68) with Gemini Decisions API
    using the reference voice clip from voice_profiles.json + sliced candidate audio + 3-5 surrounding lines.
    """
    ref_audio = load_profile_reference_audio(profile)
    cand_audio = None
    for cp in clip_paths:
        cand_audio = encode_local_audio_to_mp3_bytes(Path(cp), max_duration=18.0)
        if cand_audio:
            break
    surrounding = extract_surrounding_transcript_lines(segments, sample_seg_idx, radius=2)
    return verify_speaker_with_decisions(
        candidate_name=candidate_name,
        raw_speaker=raw_speaker,
        reference_audio_bytes=ref_audio,
        candidate_audio_bytes=cand_audio,
        surrounding_lines=surrounding,
        episode_id=episode_id,
        episode_title=episode_title,
        acoustic_similarity=similarity,
        api_key=api_key,
    )


def update_episode_speaker(
    ep_file: Path,
    summary_map: Dict[str, Any],
    old_spk: str,
    new_name: str,
    *,
    decision_verdict: Optional[Dict[str, Any]] = None,
    dry_run: bool = False,
) -> int:
    """Updates speaker label across an episode JSON and summary index, never touching human_verified segments."""
    try:
        from scripts.speaker_protection import (
            append_speaker_audit_entries,
            is_segment_human_locked,
            load_protected_overrides,
        )
    except ImportError:
        from speaker_protection import (
            append_speaker_audit_entries,
            is_segment_human_locked,
            load_protected_overrides,
        )

    try:
        with open(ep_file, "r", encoding="utf-8") as f:
            data = json.load(f)
        tag = ep_file.stem
        overrides = load_protected_overrides().get(tag) or {"clusters": {}, "segments": {}, "timestamps": []}
        protected_clusters = overrides.get("clusters") or {}
        protected_segments = overrides.get("segments") or {}
        segs = data.get("segments", [])
        updated_turns = 0
        blocked_turns = 0
        blocked_human_names: set[str] = set()
        for idx, s in enumerate(segs):
            raw_cur = s.get("raw_speaker") or s.get("speaker")
            human_locked = (
                is_segment_human_locked(s)
                or idx in protected_segments
                or (raw_cur in protected_clusters)
                or (s.get("speaker") in protected_clusters)
            )
            if s.get("speaker") == old_spk or s.get("raw_speaker") == old_spk:
                if human_locked:
                    kept = protected_segments.get(idx) or protected_clusters.get(raw_cur) or s.get("speaker") or old_spk
                    if kept != new_name:
                        blocked_turns += 1
                        blocked_human_names.add(str(kept))
                    continue
                s.setdefault("raw_speaker", s.get("speaker"))
                s["speaker"] = new_name
                attr: Dict[str, Any] = {"method": "acoustic", "model": "speechbrain/spkrec-ecapa-voxceleb"}
                if decision_verdict is not None:
                    attr["decisions_verified"] = True
                    attr["decisions_model"] = decision_verdict.get("model", DEFAULT_DECISION_MODEL)
                    attr["decisions_same_speaker"] = decision_verdict.get("same_speaker")
                    attr["decisions_audio_clean"] = decision_verdict.get("audio_is_clean")
                s["attribution"] = attr
                for word in s.get("words", []):
                    if word.get("speaker") == old_spk:
                        word.setdefault("raw_speaker", old_spk)
                        word["speaker"] = new_name
                updated_turns += 1

        if not dry_run:
            audit_rows = []
            if blocked_turns > 0:
                audit_rows.append({
                    "actor": "rescan_archive_speakers",
                    "episode_id": tag,
                    "action": "blocked_overwrite_preserved_human",
                    "human_speaker": ", ".join(sorted(blocked_human_names)),
                    "attempted_speaker": new_name,
                    "turns": blocked_turns,
                    "reason": "Human-verified speaker correction is protected from automated rescan.",
                })
            if updated_turns > 0:
                audit_rows.append({
                    "actor": "rescan_archive_speakers",
                    "episode_id": tag,
                    "action": "automated_change",
                    "old_speaker": old_spk,
                    "new_speaker": new_name,
                    "turns": updated_turns,
                })
            if audit_rows:
                append_speaker_audit_entries(audit_rows)

        if updated_turns > 0:
            distinct = sorted(list({s.get("speaker", "") for s in segs if s.get("speaker")}))
            data["speakers"] = distinct
            if not dry_run:
                with open(ep_file, "w", encoding="utf-8") as f:
                    json.dump(data, f, ensure_ascii=False, indent=2)

                if tag in summary_map:
                    summary_map[tag]["speakers"] = distinct
            return updated_turns
    except Exception as e:
        print(f"[!] Failed to update {ep_file.name}: {e}")
    return 0


def main():
    parser = argparse.ArgumentParser(description="Retroactively scan and label speakers across historical spaces")
    parser.add_argument("--speaker", type=str, default="Rose", help="Target speaker name (must be in voice_profiles.json)")
    parser.add_argument("--all-speakers", action="store_true", help="Scan and label all enrolled speakers in voice_profiles.json")
    parser.add_argument("--batch-size", type=int, default=0, help="Max episodes to process (0 = all)")
    parser.add_argument("--min-sim", type=float, default=0.54, help="Min cosine similarity for acoustic match (default: 0.54)")
    parser.add_argument("--borderline-max", type=float, default=BORDERLINE_ACOUSTIC_HIGH, help="Upper cosine similarity bound for Gemini Decisions borderline double-check (default: 0.68)")
    parser.add_argument("--no-decisions", action="store_true", help="Disable Gemini Decisions borderline double-check")
    parser.add_argument("--dry-run", action="store_true", help="Evaluate matches without writing episode JSONs or review queue")
    parser.add_argument("--heuristic-only", action="store_true", help="Run only dialogue heuristic scanner (no audio needed)")
    args = parser.parse_args()
    if args.heuristic_only:
        parser.error("Dialogue-only identity assignment is disabled; use human-reviewed candidates")
    gemini_key = "" if args.no_decisions else load_gemini_api_key()
    profiles = json.loads(PROFILES_PATH.read_text(encoding="utf-8")).get("profiles", {}) if PROFILES_PATH.exists() else {}
    verified_profiles = {name: profile for name, profile in profiles.items() if load_profile_embedding(name) is not None}
    if not verified_profiles:
        parser.error("No identity-verified acoustic profiles available; no transcript changes made")

    if args.all_speakers:
        try:
            with open(PROFILES_PATH, "r", encoding="utf-8") as f:
                p_data = json.load(f)
            target_speakers = list(p_data.get("profiles", {}).keys())
        except Exception as e:
            print(f"[!] Error reading profiles: {e}")
            target_speakers = [args.speaker.strip()]
        print(f"============================================================")
        print(f"  SPACEPIPE MULTI-SPEAKER SCANNER ({len(target_speakers)} ENROLLED PROFILES)")
        print(f"============================================================")
    else:
        target_speakers = [args.speaker.strip()]
        print(f"============================================================")
        print(f"  SPACEPIPE RETROACTIVE SPEAKER SCANNER: '{target_speakers[0]}'")
        print(f"============================================================")

    # Check for SpeechBrain
    classifier = None
    if not args.heuristic_only:
        try:
            import torch
            from speechbrain.inference.speaker import EncoderClassifier
            device = "cuda:0" if torch.cuda.is_available() else "cpu"
            print(f"[*] Initializing SpeechBrain ECAPA classifier on {device}...")
            cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "speechbrain", "spkrec-ecapa-voxceleb")
            classifier = EncoderClassifier.from_hparams(
                source="speechbrain/spkrec-ecapa-voxceleb",
                savedir=cache_dir,
                run_opts={"device": device}
            )
            print("[✓] SpeechBrain Neural Model initialized.")
        except Exception as e:
            raise RuntimeError("SpeechBrain is unavailable; no identity assignments performed") from e

    if not SUMMARY_PATH.exists():
        print(f"[!] Summary index not found: {SUMMARY_PATH}")
        sys.exit(1)

    with open(SUMMARY_PATH, "r", encoding="utf-8") as f:
        summary_list = json.load(f)

    summary_map = {item.get("release_tag"): item for item in summary_list if item.get("release_tag")}

    episodes = [ep for ep in summary_list if ep.get("release_tag")]
    if args.batch_size > 0:
        episodes = episodes[:args.batch_size]

    print(f"[*] Loaded {len(episodes)} historical episodes from summary index...")

    total_scanned_overall = 0
    total_matched_overall = 0
    total_turns_updated_overall = 0
    tmp_dir = Path("tmp_speaker_rescan")
    tmp_dir.mkdir(parents=True, exist_ok=True)

    for speaker in target_speakers:
        if profiles.get(speaker, {}).get("suggestions_paused") is True:
            continue
        target_emb = load_profile_embedding(speaker)
        print(f"\n--- Checking Speaker: '{speaker}' ---")
        if target_emb:
            print(f"[✓] Voiceprint loaded (192-dim vector).")
        else:
            print("[*] No verified voiceprint; skipping this identity.")
            continue

        spk_matched = 0
        spk_turns = 0

        for ep in episodes:
            tag = ep.get("release_tag")
            title = ep.get("title", tag)
            existing_speakers = ep.get("speakers", [])

            # Check if already labeled
            if any(s.lower() == speaker.lower() for s in existing_speakers):
                continue

            ep_file = EPISODES_DIR / f"{tag}.json"
            if not ep_file.exists():
                continue

            total_scanned_overall += 1
            try:
                with open(ep_file, "r", encoding="utf-8") as f:
                    ep_data = json.load(f)
            except Exception:
                continue

            segs = ep_data.get("segments", [])
            if not segs:
                continue

            generic_speakers = sorted(list({s.get("speaker", "") for s in segs if s.get("speaker", "").lower().startswith("speaker")}))
            if not generic_speakers:
                continue
            if any(s.get("diarization_status") == "not_performed" for s in segs):
                continue
            if len(segs) > 15 and len({s.get("speaker") for s in segs}) == 1:
                continue

            matched_spk = None
            match_reason = ""
            matched_verdict: Optional[Dict[str, Any]] = None

            # Tier 0: Acoustic Voiceprint Match (if audio available and model loaded)
            audio_url = ep.get("audio_url") or ep_data.get("audio_url")
            ep_dur_sec = ep.get("duration_sec") or ep_data.get("duration_sec")
            if classifier and target_emb and audio_url and audio_url.startswith("http") and not args.heuristic_only:
                # Group candidate turns per generic speaker
                for g_spk in generic_speakers:
                    spk_candidate_turns = [
                        (seg_i, s) for seg_i, s in enumerate(segs)
                        if s.get("speaker") == g_spk
                        and not s.get("speaker_verified")
                        and s.get("attribution", {}).get("method") != "human_verified"
                        and 4.0 <= (s.get("end", 0) - s.get("start", 0)) <= 18.0
                    ]
                    if len(spk_candidate_turns) < 3:
                        continue

                    # Slices 3-5 clips
                    clip_files = []
                    first_seg_idx = spk_candidate_turns[0][0]
                    for idx, (seg_i, t) in enumerate(spk_candidate_turns[:5]):
                        st = float(t.get("start", 0))
                        dur = float(t.get("end", st + 5.0)) - st
                        out_clip = str(tmp_dir / f"{tag}_{g_spk.replace(' ', '_')}_{idx}.wav")
                        if slice_candidate_clip(audio_url, st, dur, out_clip, episode_duration_sec=ep_dur_sec):
                            if not clip_files:
                                first_seg_idx = seg_i
                            clip_files.append(out_clip)

                    if len(clip_files) >= 2:
                        computed_emb = compute_audio_embedding(clip_files, classifier)
                        if computed_emb:
                            matches = match_biometrics_1to1({g_spk: computed_emb}, verified_profiles,
                                                             min_similarity=max(0.54, args.min_sim), min_margin=0.06)
                            sim = cosine_similarity(computed_emb, target_emb)
                            if matches.get(g_spk) == speaker:
                                # Phase B: Double-check borderline acoustic matches (~0.54-0.68) with $0 Gemini Decisions
                                if not args.no_decisions and BORDERLINE_ACOUSTIC_LOW <= sim <= args.borderline_max:
                                    verdict = verify_borderline_acoustic_match(
                                        episode_id=tag,
                                        episode_title=title,
                                        segments=segs,
                                        raw_speaker=g_spk,
                                        candidate_name=speaker,
                                        profile=verified_profiles[speaker],
                                        clip_paths=clip_files,
                                        sample_seg_idx=first_seg_idx,
                                        similarity=sim,
                                        api_key=gemini_key,
                                    )
                                    if verdict["action"] == "auto_apply":
                                        matched_spk = g_spk
                                        matched_verdict = verdict
                                        match_reason = (
                                            f"Borderline ECAPA ({sim:.3f}) + Gemini Decisions AUTO-APPLY "
                                            f"(voice={verdict['same_speaker']:.2f}, clean={verdict['audio_is_clean']:.2f})"
                                        )
                                        break
                                    elif verdict["action"] == "human_review":
                                        queue_speaker_review_candidate(
                                            episode_id=tag,
                                            raw_speaker=g_spk,
                                            proposed_name=speaker,
                                            verdict=verdict,
                                            source="rescan_archive_speakers",
                                            acoustic_similarity=sim,
                                            sample_segment_idx=first_seg_idx,
                                            dry_run=args.dry_run,
                                        )
                                        print(
                                            f"[?] {tag} : Queued borderline '{g_spk}' -> '{speaker}' for HUMAN REVIEW "
                                            f"(priority={verdict['priority']}, sim={sim:.3f}, voice={verdict['same_speaker']:.2f}, "
                                            f"clean={verdict['audio_is_clean']:.2f}, reason={verdict['reason']})"
                                        )
                                    else:
                                        print(
                                            f"[x] {tag} : Rejected borderline '{g_spk}' -> '{speaker}' "
                                            f"(sim={sim:.3f}, voice={verdict['same_speaker']:.2f}, reason={verdict['reason']})"
                                        )
                                else:
                                    matched_spk = g_spk
                                    match_reason = f"Acoustic ECAPA Match (Cosine Sim: {sim:.3f})"
                                    break

                    for cf in clip_files:
                        try:
                            os.remove(cf)
                        except Exception:
                            pass

            if matched_spk:
                turns = update_episode_speaker(
                    ep_file,
                    summary_map,
                    matched_spk,
                    speaker,
                    decision_verdict=matched_verdict,
                    dry_run=args.dry_run,
                )
                if turns > 0:
                    spk_matched += 1
                    spk_turns += turns
                    total_matched_overall += 1
                    total_turns_updated_overall += turns
                    prefix = "[DRY-RUN ✓]" if args.dry_run else "[✓]"
                    print(f"{prefix} {tag} : Labeled '{matched_spk}' -> '{speaker}' ({turns} turns) via {match_reason}")
                    print(f"    Episode: '{title}'")
                    # Update local ep object so subsequent passes see the new speaker
                    if not args.dry_run and speaker not in ep.get("speakers", []):
                        ep.setdefault("speakers", []).append(speaker)

        if spk_matched > 0:
            print(f"[+] Labeled '{speaker}' in {spk_matched} episodes ({spk_turns} turns).")

    shutil.rmtree(tmp_dir, ignore_errors=True)

    # Sync summary index if any changes made
    if total_matched_overall > 0 and not args.dry_run:
        updated_summary = list(summary_map.values())
        with open(SUMMARY_PATH, "w", encoding="utf-8") as f:
            json.dump(updated_summary, f, ensure_ascii=False, indent=2)
        print(f"\n[🎉] Complete! Labeled enrolled speakers across {total_matched_overall} episodes ({total_turns_updated_overall} total turns).")
        print(f"     Updated {SUMMARY_PATH}.")
    else:
        print(f"\n[*] Scan complete. No new speaker matches found.")


if __name__ == "__main__":
    main()
