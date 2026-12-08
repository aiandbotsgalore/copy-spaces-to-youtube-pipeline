"""Unit tests for Phase C: Pre-Upload Junk Audio Screen (ingest.py) & Cached Transcript Quality Audit (health_sentinel.py)."""

from __future__ import annotations

import json
import os
import sys
from pathlib import Path
from unittest.mock import patch

ROOT = Path(__file__).resolve().parents[1]
if str(ROOT) not in sys.path:
    sys.path.insert(0, str(ROOT))
if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))

from scripts import gemini_decisions_client as gdc
from scripts import health_sentinel as sentinel
from scripts import ingest as ingest_mod

FAKE_SAMPLE_MP3 = b"ID3" + b"\x22" * 1024


def _parse_gh_outputs(path: Path) -> dict[str, str]:
    lines = path.read_text(encoding="utf-8").splitlines()
    out: dict[str, str] = {}
    i = 0
    while i < len(lines):
        if "<<" in lines[i]:
            k, delim = lines[i].split("<<", 1)
            i += 1
            vals = []
            while i < len(lines) and lines[i] != delim:
                vals.append(lines[i])
                i += 1
            out[k] = "\n".join(vals)
        i += 1
    return out


def test_screen_audio_for_junk_thresholds_and_fail_open(tmp_path):
    dummy_mp3 = tmp_path / "ep.mp3"
    dummy_mp3.write_bytes(FAKE_SAMPLE_MP3)

    # 1. >= 0.85 music_loop -> flagged as junk
    with patch.object(gdc, "build_early_middle_audio_sample", return_value=FAKE_SAMPLE_MP3), \
         patch.object(
             gdc,
             "call_gemini_decisions",
             return_value={
                 "is_junk_audio": {"noul": 0.93},
                 "audio_category": {"choice": "music_loop", "confidence": 0.95},
             },
         ):
        res = gdc.screen_audio_for_junk_with_decisions(dummy_mp3, title="Late Night Beats", duration_secs=3600.0, api_key="test-key")
    assert res["screened"] is True
    assert res["is_junk"] is True
    assert res["category"] == "music_loop"
    assert res["junk_confidence"] == 0.93

    # 2. 0.78 (< 0.85) -> NOT flagged as junk
    with patch.object(gdc, "build_early_middle_audio_sample", return_value=FAKE_SAMPLE_MP3), \
         patch.object(
             gdc,
             "call_gemini_decisions",
             return_value={
                 "is_junk_audio": {"noul": 0.78},
                 "audio_category": {"choice": "dead_air_or_silence", "confidence": 0.75},
             },
         ):
        res = gdc.screen_audio_for_junk_with_decisions(dummy_mp3, title="Quiet Start", duration_secs=600.0, api_key="test-key")
    assert res["screened"] is True
    assert res["is_junk"] is False

    # 3. API failure -> strictly fail-open (is_junk=False)
    with patch.object(gdc, "build_early_middle_audio_sample", return_value=FAKE_SAMPLE_MP3), \
         patch.object(gdc, "call_gemini_decisions", return_value=None):
        res = gdc.screen_audio_for_junk_with_decisions(dummy_mp3, api_key="test-key")
    assert res["screened"] is False
    assert res["is_junk"] is False

    # 4. Missing API key -> strictly fail-open
    res_no_key = gdc.screen_audio_for_junk_with_decisions(dummy_mp3, api_key="")
    assert res_no_key["is_junk"] is False
    assert res_no_key["reason"] == "missing_gemini_api_key"


def test_ingest_skips_upload_when_pre_upload_screen_flags_junk(tmp_path):
    gh_out = tmp_path / "gh_out.txt"
    quarantine = tmp_path / "quarantined_spaces.json"
    quarantine.write_text(json.dumps({"quarantined_spaces": []}), encoding="utf-8")

    cfg = ingest_mod.Config(
        work_dir=tmp_path / "work",
        queue_file=tmp_path / "batch_queue.txt",
        quarantine_file=quarantine,
        manual_release_tag="",
        manual_url="https://x.com/i/spaces/1junkSpace00001",
        record_live=False,
        audio_bitrate="128k",
        lame_quality="5",
        concurrent_fragments=8,
        encode_workers=2,
        max_duration_secs=36000,
        chunk_secs=36000,
        clean_work_dir=True,
        github_token="",
        github_repo="",
        screen_audio_quality=True,
        junk_confidence_threshold=0.85,
    )
    gh = ingest_mod.GitHubClient("", "")
    fake_mp3 = cfg.work_dir / "20261208_1junkSpace00001_MusicLoop.mp3"

    def fake_dl(**kwargs):
        cfg.work_dir.mkdir(parents=True, exist_ok=True)
        fake_mp3.write_bytes(FAKE_SAMPLE_MP3)
        return 0, fake_mp3, ""

    with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
         patch.object(ingest_mod, "probe_metadata", return_value=({"id": "1junkSpace00001", "live_status": "was_live", "title": "Music Loop"}, "")), \
         patch.object(ingest_mod, "git_tag_exists", return_value=False), \
         patch.object(ingest_mod, "run_ytdlp_download", side_effect=fake_dl), \
         patch.object(ingest_mod, "probe_duration_secs", return_value=900.0), \
         patch.object(
             ingest_mod,
             "screen_audio_pre_upload",
             return_value={
                 "screened": True,
                 "is_junk": True,
                 "category": "music_loop",
                 "junk_confidence": 0.94,
                 "reason": "flagged_music_loop",
             },
         ):
        rc = ingest_mod.process_url_ingest(cfg, gh)

    assert rc == 0
    assert not fake_mp3.exists()
    outputs = _parse_gh_outputs(gh_out)
    assert outputs["ingest_status"] == "screened_junk"
    assert outputs["junk_screened"] == "true"
    assert outputs["junk_category"] == "music_loop"
    assert outputs["needs_release_upload"] == "false"


def test_sentinel_cached_transcript_quality_audit_and_alert_threshold(tmp_path):
    ep_dir = tmp_path / "episodes"
    ep_dir.mkdir()
    cache_path = tmp_path / "cache" / "transcript_quality_audit.json"

    # 1. Clean episode
    (ep_dir / "20261208_ep_clean.json").write_text(
        json.dumps({
            "title": "Clean Conversation",
            "segments": [
                {"start": 0.0, "end": 12.0, "speaker": "Logan", "text": "Welcome back everyone, today we are walking through the timeline carefully and verifying each quote."},
                {"start": 12.0, "end": 25.0, "speaker": "Guest", "text": "Thanks for having me on the show, I brought the exact dates and notes from last summer."},
            ],
        }),
        encoding="utf-8",
    )
    # 2. Whisper hallucination loop episode (>= 0.75 -> triggers alert)
    (ep_dir / "20261208_ep_loop.json").write_text(
        json.dumps({
            "title": "Broken Loop Space",
            "segments": [
                {"start": float(i * 4), "end": float(i * 4 + 3), "speaker": "Speaker 1", "text": "Thank you for watching. Please subscribe."}
                for i in range(12)
            ],
        }),
        encoding="utf-8",
    )
    # 3. Borderline minor garble (< 0.75 -> recorded in cache, must NOT trigger alert)
    (ep_dir / "20261208_ep_borderline.json").write_text(
        json.dumps({
            "title": "Slightly Noisy Call",
            "segments": [
                {"start": 0.0, "end": 10.0, "speaker": "Speaker 1", "text": "Yeah the reception is cutting out a bit while driving down the highway tonight."}
                for _ in range(3)
            ],
        }),
        encoding="utf-8",
    )
    # 4. Empty / truncated episode (deterministic catch without API call)
    (ep_dir / "20261208_ep_empty.json").write_text(
        json.dumps({"title": "Empty Space", "segments": []}),
        encoding="utf-8",
    )

    api_calls = []

    def fake_decisions(input_blocks, questions, **kwargs):
        txt = input_blocks[0]["text"]
        api_calls.append(txt)
        if "ep_loop" in txt:
            return {
                "quality_category": {"choice": "whisper_hallucination_loop", "confidence": 0.96},
                "needs_retranscription": {"noul": 0.91},
            }
        if "ep_borderline" in txt:
            return {
                "quality_category": {"choice": "garbled_nonsense", "confidence": 0.61},
                "needs_retranscription": {"noul": 0.62},
            }
        return {
            "quality_category": {"choice": "clean", "confidence": 0.95},
            "needs_retranscription": {"noul": 0.04},
        }

    with patch.object(gdc, "call_gemini_decisions", side_effect=fake_decisions):
        first = sentinel.audit_recent_transcript_quality(
            episodes_dir=ep_dir,
            cache_path=cache_path,
            max_new_audits=10,
            alert_threshold=0.75,
            api_key="test-key",
        )

    assert first["cached_audited_total"] == 4
    assert first["newly_audited_this_run"] == 4
    assert len(api_calls) == 3  # empty episode caught deterministically
    # Only ep_empty (0.98) and ep_loop (0.91) cross >= 0.75; ep_borderline (0.62) must NOT alert!
    flagged_tags = {item["release_tag"] for item in first["flagged_for_retranscription"]}
    assert flagged_tags == {"20261208_ep_empty", "20261208_ep_loop"}
    assert first["counts_by_category"]["clean"] == 1
    assert first["counts_by_category"]["whisper_hallucination_loop"] == 1
    assert first["counts_by_category"]["garbled_nonsense"] == 1
    assert first["counts_by_category"]["truncated_or_empty"] == 1

    # Second run with unchanged files must hit cache 100% (0 API calls!)
    with patch.object(gdc, "call_gemini_decisions", side_effect=AssertionError("Cache should prevent re-auditing")):
        second = sentinel.audit_recent_transcript_quality(
            episodes_dir=ep_dir,
            cache_path=cache_path,
            max_new_audits=10,
            alert_threshold=0.75,
            api_key="test-key",
        )
    assert second["newly_audited_this_run"] == 0
    assert second["flagged_count"] == 2


def test_sentinel_writes_transcript_quality_into_pipeline_health_and_alerts(tmp_path, monkeypatch):
    health_file = tmp_path / "pipeline_health.json"
    monkeypatch.setattr(sentinel, "HEALTH_OUT", health_file)

    fake_quality = {
        "cached_audited_total": 12,
        "newly_audited_this_run": 1,
        "alert_threshold": 0.75,
        "flagged_count": 1,
        "flagged_for_retranscription": [
            {
                "release_tag": "20261208_bad_ep",
                "title": "Bad Ep",
                "category": "whisper_hallucination_loop",
                "category_confidence": 0.94,
                "needs_retranscription": 0.89,
                "segment_count": 40,
                "audited_at": "2026-12-08T18:00:00Z",
            }
        ],
        "counts_by_category": {
            "clean": 11,
            "whisper_hallucination_loop": 1,
            "garbled_nonsense": 0,
            "wrong_language_or_music": 0,
            "truncated_or_empty": 0,
        },
    }

    discord_calls = []

    with patch.object(sentinel, "audit_voice_profiles", return_value={"total": 14, "enrolled": 14, "status": "healthy"}), \
         patch.object(sentinel, "fetch_live_release_count", return_value=100), \
         patch.object(sentinel, "audit_transcript_coverage", return_value={"on_disk_transcripts": 100, "indexed_transcripts": 100, "expected_releases_live": 100, "gap_estimate": 0}), \
         patch.object(sentinel, "audit_recent_transcript_quality", return_value=fake_quality), \
         patch.object(sentinel.urllib.request, "urlopen", side_effect=OSError("offline test")), \
         patch.object(sentinel, "send_discord_alert", side_effect=lambda *a, **kw: discord_calls.append(a) or True):
        report = sentinel.run_sentinel(discord_webhook="https://discord.example/hook")

    assert report["overall_status"] == "DEGRADED"
    assert report["transcript_quality"]["flagged_count"] == 1
    written = json.loads(health_file.read_text(encoding="utf-8"))
    assert written["transcript_quality"]["flagged_for_retranscription"][0]["release_tag"] == "20261208_bad_ep"
    assert len(discord_calls) == 1
    assert "Transcript Retranscription Alert" in discord_calls[0][1]
