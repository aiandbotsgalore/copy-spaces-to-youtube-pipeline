"""Permanent tests for self-reporting Health Sentinel plain-language alerts across all 4 core areas."""
from __future__ import annotations

import json
import sys
from datetime import datetime, timedelta, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts.health_sentinel import (
    audit_recent_speaker_labels,
    build_four_area_summary,
    render_plain_language_note,
)


def test_speaker_audit_flags_zero_named_and_speaker_explosion(tmp_path: Path):
    ep_dir = tmp_path / "episodes"
    ep_dir.mkdir()
    audit_log = tmp_path / "speaker_label_audit.jsonl"

    # Episode 1: 60 turns, 0 named speakers
    (ep_dir / "20261208_ep_zero.json").write_text(
        json.dumps({"segments": [{"speaker": f"Speaker {i % 3 + 1}", "text": "hi"} for i in range(60)]}),
        encoding="utf-8",
    )
    # Episode 2: 60 turns, 25 distinct generic speakers (speaker explosion) + 1 named
    (ep_dir / "20261207_ep_explode.json").write_text(
        json.dumps(
            {
                "segments": [{"speaker": "Angela", "text": "hi"}]
                + [{"speaker": f"Speaker {i % 25 + 1}", "text": "hi"} for i in range(59)]
            }
        ),
        encoding="utf-8",
    )
    # Episode 3: clean episode
    (ep_dir / "20261206_ep_clean.json").write_text(
        json.dumps({"segments": [{"speaker": "Logan" if i % 2 == 0 else "Angela", "text": "hi"} for i in range(60)]}),
        encoding="utf-8",
    )
    audit_log.write_text(
        json.dumps({"action": "automated_change", "turns": 4}) + "\n"
        + json.dumps({"action": "blocked_overwrite_preserved_human", "turns": 2}) + "\n",
        encoding="utf-8",
    )

    res = audit_recent_speaker_labels(ep_dir, limit=10, audit_log_path=audit_log)
    assert res["checked_recent_episodes"] == 3
    assert res["zero_named_episodes"] == ["20261208_ep_zero"]
    assert len(res["speaker_explosion_episodes"]) == 1
    assert res["speaker_explosion_episodes"][0]["episode"] == "20261207_ep_explode"
    assert res["recent_automated_label_changes"] == 4
    assert res["recent_human_labels_protected"] == 2


def test_plain_language_note_reports_what_broke_and_why(tmp_path: Path):
    now = datetime(2026, 12, 8, 20, 0, 0, tzinfo=timezone.utc)
    stale_time = (now - timedelta(hours=18)).isoformat()
    latest = {
        "auto": {"name": "Auto-Detect & Ingest Spaces", "conclusion": "success", "updated_at": stale_time},
        "ingest": {"name": "Ingest Space", "conclusion": "failure", "updated_at": now.isoformat()},
        "kaggle": {"name": "Batch Transcribe Queue (Kaggle GPU T4 x2)", "conclusion": "failure", "updated_at": now.isoformat()},
    }
    ts_path = tmp_path / "transcription_status.json"
    ts_path.write_text(json.dumps({"recent_untranscribed_count": 3}), encoding="utf-8")

    areas = build_four_area_summary(
        latest_by_workflow=latest,
        transcript_audit={"on_disk_transcripts": 927},
        speaker_audit={
            "zero_named_episodes": ["20261208_ep_zero"],
            "speaker_explosion_episodes": [],
            "recent_automated_label_changes": 5,
            "recent_human_labels_protected": 3,
        },
        transcription_status_path=ts_path,
        now_utc=now,
    )
    assert areas["tracking"]["status"] == "warning"
    assert areas["downloading"]["status"] == "broken"
    assert areas["transcribing"]["status"] == "broken"
    assert areas["speaker_labels"]["status"] == "warning"

    note = render_plain_language_note({
        "overall_status": "DEGRADED",
        "timestamp": now.isoformat(),
        "four_areas": areas,
        "speaker_labels_audit": {"recent_automated_label_changes": 5, "recent_human_labels_protected": 3},
        "triaged_failures": [],
    })
    assert "What Broke and Why" in note
    assert "Downloading (BROKEN)" in note
    assert "Transcribing (BROKEN)" in note
    assert "0 named speakers" in note
    assert "3 human-corrected turn(s) protected" in note
