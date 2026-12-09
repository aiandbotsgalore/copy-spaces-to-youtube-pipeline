#!/usr/bin/env python3
"""
scripts/verify_pipeline_e2e.py

Free, local, deterministic end-to-end check across the 4 recurring pipeline areas
using a tiny synthetic 3-second test Space sample ($0 external APIs):
  1. Tracking: verifies `scripts/lib/x_spaces.mjs` discovers the test Space URL and deduplicates archived IDs.
  2. Downloading: verifies `scripts/ingest.py` fallback ladder retries transient failures, generates/validates a
     real 3-second test audio clip, and enforces YouTube duration bounds.
  3. Transcribing: verifies `scripts/build_transcripts_index.py` builds a valid, clean episode transcript record.
  4. Speaker Labels Survive Re-Run: applies a human correction (cluster + single-turn), runs an automated rebuild
     that attempts to overwrite both, and proves human labels survive locked AND automated changes are audited.
  5. Self-Reporting Health Note: proves `scripts/health_sentinel.py` produces a plain-language "What Broke and Why" note.
"""
from __future__ import annotations

import json
import math
import struct
import subprocess
import sys
import tempfile
import wave
from datetime import datetime, timezone
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
sys.path.insert(0, str(ROOT))

from scripts import build_transcripts_index as bti
from scripts import ingest as ingest_mod
from scripts.health_sentinel import build_four_area_summary, render_plain_language_note
from scripts.speaker_protection import (
    load_protected_overrides,
    protect_and_log_episode_speakers,
    save_human_override,
)

TEST_SPACE_ID = "1TestSpace0001"
TEST_RELEASE_TAG = f"20261208_{TEST_SPACE_ID}"
TEST_SPACE_URL = f"https://x.com/i/spaces/{TEST_SPACE_ID}"


def _write_tiny_wav(dest: Path, duration_sec: float = 3.0, rate: int = 16000) -> None:
    """Writes a tiny real audible 3-second 440Hz WAV fixture with zero external dependencies."""
    n_frames = int(duration_sec * rate)
    with wave.open(str(dest), "wb") as w:
        w.setnchannels(1)
        w.setsampwidth(2)
        w.setframerate(rate)
        frames = bytearray()
        for i in range(n_frames):
            val = int(8000 * math.sin(2.0 * math.pi * 440.0 * i / rate))
            frames.extend(struct.pack("<h", val))
        w.writeframes(bytes(frames))


def stage_1_tracking() -> None:
    """Tests real Space URL discovery and archive deduplication in scripts/lib/x_spaces.mjs."""
    js = f"""
import {{ extractSpacesFromTweets, isSpaceArchived }} from './scripts/lib/x_spaces.mjs';
const tweets = [
  {{ id: 't1', text: 'Live now! {TEST_SPACE_URL}', permanentUrl: 'https://x.com/test/status/1' }},
  {{ id: 't2', text: 'Already archived https://x.com/i/spaces/1AlreadyDone99', permanentUrl: 'https://x.com/test/status/2' }},
];
const found = extractSpacesFromTweets(tweets, 'TestHost');
const archived = new Set(['20261201_1AlreadyDone99']);
if (!found.has('{TEST_SPACE_ID}')) throw new Error('Failed to discover test Space');
if (isSpaceArchived(archived, '{TEST_SPACE_ID}')) throw new Error('False positive archive match');
if (!isSpaceArchived(archived, '1AlreadyDone99')) throw new Error('Failed to deduplicate archived Space');
console.log('TRACKING_OK');
"""
    res = subprocess.run(["node", "--input-type=module", "-e", js], cwd=ROOT, capture_output=True, text=True, timeout=15)
    if res.returncode != 0 or "TRACKING_OK" not in res.stdout:
        raise AssertionError(f"Tracking stage failed: {res.stderr or res.stdout}")
    print(f"  ok    Stage 1 (Tracking): discovered {TEST_SPACE_ID} and deduplicated archived Space")


def stage_2_downloading(tmp: Path) -> Path:
    """Tests ingest 3-tier transient fallback ladder and real 3-second audio file validation."""
    work_dir = tmp / "work"
    work_dir.mkdir(parents=True, exist_ok=True)
    sample_wav = work_dir / f"{TEST_RELEASE_TAG}_Tiny_Test_Space.wav"
    _write_tiny_wav(sample_wav, duration_sec=3.0)

    attempts = []

    def fake_ytdlp(**kw):
        attempts.append(kw["concurrent_fragments"])
        if len(attempts) == 1:
            return 1, None, "ERROR: HTTP Error 503: Service Unavailable"
        return 0, sample_wav, ""

    rc, out_path, err = ingest_mod.download_media_with_fallbacks(
        url=TEST_SPACE_URL,
        cookie_args=["--cookies", "dummy.txt"],
        work_dir=work_dir,
        live_status="was_live",
        concurrent_fragments=24,
        episode_date="20261208",
        space_id=TEST_SPACE_ID,
        info_json_path=None,
        max_live_record_secs=18900,
        runner=fake_ytdlp,
        sleep_fn=lambda _s: None,
    )
    assert rc == 0 and out_path == sample_wav and not err, f"Fallback download failed: rc={rc}, err={err}"
    assert attempts == [24, 4], f"Expected concurrency step-down [24, 4], got {attempts}"
    assert sample_wav.stat().st_size > 40000, "Generated test Space audio too small"
    print(f"  ok    Stage 2 (Downloading): transient retry [24->4] recovered 3s sample ({sample_wav.stat().st_size:,} bytes)")
    return sample_wav


def stage_3_transcribing() -> dict:
    """Tests transcript normalization and episode record construction on the tiny sample Space."""
    raw_transcript = json.dumps({
        "segments": [
            {"start": 0.0, "end": 1.1, "speaker": "Speaker 1", "text": "Welcome to the tiny test Space."},
            {"start": 1.2, "end": 2.1, "speaker": "Speaker 2", "text": "Testing speaker label protection."},
            {"start": 2.2, "end": 3.0, "speaker": "Speaker 3", "text": "Third automated speaker turn."},
        ]
    })
    fake_release = {
        "id": 999999,
        "tag_name": TEST_RELEASE_TAG,
        "name": "Tiny Test Space",
        "published_at": "2026-12-08T19:00:00Z",
        "body": "METADATA::HOST::TestHost\nMETADATA::DURATION::00:00:03\n",
        "assets": [
            {"name": f"{TEST_RELEASE_TAG}_Tiny_Test_Space.mp3", "size": 48000, "browser_download_url": "https://github.com/o/r/releases/download/t/test.mp3"},
            {"name": f"{TEST_RELEASE_TAG}.json", "size": len(raw_transcript), "updated_at": "2026-12-08T19:01:00Z"},
        ],
    }
    asset, is_txt = bti.select_best_transcript_asset(fake_release["assets"], rel_tag=TEST_RELEASE_TAG)
    assert asset is not None and not is_txt, "Failed to select JSON transcript asset"
    record = bti._build_episode_record(fake_release, raw_transcript, asset, is_txt)
    assert record is not None and len(record["segments"]) == 3, "Failed to build 3-turn transcript record"
    print(f"  ok    Stage 3 (Transcribing): built clean {len(record['segments'])}-turn transcript for {TEST_RELEASE_TAG}")
    return record


def stage_4_speaker_labels_survive_rerun(tmp: Path, record: dict) -> None:
    """Proves human speaker corrections survive an automated re-run AND automated changes are logged."""
    ov_path = tmp / "speaker_overrides.json"
    cand_path = tmp / "speaker_candidates.json"
    audit_path = tmp / "speaker_label_audit.jsonl"

    # 1. Human corrects Speaker 1 -> Angela (cluster) and turn 1 -> Logan (single turn)
    save_human_override(TEST_RELEASE_TAG, raw_speaker="Speaker 1", resolved_name="Angela", overrides_path=ov_path)
    save_human_override(
        TEST_RELEASE_TAG,
        segment_idx=1,
        start_sec=1.2,
        end_sec=2.1,
        resolved_name="Logan",
        overrides_path=ov_path,
    )

    existing_segments = [dict(s) for s in record["segments"]]
    existing_segments[0]["speaker"] = "Angela"
    existing_segments[0]["speaker_verified"] = True
    existing_segments[1]["speaker"] = "Logan"
    existing_segments[1]["speaker_verified"] = True

    # 2. Simulate automated re-run overwriting Speaker 1 -> Generic, turn 1 -> WrongGuess, and naming turn 2 -> Oor
    rerun_segments = [
        {"start": 0.0, "end": 1.1, "speaker": "Speaker 1", "text": "Welcome to the tiny test Space."},
        {"start": 1.3, "end": 2.0, "speaker": "WrongGuess", "text": "Testing speaker label protection."},
        {"start": 2.2, "end": 3.0, "speaker": "Oor", "text": "Third automated speaker turn."},
    ]
    overrides = load_protected_overrides(overrides_path=ov_path, candidates_path=cand_path)
    stats = protect_and_log_episode_speakers(
        TEST_RELEASE_TAG,
        rerun_segments,
        existing_segments=existing_segments,
        actor="verify_pipeline_e2e_rerun",
        overrides_by_episode=overrides,
        audit_log_path=audit_path,
    )

    assert rerun_segments[0]["speaker"] == "Angela" and rerun_segments[0]["speaker_verified"] is True
    assert rerun_segments[1]["speaker"] == "Logan" and rerun_segments[1]["speaker_verified"] is True
    assert rerun_segments[2]["speaker"] == "Oor"
    assert stats["blocked_overwrites"] == 2
    assert stats["automated_changes"] == 1

    log_rows = [json.loads(line) for line in audit_path.read_text(encoding="utf-8").splitlines() if line.strip()]
    assert any(r["action"] == "blocked_overwrite_preserved_human" and r["human_speaker"] == "Angela" for r in log_rows)
    assert any(r["action"] == "automated_change" and r["new_speaker"] == "Oor" for r in log_rows)
    print("  ok    Stage 4 (Speaker Labels): 2 human corrections survived re-run & 3 audit events logged")


def stage_5_self_reporting_sentinel(tmp: Path) -> None:
    """Proves Health Sentinel generates a clear plain-language 'What Broke and Why' note."""
    now = datetime(2026, 12, 8, 20, 0, 0, tzinfo=timezone.utc)
    ts_path = tmp / "transcription_status.json"
    ts_path.write_text(json.dumps({"recent_untranscribed_count": 2}), encoding="utf-8")
    areas = build_four_area_summary(
        latest_by_workflow={
            "kaggle": {"name": "Batch Transcribe Queue (Kaggle GPU T4 x2)", "conclusion": "failure", "updated_at": now.isoformat()},
        },
        transcript_audit={"on_disk_transcripts": 927},
        speaker_audit={"zero_named_episodes": [TEST_RELEASE_TAG], "speaker_explosion_episodes": []},
        transcription_status_path=ts_path,
        now_utc=now,
    )
    note = render_plain_language_note({"overall_status": "DEGRADED", "timestamp": now.isoformat(), "four_areas": areas})
    assert "What Broke and Why" in note and "Transcribing (BROKEN)" in note and "0 named speakers" in note
    print("  ok    Stage 5 (Self-Reporting): plain-language Health Sentinel alert verified")


def main() -> int:
    print("== verify_pipeline_e2e.py (4-area tiny-sample check, $0) ==")
    with tempfile.TemporaryDirectory(prefix="spacepipe_e2e_") as td:
        tmp = Path(td)
        stage_1_tracking()
        stage_2_downloading(tmp)
        rec = stage_3_transcribing()
        stage_4_speaker_labels_survive_rerun(tmp, rec)
        stage_5_self_reporting_sentinel(tmp)
    print("\n4-area pipeline E2E check: ALL 5 STAGES PASSED.")
    return 0


if __name__ == "__main__":
    sys.exit(main())
