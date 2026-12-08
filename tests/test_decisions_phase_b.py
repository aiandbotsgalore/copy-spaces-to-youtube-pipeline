"""Unit tests for Phase B: Multimodal Audio + Text Speaker Verification via Gemini Decisions."""

from __future__ import annotations

import copy
import json
import sys
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))

from scripts import gemini_decisions_client as gdc
from scripts import relabel_speakers as relabel
from scripts import rescan_archive_speakers as rescan
from scripts.resolve_archive_speakers import CandidateOverlay

FAKE_AUDIO_A = b"ID3" + b"\x00" * 1024
FAKE_AUDIO_B = b"ID3" + b"\x11" * 1024


def test_verify_speaker_thresholds_and_crosstalk_safety():
    # 1. Clean high-confidence voice match >= 0.80 -> auto_apply
    with patch.object(
        gdc,
        "call_gemini_decisions",
        return_value={
            "same_speaker": {"noul": 0.88},
            "audio_is_clean_single_speaker": {"noul": 0.91},
            "context_supports_speaker": {"noul": 0.82},
        },
    ):
        v = gdc.verify_speaker_with_decisions(
            candidate_name="Logan",
            raw_speaker="Speaker 1",
            reference_audio_bytes=FAKE_AUDIO_A,
            candidate_audio_bytes=FAKE_AUDIO_B,
            surrounding_lines=[">> [12.0s] Speaker 1: Welcome back everyone."],
            api_key="test-key",
        )
    assert v["action"] == "auto_apply"
    assert v["crosstalk_detected"] is False
    assert v["priority"] == "normal"

    # 2. High voice match >= 0.80 BUT crosstalk/noisy audio (< 0.70) -> human_review (never auto_apply!)
    with patch.object(
        gdc,
        "call_gemini_decisions",
        return_value={
            "same_speaker": {"noul": 0.86},
            "audio_is_clean_single_speaker": {"noul": 0.42},
            "context_supports_speaker": {"noul": 0.75},
        },
    ):
        v = gdc.verify_speaker_with_decisions(
            candidate_name="Angela",
            raw_speaker="Speaker 2",
            reference_audio_bytes=FAKE_AUDIO_A,
            candidate_audio_bytes=FAKE_AUDIO_B,
            surrounding_lines=[">> [30.0s] Speaker 2: Wait let me finish."],
            api_key="test-key",
        )
    assert v["action"] == "human_review"
    assert v["crosstalk_detected"] is True
    assert v["priority"] == "high"

    # 3. Borderline 0.50-0.79 for Sav -> human_review with high priority
    with patch.object(
        gdc,
        "call_gemini_decisions",
        return_value={
            "same_speaker": {"noul": 0.67},
            "audio_is_clean_single_speaker": {"noul": 0.88},
            "context_supports_speaker": {"noul": 0.71},
        },
    ):
        v = gdc.verify_speaker_with_decisions(
            candidate_name="Sav",
            raw_speaker="Speaker 3",
            reference_audio_bytes=FAKE_AUDIO_A,
            candidate_audio_bytes=FAKE_AUDIO_B,
            surrounding_lines=[">> [45.0s] Speaker 3: That is not what I said."],
            api_key="test-key",
        )
    assert v["action"] == "human_review"
    assert v["priority"] == "high"

    # 4. Low voice match < 0.50 -> reject
    with patch.object(
        gdc,
        "call_gemini_decisions",
        return_value={
            "same_speaker": {"noul": 0.24},
            "audio_is_clean_single_speaker": {"noul": 0.90},
            "context_supports_speaker": {"noul": 0.60},
        },
    ):
        v = gdc.verify_speaker_with_decisions(
            candidate_name="Angela",
            raw_speaker="Speaker 4",
            reference_audio_bytes=FAKE_AUDIO_A,
            candidate_audio_bytes=FAKE_AUDIO_B,
            surrounding_lines=[">> [60.0s] Speaker 4: Hello there."],
            api_key="test-key",
        )
    assert v["action"] == "reject"

    # 5. Missing audio NEVER auto-applies on text alone
    v_no_audio = gdc.verify_speaker_with_decisions(
        candidate_name="Angela",
        raw_speaker="Speaker 1",
        reference_audio_bytes=FAKE_AUDIO_A,
        candidate_audio_bytes=None,
        surrounding_lines=[">> [10.0s] Speaker 1: Hi, I am Angela."],
        api_key="test-key",
    )
    assert v_no_audio["action"] == "reject"
    assert v_no_audio["reason"] == "missing_candidate_audio"


def test_relabel_preserves_human_verified_and_queues_borderline_angela(tmp_path):
    cand_file = tmp_path / "speaker_candidates.json"
    ep_data = {
        "title": "Sample Space",
        "audio_url": "https://example.com/ep.mp3",
        "segments": [
            {"start": 0.0, "end": 8.0, "speaker": "Speaker 1", "text": "Welcome to the show everybody."},
            {
                "start": 8.0,
                "end": 16.0,
                "speaker": "Speaker 1",
                "text": "Actually a human locked this segment.",
                "attribution": {"method": "human_verified"},
            },
            {"start": 16.0, "end": 25.0, "speaker": "Speaker 2", "text": "Let me explain my side of the story."},
            {"start": 25.0, "end": 34.0, "speaker": "Speaker 3", "text": "Random caller chime in here."},
        ],
    }
    verified_profiles = {
        "logan": {"name": "Logan", "identity_verified": True, "sample_audio_mp3": "https://example.com/logan.mp3"},
        "angela": {"name": "Angela", "identity_verified": True, "sample_audio_url_cdn": "https://example.com/angela.mp3"},
        "rose": {"name": "Rose", "identity_verified": True, "sample_audio_mp3": "https://example.com/rose.mp3"},
    }

    def fake_verify(**kwargs):
        name = kwargs["candidate_name"]
        if name == "Logan":
            return {
                "model": "gemini-decision-1",
                "action": "auto_apply",
                "same_speaker": 0.91,
                "audio_is_clean": 0.94,
                "context_supports": 0.85,
                "crosstalk_detected": False,
                "priority": "normal",
                "reason": "verified_voice_and_clean_audio",
            }
        if name == "Angela":
            return {
                "model": "gemini-decision-1",
                "action": "human_review",
                "same_speaker": 0.68,
                "audio_is_clean": 0.87,
                "context_supports": 0.72,
                "crosstalk_detected": False,
                "priority": "high",
                "reason": "borderline_voice_match",
            }
        return {
            "model": "gemini-decision-1",
            "action": "reject",
            "same_speaker": 0.19,
            "audio_is_clean": 0.90,
            "context_supports": 0.40,
            "crosstalk_detected": False,
            "priority": "normal",
            "reason": "voice_mismatch",
        }

    with patch.object(relabel, "load_profile_reference_audio", return_value=FAKE_AUDIO_A), \
         patch.object(relabel, "slice_remote_audio_snippet", return_value=FAKE_AUDIO_B), \
         patch.object(relabel, "verify_speaker_with_decisions", side_effect=fake_verify):
        res = relabel.verify_and_apply_relabel(
            episode_id="ep_phase_b_test",
            ep_data=ep_data,
            proposals={"Speaker 1": "Logan", "Speaker 2": "Angela", "Speaker 3": "Rose"},
            verified_profiles=verified_profiles,
            gemini_key="test-key",
            candidates_path=cand_file,
            dry_run=False,
        )

    # Logan auto-applied to segment 0, but NEVER touched human_verified segment 1!
    assert "Speaker 1" in res["auto_applied"]
    assert ep_data["segments"][0]["speaker"] == "Logan"
    assert ep_data["segments"][0]["raw_speaker"] == "Speaker 1"
    assert ep_data["segments"][1]["speaker"] == "Speaker 1"
    assert ep_data["segments"][1]["attribution"]["method"] == "human_verified"

    # Angela borderline (0.68) was NOT applied to episode JSON, and WAS queued as high-priority pending review!
    assert ep_data["segments"][2]["speaker"] == "Speaker 2"
    assert len(res["human_review"]) == 1
    assert res["human_review"][0]["proposed_name"] == "Angela"
    assert res["human_review"][0]["priority"] == "high"
    saved = json.loads(cand_file.read_text(encoding="utf-8"))
    assert len(saved["candidates"]) == 1
    assert saved["candidates"][0]["status"] == "pending"
    assert saved["candidates"][0]["priority"] == "high"
    assert saved["candidates"][0]["sensitive_subject"] is True

    # Rose (< 0.50) rejected and untouched
    assert ep_data["segments"][3]["speaker"] == "Speaker 3"
    assert len(res["rejected"]) == 1


def test_relabel_dry_run_never_mutates_files(tmp_path):
    cand_file = tmp_path / "speaker_candidates.json"
    ep_data = {
        "title": "Dry Run Space",
        "audio_url": "https://example.com/ep.mp3",
        "segments": [
            {"start": 0.0, "end": 9.0, "speaker": "Speaker 1", "text": "Hello everyone I am Logan."},
            {"start": 10.0, "end": 18.0, "speaker": "Speaker 2", "text": "Hey Logan thanks for having me."},
        ],
    }
    snapshot = copy.deepcopy(ep_data)
    verified_profiles = {
        "logan": {"name": "Logan", "identity_verified": True, "sample_audio_mp3": "https://example.com/logan.mp3"},
    }
    with patch.object(relabel, "load_profile_reference_audio", return_value=FAKE_AUDIO_A), \
         patch.object(relabel, "slice_remote_audio_snippet", return_value=FAKE_AUDIO_B), \
         patch.object(
             relabel,
             "verify_speaker_with_decisions",
             return_value={
                 "model": "gemini-decision-1",
                 "action": "auto_apply",
                 "same_speaker": 0.92,
                 "audio_is_clean": 0.95,
                 "context_supports": 0.90,
                 "crosstalk_detected": False,
                 "priority": "normal",
                 "reason": "verified_voice_and_clean_audio",
             },
         ):
        res = relabel.verify_and_apply_relabel(
            episode_id="ep_dry",
            ep_data=ep_data,
            proposals={"Speaker 1": "Logan"},
            verified_profiles=verified_profiles,
            gemini_key="test-key",
            candidates_path=cand_file,
            dry_run=True,
        )
    assert "Speaker 1" in res["auto_applied"]
    assert ep_data == snapshot
    assert not cand_file.exists()


def test_rescan_borderline_review_never_overwrites_human_verified_candidate(tmp_path):
    cand_file = tmp_path / "speaker_candidates.json"
    existing = {
        "candidates": [
            {
                "id": "hv_1",
                "episode_id": "ep_123",
                "scope": "cluster",
                "raw_speaker": "Speaker 2",
                "resolved_name": "Sav",
                "status": "human_verified",
                "confidence": 1.0,
            }
        ]
    }
    cand_file.write_text(json.dumps(existing), encoding="utf-8")

    rescan.queue_speaker_review_candidate(
        episode_id="ep_123",
        raw_speaker="Speaker 2",
        proposed_name="Angela",
        verdict={
            "model": "gemini-decision-1",
            "action": "human_review",
            "same_speaker": 0.63,
            "audio_is_clean": 0.82,
            "context_supports": 0.55,
            "crosstalk_detected": False,
            "priority": "high",
            "reason": "borderline_voice_match",
        },
        acoustic_similarity=0.59,
        candidates_path=cand_file,
        dry_run=False,
    )
    overlay = CandidateOverlay(json.loads(cand_file.read_text(encoding="utf-8")))
    # Human-verified "Sav" MUST win over newly queued pending Angela review!
    assert overlay.get_effective_speaker("ep_123", "Speaker 2") == "Sav"
