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


def test_speaker_audit_separates_unenrolled_hosts_from_enrolled_failures(tmp_path: Path):
    ep_dir = tmp_path / "episodes"
    ep_dir.mkdir()
    summary = tmp_path / "transcripts_summary_index.json"
    summary.write_text(
        json.dumps([
            {"release_tag": "20261208_stranger", "host_handle": "MagicBawls"},
            {"release_tag": "20261207_logan_ok", "host_handle": "LoganBlack"},
        ]),
        encoding="utf-8",
    )
    # Unenrolled host with 3 generic speakers -> normal, not a pipeline failure
    (ep_dir / "20261208_stranger.json").write_text(
        json.dumps({"segments": [{"speaker": f"Speaker {i % 3 + 1}", "text": "hi"} for i in range(60)]}),
        encoding="utf-8",
    )
    # Enrolled host with named speakers -> healthy
    (ep_dir / "20261207_logan_ok.json").write_text(
        json.dumps({"segments": [{"speaker": "Logan" if i % 2 == 0 else "Speaker 2", "text": "hi"} for i in range(60)]}),
        encoding="utf-8",
    )

    audit = audit_recent_speaker_labels(ep_dir, limit=10, summary_path=summary)
    assert audit["zero_named_unenrolled_episodes"] == ["20261208_stranger"]
    assert audit["zero_named_enrolled_or_failed_episodes"] == []

    areas = build_four_area_summary(
        latest_by_workflow={},
        transcript_audit={"on_disk_transcripts": 2},
        speaker_audit=audit,
        transcription_status_path=tmp_path / "missing_status.json",
    )
    assert areas["speaker_labels"]["status"] == "ok"

    # Now add an enrolled-host episode that failed to name anyone -> MUST trigger warning!
    summary.write_text(
        json.dumps([
            {"release_tag": "20261209_logan_broken", "host_handle": "LoganBlack"},
            {"release_tag": "20261208_stranger", "host_handle": "MagicBawls"},
            {"release_tag": "20261207_logan_ok", "host_handle": "LoganBlack"},
        ]),
        encoding="utf-8",
    )
    (ep_dir / "20261209_logan_broken.json").write_text(
        json.dumps({"segments": [{"speaker": f"Speaker {i % 3 + 1}", "text": "hi"} for i in range(60)]}),
        encoding="utf-8",
    )
    audit2 = audit_recent_speaker_labels(ep_dir, limit=10, summary_path=summary)
    assert audit2["zero_named_enrolled_or_failed_episodes"] == ["20261209_logan_broken"]
    areas2 = build_four_area_summary(
        latest_by_workflow={},
        transcript_audit={"on_disk_transcripts": 3},
        speaker_audit=audit2,
        transcription_status_path=tmp_path / "missing_status.json",
    )
    assert areas2["speaker_labels"]["status"] == "warning"


def test_stuck_lock_detection_ignores_active_jobs_and_flags_abandoned_claims(tmp_path: Path):
    from scripts.health_sentinel import classify_stuck_locks

    now = datetime(2026, 12, 17, 12, 0, 0, tzinfo=timezone.utc)

    def _rel(tag, hours_ago):
        ts = (now - timedelta(hours=hours_ago)).isoformat().replace("+00:00", "Z")
        return {"tag_name": tag, "html_url": f"https://x/{tag}",
                "assets": [{"name": "audio.mp3", "updated_at": ts}, {"name": "spacepipe.transcribing.lock", "updated_at": ts}]}

    releases = [
        _rel("20261213_abandoned", 2.0),   # old, nothing running -> stuck
        _rel("20261213_running", 2.0),     # old, but its transcribe job is active -> fine
        _rel("20261213_fresh", 0.25),      # just claimed -> fine
        {"tag_name": "20261213_nolock", "assets": [{"name": "audio.mp3", "updated_at": now.isoformat()}]},
    ]
    active = [{"name": "Transcribe or Re-Diarize Episode", "path": ".github/workflows/transcribe_episode.yml",
               "display_title": "Transcribe 20261213_running via modal"}]
    stuck = classify_stuck_locks(releases, active, now_utc=now)
    assert [s["tag"] for s in stuck] == ["20261213_abandoned"]

    # An active Kaggle batch can hold locks legitimately, but not past the hard 6h ceiling.
    kaggle_active = [{"name": "Batch Transcribe Queue (Kaggle GPU T4 x2)", "path": ".github/workflows/batch_transcribe_kaggle.yml",
                      "display_title": "Kaggle GPU T4 x2 Batch (22 episodes)"}]
    assert classify_stuck_locks(releases, kaggle_active, now_utc=now) == []
    assert [s["tag"] for s in classify_stuck_locks([_rel("20261210_ancient", 7.0)], kaggle_active, now_utc=now)] == ["20261210_ancient"]


def test_stuck_locks_raise_transcribing_warning(tmp_path: Path):
    areas = build_four_area_summary(
        latest_by_workflow={},
        transcript_audit={"on_disk_transcripts": 10},
        speaker_audit={},
        transcription_status_path=tmp_path / "missing.json",
        stuck_locks=[{"tag": "20261213_abandoned", "age_hours": 2.0, "html_url": "https://x"}],
    )
    assert areas["transcribing"]["status"] == "warning"
    assert "20261213_abandoned" in areas["transcribing"]["what_broke"]
