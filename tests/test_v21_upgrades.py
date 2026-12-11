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
