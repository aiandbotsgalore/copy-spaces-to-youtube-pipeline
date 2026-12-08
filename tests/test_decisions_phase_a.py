import json
import sys
from pathlib import Path

import pytest

BASE_DIR = Path(__file__).resolve().parent.parent
if str(BASE_DIR) not in sys.path:
    sys.path.insert(0, str(BASE_DIR))

from scripts import gemini_decisions_client as gdc
from scripts import extract_investigative_claims as eic
from scripts import build_contradiction_matrix as bcm


def test_build_input_blocks_and_extractors():
    blocks = gdc.build_input_blocks("hello", audio_bytes=b"ID3" + b"\x00" * 1024)
    assert len(blocks) == 2
    assert blocks[0] == {"type": "text", "text": "hello"}
    assert blocks[1]["type"] == "audio"
    assert blocks[1]["mime_type"] == "audio/mpeg"
    assert "data" in blocks[1]

    uri_blocks = gdc.build_input_blocks("hi", audio_uri="https://example.com/clip.mp3")
    assert uri_blocks[1]["uri"] == "https://example.com/clip.mp3"

    answers = {
        "flag": {"type": "noul", "noul": 0.87},
        "pillar": {"type": "choice", "choice": "disclosure_or_threat", "confidence": 0.91},
        "sev": {"type": "score", "score": 3.2},
    }
    assert gdc.get_noul(answers, "flag") == pytest.approx(0.87)
    assert gdc.get_choice(answers, "pillar") == ("disclosure_or_threat", pytest.approx(0.91))
    assert gdc.get_score(answers, "sev", max_level=4.0) == (pytest.approx(3.2), pytest.approx(0.8))


def test_extract_claims_decisions_triage_filters_drift_and_sarcasm(monkeypatch, tmp_path):
    ep_file = tmp_path / "20260701_test.json"
    ep_file.write_text(
        json.dumps({
            "release_tag": "20260701_test",
            "title": "Test Space",
            "published_at": "2026-07-01T12:00:00Z",
            "audio_url": "https://example.com/test.mp3",
            "segments": [
                {"start": 10.0, "end": 22.0, "speaker": "Angela", "text": "I never record private calls or share anything people tell me in confidence."},
                {"start": 50.0, "end": 62.0, "speaker": "Logan", "text": "Why did we stop being friends in July anyway?"},
                {"start": 90.0, "end": 100.0, "speaker": "Angela", "text": "Oh yeah sure I totally run a secret spy ring haha."},
            ],
        }),
        encoding="utf-8",
    )

    monkeypatch.setattr(eic, "load_gemini_api_key", lambda *a, **kw: "test-key")
    monkeypatch.setattr(eic, "slice_remote_audio_snippet", lambda *a, **kw: b"ID3" + b"\x00" * 1024)
    monkeypatch.setattr(
        eic,
        "call_investigative_extraction",
        lambda *a, **kw: {
            "claims": [
                {
                    "speaker": "Angela",
                    "exact_quote": "I never record private calls or share anything people tell me in confidence.",
                    "category": "Confidentiality & Accountability",
                    "why_it_matters": "Direct on-record confidentiality promise.",
                    "contradiction_candidate": True,
                    "time_window": "00:00:10",
                },
                {
                    "speaker": "Logan",
                    "exact_quote": "Why did we stop being friends in July anyway?",
                    "category": "General Admission",
                    "why_it_matters": "Friendship discussion.",
                    "contradiction_candidate": False,
                    "time_window": "00:00:50",
                },
                {
                    "speaker": "Angela",
                    "exact_quote": "Oh yeah sure I totally run a secret spy ring haha.",
                    "category": "Recording & Info Collection",
                    "why_it_matters": "Joke.",
                    "contradiction_candidate": False,
                    "time_window": "00:01:30",
                },
            ]
        },
    )

    def fake_decisions(blocks, questions, **kwargs):
        txt = blocks[0]["text"]
        assert any(b.get("type") == "audio" for b in blocks)
        quote_line = next((ln for ln in txt.splitlines() if ln.startswith("Candidate Quote:")), txt)
        if "never record private calls" in quote_line:
            return {
                "conduct_pillar": {"choice": "confidentiality_contradiction", "confidence": 0.94},
                "is_angela_conduct_focus": {"noul": 0.96},
                "literal_not_sarcasm": {"noul": 0.95},
                "archival_strength": {"score": 3.7},
                "speaker_bleed_risk": {"noul": 0.05},
            }
        if "stop being friends" in quote_line:
            return {
                "conduct_pillar": {"choice": "unrelated_or_drift", "confidence": 0.92},
                "is_angela_conduct_focus": {"noul": 0.12},
                "literal_not_sarcasm": {"noul": 0.90},
                "archival_strength": {"score": 1.2},
                "speaker_bleed_risk": {"noul": 0.05},
            }
        return {
            "conduct_pillar": {"choice": "info_accumulation", "confidence": 0.55},
            "is_angela_conduct_focus": {"noul": 0.65},
            "literal_not_sarcasm": {"noul": 0.10},
            "archival_strength": {"score": 1.0},
            "speaker_bleed_risk": {"noul": 0.10},
        }

    monkeypatch.setattr(eic, "call_gemini_decisions", fake_decisions)

    kept = eic.extract_claims_from_episode(ep_file, use_decisions=True, use_audio=True, include_drift=False)
    assert len(kept) == 1
    assert kept[0]["conduct_pillar"] == "confidentiality_contradiction"
    assert kept[0]["decision_triage"]["audio_verified"] is True
    assert kept[0]["archival_priority_score"] >= 8.5

    all_items = eic.extract_claims_from_episode(ep_file, use_decisions=True, use_audio=True, include_drift=True)
    assert len(all_items) == 3
    assert all_items[0]["archival_priority_score"] > all_items[-1]["archival_priority_score"]


def test_contradiction_matrix_decisions_prefilter_and_severity(monkeypatch):
    claim_a = {
        "episode_id": "ep_early",
        "segment_idx": 5,
        "date": "2026-05-01",
        "verbatim_quote": "I would never record a private phone call or leak someone's personal trauma.",
        "claim_summary": "Promised never to record calls or leak confidences.",
        "stance_polarity": "denial",
    }
    claim_b = {
        "episode_id": "ep_late",
        "segment_idx": 12,
        "date": "2026-09-15",
        "verbatim_quote": "I recorded every single call and I have receipts I will drop tonight.",
        "claim_summary": "Admitted recording calls and threatened disclosure.",
        "stance_polarity": "affirmation",
    }

    monkeypatch.setattr(
        bcm,
        "call_gemini_decisions",
        lambda blocks, questions, **kw: {
            "is_genuine_contradiction": {"noul": 0.94},
            "contradiction_type": {"choice": "standard_inversion", "confidence": 0.89},
            "documentary_severity": {"score": 3.8},
            "respects_ground_truth": {"noul": 0.97},
        },
    )
    res = bcm.call_decisions_cross_examination("Angela", "recording_calls", claim_a, claim_b, api_key="test-key")
    assert res is not None
    assert res["passed"] is True
    assert res["contradiction_type"] == "standard_inversion"
    assert res["documentary_severity_0_4"] == 3.8

    # Rejects ground-truth axiom violation (e.g. treating fundraiser messages as financial help)
    monkeypatch.setattr(
        bcm,
        "call_gemini_decisions",
        lambda blocks, questions, **kw: {
            "is_genuine_contradiction": {"noul": 0.80},
            "contradiction_type": {"choice": "narrative_shift", "confidence": 0.70},
            "documentary_severity": {"score": 2.0},
            "respects_ground_truth": {"noul": 0.15},
        },
    )
    bad = bcm.call_decisions_cross_examination("Angela", "eviction_fundraiser", claim_a, claim_b, api_key="test-key")
    assert bad is not None
    assert bad["passed"] is False
