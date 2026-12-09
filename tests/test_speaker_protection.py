"""Permanent regression tests guaranteeing human speaker corrections can NEVER be overwritten
and every automated speaker-label change (or blocked overwrite) is logged."""
from __future__ import annotations

import json
import sys
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts import build_transcripts_index as bti
from scripts.speaker_protection import (
    load_protected_overrides,
    protect_and_log_episode_speakers,
    save_human_override,
)


def test_human_cluster_and_segment_overrides_survive_rerun_and_log_blocked_overwrite(tmp_path: Path):
    ov_path = tmp_path / "speaker_overrides.json"
    cand_path = tmp_path / "speaker_candidates.json"
    audit_path = tmp_path / "speaker_label_audit.jsonl"

    # Human corrects Speaker 1 -> Angela (cluster) and turn index 1 -> Logan (segment)
    save_human_override("20261208_testEp", raw_speaker="Speaker 1", resolved_name="Angela", overrides_path=ov_path)
    save_human_override(
        "20261208_testEp",
        segment_idx=1,
        start_sec=12.0,
        end_sec=18.0,
        resolved_name="Logan",
        overrides_path=ov_path,
    )

    existing_segments = [
        {"start": 0.0, "end": 5.0, "speaker": "Angela", "raw_speaker": "Speaker 1", "speaker_verified": True, "text": "Hi"},
        {"start": 12.0, "end": 18.0, "speaker": "Logan", "raw_speaker": "Speaker 2", "speaker_verified": True, "text": "Hey"},
        {"start": 20.0, "end": 25.0, "speaker": "Speaker 3", "text": "Unverified turn"},
    ]

    # Automated re-run tries to overwrite everything with fresh raw labels / wrong guesses
    incoming_segments = [
        {"start": 0.0, "end": 5.0, "speaker": "Speaker 1", "text": "Hi"},
        {"start": 12.2, "end": 18.1, "speaker": "WrongPerson", "text": "Hey"},  # slight timestamp jitter!
        {"start": 20.0, "end": 25.0, "speaker": "Oor", "text": "Unverified turn"},  # valid automated rename
    ]

    res = protect_and_log_episode_speakers(
        "20261208_testEp",
        incoming_segments,
        existing_segments=existing_segments,
        actor="test_automated_rerun",
        overrides_path=ov_path,
        candidates_path=cand_path,
        audit_log_path=audit_path,
    )

    # Human corrections MUST survive and remain locked
    assert incoming_segments[0]["speaker"] == "Angela"
    assert incoming_segments[0]["speaker_verified"] is True
    assert incoming_segments[0]["attribution"]["method"] == "human_verified"

    assert incoming_segments[1]["speaker"] == "Logan"
    assert incoming_segments[1]["speaker_verified"] is True
    assert incoming_segments[1]["attribution"]["method"] == "human_verified"

    # Unverified automated label change is allowed AND logged
    assert incoming_segments[2]["speaker"] == "Oor"
    assert res["blocked_overwrites"] == 2
    assert res["automated_changes"] == 1
    assert res["audit_written"] == 3

    log_lines = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    actions = [row["action"] for row in log_lines]
    assert actions.count("blocked_overwrite_preserved_human") == 2
    assert actions.count("automated_change") == 1
    auto_entry = next(r for r in log_lines if r["action"] == "automated_change")
    assert auto_entry["old_speaker"] == "Speaker 3"
    assert auto_entry["new_speaker"] == "Oor"
    assert auto_entry["actor"] == "test_automated_rerun"


def test_timestamp_lock_survives_segment_reindexing(tmp_path: Path):
    ov_path = tmp_path / "speaker_overrides.json"
    audit_path = tmp_path / "speaker_label_audit.jsonl"

    save_human_override(
        "20261208_reindex",
        segment_idx=0,
        start_sec=50.0,
        end_sec=56.0,
        resolved_name="Angela",
        overrides_path=ov_path,
    )
    # Re-diarization inserted an earlier turn, shifting index 0 -> index 1
    incoming = [
        {"start": 10.0, "end": 14.0, "speaker": "Speaker 9", "text": "New intro"},
        {"start": 50.2, "end": 55.9, "speaker": "Speaker 4", "text": "Angela speaking"},
    ]
    protect_and_log_episode_speakers(
        "20261208_reindex",
        incoming,
        actor="rediarize_worker",
        overrides_path=ov_path,
        candidates_path=tmp_path / "none.json",
        audit_log_path=audit_path,
    )
    assert incoming[1]["speaker"] == "Angela"
    assert incoming[1]["speaker_verified"] is True


def test_build_transcripts_index_preserves_existing_human_verified_segments(tmp_path: Path, monkeypatch):
    ep_dir = tmp_path / "episodes"
    ep_dir.mkdir()
    summary_path = tmp_path / "summary.json"
    ov_path = tmp_path / "speaker_overrides.json"
    audit_path = tmp_path / "speaker_label_audit.jsonl"

    # Prior episode on disk already has a human-verified correction
    prior = {
        "release_tag": "20261208_idx",
        "title": "Test Ep",
        "speakers": ["Angela", "Speaker 2"],
        "segments": [
            {"start": 1.0, "end": 4.0, "speaker": "Angela", "speaker_verified": True, "attribution": {"method": "human_verified"}, "text": "Line 1"},
            {"start": 5.0, "end": 9.0, "speaker": "Speaker 2", "text": "Line 2"},
        ],
    }
    (ep_dir / "20261208_idx.json").write_text(json.dumps(prior), encoding="utf-8")

    monkeypatch.setattr(bti, "EPISODES_DIR", ep_dir)
    monkeypatch.setattr(bti, "DIST_EPISODES_DIR", tmp_path / "no_dist" / "episodes")
    monkeypatch.setattr(bti, "SUMMARY_INDEX_PATH", summary_path)
    monkeypatch.setattr(bti, "DIST_SUMMARY_INDEX_PATH", tmp_path / "no_dist" / "summary.json")
    monkeypatch.setattr(
        bti,
        "load_protected_overrides",
        lambda: load_protected_overrides(overrides_path=ov_path, candidates_path=tmp_path / "none.json"),
    )
    orig_protect = bti.protect_and_log_episode_speakers
    monkeypatch.setattr(
        bti,
        "protect_and_log_episode_speakers",
        lambda tag, segs, **kw: orig_protect(
            tag,
            segs,
            overrides_path=ov_path,
            candidates_path=tmp_path / "none.json",
            audit_log_path=audit_path,
            **kw,
        ),
    )

    # Fresh download from GitHub Release tries to reset Speaker 1 back to generic "Speaker 1"
    fresh_ep = {
        "release_tag": "20261208_idx",
        "title": "Test Ep",
        "segments": [
            {"start": 1.0, "end": 4.0, "speaker": "Speaker 1", "text": "Line 1"},
            {"start": 5.0, "end": 9.0, "speaker": "Speaker 2", "text": "Line 2"},
        ],
    }
    ep_count, _ = bti._write_summary_and_episodes([fresh_ep])
    assert ep_count == 1

    saved = json.loads((ep_dir / "20261208_idx.json").read_text(encoding="utf-8"))
    assert saved["segments"][0]["speaker"] == "Angela"
    assert saved["segments"][0]["speaker_verified"] is True
    assert "Angela" in saved["speakers"]
    assert audit_path.exists()
    assert "blocked_overwrite_preserved_human" in audit_path.read_text(encoding="utf-8")
