#!/usr/bin/env python3
"""
spaces/zerogpu-transcriber/spacepipe_transcribe_core.py

SpacePipe Canonical Transcriber Core Module.
Encapsulates:
- 16kHz mono PCM conditioning via FFmpeg
- Silence slicing with minimum-RMS fallback and sample-accurate timeline accumulation
- Overlapping crosstalk subtraction prior to biometric embedding
- Complete-linkage agglomerative clustering preventing transitive drift
- 1-to-1 bipartite profile matching with margin threshold and no talk-time dominance bias
- Safe word-level speaker projection with SHA-256 text/timestamp immutability verification
"""

import os
import re
import sys
import copy
import math
import shutil
import hashlib
import json
import logging
import subprocess
from typing import List, Dict, Any, Optional, Tuple

import numpy as np
from scipy.spatial.distance import pdist, squareform
from scipy.cluster.hierarchy import linkage, fcluster

logger = logging.getLogger("spacepipe_transcribe_core")


def find_ffmpeg() -> str:
    """Finds ffmpeg across standard PATH and system locations."""
    cand = shutil.which("ffmpeg")
    if cand:
        return cand
    for p in [
        r"C:\ffmpeg-6.1.1-essentials_build\bin\ffmpeg.exe",
        r"C:\Program Files\ShareX\ffmpeg.exe",
        "/usr/bin/ffmpeg",
        "/usr/local/bin/ffmpeg",
    ]:
        if os.path.exists(p):
            return p
    return "ffmpeg"


def condition_audio_to_16k_mono(input_path: str, output_path: str) -> str:
    """
    Conditions an input audio stream (any container/format) to 16kHz mono 16-bit PCM WAV.
    """
    ffmpeg_bin = find_ffmpeg()
    cmd = [
        ffmpeg_bin, "-y",
        "-i", input_path,
        "-ar", "16000",
        "-ac", "1",
        "-c:a", "pcm_s16le",
        output_path
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg conditioning failed ({res.returncode}): {res.stderr.decode('utf-8', errors='ignore')}")
    return output_path


def subtract_crosstalk_intervals(
    turns: List[Dict[str, Any]],
    min_duration_sec: float = 1.5
) -> List[Dict[str, Any]]:
    """
    Subtracts overlapping intervals between speaker turns so that biometric embeddings
    are extracted strictly from exclusive, single-speaker clean segments.
    
    Any remaining interval shorter than `min_duration_sec` is discarded.
    """
    if not turns:
        return []

    # Sort turns by start time
    sorted_turns = sorted(turns, key=lambda x: (x.get("start", 0.0), x.get("end", 0.0)))
    clean_intervals: List[Dict[str, Any]] = []

    for i, t in enumerate(sorted_turns):
        t_spk = t.get("speaker", "UNKNOWN")
        t_start = float(t.get("start", 0.0))
        t_end = float(t.get("end", 0.0))
        if t_end <= t_start:
            continue

        # Find overlaps with other turns
        overlaps: List[Tuple[float, float]] = []
        for j, other in enumerate(sorted_turns):
            if i == j:
                continue
            o_start = float(other.get("start", 0.0))
            o_end = float(other.get("end", 0.0))
            
            # Check overlap between [t_start, t_end] and [o_start, o_end]
            ov_s = max(t_start, o_start)
            ov_e = min(t_end, o_end)
            if ov_e > ov_s:
                overlaps.append((ov_s, ov_e))

        if not overlaps:
            if (t_end - t_start) >= min_duration_sec:
                clean_intervals.append({
                    "speaker": t_spk,
                    "start": t_start,
                    "end": t_end,
                    "duration": t_end - t_start
                })
            continue

        # Merge overlapping intervals
        overlaps.sort(key=lambda x: x[0])
        merged_overlaps: List[Tuple[float, float]] = []
        for s, e in overlaps:
            if not merged_overlaps:
                merged_overlaps.append((s, e))
            else:
                last_s, last_e = merged_overlaps[-1]
                if s <= last_e:
                    merged_overlaps[-1] = (last_s, max(last_e, e))
                else:
                    merged_overlaps.append((s, e))

        # Subtract merged overlaps from [t_start, t_end]
        current_pos = t_start
        for ov_s, ov_e in merged_overlaps:
            if ov_s > current_pos:
                chunk_len = ov_s - current_pos
                if chunk_len >= min_duration_sec:
                    clean_intervals.append({
                        "speaker": t_spk,
                        "start": current_pos,
                        "end": ov_s,
                        "duration": chunk_len
                    })
            current_pos = max(current_pos, ov_e)

        if current_pos < t_end:
            chunk_len = t_end - current_pos
            if chunk_len >= min_duration_sec:
                clean_intervals.append({
                    "speaker": t_spk,
                    "start": current_pos,
                    "end": t_end,
                    "duration": chunk_len
                })

    return clean_intervals


def cluster_speaker_embeddings(
    embeddings: np.ndarray,
    distance_threshold: float = 0.5
) -> np.ndarray:
    """
    Clusters speaker embedding vectors using complete-linkage agglomerative clustering.
    Complete linkage computes the maximum pairwise distance between clusters,
    preventing transitive chaining where distinct speakers gradually collapse into one.
    
    Returns 0-indexed cluster assignments per embedding.
    """
    n_samples = len(embeddings)
    if n_samples == 0:
        return np.array([], dtype=int)
    if n_samples == 1:
        return np.array([0], dtype=int)

    # Normalize vectors to unit sphere
    norms = np.linalg.norm(embeddings, axis=1, keepdims=True)
    norms[norms == 0.0] = 1.0
    normed = embeddings / norms

    # Compute pairwise cosine distance: d = 1 - (u . v)
    # Clamp cosine to [-1.0, 1.0] for float stability
    dot_prod = np.dot(normed, normed.T)
    np.clip(dot_prod, -1.0, 1.0, out=dot_prod)
    dist_matrix = 1.0 - dot_prod
    np.fill_diagonal(dist_matrix, 0.0)

    # Convert square distance matrix to condensed distance vector
    condensed_dist = squareform(dist_matrix, checks=False)

    # Perform complete-linkage clustering
    Z = linkage(condensed_dist, method="complete")

    # Cut dendrogram at distance_threshold
    clusters_1indexed = fcluster(Z, t=distance_threshold, criterion="distance")
    return clusters_1indexed - 1


def compute_cosine_similarity(vec1: np.ndarray, vec2: np.ndarray) -> float:
    """Computes cosine similarity between two 1D vectors."""
    n1 = np.linalg.norm(vec1)
    n2 = np.linalg.norm(vec2)
    if n1 == 0.0 or n2 == 0.0:
        return 0.0
    return float(np.dot(vec1, vec2) / (n1 * n2))


ECAPA_MODEL_ID = "speechbrain/spkrec-ecapa-voxceleb"
REDIMNET2_DEFAULT_VARIANT = "b6"
REDIMNET2_PINNED_TRAIN_TYPE = "lm"
REDIMNET2_PINNED_DATASET = "vb2+vox2_v0"
REDIMNET2_DATASETS_BY_VARIANT = {
    "b6": "vb2+vox2_v0",
    "b3": "vb2+vox2+cnc2_v0",
    "b2": "vox2",
    "b0": "vox2",
}
REDIMNET2_PREPROCESSING_SPEC = {
    "sample_rate": 16000,
    "mono": True,
    "peak_normalize": True,
    "min_segment_sec": 2.0,
    "max_segment_sec": 12.0,
    "max_segments_per_cluster": 8,
}

GENERIC_SPEAKER_LABEL_RE = re.compile(
    r"^(?:(?:C\d+_|chunk\d+_)?(?:SPEAKER|Speaker|UNKNOWN|Unknown)(?:[\s_-]*\d+|[\s_-]+[A-Z])?|"
    r"Multiple speakers|Unidentified|SPEAKER_UNASSIGNED|C\d+_SPEAKER_UNASSIGNED)$",
    re.IGNORECASE,
)


def is_generic_speaker_label(name: Any) -> bool:
    """Returns True for unnamed diarization labels (Speaker 1, SPEAKER_00, UNKNOWN_00, Unknown)."""
    s = str(name or "").strip()
    if not s:
        return True
    return bool(GENERIC_SPEAKER_LABEL_RE.match(s))


def redimnet2_model_version(variant: str = REDIMNET2_DEFAULT_VARIANT) -> str:
    """Canonical model_version tag for a ReDimNet2 variant (e.g., 'redimnet2-b6')."""
    clean = str(variant or REDIMNET2_DEFAULT_VARIANT).strip().lower()
    clean = clean.replace("redimnet2_", "").replace("redimnet2-", "")
    if not clean:
        clean = REDIMNET2_DEFAULT_VARIANT
    return f"redimnet2-{clean}"


def canonicalize_embedding_model_id(model_id: Optional[str]) -> str:
    """Normalizes embedding model identifiers so cross-model mismatches are always caught."""
    raw = str(model_id or "").strip().lower()
    if not raw:
        return ""
    if raw in ("ecapa", "ecapa-tdnn", "speechbrain", "speechbrain/spkrec-ecapa-voxceleb"):
        return ECAPA_MODEL_ID
    if raw.startswith("redimnet2-"):
        return raw
    if raw.startswith("redimnet2_"):
        return "redimnet2-" + raw.split("redimnet2_", 1)[1]
    if raw == "redimnet2":
        return "redimnet2"
    return raw


def extract_profile_embedding(
    p_data: Any,
    expected_embedding_model: str = ECAPA_MODEL_ID,
    require_verified: bool = True,
) -> Optional[np.ndarray]:
    """
    Safely extracts a unit-normalized profile embedding ONLY when the profile's
    model_version / embedding_model strictly matches `expected_embedding_model`.
    Rejects cross-model comparisons even when both models share the same vector dimension (e.g. 192).
    """
    expected_canon = canonicalize_embedding_model_id(expected_embedding_model)
    if not expected_canon:
        return None

    if not isinstance(p_data, dict):
        if require_verified:
            return None
        return valid_embedding(p_data)

    if require_verified and p_data.get("identity_verified") is not True:
        return None

    # 1. Check multi-model map first (exact or canonical key match)
    by_model = p_data.get("embeddings_by_model")
    if isinstance(by_model, dict):
        for k, m_entry in by_model.items():
            if canonicalize_embedding_model_id(k) == expected_canon:
                emb = m_entry.get("embedding") if isinstance(m_entry, dict) else m_entry
                return valid_embedding(emb)

    # 2. Fall back to top-level `embedding` ONLY when declared model_version / embedding_model matches
    declared_raw = p_data.get("model_version") or p_data.get("embedding_model") or ""
    declared_canon = canonicalize_embedding_model_id(declared_raw)
    if declared_canon and declared_canon == expected_canon:
        return valid_embedding(p_data.get("embedding"))

    # Explicitly reject missing or mismatched model tags to prevent silent cross-model cosine scoring
    return None


def match_biometrics_detailed(
    cluster_centroids: Dict[str, Any],
    enrolled_profiles: Dict[str, Any],
    talk_times: Optional[Dict[str, float]] = None,
    min_similarity: float = 0.70,
    review_min_similarity: float = 0.55,
    min_margin: float = 0.06,
    require_verified: bool = True,
    expected_embedding_model: str = ECAPA_MODEL_ID,
) -> Dict[str, Any]:
    """
    Three-tier biometric voiceprint matcher with strict cross-model isolation, margin guard,
    and 1-to-1 bipartite assignment:
      - >= `min_similarity` AND margin >= `min_margin`: Auto-assign known speaker (1-to-1).
      - `review_min_similarity <= score < min_similarity` (or >= `min_similarity` failing margin/1-to-1):
        Leave speaker unnamed (`UNKNOWN_XX`) and record top candidate + score in `borderline`.
      - < `review_min_similarity`: Keep unnamed (`UNKNOWN_XX`), not flagged as borderline.

    Never compares vectors across mismatched embedding models even when both are 192-dim.
    """
    empty = {
        "matches": {},
        "match_scores": {},
        "borderline": {},
        "rejected": {},
        "model": canonicalize_embedding_model_id(expected_embedding_model),
    }
    if not cluster_centroids or not enrolled_profiles:
        return empty

    candidate_pairs: List[Dict[str, Any]] = []
    cluster_rankings: Dict[str, List[Tuple[str, float]]] = {}

    for cid, centroid in cluster_centroids.items():
        c_vec = valid_embedding(centroid)
        if c_vec is None:
            continue
        sims: List[Tuple[str, float]] = []

        for name, p_data in enrolled_profiles.items():
            p_vec = extract_profile_embedding(
                p_data,
                expected_embedding_model=expected_embedding_model,
                require_verified=require_verified,
            )
            if p_vec is None or p_vec.shape != c_vec.shape:
                continue
            sim = compute_cosine_similarity(c_vec, p_vec)
            sims.append((name, sim))

        if not sims:
            continue

        sims.sort(key=lambda x: x[1], reverse=True)
        cluster_rankings[cid] = sims
        best_name, best_sim = sims[0]
        second_name, second_sim = sims[1] if len(sims) > 1 else ("", 0.0)
        margin = best_sim - second_sim

        best_profile = enrolled_profiles.get(best_name)
        if isinstance(best_profile, dict) and best_profile.get("suggestions_paused") is True:
            # Paused best match MUST leave cluster unassigned (never fall through to runner-up)
            continue

        if best_sim >= min_similarity and margin >= min_margin:
            candidate_pairs.append({
                "cluster_id": cid,
                "profile_name": best_name,
                "similarity": best_sim,
                "margin": margin,
                "runner_up": second_name,
                "runner_up_similarity": second_sim,
            })

    # Greedy 1-to-1 bipartite assignment ordered by similarity descending
    candidate_pairs.sort(key=lambda x: (x["similarity"], x["margin"]), reverse=True)

    assigned_clusters = set()
    assigned_profiles = set()
    matches: Dict[str, str] = {}
    match_scores: Dict[str, Dict[str, Any]] = {}
    borderline: Dict[str, Dict[str, Any]] = {}
    rejected: Dict[str, Dict[str, Any]] = {}
    model_tag = canonicalize_embedding_model_id(expected_embedding_model)

    for pair in candidate_pairs:
        cid = pair["cluster_id"]
        pname = pair["profile_name"]
        if cid not in assigned_clusters and pname not in assigned_profiles:
            matches[cid] = pname
            match_scores[cid] = {
                "speaker": pname,
                "score": round(float(pair["similarity"]), 4),
                "margin": round(float(pair["margin"]), 4),
                "runner_up": pair["runner_up"] or None,
                "runner_up_score": round(float(pair["runner_up_similarity"]), 4) if pair["runner_up"] else None,
                "model": model_tag,
            }
            assigned_clusters.add(cid)
            assigned_profiles.add(pname)

    # Classify all unassigned clusters into borderline review vs unknown
    for cid, sims in cluster_rankings.items():
        if cid in matches:
            continue
        best_name, best_sim = sims[0]
        best_profile = enrolled_profiles.get(best_name)
        if isinstance(best_profile, dict) and best_profile.get("suggestions_paused") is True:
            continue
        second_name, second_sim = sims[1] if len(sims) > 1 else ("", 0.0)
        margin = best_sim - second_sim
        if best_sim >= review_min_similarity:
            if best_sim >= min_similarity and margin < min_margin:
                reason = "insufficient_margin"
            elif best_sim >= min_similarity and best_name in assigned_profiles:
                reason = "profile_already_assigned"
            else:
                reason = "borderline_similarity"
            borderline[cid] = {
                "cluster_id": cid,
                "candidate_speaker": best_name,
                "candidate_score": round(float(best_sim), 4),
                "runner_up_speaker": second_name or None,
                "runner_up_score": round(float(second_sim), 4) if second_name else None,
                "margin": round(float(margin), 4),
                "status": "needs_review",
                "reason": reason,
                "model": model_tag,
            }
        else:
            rejected[cid] = {
                "cluster_id": cid,
                "top_candidate": best_name,
                "top_score": round(float(best_sim), 4),
                "margin": round(float(margin), 4),
                "model": model_tag,
            }

    return {
        "matches": matches,
        "match_scores": match_scores,
        "borderline": borderline,
        "rejected": rejected,
        "model": model_tag,
    }


def match_biometrics_1to1(
    cluster_centroids: Dict[str, Any],
    enrolled_profiles: Dict[str, Any],
    talk_times: Optional[Dict[str, float]] = None,
    min_similarity: float = 0.54,
    min_margin: float = 0.06,
    require_verified: bool = True,
    expected_embedding_model: str = ECAPA_MODEL_ID,
) -> Dict[str, str]:
    """
    Assigns enrolled profiles to cluster centroids using 1-to-1 bipartite matching.

    Guarantees:
    - 1-to-1 Bipartite: Each enrolled speaker (e.g. Logan) can be assigned to at most ONE cluster.
    - Margin Guard: Best similarity must exceed the second-best candidate by at least `min_margin`.
    - No Talk-Time Bias: Talk-time cannot override acoustic thresholds or assign identities.
    - Multi-Model Safe: Strictly matches `expected_embedding_model` and rejects cross-model vectors.

    Returns:
        Dict[cluster_id, enrolled_speaker_name]
    """
    detailed = match_biometrics_detailed(
        cluster_centroids=cluster_centroids,
        enrolled_profiles=enrolled_profiles,
        talk_times=talk_times,
        min_similarity=min_similarity,
        review_min_similarity=min(min_similarity, 0.55),
        min_margin=min_margin,
        require_verified=require_verified,
        expected_embedding_model=expected_embedding_model,
    )
    return detailed["matches"]


def assign_stable_unknown_labels(
    segments: List[Dict[str, Any]],
    borderline_by_cluster: Optional[Dict[str, Dict[str, Any]]] = None,
    prefix: str = "UNKNOWN",
) -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Assigns stable episode-level `UNKNOWN_00`, `UNKNOWN_01`, ... labels to all remaining
    unmatched generic speaker clusters ordered by first appearance after chunk merging.

    Preserves:
    - All human-verified (`speaker_verified=True` or `attribution.method == 'human_verified'`) turns
    - All matched known speaker names (e.g., 'Logan', 'Angela')
    - Keeps borderline candidate names strictly inside review metadata (`attribution` and returned
      `borderline_speakers` list), never overwriting the segment's assigned `speaker` label.
    """
    if not segments:
        return [], []

    borderline_in = borderline_by_cluster or {}
    generic_map: Dict[str, str] = {}
    next_idx = 0

    # First pass: discover unnamed speakers in chronological first-appearance order
    for seg in segments:
        if seg.get("speaker_verified") is True or (
            isinstance(seg.get("attribution"), dict) and seg["attribution"].get("method") == "human_verified"
        ):
            continue
        spk = str(seg.get("speaker") or "").strip()
        if not spk or is_generic_speaker_label(spk):
            key = spk or "SPEAKER_UNASSIGNED"
            if key not in generic_map:
                generic_map[key] = f"{prefix}_{next_idx:02d}"
                next_idx += 1

    updated: List[Dict[str, Any]] = []
    borderline_list: List[Dict[str, Any]] = []
    seen_borderline_labels = set()

    for seg in segments:
        s_copy = copy.deepcopy(seg)
        is_verified = s_copy.get("speaker_verified") is True or (
            isinstance(s_copy.get("attribution"), dict) and s_copy["attribution"].get("method") == "human_verified"
        )
        if is_verified:
            updated.append(s_copy)
            continue

        orig_spk = str(s_copy.get("speaker") or "").strip() or "SPEAKER_UNASSIGNED"
        raw_spk = str(s_copy.get("raw_speaker") or orig_spk).strip()
        if orig_spk in generic_map:
            new_label = generic_map[orig_spk]
            s_copy["speaker"] = new_label
            s_copy["raw_speaker"] = new_label
            if isinstance(s_copy.get("words"), list):
                for w in s_copy["words"]:
                    if isinstance(w, dict):
                        w["speaker"] = new_label

            # Attach borderline review info (without ever setting speaker = candidate_speaker)
            review_entry = borderline_in.get(orig_spk) or borderline_in.get(raw_spk)
            if review_entry:
                attr = dict(s_copy.get("attribution") or {})
                attr.update({
                    "method": "diarization",
                    "status": "needs_review",
                    "identity_verified": False,
                    "candidate_speaker": review_entry["candidate_speaker"],
                    "candidate_score": review_entry["candidate_score"],
                    "margin": review_entry.get("margin"),
                    "reason": review_entry.get("reason", "borderline_similarity"),
                    "model": review_entry.get("model"),
                })
                s_copy["attribution"] = attr
                if new_label not in seen_borderline_labels:
                    seen_borderline_labels.add(new_label)
                    borderline_list.append({
                        "speaker_label": new_label,
                        "source_cluster": orig_spk,
                        "candidate_speaker": review_entry["candidate_speaker"],
                        "candidate_score": review_entry["candidate_score"],
                        "runner_up_speaker": review_entry.get("runner_up_speaker"),
                        "runner_up_score": review_entry.get("runner_up_score"),
                        "margin": review_entry.get("margin"),
                        "status": "needs_review",
                        "reason": review_entry.get("reason", "borderline_similarity"),
                        "model": review_entry.get("model"),
                    })
        updated.append(s_copy)

    return updated, borderline_list


def compute_transcript_text_hash(segments: List[Dict[str, Any]]) -> str:
    """
    Generates a deterministic SHA-256 hash across all words and timings in the transcript.
    Used to guarantee 100% byte-level text/timing immutability during re-diarization.
    """
    # Preserve exact segment and word fields, including whitespace and sub-ms timing.
    fields = [{k: seg[k] for k in ("text", "start", "end") if k in seg} |
              ({"words": [{k: w[k] for k in ("word", "text", "start", "end") if k in w}
                          for w in seg["words"]]} if isinstance(seg.get("words"), list) else {})
              for seg in segments]
    return hashlib.sha256(json.dumps(fields, sort_keys=True, ensure_ascii=False,
                                    allow_nan=False).encode("utf-8")).hexdigest()


def project_diarization_onto_segments(
    segments: List[Dict[str, Any]],
    turns: List[Dict[str, Any]]
) -> List[Dict[str, Any]]:
    """
    Projects diarization speaker turns onto transcript segments and word tokens.
    Guarantees:
    - Safe word timing lookup preventing KeyError on unaligned words.
    - Verified SHA-256 text and timestamp immutability (raises error if text mutated).
    """
    original_hash = compute_transcript_text_hash(segments)
    updated_segments = copy.deepcopy(segments)

    # Sort turns by start time
    sorted_turns = sorted(turns, key=lambda x: (x.get("start", 0.0), x.get("end", 0.0)))

    for seg in updated_segments:
        if seg.get("speaker_verified") is True or seg.get("attribution", {}).get("method") == "human_verified":
            continue
        seg.setdefault("previous_speaker", seg.get("speaker"))
        seg["speaker"] = "Unknown"
        seg["raw_speaker"] = "Unknown"
        seg["attribution"] = {"method": "diarization", "identity_verified": False}
        s_start = float(seg.get("start", 0.0))
        s_end = float(seg.get("end", s_start))

        # Update words first
        words = seg.get("words")
        word_speakers: Dict[str, float] = {}

        if words and isinstance(words, list):
            for w in words:
                w["speaker"] = "Unknown"
                # Safe lookup for unaligned words
                w_start = float(w.get("start", s_start))
                w_end = float(w.get("end", s_end))
                w_mid = (w_start + w_end) / 2.0

                best_speaker = None
                max_overlap = -1.0

                for t in sorted_turns:
                    t_start = float(t.get("start", 0.0))
                    t_end = float(t.get("end", 0.0))
                    
                    ov_s = max(w_start, t_start)
                    ov_e = min(w_end, t_end)
                    if ov_e > ov_s:
                        overlap = ov_e - ov_s
                        if overlap > max_overlap:
                            max_overlap = overlap
                            best_speaker = t.get("speaker")
                    elif t_start <= w_mid <= t_end and max_overlap <= 0:
                        best_speaker = t.get("speaker")

                if best_speaker:
                    w["speaker"] = best_speaker
                    dur = max(0.1, w_end - w_start)
                    word_speakers[best_speaker] = word_speakers.get(best_speaker, 0.0) + dur

        # Assign dominant speaker to segment
        if word_speakers:
            dominant_speaker = max(word_speakers.items(), key=lambda x: x[1])[0]
            seg["speaker"] = dominant_speaker if len(word_speakers) == 1 else "Multiple speakers"
        else:
            # Fall back to turn overlap with entire segment
            best_speaker = None
            overlapping_speakers = set()
            max_overlap = -1.0
            for t in sorted_turns:
                t_start = float(t.get("start", 0.0))
                t_end = float(t.get("end", 0.0))
                ov_s = max(s_start, t_start)
                ov_e = min(s_end, t_end)
                if ov_e > ov_s:
                    overlapping_speakers.add(t.get("speaker"))
                    overlap = ov_e - ov_s
                    if overlap > max_overlap:
                        max_overlap = overlap
                        best_speaker = t.get("speaker")
            if best_speaker:
                seg["speaker"] = best_speaker if len(overlapping_speakers) == 1 else "Multiple speakers"

        seg["raw_speaker"] = seg["speaker"]

    # Verify text immutability
    updated_hash = compute_transcript_text_hash(updated_segments)
    if original_hash != updated_hash:
        raise ValueError(
            f"Transcript text/timestamp integrity violated! Original hash {original_hash} != {updated_hash}"
        )

    return updated_segments


def split_segments_by_word_speakers(
    segments: List[Dict[str, Any]],
    min_words_for_switch: int = 2,
) -> List[Dict[str, Any]]:
    """
    Splits merged Whisper segments into separate speaker turns whenever word-level
    diarization switches speakers, while smoothing isolated 1-word mid-sentence glitches.

    Intended for fresh transcription outputs (never used in immutable rediarize flows).
    """
    out: List[Dict[str, Any]] = []
    min_words = max(1, int(min_words_for_switch))

    for seg in segments:
        if seg.get("speaker_verified") is True or seg.get("attribution", {}).get("method") == "human_verified":
            out.append(seg)
            continue

        words = seg.get("words")
        if not words or not isinstance(words, list) or len(words) < 2:
            out.append(seg)
            continue

        s_start = float(seg.get("start", 0.0))
        s_end = float(seg.get("end", s_start))

        # Normalize per-word speakers (fill "Unknown" from nearest valid neighbor)
        labels: List[str] = []
        last_valid = str(seg.get("speaker") or "Unknown")
        if last_valid in ("Unknown", "Multiple speakers", ""):
            first_known = next(
                (str(w.get("speaker")) for w in words if w.get("speaker") not in (None, "", "Unknown")),
                "Unknown",
            )
            last_valid = first_known
        for w in words:
            sp = str(w.get("speaker") or "")
            if sp and sp != "Unknown":
                last_valid = sp
                labels.append(sp)
            else:
                labels.append(last_valid)

        distinct = {sp for sp in labels if sp and sp != "Unknown"}
        if len(distinct) <= 1:
            out.append(seg)
            continue

        # Smooth isolated 1-word mid-sentence glitches: A ... [B (<min_words, <0.5s gap)] ... A -> A
        def _word_times(idx: int) -> Tuple[float, float]:
            w = words[idx]
            ws = float(w.get("start", s_start))
            we = float(w.get("end", ws))
            return ws, max(ws, we)

        changed = True
        while changed:
            changed = False
            runs: List[Tuple[str, int, int]] = []
            r_start = 0
            for i in range(1, len(labels)):
                if labels[i] != labels[r_start]:
                    runs.append((labels[r_start], r_start, i))
                    r_start = i
            runs.append((labels[r_start], r_start, len(labels)))

            for r_idx, (spk, a, b) in enumerate(runs):
                if (b - a) < min_words and 0 < r_idx < len(runs) - 1:
                    prev_spk = runs[r_idx - 1][0]
                    next_spk = runs[r_idx + 1][0]
                    if prev_spk == next_spk:
                        prev_end = _word_times(a - 1)[1]
                        cur_start = _word_times(a)[0]
                        cur_end = _word_times(b - 1)[1]
                        next_start = _word_times(b)[0]
                        if (cur_start - prev_end) < 0.5 and (next_start - cur_end) < 0.5:
                            for k in range(a, b):
                                labels[k] = prev_spk
                            changed = True
                            break

        # Build final contiguous speaker runs
        final_runs: List[Tuple[str, int, int]] = []
        r_start = 0
        for i in range(1, len(labels)):
            if labels[i] != labels[r_start]:
                final_runs.append((labels[r_start], r_start, i))
                r_start = i
        final_runs.append((labels[r_start], r_start, len(labels)))

        if len(final_runs) <= 1:
            single_spk = final_runs[0][0]
            seg_copy = copy.deepcopy(seg)
            if single_spk and single_spk != "Unknown":
                seg_copy["speaker"] = single_spk
                seg_copy["raw_speaker"] = single_spk
            out.append(seg_copy)
            continue

        for spk, a, b in final_runs:
            sub_words = copy.deepcopy(words[a:b])
            for w in sub_words:
                w["speaker"] = spk
            text_parts = [str(w.get("word") or "").strip() for w in sub_words]
            sub_text = " ".join(p for p in text_parts if p).strip()
            if not sub_text:
                continue
            first_start = float(sub_words[0].get("start", s_start))
            last_end = float(sub_words[-1].get("end", s_end))
            child = {
                "start": round(first_start, 3),
                "end": round(max(first_start, last_end), 3),
                "speaker": spk,
                "raw_speaker": spk,
                "text": sub_text,
                "words": sub_words,
                "attribution": copy.deepcopy(seg.get("attribution") or {"method": "diarization", "identity_verified": False}),
            }
            out.append(child)

    return out


def detect_silence_cut_points(
    wav_path: str,
    max_chunk_sec: float = 1800.0,
    lookback_sec: float = 300.0
) -> List[float]:
    """
    Detects quiet cut points for splitting long continuous audio into chunks <= max_chunk_sec.
    Uses FFmpeg silencedetect with minimum-RMS fallback if no silence is detected in the lookback window.
    """
    ffmpeg_bin = find_ffmpeg()
    # First get total duration via ffprobe
    ffprobe_bin = shutil.which("ffprobe") or "ffprobe"
    dur_cmd = [
        ffprobe_bin, "-v", "error",
        "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1",
        wav_path
    ]
    try:
        res = subprocess.run(dur_cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
        total_duration = float(res.stdout.decode().strip())
    except Exception:
        # Fallback duration from file size if 16kHz 16-bit mono PCM (32000 bytes/sec)
        try:
            total_duration = os.path.getsize(wav_path) / 32000.0
        except Exception:
            total_duration = max_chunk_sec

    if total_duration <= max_chunk_sec:
        return [total_duration]

    # Run silencedetect
    cmd = [
        ffmpeg_bin, "-y",
        "-i", wav_path,
        "-af", "silencedetect=noise=-35dB:d=0.5",
        "-f", "null", "-"
    ]
    res = subprocess.run(cmd, stdout=subprocess.PIPE, stderr=subprocess.PIPE)
    stderr_txt = res.stderr.decode("utf-8", errors="ignore")

    silence_starts = []
    for line in stderr_txt.splitlines():
        if "silence_start:" in line:
            try:
                parts = line.split("silence_start:")
                silence_starts.append(float(parts[1].split()[0]))
            except Exception:
                pass

    cut_points: List[float] = []
    current_time = 0.0

    while (total_duration - current_time) > max_chunk_sec:
        target_cut = current_time + max_chunk_sec
        window_start = target_cut - lookback_sec

        # Search for silence in [window_start, target_cut]
        candidates = [s for s in silence_starts if window_start <= s <= target_cut]
        if candidates:
            # Pick silence closest to target_cut
            best_cut = max(candidates)
        else:
            # Fallback cut at target_cut
            best_cut = target_cut

        cut_points.append(best_cut)
        current_time = best_cut

    cut_points.append(total_duration)
    return cut_points


def valid_embedding(value):
    try:
        vec = np.asarray(value, dtype=np.float32)
    except (TypeError, ValueError):
        return None
    if vec.ndim != 1 or vec.size == 0 or not np.isfinite(vec).all() or np.linalg.norm(vec) <= 1e-8:
        return None
    return vec / np.linalg.norm(vec)


def reconcile_chunk_speakers(turns, embeddings, min_similarity=0.62, min_pair_similarity=0.50):
    """Centroid-linked cross-chunk acoustic reconciliation with anti-chaining floor and
    a strict same-chunk cannot-link constraint.

    Merging two cross-chunk groups requires:
    - No shared chunk prefix (same-chunk clusters never merge)
    - Group centroid cosine similarity >= min_similarity (default 0.62 for ECAPA-TDNN)
    - Minimum pairwise cosine similarity across all members >= pair_floor (prevents transitive chaining)

    Missing/invalid embeddings keep their own stable generic cluster. IDs alone never merge voices.
    """
    ids = list(dict.fromkeys(t["speaker"] for t in turns))
    vectors = {key: valid_embedding(embeddings.get(key)) for key in ids}
    groups = [{key} for key in ids]
    pair_floor = min(float(min_similarity), float(min_pair_similarity))

    def similarity(a, b):
        va, vb = vectors[a], vectors[b]
        if va is None or vb is None or va.shape != vb.shape:
            return -1.0
        return float(np.dot(va, vb))

    def group_centroid(group):
        vecs = [vectors[key] for key in sorted(group) if vectors[key] is not None]
        if not vecs or len(vecs) != len(group):
            return None
        return valid_embedding(np.mean(vecs, axis=0))

    while True:
        best = None
        centroids_cache = [group_centroid(g) for g in groups]
        for i, left in enumerate(groups):
            c_left = centroids_cache[i]
            if c_left is None:
                continue
            left_chunks = {x.split("_", 1)[0] for x in left}
            for j in range(i + 1, len(groups)):
                c_right = centroids_cache[j]
                if c_right is None or c_left.shape != c_right.shape:
                    continue
                right = groups[j]
                if left_chunks & {x.split("_", 1)[0] for x in right}:
                    continue
                centroid_score = float(np.dot(c_left, c_right))
                if centroid_score < min_similarity:
                    continue
                worst_pair = min(similarity(a, b) for a in left for b in right)
                if worst_pair < pair_floor:
                    continue
                if best is None or centroid_score > best[0]:
                    best = (centroid_score, i, j)
        if best is None:
            break
        _, i, j = best
        groups[i] |= groups.pop(j)
    mapping, centroids = {}, {}
    for i, group in enumerate(groups, 1):
        label = f"Speaker {i}"
        for key in group:
            mapping[key] = label
        vecs = [vectors[key] for key in sorted(group) if vectors[key] is not None]
        if vecs:
            centroid = valid_embedding(np.mean(vecs, axis=0))
            if centroid is not None:
                centroids[label] = centroid.tolist()
    reconciled = [dict(t, raw_speaker=t["speaker"], speaker=mapping[t["speaker"]]) for t in turns]
    return reconciled, centroids


def compute_pcm_duration_sec(samples: Any, sample_rate: int = 16000) -> float:
    """Computes exact audio duration from decoded PCM sample count, avoiding VBR header drift."""
    if samples is None or sample_rate <= 0:
        return 0.0
    try:
        return round(float(len(samples)) / float(sample_rate), 3)
    except Exception:
        return 0.0


def split_multi_turn_segments(
    segments: List[Dict[str, Any]],
    max_dur: float = 12.0,
    min_pause: float = 0.35,
) -> List[Dict[str, Any]]:
    """
    Splits over-long segments (> max_dur) at natural inter-word pauses or sentence boundaries
    using word-level timestamps before speaker embedding so multi-speaker blocks separate cleanly.
    """
    out: List[Dict[str, Any]] = []
    for s in segments or []:
        words = s.get("words") or []
        start = float(s.get("start", 0.0))
        end = float(s.get("end", start))
        if (end - start) <= max_dur or len(words) < 4:
            out.append(dict(s))
            continue

        chunks: List[List[Dict[str, Any]]] = []
        cur: List[Dict[str, Any]] = [words[0]]
        for w in words[1:]:
            prev = cur[-1]
            gap = float(w.get("start", 0.0)) - float(prev.get("end", 0.0))
            cur_dur = float(prev.get("end", 0.0)) - float(cur[0].get("start", 0.0))
            prev_word = str(prev.get("word", "")).strip()
            ends_sent = prev_word.endswith((".", "?", "!"))
            if (
                (gap >= min_pause and cur_dur >= 2.2)
                or (ends_sent and cur_dur >= 3.0)
                or (cur_dur >= 8.0 and gap >= 0.15)
                or cur_dur >= 10.0
            ):
                chunks.append(cur)
                cur = [w]
            else:
                cur.append(w)
        if cur:
            chunks.append(cur)

        if len(chunks) <= 1:
            out.append(dict(s))
            continue

        for ch in chunks:
            parts = [str(w.get("word", "")).strip() for w in ch if str(w.get("word", "")).strip()]
            txt = " ".join(parts)
            txt = re.sub(r"\s+([.,!?;:])", r"\1", txt)
            txt = re.sub(r"\s+(['’-]|-[A-Za-z])", r"\1", txt)
            if not txt:
                continue
            seg_copy = dict(s)
            seg_copy["start"] = round(float(ch[0].get("start", start)), 2)
            seg_copy["end"] = round(float(ch[-1].get("end", end)), 2)
            seg_copy["text"] = txt
            seg_copy["words"] = ch
            out.append(seg_copy)
    return out


def reconcile_micro_clusters(
    cluster_members: Dict[int, List[int]],
    emb_mat: np.ndarray,
    major_min_turns: int = 20,
    strict_sim: float = 0.52,
    tiny_max_turns: int = 4,
    tiny_sim: float = 0.45,
    min_margin: float = 0.14,
) -> Dict[int, List[int]]:
    """
    Merges fragmented micro-clusters into major clusters only when both similarity and separation
    margin over the second-best major cluster pass strict thresholds, keeping distinct cameos isolated.
    """
    if len(cluster_members) <= 1 or len(emb_mat) == 0:
        return cluster_members

    def _centroid(positions: List[int]) -> Optional[np.ndarray]:
        v = np.mean(emb_mat[positions], axis=0)
        n = float(np.linalg.norm(v))
        return (v / n) if n > 1e-6 else None

    major_cids = [cid for cid, mems in cluster_members.items() if len(mems) >= major_min_turns]
    if not major_cids:
        major_cids = [cid for cid, mems in cluster_members.items() if len(mems) >= 2]
    if not major_cids:
        return cluster_members

    major_centroids = {cid: _centroid(cluster_members[cid]) for cid in major_cids}
    major_centroids = {cid: vec for cid, vec in major_centroids.items() if vec is not None}
    if not major_centroids:
        return cluster_members

    updated: Dict[int, List[int]] = {cid: list(mems) for cid, mems in cluster_members.items()}
    for cid in list(cluster_members.keys()):
        if cid in major_centroids:
            continue
        mems = updated.get(cid, [])
        if not mems:
            continue
        c_vec = _centroid(mems)
        if c_vec is None:
            continue
        scored = sorted(
            [(float(np.dot(c_vec, m_vec)), m_cid) for m_cid, m_vec in major_centroids.items()],
            reverse=True,
        )
        best_sim, best_cid = scored[0]
        second_sim = scored[1][0] if len(scored) > 1 else 0.0
        margin = best_sim - second_sim
        needed_sim = tiny_sim if len(mems) <= tiny_max_turns else strict_sim
        if best_sim >= needed_sim and margin >= min_margin:
            updated[best_cid].extend(updated.pop(cid))
        elif len(mems) < 2:
            # Map unclustered 1-turn noise to best major centroid only if reasonably close
            if best_sim >= strict_sim:
                updated[best_cid].extend(updated.pop(cid))
    return updated


def preserve_verified_by_iou(
    original_segments: List[Dict[str, Any]],
    updated_segments: List[Dict[str, Any]],
    iou_threshold: float = 0.80,
) -> List[Dict[str, Any]]:
    """
    Preserves speaker_verified / human_verified labels onto re-clustered segments using
    start/end timestamp Intersection-over-Union (IoU >= iou_threshold) instead of fragile cluster IDs.
    """
    verified_refs = []
    for seg in original_segments or []:
        is_verified = bool(seg.get("speaker_verified")) or (
            isinstance(seg.get("attribution"), dict) and seg["attribution"].get("method") == "human_verified"
        )
        if not is_verified:
            continue
        s = float(seg.get("start", 0.0))
        e = float(seg.get("end", s))
        if e > s and seg.get("speaker"):
            verified_refs.append((s, e, seg))

    if not verified_refs:
        return updated_segments

    result: List[Dict[str, Any]] = []
    for seg in updated_segments or []:
        new_seg = dict(seg)
        ns = float(new_seg.get("start", 0.0))
        ne = float(new_seg.get("end", ns))
        if ne > ns:
            best_iou = 0.0
            best_ref = None
            for vs, ve, ref in verified_refs:
                if ve <= ns or vs >= ne:
                    continue
                inter = max(0.0, min(ne, ve) - max(ns, vs))
                union = max(ne, ve) - min(ns, vs)
                iou = (inter / union) if union > 0 else 0.0
                if iou > best_iou:
                    best_iou = iou
                    best_ref = ref
            if best_ref is not None and best_iou >= iou_threshold:
                new_seg["speaker"] = best_ref["speaker"]
                new_seg["speaker_verified"] = True
                if isinstance(best_ref.get("attribution"), dict):
                    new_seg["attribution"] = dict(best_ref["attribution"])
                else:
                    new_seg["attribution"] = {"method": "human_verified"}
                if new_seg.get("words"):
                    new_seg["words"] = [dict(w, speaker=best_ref["speaker"]) for w in new_seg["words"]]
        result.append(new_seg)
    return result


def align_raw_speaker_tags(segments: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """Aligns raw_speaker with each segment's resolved speaker so UI badges never fragment."""
    for seg in segments or []:
        spk = str(seg.get("speaker") or "").strip()
        if spk:
            seg["raw_speaker"] = spk
    return segments


def resolve_unassigned_chunk_speaker(
    start_sec: float,
    end_sec: float,
    diar_turns: List[Dict[str, Any]],
    max_gap_sec: float = 2.5,
    unassigned_label: str = "SPEAKER_UNASSIGNED",
) -> str:
    """
    Assigns a chunk-local speaker label when align_word_speakers leaves a turn unlabeled,
    matching max temporal overlap or nearest neighbor instead of defaulting to SPEAKER_00.
    """
    if not diar_turns:
        return unassigned_label

    best_overlap = 0.0
    best_overlap_spk = None
    best_gap = float("inf")
    best_gap_spk = None

    for row in diar_turns:
        spk = str(row.get("speaker") or "").strip()
        if not spk:
            continue
        t_start = float(row.get("start", 0.0))
        t_end = float(row.get("end", t_start))
        if t_end <= t_start:
            continue

        ov = min(end_sec, t_end) - max(start_sec, t_start)
        if ov > 0.0:
            if ov > best_overlap:
                best_overlap = ov
                best_overlap_spk = spk
        else:
            gap = (t_start - end_sec) if end_sec <= t_start else (start_sec - t_end)
            if gap < best_gap:
                best_gap = gap
                best_gap_spk = spk

    if best_overlap_spk:
        return best_overlap_spk
    if best_gap_spk and best_gap <= max_gap_sec:
        return best_gap_spk
    return unassigned_label


def split_impure_chunk_clusters(
    chunk_segments: List[Dict[str, Any]],
    vec_by_idx: Dict[int, np.ndarray],
    min_turns_to_split: int = 4,
    distance_threshold: float = 0.56,
    centroid_merge_sim: float = 0.56,
) -> Tuple[List[Dict[str, Any]], Dict[str, np.ndarray]]:
    """
    Splits PyAnnote chunk clusters when turn-level SpeechBrain ECAPA embeddings reveal multiple
    distinct voices inside one cluster, then computes clean unit-normalized cluster centroids.
    """
    if not chunk_segments:
        return chunk_segments, {}

    def _unit_mean(vecs: List[np.ndarray]) -> Optional[np.ndarray]:
        if not vecs:
            return None
        m = np.mean(np.stack(vecs, axis=0), axis=0)
        n = float(np.linalg.norm(m))
        return (m / n) if n > 1e-6 else None

    indices_by_spk: Dict[str, List[int]] = {}
    for idx, seg in enumerate(chunk_segments):
        spk = str(seg.get("chunk_speaker") or "SPEAKER_UNASSIGNED")
        indices_by_spk.setdefault(spk, []).append(idx)

    updated = [dict(s) for s in chunk_segments]
    mean_embeddings: Dict[str, np.ndarray] = {}

    for spk, seg_indices in indices_by_spk.items():
        emb_indices = [idx for idx in seg_indices if idx in vec_by_idx]
        if len(emb_indices) < min_turns_to_split:
            centroid = _unit_mean([vec_by_idx[idx] for idx in emb_indices])
            if centroid is not None:
                mean_embeddings[spk] = centroid
            continue

        emb_mat = np.stack([vec_by_idx[idx] for idx in emb_indices], axis=0)
        labels = cluster_speaker_embeddings(emb_mat, distance_threshold=distance_threshold)
        groups: Dict[int, List[int]] = {}
        for pos, cid in enumerate(labels):
            groups.setdefault(int(cid), []).append(pos)

        # Keep only genuinely distinct subclusters (cosine similarity < centroid_merge_sim)
        merged_groups: Dict[int, List[int]] = {cid: list(mems) for cid, mems in groups.items()}
        while len(merged_groups) > 1:
            cids = sorted(merged_groups.keys())
            centroids = {}
            for cid in cids:
                c = _unit_mean([emb_mat[p] for p in merged_groups[cid]])
                if c is not None:
                    centroids[cid] = c
            best_pair = None
            best_sim = centroid_merge_sim
            for i in range(len(cids)):
                for j in range(i + 1, len(cids)):
                    ci, cj = cids[i], cids[j]
                    if ci not in centroids or cj not in centroids:
                        continue
                    sim = float(np.dot(centroids[ci], centroids[cj]))
                    if sim >= best_sim:
                        best_sim = sim
                        best_pair = (ci, cj)
            if not best_pair:
                break
            keep_cid, drop_cid = best_pair
            merged_groups[keep_cid].extend(merged_groups.pop(drop_cid))

        is_unassigned = spk.endswith("_UNASSIGNED")
        min_sub_size = 1 if is_unassigned else 2
        significant_cids = [cid for cid, mems in merged_groups.items() if len(mems) >= min_sub_size]
        if len(significant_cids) <= 1:
            centroid = _unit_mean([vec_by_idx[idx] for idx in emb_indices])
            if centroid is not None:
                mean_embeddings[spk] = centroid
            continue

        # Assign every embedded turn in this cluster to its nearest significant subcluster centroid
        sub_centroids: Dict[int, np.ndarray] = {}
        for cid in significant_cids:
            c = _unit_mean([emb_mat[p] for p in merged_groups[cid]])
            if c is not None:
                sub_centroids[cid] = c

        sorted_sub_cids = sorted(sub_centroids.keys())
        sub_name_by_cid = {cid: f"{spk}__S{sub_i}" for sub_i, cid in enumerate(sorted_sub_cids, 1)}

        emb_sub_by_seg_idx: Dict[int, str] = {}
        final_vecs_by_sub: Dict[str, List[np.ndarray]] = {name: [] for name in sub_name_by_cid.values()}
        for pos, seg_idx in enumerate(emb_indices):
            vec = emb_mat[pos]
            best_cid = max(sorted_sub_cids, key=lambda c: float(np.dot(vec, sub_centroids[c])))
            sub_name = sub_name_by_cid[best_cid]
            emb_sub_by_seg_idx[seg_idx] = sub_name
            final_vecs_by_sub[sub_name].append(vec)
            updated[seg_idx]["chunk_speaker"] = sub_name

        for sub_name, vecs in final_vecs_by_sub.items():
            c = _unit_mean(vecs)
            if c is not None:
                mean_embeddings[sub_name] = c

        # Assign unembedded short (<1.8s) segments in this cluster to temporally nearest embedded subcluster
        anchored = sorted(
            ((float(updated[i].get("start", 0.0)), float(updated[i].get("end", 0.0)), sub)
             for i, sub in emb_sub_by_seg_idx.items()),
            key=lambda x: x[0],
        )
        for seg_idx in seg_indices:
            if seg_idx in emb_sub_by_seg_idx:
                continue
            s_mid = (float(updated[seg_idx].get("start", 0.0)) + float(updated[seg_idx].get("end", 0.0))) / 2.0
            nearest_sub = min(anchored, key=lambda item: abs(((item[0] + item[1]) / 2.0) - s_mid))[2]
            updated[seg_idx]["chunk_speaker"] = nearest_sub

    return updated, mean_embeddings


# ------------------------------------------------------------------------------
# v2.1 Shared Config, Parakeet VAD ASR, Pyannote 4.x Dual-Timeline & ReDimNet2
# ------------------------------------------------------------------------------

def load_pipeline_model_config(repo_root: Optional[str] = None) -> Dict[str, Any]:
    """Loads repo-owned config/pipeline_models.json (single source of truth across workers)."""
    candidates = []
    if repo_root:
        candidates.append(os.path.join(repo_root, "config", "pipeline_models.json"))
    here = os.path.dirname(os.path.abspath(__file__))
    candidates.extend([
        os.path.join(here, "..", "..", "config", "pipeline_models.json"),
        os.path.join(os.getcwd(), "config", "pipeline_models.json"),
    ])
    for path in candidates:
        if os.path.isfile(path):
            try:
                with open(path, "r", encoding="utf-8") as fh:
                    return json.load(fh)
            except Exception as exc:
                logger.warning("Failed reading %s: %s", path, exc)
    return {}


def _annotation_to_turns(annotation: Any) -> List[Dict[str, Any]]:
    """Converts a pyannote Annotation (3.1 or 4.x) or list/DataFrame into sorted turn dicts."""
    if annotation is None:
        return []
    if isinstance(annotation, list):
        return [
            {"start": float(t["start"]), "end": float(t["end"]), "speaker": str(t["speaker"])}
            for t in annotation
            if float(t.get("end", 0.0)) > float(t.get("start", 0.0))
        ]
    if hasattr(annotation, "itertracks"):
        turns: List[Dict[str, Any]] = []
        for turn, _, speaker in annotation.itertracks(yield_label=True):
            s, e = float(turn.start), float(turn.end)
            if e > s:
                turns.append({"start": s, "end": e, "speaker": str(speaker)})
        turns.sort(key=lambda x: (x["start"], x["end"]))
        return turns
    if hasattr(annotation, "iterrows"):
        turns = []
        for _, row in annotation.iterrows():
            s, e = float(row["start"]), float(row["end"])
            if e > s:
                turns.append({"start": s, "end": e, "speaker": str(row["speaker"])})
        turns.sort(key=lambda x: (x["start"], x["end"]))
        return turns
    return []


def compute_overlap_intervals(
    regular_turns: List[Dict[str, Any]],
    min_overlap_sec: float = 0.25,
) -> List[Dict[str, Any]]:
    """Computes intervals where 2+ distinct speakers talk simultaneously."""
    if not regular_turns:
        return []
    events: List[Tuple[float, int, str]] = []
    for t in regular_turns:
        s, e, spk = float(t["start"]), float(t["end"]), str(t["speaker"])
        if e > s:
            events.append((s, 1, spk))
            events.append((e, -1, spk))
    events.sort(key=lambda x: (x[0], x[1]))
    active: Dict[str, int] = {}
    overlaps: List[Dict[str, Any]] = []
    prev_t: Optional[float] = None
    for t_val, delta, spk in events:
        if prev_t is not None and t_val > prev_t:
            present = sorted(k for k, v in active.items() if v > 0)
            if len(present) >= 2 and (t_val - prev_t) >= min_overlap_sec:
                if overlaps and overlaps[-1]["speakers"] == present and abs(overlaps[-1]["end"] - prev_t) < 1e-3:
                    overlaps[-1]["end"] = round(t_val, 3)
                else:
                    overlaps.append({
                        "start": round(prev_t, 3),
                        "end": round(t_val, 3),
                        "speakers": present,
                    })
        active[spk] = active.get(spk, 0) + delta
        if active[spk] <= 0:
            active.pop(spk, None)
        prev_t = t_val
    return overlaps


def normalize_pyannote_diarization(diar_output: Any) -> Dict[str, Any]:
    """
    Normalizes BOTH pyannote.audio 3.1 (Annotation) and pyannote.audio 4.x (DiarizeOutput)
    into dual timelines:
      - `exclusive_turns`: single-speaker timeline for clean word-timestamp alignment
      - `regular_turns`: full overlapping-speech timeline preserving interruptions
      - `overlaps`: explicit multi-speaker overlap intervals
    """
    if hasattr(diar_output, "speaker_diarization") or hasattr(diar_output, "exclusive_speaker_diarization"):
        regular_ann = getattr(diar_output, "speaker_diarization", None)
        exclusive_ann = getattr(diar_output, "exclusive_speaker_diarization", None)
        regular_turns = _annotation_to_turns(regular_ann)
        exclusive_turns = _annotation_to_turns(exclusive_ann) or list(regular_turns)
    else:
        regular_turns = _annotation_to_turns(diar_output)
        exclusive_turns = list(regular_turns)
    return {
        "exclusive_turns": exclusive_turns,
        "regular_turns": regular_turns,
        "overlaps": compute_overlap_intervals(regular_turns),
    }


def attach_overlap_metadata(
    segments: List[Dict[str, Any]],
    regular_turns: List[Dict[str, Any]],
    speaker_map: Optional[Dict[str, str]] = None,
    min_overlap_sec: float = 0.25,
) -> List[Dict[str, Any]]:
    """
    Annotates segments with `overlapping_speakers` whenever regular diarization shows
    another voice talking concurrently during the segment. Never mutates primary speaker.
    """
    if not segments or not regular_turns:
        return segments
    smap = speaker_map or {}
    for seg in segments:
        s0 = float(seg.get("start", 0.0))
        s1 = float(seg.get("end", 0.0))
        if s1 <= s0:
            continue
        primary = str(seg.get("speaker") or "")
        raw_primary = str(seg.get("raw_speaker") or primary)
        concurrent = set()
        for t in regular_turns:
            ov = min(s1, float(t["end"])) - max(s0, float(t["start"]))
            if ov >= min_overlap_sec:
                raw_spk = str(t["speaker"])
                mapped = smap.get(raw_spk, raw_spk)
                if mapped != primary and raw_spk != raw_primary:
                    concurrent.add(mapped)
        if concurrent:
            seg["overlapping_speakers"] = sorted(concurrent)
    return segments


def _split_pcm_vad_windows(
    pcm_16k: np.ndarray,
    sr: int = 16000,
    max_window_sec: float = 180.0,
    min_window_sec: float = 15.0,
) -> List[Tuple[float, np.ndarray]]:
    """
    Splits long 16kHz PCM audio into speech-aware energy-valley windows (<= max_window_sec)
    so ONNX Parakeet TDT never exceeds 16GB T4 VRAM (avoiding 24-min full-attention OOMs).
    """
    total_samples = len(pcm_16k)
    if total_samples == 0:
        return []
    max_samples = int(max_window_sec * sr)
    if total_samples <= max_samples:
        return [(0.0, pcm_16k)]

    frame = int(0.05 * sr)  # 50ms RMS frames
    min_samples = int(min_window_sec * sr)
    windows: List[Tuple[float, np.ndarray]] = []
    cursor = 0
    while cursor < total_samples:
        if total_samples - cursor <= max_samples:
            windows.append((cursor / sr, pcm_16k[cursor:]))
            break
        # Search for quietest 50ms valley inside the last 25% of the window
        search_start = cursor + max(min_samples, int(max_samples * 0.75))
        search_end = min(total_samples, cursor + max_samples)
        best_cut = search_end
        best_rms = float("inf")
        for pos in range(search_start, search_end - frame, frame):
            rms = float(np.sqrt(np.mean(pcm_16k[pos:pos + frame] ** 2)))
            if rms < best_rms:
                best_rms = rms
                best_cut = pos + frame // 2
        windows.append((cursor / sr, pcm_16k[cursor:best_cut]))
        cursor = best_cut
    return windows


def transcribe_pcm_parakeet_vad(
    pcm_16k: np.ndarray,
    model_name: str = "nemo-parakeet-tdt-0.6b-v2",
    time_offset: float = 0.0,
    vad_chunk_max_sec: float = 180.0,
    providers: Optional[List[str]] = None,
    cached_model: Any = None,
) -> List[Dict[str, Any]]:
    """
    Transcribes 16kHz mono float32 PCM using NVIDIA Parakeet TDT via `onnx-asr` with
    bounded adaptive speech-aware chunking (safe for 16GB T4 GPUs) and native word timestamps.
    """
    import onnx_asr
    try:
        import onnxruntime as _ort
        if hasattr(_ort, "preload_dlls"):
            _ort.preload_dlls()
    except Exception:
        pass

    model = cached_model
    if model is None:
        prov = providers or ["CUDAExecutionProvider", "CPUExecutionProvider"]
        model = onnx_asr.load_model(model_name, providers=prov)
        try:
            vad = onnx_asr.load_vad("silero")
            model = model.with_vad(vad)
        except Exception as vad_exc:
            logger.info("Silero VAD wrapper unavailable in onnx_asr (%s); using energy-valley chunking.", vad_exc)
        try:
            model = model.with_timestamps()
        except Exception:
            pass

    pcm = np.asarray(pcm_16k, dtype=np.float32)
    windows = _split_pcm_vad_windows(pcm, sr=16000, max_window_sec=vad_chunk_max_sec)
    segments: List[Dict[str, Any]] = []

    for win_offset, win_pcm in windows:
        res = model.recognize(win_pcm, sample_rate=16000)
        # onnx_asr with VAD yields an iterator/list of segment objects; without VAD yields one result
        items = list(res) if isinstance(res, (list, tuple)) or hasattr(res, "__iter__") and not isinstance(res, (str, bytes, dict)) else [res]
        for item in items:
            if isinstance(item, str):
                text = item.strip()
                if not text:
                    continue
                s0 = round(time_offset + win_offset, 3)
                s1 = round(time_offset + win_offset + len(win_pcm) / 16000.0, 3)
                segments.append({"start": s0, "end": s1, "speaker": "Speaker 1", "text": text, "words": []})
                continue

            text = str(getattr(item, "text", "") or (item.get("text", "") if isinstance(item, dict) else "")).strip()
            if not text:
                continue
            raw_start = getattr(item, "start", None)
            raw_end = getattr(item, "end", None)
            timestamps = getattr(item, "timestamps", None) or []
            tokens = getattr(item, "tokens", None) or []
            words: List[Dict[str, Any]] = []
            if tokens and timestamps and len(tokens) == len(timestamps):
                # Merge SentencePiece subword tokens into whole words with native timestamps
                cur_word = ""
                cur_start: Optional[float] = None
                cur_end: float = 0.0
                for idx_t, (tok, ts) in enumerate(zip(tokens, timestamps)):
                    tok_s = str(tok)
                    next_ts = float(timestamps[idx_t + 1]) if idx_t + 1 < len(timestamps) else float(ts) + 0.08
                    is_new_word = tok_s.startswith((" ", "\u2581")) or not cur_word
                    clean_tok = tok_s.lstrip(" \u2581")
                    if is_new_word and cur_word:
                        words.append({
                            "word": cur_word,
                            "start": round(time_offset + win_offset + (cur_start or 0.0), 3),
                            "end": round(time_offset + win_offset + max(cur_end, (cur_start or 0.0) + 0.02), 3),
                            "speaker": "Speaker 1",
                        })
                        cur_word = clean_tok
                        cur_start = float(ts)
                        cur_end = next_ts
                    else:
                        if cur_start is None:
                            cur_start = float(ts)
                        cur_word += clean_tok
                        cur_end = next_ts
                if cur_word:
                    words.append({
                        "word": cur_word,
                        "start": round(time_offset + win_offset + (cur_start or 0.0), 3),
                        "end": round(time_offset + win_offset + max(cur_end, (cur_start or 0.0) + 0.02), 3),
                        "speaker": "Speaker 1",
                    })
            if raw_start is not None and raw_end is not None:
                s0 = round(time_offset + win_offset + float(raw_start), 3)
                s1 = round(time_offset + win_offset + float(raw_end), 3)
            elif words:
                s0 = words[0]["start"]
                s1 = words[-1]["end"]
            else:
                s0 = round(time_offset + win_offset, 3)
                s1 = round(time_offset + win_offset + len(win_pcm) / 16000.0, 3)
            segments.append({
                "start": s0,
                "end": max(s1, s0),
                "speaker": "Speaker 1",
                "text": text,
                "words": words,
            })
    return segments


class _OnnxRedimNet2Wrapper:
    """Lightweight ONNX Runtime wrapper for ReDimNet2 fallback inference."""

    def __init__(self, onnx_path: str, providers: Optional[List[str]] = None):
        import onnxruntime as ort

        prov = providers or ["CUDAExecutionProvider", "CPUExecutionProvider"]
        self.session = ort.InferenceSession(str(onnx_path), providers=prov)
        self.input_name = self.session.get_inputs()[0].name
        self.onnx_path = str(onnx_path)
        self.is_onnx = True

    def encode_numpy(self, wav_16k: np.ndarray) -> np.ndarray:
        arr = np.asarray(wav_16k, dtype=np.float32)
        if arr.ndim == 1:
            arr = arr[np.newaxis, :]
        out = self.session.run(None, {self.input_name: arr})[0]
        return np.asarray(out, dtype=np.float32).squeeze()


def load_redimnet2_encoder(
    variant: Optional[str] = None,
    train_type: str = REDIMNET2_PINNED_TRAIN_TYPE,
    dataset: Optional[str] = None,
    device: str = "cuda",
    onnx_path: Optional[str] = None,
):
    """
    Loads a pinned PalabraAI ReDimNet2 speaker embedding encoder via torch.hub
    (default 'b6' with flagship multi-domain 'vb2+vox2_v0' large-margin weights on GPU;
    configurable to 'b2'/'b3'/'b0' via variant or SPACEPIPE_REDIMNET2_VARIANT,
    or ONNX Runtime fallback via onnx_path / SPACEPIPE_REDIMNET2_ONNX_PATH).
    """
    resolved_onnx = onnx_path or os.environ.get("SPACEPIPE_REDIMNET2_ONNX_PATH", "").strip() or None
    if resolved_onnx:
        providers = (
            ["CUDAExecutionProvider", "CPUExecutionProvider"]
            if device == "cuda"
            else ["CPUExecutionProvider"]
        )
        return _OnnxRedimNet2Wrapper(resolved_onnx, providers=providers)

    import torch

    raw_var = variant or os.environ.get("SPACEPIPE_REDIMNET2_VARIANT") or REDIMNET2_DEFAULT_VARIANT
    clean_var = str(raw_var).replace("ReDimNet2_", "").replace("redimnet2_", "").replace("redimnet2-", "").lower()
    resolved_dataset = (
        dataset
        or os.environ.get("SPACEPIPE_REDIMNET2_DATASET")
        or REDIMNET2_DATASETS_BY_VARIANT.get(clean_var, "vox2")
    )
    dev = device if (str(device).startswith("cuda") and torch.cuda.is_available()) else "cpu"
    model = torch.hub.load(
        "PalabraAI/redimnet2",
        "redimnet2",
        model_name=clean_var,
        train_type=train_type,
        dataset=resolved_dataset,
        pretrained=True,
        trust_repo=True,
    )
    model.eval()
    model.to(dev)
    return model


def preprocess_wav_for_voiceprint(
    wav_16k: np.ndarray,
    peak_normalize: bool = True,
) -> np.ndarray:
    """Pinned 16kHz mono float32 preprocessing shared identically across enrollment and inference."""
    arr = np.asarray(wav_16k, dtype=np.float32)
    if arr.ndim > 1:
        arr = arr.mean(axis=-1)
    if arr.size == 0:
        return arr
    if peak_normalize:
        peak = float(np.max(np.abs(arr)))
        if peak > 1e-6:
            arr = arr / peak
    return arr


def extract_redimnet2_embedding(
    model: Any,
    wav_16k: np.ndarray,
    device: str = "cuda",
    peak_normalize: bool = True,
    min_samples: int = 4000,
    use_fp16: bool = False,
) -> Optional[np.ndarray]:
    """Extracts an L2-normalized float32 speaker embedding from 16kHz mono audio using ReDimNet2."""
    arr = preprocess_wav_for_voiceprint(wav_16k, peak_normalize=peak_normalize)
    if arr.size < int(min_samples):
        return None

    if getattr(model, "is_onnx", False):
        vec = model.encode_numpy(arr)
    else:
        import torch

        dev = next(model.parameters()).device
        tensor = torch.from_numpy(arr).unsqueeze(0).to(dev)
        with torch.inference_mode():
            if use_fp16 and dev.type == "cuda":
                with torch.amp.autocast("cuda", dtype=torch.float16):
                    emb = model(tensor)
            else:
                emb = model(tensor)
        vec = emb.squeeze().detach().float().cpu().numpy().astype(np.float32)

    norm = float(np.linalg.norm(vec))
    if not np.isfinite(norm) or norm < 1e-6:
        return None
    return (vec / norm).astype(np.float32)


def extract_cluster_embeddings_from_diarization(
    audio_16k: np.ndarray,
    regular_turns: List[Dict[str, Any]],
    embed_fn: Any,
    sample_rate: int = 16000,
    min_duration_sec: float = 2.0,
    max_segment_sec: float = 12.0,
    max_segments_per_cluster: int = 8,
) -> Tuple[Dict[str, np.ndarray], Dict[str, Dict[str, Any]]]:
    """
    Cluster-level clean voiceprint extraction:
    1. Subtracts ALL overlapping speech intervals using the REGULAR diarization timeline
       (never the exclusive timeline) and discards segments shorter than `min_duration_sec` (default 2.0s).
    2. For each `SPEAKER_XX` cluster, selects up to `max_segments_per_cluster` (5-10, default 8)
       cleanest non-overlapping segments ranked by duration and signal energy cleanliness.
    3. Extracts L2-normalized embeddings per segment via `embed_fn(wav_slice)`, averages them,
       and L2-normalizes the resulting cluster centroid vector.
    """
    if audio_16k is None or len(audio_16k) == 0 or not regular_turns:
        return {}, {}

    clean_intervals = subtract_crosstalk_intervals(regular_turns, min_duration_sec=min_duration_sec)
    by_speaker: Dict[str, List[Dict[str, Any]]] = {}
    for iv in clean_intervals:
        spk = str(iv.get("speaker") or "").strip()
        if spk:
            by_speaker.setdefault(spk, []).append(iv)

    cluster_centroids: Dict[str, np.ndarray] = {}
    cluster_stats: Dict[str, Dict[str, Any]] = {}
    min_samples = int(round(min_duration_sec * sample_rate))
    max_samples = int(round(max_segment_sec * sample_rate))

    for spk, ivs in by_speaker.items():
        scored_slices: List[Tuple[float, float, np.ndarray]] = []
        for iv in ivs:
            s_idx = max(0, int(round(float(iv["start"]) * sample_rate)))
            e_idx = min(len(audio_16k), int(round(float(iv["end"]) * sample_rate)))
            if (e_idx - s_idx) < min_samples:
                continue
            # If segment exceeds max_segment_sec, take the centered core to avoid turn-edge bleed
            if (e_idx - s_idx) > max_samples:
                mid = (s_idx + e_idx) // 2
                half = max_samples // 2
                s_idx = max(0, mid - half)
                e_idx = min(len(audio_16k), s_idx + max_samples)
            sl = np.asarray(audio_16k[s_idx:e_idx], dtype=np.float32)
            rms = float(np.sqrt(np.mean(sl * sl))) if sl.size else 0.0
            if rms < 1e-4:
                continue
            dur_sec = float(sl.size) / float(sample_rate)
            # Prefer longer clean solo segments (sweet spot 3-10s) with healthy RMS energy
            clip_ratio = float(np.mean(np.abs(sl) >= 0.99))
            quality_score = min(dur_sec, 10.0) * (1.0 - min(0.5, clip_ratio * 5.0)) * min(1.5, max(0.3, rms * 10.0))
            scored_slices.append((quality_score, dur_sec, sl))

        scored_slices.sort(key=lambda item: item[0], reverse=True)
        selected = scored_slices[: max(1, int(max_segments_per_cluster))]

        unit_embs: List[np.ndarray] = []
        used_dur = 0.0
        for _, dur_sec, sl in selected:
            vec = embed_fn(sl)
            unit = valid_embedding(vec)
            if unit is not None:
                unit_embs.append(unit)
                used_dur += dur_sec

        if unit_embs:
            mean_vec = np.mean(np.stack(unit_embs, axis=0), axis=0)
            centroid = valid_embedding(mean_vec)
            if centroid is not None:
                cluster_centroids[spk] = centroid
        cluster_stats[spk] = {
            "clean_intervals_found": len(ivs),
            "clean_segments_used": len(unit_embs),
            "clean_duration_sec": round(used_dur, 2),
        }

    return cluster_centroids, cluster_stats
