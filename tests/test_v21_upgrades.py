import json
import sys
from pathlib import Path

import numpy as np
import pytest

REPO_ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(REPO_ROOT / "spaces" / "zerogpu-transcriber"))
sys.path.insert(0, str(REPO_ROOT / "scripts"))

import spacepipe_transcribe_core as core
import cloud_transcribe_client as client
import evidence_enhancement as enh


class _FakeSegment:
    def __init__(self, start: float, end: float):
        self.start = start
        self.end = end


class _FakeAnnotation:
    def __init__(self, tracks):
        self._tracks = tracks

    def itertracks(self, yield_label: bool = True):
        for s, e, spk in self._tracks:
            yield _FakeSegment(s, e), None, spk


class _FakeDiarizeOutputV4:
    def __init__(self, regular_tracks, exclusive_tracks):
        self.speaker_diarization = _FakeAnnotation(regular_tracks)
        self.exclusive_speaker_diarization = _FakeAnnotation(exclusive_tracks)


def test_pipeline_models_config_present_and_valid():
    cfg = core.load_pipeline_model_config(str(REPO_ROOT))
    assert cfg.get("schema_version") == "2.1"
    assert cfg["execution_policy"]["cloud_only_ml"] is True
    assert cfg["execution_policy"]["spending_guardrail"]["require_approval_for_paid_overage"] is True
    assert cfg["semantic_search"]["models"]["Snowflake/snowflake-arctic-embed-m-v2.0"]["pooling"] == "cls"
    assert cfg["semantic_search"]["models"]["Snowflake/snowflake-arctic-embed-m-v2.0"]["query_prefix"] == "query: "


def test_pyannote_v4_dual_timeline_preserves_overlaps_and_exclusive():
    # Speaker A talks 0-10s; Speaker B interrupts 4-7s (3s overlap!)
    out_v4 = _FakeDiarizeOutputV4(
        regular_tracks=[(0.0, 10.0, "SPEAKER_00"), (4.0, 7.0, "SPEAKER_01")],
        exclusive_tracks=[(0.0, 4.0, "SPEAKER_00"), (4.0, 7.0, "SPEAKER_01"), (7.0, 10.0, "SPEAKER_00")],
    )
    dual = core.normalize_pyannote_diarization(out_v4)
    assert len(dual["exclusive_turns"]) == 3
    assert len(dual["regular_turns"]) == 2
    assert len(dual["overlaps"]) == 1
    assert dual["overlaps"][0]["start"] == 4.0
    assert dual["overlaps"][0]["end"] == 7.0
    assert dual["overlaps"][0]["speakers"] == ["SPEAKER_00", "SPEAKER_01"]

    segs = [{"start": 3.5, "end": 7.5, "speaker": "Angela", "raw_speaker": "SPEAKER_00", "text": "Hold on"}]
    core.attach_overlap_metadata(segs, dual["regular_turns"], speaker_map={"SPEAKER_00": "Angela", "SPEAKER_01": "Sav"})
    assert segs[0]["overlapping_speakers"] == ["Sav"]


def test_checkpoint_model_version_compatibility_guard():
    ckpt_v2 = {
        "schema_version": 2,
        "recording_id": "20261128_test:part1",
        "partial": True,
        "completed_until_local_sec": 1800.0,
        "model_versions": {"asr": "parakeet:nemo-parakeet-tdt-0.6b-v2", "diarization": "pyannote/speaker-diarization-community-1"},
        "segments": [{"start": 0.0, "end": 5.0, "text": "hello"}],
    }
    assert client.is_checkpoint_compatible(
        ckpt_v2,
        {"asr": "parakeet:nemo-parakeet-tdt-0.6b-v2", "diarization": "pyannote/speaker-diarization-community-1"},
    ) is True
    # Model change MUST invalidate incompatible checkpoint so results never mix
    assert client.is_checkpoint_compatible(
        ckpt_v2,
        {"asr": "whisper:large-v3-turbo", "diarization": "pyannote/speaker-diarization-community-1"},
    ) is False


def test_multi_model_biometric_matching_preserves_unknown_margin_guard():
    profiles = {
        "Angela": {
            "identity_verified": True,
            "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
            "embedding": [1.0, 0.0, 0.0],
            "embeddings_by_model": {
                "redimnet2": {"embedding": [0.0, 1.0, 0.0]},
            },
        },
        "Sav": {
            "identity_verified": True,
            "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
            "embedding": [0.0, 1.0, 0.0],
            "embeddings_by_model": {
                "redimnet2": {"embedding": [0.0, 0.0, 1.0]},
            },
        },
    }
    # Using ReDimNet2 embedding space matches Angela on [0, 1, 0], while rejecting an unfamiliar voice [1, 0, 0]
    matches = core.match_biometrics_1to1(
        {"c1": [0.0, 0.99, 0.05], "c_unknown": [1.0, 0.0, 0.0]},
        profiles,
        min_similarity=0.65,
        min_margin=0.08,
        expected_embedding_model="redimnet2",
    )
    assert matches == {"c1": "Angela"}
    assert "c_unknown" not in matches


def test_evidence_enhancement_cache_invalidation_and_dual_diff(tmp_path: Path):
    base_kwargs = dict(
        episode_tag="20260920_local_ioje3294yn",
        audio_url="https://github.com/o/r/releases/download/tag/ep.mp3",
        start_sec=285.0,
        end_sec=305.0,
        context_pad_sec=15.0,
        source_audio_hash="src_aaa",
        transcript_revision="tx_rev_1",
        voice_profiles_hash="vp_hash_1",
        thresholds_and_config_hash="cfg_hash_1",
        model_versions={"parakeet": "v2", "whisper": "large-v3-turbo"},
    )
    k0 = enh.compute_enhancement_cache_key(**base_kwargs)
    assert k0 == enh.compute_enhancement_cache_key(**base_kwargs)

    # Every single invalidation dimension MUST produce a new cache key
    for field, new_val in [
        ("transcript_revision", "tx_rev_2"),
        ("voice_profiles_hash", "vp_hash_2"),
        ("thresholds_and_config_hash", "cfg_hash_2"),
        ("source_audio_hash", "src_bbb"),
        ("model_versions", {"parakeet": "v3", "whisper": "large-v3-turbo"}),
    ]:
        mut = dict(base_kwargs)
        mut[field] = new_val
        assert enh.compute_enhancement_cache_key(**mut) != k0, f"Cache key failed to invalidate on {field}"

    # Atomic save + reload returns cache_hit=True
    enh.save_cached_enhancement(tmp_path, k0, {"status": "success", "note": "cached"})
    loaded = enh.load_cached_enhancement(tmp_path, k0)
    assert loaded is not None and loaded["cache_hit"] is True

    # Dual ASR diff detects meaningful disagreement ("saw" vs "sent") and always requires audio review
    diff_bad = enh.diff_dual_transcripts(
        parakeet_text="She told me that she never saw the messages.",
        whisper_text="She told me that she never sent the messages.",
        original_text="She told me that she never sent the messages.",
    )
    assert diff_bad["meaningful_disagreement_detected"] is True
    assert diff_bad["audio_review_required"] is True
    assert any(d["parakeet"] == "saw" and d["whisper"] == "sent" for d in diff_bad["disagreements"])

    diff_agree = enh.diff_dual_transcripts(
        parakeet_text="Everybody makes mistakes.",
        whisper_text="Everybody makes mistakes.",
    )
    assert diff_agree["meaningful_disagreement_detected"] is False
    assert diff_agree["audio_review_required"] is True


def test_three_tier_matcher_margin_guard_and_cross_model_rejection():
    # Construct unit vectors with exact cosine similarities:
    # A = [1, 0, 0], B = [cos(a), sin(a), 0]
    # Test: query has sim 0.71 to Angela and 0.70 to Sav -> margin 0.01 < 0.06 -> MUST stay unnamed/borderline!
    q_ambig = np.array([0.71, 0.7042, 0.0], dtype=np.float32)
    q_ambig /= np.linalg.norm(q_ambig)
    p_angela = np.array([1.0, 0.0, 0.0], dtype=np.float32)
    # Find unit vector p_sav with dot(q_ambig, p_sav) == 0.70
    p_sav = np.array([0.0, 1.0, 0.0], dtype=np.float32)
    # Check actual cosine sims: dot(q_ambig, p_angela) ~= 0.71, dot(q_ambig, p_sav) ~= 0.7042 (margin ~0.0058 < 0.06)

    q_clean = np.array([0.95, 0.0, 0.3122], dtype=np.float32)
    q_clean /= np.linalg.norm(q_clean)
    q_border = np.array([0.62, 0.0, 0.7846], dtype=np.float32)
    q_border /= np.linalg.norm(q_border)
    q_unknown = np.array([0.0, 0.0, 1.0], dtype=np.float32)

    profiles = {
        "Angela": {"identity_verified": True, "model_version": "redimnet2-b6", "embedding": p_angela.tolist()},
        "Sav": {"identity_verified": True, "model_version": "redimnet2-b6", "embedding": p_sav.tolist()},
        # Mismatched model with identical 3-dim vector MUST be strictly rejected!
        "LegacyEcapaOnly": {
            "identity_verified": True,
            "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
            "embedding": q_unknown.tolist(),
        },
    }

    # 1. Ambiguous 0.71 vs 0.704 MUST NOT auto-assign; goes to borderline with reason='insufficient_margin'
    res_ambig = core.match_biometrics_detailed(
        {"c_ambig": q_ambig},
        profiles,
        min_similarity=0.70,
        review_min_similarity=0.55,
        min_margin=0.06,
        expected_embedding_model="redimnet2-b6",
    )
    assert "c_ambig" not in res_ambig["matches"]
    assert res_ambig["borderline"]["c_ambig"]["candidate_speaker"] == "Angela"
    assert res_ambig["borderline"]["c_ambig"]["reason"] == "insufficient_margin"

    # 2. Clean >= 0.70 with margin >= 0.06 assigns 1-to-1; 0.55-0.69 flags borderline; < 0.55 stays unknown;
    #    and LegacyEcapaOnly (same dim, exact match to q_unknown!) is strictly rejected!
    res = core.match_biometrics_detailed(
        {"c_clean": q_clean, "c_border": q_border, "c_unk": q_unknown},
        profiles,
        min_similarity=0.70,
        review_min_similarity=0.55,
        min_margin=0.06,
        expected_embedding_model="redimnet2-b6",
    )
    assert res["matches"] == {"c_clean": "Angela"}
    assert "c_border" not in res["matches"]
    assert res["borderline"]["c_border"]["candidate_speaker"] == "Angela"
    assert res["borderline"]["c_border"]["reason"] == "borderline_similarity"
    assert "c_unk" not in res["matches"]
    assert "c_unk" not in res["borderline"]


def test_cluster_embedding_extraction_strips_overlaps_and_short_segments():
    sr = 16000
    t = np.linspace(0, 12.0, 12 * sr, endpoint=False, dtype=np.float32)
    audio = 0.2 * np.sin(2.0 * np.pi * 220.0 * t)
    # Regular timeline:
    # SPEAKER_00: 0-6s (overlapped by SPEAKER_01 on 3-6s -> clean 0-3s = 3.0s >= 2.0s!)
    # SPEAKER_01: 3-7.5s (overlapped 3-6s -> clean 6-7.5s = 1.5s < 2.0s -> MUST be dropped!)
    # SPEAKER_02: 8-11.5s (no overlap -> clean 3.5s >= 2.0s!)
    regular_turns = [
        {"start": 0.0, "end": 6.0, "speaker": "SPEAKER_00"},
        {"start": 3.0, "end": 7.5, "speaker": "SPEAKER_01"},
        {"start": 8.0, "end": 11.5, "speaker": "SPEAKER_02"},
    ]
    seen_lengths = []

    def fake_embed(sl: np.ndarray):
        seen_lengths.append(round(len(sl) / float(sr), 2))
        return np.array([1.0, 2.0, 2.0], dtype=np.float32)

    centroids, stats = core.extract_cluster_embeddings_from_diarization(
        audio_16k=audio,
        regular_turns=regular_turns,
        embed_fn=fake_embed,
        sample_rate=sr,
        min_duration_sec=2.0,
        max_segments_per_cluster=8,
    )
    assert "SPEAKER_00" in centroids
    assert "SPEAKER_01" not in centroids  # Only 1.5s clean left after subtracting overlap!
    assert "SPEAKER_02" in centroids
    assert abs(float(np.linalg.norm(centroids["SPEAKER_00"])) - 1.0) < 1e-5
    assert all(d >= 2.0 for d in seen_lengths)
    assert stats["SPEAKER_00"]["clean_segments_used"] == 1


def test_stable_unknown_labels_and_chunk_merger_compatibility():
    import cloud_gpu_worker as worker

    segs = [
        {"start": 0.0, "end": 3.0, "speaker": "C1_SPEAKER_02", "raw_speaker": "C1_SPEAKER_02", "text": "Hi"},
        {"start": 3.5, "end": 7.0, "speaker": "Logan", "raw_speaker": "C1_SPEAKER_00", "text": "Hey"},
        {
            "start": 7.5,
            "end": 10.0,
            "speaker": "Speaker 9",
            "raw_speaker": "Speaker 9",
            "speaker_verified": True,
            "attribution": {"method": "human_verified"},
            "text": "Locked turn",
        },
        {"start": 10.5, "end": 14.0, "speaker": "C2_SPEAKER_00", "raw_speaker": "C2_SPEAKER_00", "text": "Borderline"},
    ]
    borderline = {
        "C2_SPEAKER_00": {
            "candidate_speaker": "Angela",
            "candidate_score": 0.64,
            "margin": 0.12,
            "reason": "borderline_similarity",
            "model": "redimnet2-b6",
        }
    }
    updated, review_list = core.assign_stable_unknown_labels(segs, borderline_by_cluster=borderline, prefix="UNKNOWN")
    assert updated[0]["speaker"] == "UNKNOWN_00"
    assert updated[1]["speaker"] == "Logan"
    assert updated[2]["speaker"] == "Speaker 9"  # Human-verified lock NEVER touched
    assert updated[3]["speaker"] == "UNKNOWN_01"  # Borderline stays unnamed on segment
    assert updated[3]["attribution"]["candidate_speaker"] == "Angela"
    assert len(review_list) == 1
    assert review_list[0]["speaker_label"] == "UNKNOWN_01"
    assert review_list[0]["candidate_speaker"] == "Angela"

    # Multi-part renumbering supports UNKNOWN_XX without colliding across parts
    p1_renum, next_n = worker._renumber_part_generic_speakers(
        [{"speaker": "UNKNOWN_00", "text": "a"}, {"speaker": "Logan", "text": "b"}], 1
    )
    p2_renum, next_n2 = worker._renumber_part_generic_speakers(
        [{"speaker": "UNKNOWN_00", "text": "c"}, {"speaker": "UNKNOWN_01", "text": "d"}], next_n
    )
    assert [s["speaker"] for s in p1_renum] == ["UNKNOWN_00", "Logan"]
    assert [s["speaker"] for s in p2_renum] == ["UNKNOWN_01", "UNKNOWN_02"]
    assert next_n2 == 4


def test_dual_model_profile_keeps_legacy_ecapa_index_working_after_redimnet2_upgrade():
    # Profile promoted to top-level redimnet2-b6 while preserving legacy ECAPA vector in embeddings_by_model
    promoted_profile = {
        "identity_verified": True,
        "embedding_model": "redimnet2-b6",
        "model_version": "redimnet2-b6",
        "embedding": [0.0, 1.0, 0.0],
        "embeddings_by_model": {
            "speechbrain/spkrec-ecapa-voxceleb": {"embedding": [1.0, 0.0, 0.0], "embedding_dim": 3},
            "redimnet2-b6": {"embedding": [0.0, 1.0, 0.0], "embedding_dim": 3},
        },
    }
    ecapa_vec = core.extract_profile_embedding(
        promoted_profile, expected_embedding_model=core.ECAPA_MODEL_ID, require_verified=True
    )
    rd_vec = core.extract_profile_embedding(
        promoted_profile, expected_embedding_model="redimnet2-b6", require_verified=True
    )
    assert ecapa_vec is not None and np.allclose(ecapa_vec, [1.0, 0.0, 0.0])
    assert rd_vec is not None and np.allclose(rd_vec, [0.0, 1.0, 0.0])


