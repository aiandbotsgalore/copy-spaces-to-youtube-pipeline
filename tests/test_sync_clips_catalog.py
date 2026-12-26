import json
import sys
from pathlib import Path

import pytest

SCRIPTS_DIR = Path(__file__).resolve().parent.parent / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import clip_schema
import find_and_cut_best_clips as clipper
import sync_clips_catalog as sync_cat
import sync_clips_to_r2 as sync_r2


def test_clip_schema_excludes_test_and_music_loops():
    assert clip_schema.is_excluded_clip_episode("20260202_1770117309", "xW_.") is True
    assert clip_schema.is_excluded_clip_episode("20260904_1NGaroeWObQJj", "1 minute of Motivational Music played 60x") is True
    assert clip_schema.is_excluded_clip_episode("20261205_abc", "24/7 Chill Radio Loop") is True
    assert clip_schema.is_excluded_clip_episode("20261205_short", "Real Title", duration_sec=12.0) is True
    assert clip_schema.is_excluded_clip_episode("20261205_real", "The Great UFO Debate", duration_sec=3600.0) is False


def test_clip_schema_normalizes_ms_timestamps_and_viral_scores():
    clip = {
        "start_seconds": 5042593.0,
        "end_seconds": 5073453.0,
        "duration": 30860.0,
    }
    clip_schema.normalize_clip_timestamps(clip)
    assert clip["start_seconds"] == pytest.approx(5042.59, abs=0.05)
    assert clip["end_seconds"] == pytest.approx(5073.45, abs=0.05)
    assert clip["duration"] == pytest.approx(30.86, abs=0.05)
    assert clip_schema.normalize_viral_score(95) == 9.5
    assert clip_schema.normalize_viral_score(8) == 8


def test_sync_clips_catalog_reads_all_part_jsons_and_never_matches_full_episode_mp3(tmp_path):
    ep_dir = tmp_path / "episodes"
    ep_dir.mkdir()
    (ep_dir / "20260910_1vJpPNdrvgbJE.json").write_text(
        json.dumps({
            "segments": [
                {"start": 100.0, "end": 140.0, "speaker": "Logan", "text": "Part one funny story about aliens."},
                {"start": 36200.0, "end": 36250.0, "speaker": "Angela", "text": "Part two hilarious comeback on stage."},
            ]
        }),
        encoding="utf-8",
    )

    releases = [
        # Excluded 6s test release must never enter catalog
        {
            "tag_name": "20260202_1770117309",
            "name": "xW_.",
            "published_at": "2026-02-02T12:00:00Z",
            "assets": [
                {"name": "00m12s_Fake_Clip.mp3", "browser_download_url": "https://gh/fake.mp3"},
            ],
        },
        # Multi-part release with TWO *_clips.json files and a full-episode MP3
        {
            "tag_name": "20260910_1vJpPNdrvgbJE",
            "name": "God Sauce Gathers Shut Up Material",
            "published_at": "2026-09-10T12:00:00Z",
            "assets": [
                {"name": "20260910_1vJpPNdrvgbJE_Part1.mp3", "size": 500_000_000, "browser_download_url": "https://gh/full_p1.mp3"},
                {"name": "01m40s_Part_One_Story.mp3", "size": 500_000, "browser_download_url": "https://gh/01m40s_Part_One_Story.mp3"},
                {"name": "10h03m20s_Part_Two_Comeback.mp3", "size": 500_000, "browser_download_url": "https://gh/10h03m20s_Part_Two_Comeback.mp3"},
                {"name": "Part1_clips.json", "size": 500, "browser_download_url": "https://gh/Part1_clips.json"},
                {"name": "Part2_clips.json", "size": 500, "browser_download_url": "https://gh/Part2_clips.json"},
            ],
        },
        # Newer release whose clip starts at 00m02s — must NOT match the full-episode MP3
        {
            "tag_name": "20261205_1newest",
            "name": "Brand New Space",
            "published_at": "2026-12-05T12:00:00Z",
            "assets": [
                {"name": "20261205_1newest_Full.mp3", "size": 200_000_000, "browser_download_url": "https://gh/full_new.mp3"},
                {"name": "00m02s_Cold_Open.mp3", "size": 400_000, "browser_download_url": "https://gh/00m02s_Cold_Open.mp3"},
                {"name": "20261205_1newest_clips.json", "size": 400, "browser_download_url": "https://gh/new_clips.json"},
            ],
        },
    ]

    remote_jsons = {
        "https://gh/Part1_clips.json": [
            {
                "title": "Part One Story",
                "category": "Wild Stories",
                "start_seconds": 100.0,
                "end_seconds": 140.0,
                "duration": 40.0,
                "speakers": ["S", "p", "e", "a", "k", "e", "r", " ", "1"],
                "viral_score": 90,
                "reason": "Hilarious opening story",
                "transcript_snippet": "Part one funny story about aliens.",
                "file_path": "01m40s_Part_One_Story.mp3",
            }
        ],
        "https://gh/Part2_clips.json": [
            {
                "title": "Part Two Comeback",
                "category": "Humor & Banter",
                "start_seconds": 36200.0,
                "end_seconds": 36250.0,
                "duration": 50.0,
                "speakers": ["Speaker 2"],
                "viral_score": 9,
                "reason": "Sharp comeback in part 2",
                "transcript_snippet": "Part two hilarious comeback on stage.",
                "file_path": "10h03m20s_Part_Two_Comeback.mp3",
            }
        ],
        "https://gh/new_clips.json": [
            {
                "title": "Cold Open",
                "category": "Golden Quotes",
                "start_seconds": 2.0,
                "end_seconds": 32.0,
                "duration": 30.0,
                "speakers": ["Logan Black"],
                "viral_score": 8,
                "reason": "Punchy intro",
                "transcript_snippet": "Welcome to the show.",
                "file_path": "nonexistent_filename.mp3",
            }
        ],
    }

    catalog, stats = sync_cat.build_synced_catalog(
        releases=releases,
        existing_clips=[],
        summary_by_tag={},
        episodes_dir=ep_dir,
        fetch_remote_json_fn=lambda url: remote_jsons[url],
    )

    # Excluded xW_. dropped; all 3 real clips kept (including Part 2!)
    assert len(catalog) == 3
    assert stats["excluded_releases"] == 1

    # Deterministic order: 2026-12-05 first, then 2026-09-10 sorted chronologically (100s before 36200s)
    assert [c["release_tag"] for c in catalog] == [
        "20261205_1newest",
        "20260910_1vJpPNdrvgbJE",
        "20260910_1vJpPNdrvgbJE",
    ]
    assert catalog[0]["source_release_url"] == "https://gh/00m02s_Cold_Open.mp3"
    assert catalog[0]["speakers"] == ["Logan"]
    assert catalog[0]["episode_date"] == "2026-12-05"

    # Part 1 & Part 2 both present, speakers refreshed from transcript, 90 -> 9
    assert catalog[1]["start_seconds"] == 100.0
    assert catalog[1]["speakers"] == ["Logan"]
    assert catalog[1]["viral_score"] == 9
    assert catalog[2]["start_seconds"] == 36200.0
    assert catalog[2]["speakers"] == ["Angela"]
    assert all(c.get("id") for c in catalog)


def test_r2_sync_uses_source_release_url_and_never_leaves_dead_r2_links():
    clip_uploaded = {
        "release_tag": "20261205_ep1",
        "title": "Clip A",
        "source_release_url": "https://github.com/o/r/releases/download/20261205_ep1/01m00s_A.mp3",
        "file_path": "https://github.com/o/r/releases/download/20261205_ep1/01m00s_A.mp3",
        "download_url": "https://github.com/o/r/releases/download/20261205_ep1/01m00s_A.mp3",
    }
    clip_missing_on_r2 = {
        "release_tag": "20261205_ep1",
        "title": "Clip B",
        "source_release_url": "https://github.com/o/r/releases/download/20261205_ep1/02m00s_B.mp3",
        "file_path": "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/02m00s_B.mp3",
        "download_url": "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/02m00s_B.mp3",
    }

    urls = sync_r2.resolve_upload_source_urls(
        "02m00s_B.mp3",
        clip_missing_on_r2,
        "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev",
        {},
    )
    assert urls == ["https://github.com/o/r/releases/download/20261205_ep1/02m00s_B.mp3"]

    catalog = [clip_uploaded, clip_missing_on_r2]
    sync_r2.promote_verified_r2_urls(
        catalog,
        {"01m00s_A.mp3": "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/01m00s_A.mp3"},
    )
    assert catalog[0]["file_path"].startswith("https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/")
    assert catalog[0]["source_release_url"].startswith("https://github.com/")
    # Missing clip falls back to live GitHub source_release_url instead of staying a 404 R2 URL
    assert catalog[1]["file_path"] == clip_missing_on_r2["source_release_url"]


def test_multipart_selection_and_timestamp_mapping():
    assets = [
        {"name": "20261202_ep_Part3.mp3", "size": 100},
        {"name": "05m00s_Clip.mp3", "size": 50},
        {"name": "20261202_ep_Part1.mp3", "size": 300},
        {"name": "20261202_ep_Part2.mp3", "size": 300},
    ]
    parts = clipper.select_episode_mp3_assets(assets)
    assert [p["name"] for p in parts] == [
        "20261202_ep_Part1.mp3",
        "20261202_ep_Part2.mp3",
        "20261202_ep_Part3.mp3",
    ]
    boundaries = [
        (1, parts[0], 0.0, 36000.0),
        (2, parts[1], 36000.0, 36000.0),
        (3, parts[2], 72000.0, 12000.0),
    ]
    mapped = clipper.map_timestamp_to_audio_part(37250.0, 37300.0, boundaries)
    assert mapped is not None
    p_idx, p_asset, l_start, l_end, p_off = mapped
    assert p_idx == 2
    assert p_asset["name"] == "20261202_ep_Part2.mp3"
    assert l_start == 1250.0
    assert l_end == 1300.0
    assert p_off == 36000.0


def test_heuristic_title_never_starts_with_speaker_and_free_only_stops_cleanly(monkeypatch):
    segs = [
        {"start": 10.0, "end": 28.0, "speaker": "Speaker 1", "text": "haha this alien story is wild and crazy!"},
        {"start": 28.5, "end": 46.0, "speaker": "Speaker 2", "text": "no way that really happened lol!"},
    ]
    heur = clipper.extract_heuristic_highlights(segs, limit=1)
    assert len(heur) == 1
    assert not heur[0]["title"].lower().startswith("speaker")

    # With allow_heuristic_fallback=False, rate-limited providers must NOT fall back to heuristic
    monkeypatch.setattr(clipper, "call_highlight_discovery", lambda *a, **kw: [])
    clips, halted = clipper.discover_highlights_from_transcript(
        segs,
        limit=3,
        provider="free",
        allow_heuristic_fallback=False,
    )
    assert clips == []
    assert halted is True


def test_long_episode_stratifies_windows_across_full_timeline(monkeypatch):
    # Create a long synthetic transcript that produces > 12 windows
    segs = [
        {
            "start": float(i * 60),
            "end": float(i * 60 + 50),
            "speaker": "Logan",
            "text": f"Turn {i} " + ("long conversation text " * 25),
        }
        for i in range(600)
    ]
    seen_texts = []

    def fake_discover(text, **kwargs):
        seen_texts.append(text)
        # Pick the first timestamp mentioned in this window
        import re
        m = re.search(r"\[(\d+\.\d+)s\s*-", text)
        start = float(m.group(1)) if m else 0.0
        return [{
            "title": f"Moment at {int(start)}",
            "category": "Wild Stories",
            "start_seconds": start,
            "end_seconds": start + 45.0,
            "speakers": ["Logan"],
            "viral_score": 8,
            "reason": "Strong moment",
            "transcript_snippet": f"Turn {int(start // 60)}",
        }]

    monkeypatch.setattr(clipper, "call_highlight_discovery", fake_discover)
    monkeypatch.setattr(clipper.time, "sleep", lambda *a, **kw: None)
    clips, halted = clipper.discover_highlights_from_transcript(
        segs,
        limit=5,
        provider="free",
        allow_heuristic_fallback=False,
    )
    assert halted is False
    # Capped at max_windows_per_episode (default 8)
    assert len(seen_texts) <= clipper.get_config().max_windows_per_episode
    # Covers both beginning and end of the marathon timeline
    assert "[0.0s -" in seen_texts[0]
    assert "Turn 599" in seen_texts[-1]
    assert len(clips) == 5
    # Chronologically sorted
    starts = [c["start_seconds"] for c in clips]
    assert starts == sorted(starts)
    assert starts[-1] > 10000.0


def test_gemini_interactions_parser_and_decision_judge_prunes_runner_ups(monkeypatch, tmp_path):
    # Verify Interactions API output text extraction skips thought blocks
    resp = {
        "steps": [
            {"type": "thought", "signature": "abc"},
            {"type": "model_output", "content": [{"type": "text", "text": '{"clips": []}'}]},
        ]
    }
    assert clipper._extract_interactions_output_text(resp) == '{"clips": []}'

    work = tmp_path / "clips_out"
    (work / "Wild_Stories").mkdir(parents=True)
    mp3_a = work / "Wild_Stories" / "01m00s_Banger_aaaa11.mp3"
    mp3_b = work / "Wild_Stories" / "05m00s_Filler_bbbb22.mp3"
    mp3_c = work / "Wild_Stories" / "10m00s_Good_cccc33.mp3"
    for p in (mp3_a, mp3_b, mp3_c):
        p.write_bytes(b"ID3" + b"\x00" * 2048)

    candidates = [
        {"title": "Banger", "category": "Wild Stories", "start_seconds": 60.0, "end_seconds": 100.0, "viral_score": 8, "file_path": str(mp3_a), "transcript_snippet": "hilarious story"},
        {"title": "Filler", "category": "Wild Stories", "start_seconds": 300.0, "end_seconds": 340.0, "viral_score": 9, "file_path": str(mp3_b), "transcript_snippet": "can you hear me mic check"},
        {"title": "Good", "category": "Wild Stories", "start_seconds": 600.0, "end_seconds": 640.0, "viral_score": 8, "file_path": str(mp3_c), "transcript_snippet": "solid laugh"},
    ]

    scores_by_title = {
        "Banger": {"entertainment": 3.6, "audio_energy": 2.8, "works_standalone": 0.95, "not_filler": 0.98, "cat": "humor_banter", "conf": 0.85},
        "Filler": {"entertainment": 0.4, "audio_energy": 0.5, "works_standalone": 0.20, "not_filler": 0.10, "cat": "wild_stories", "conf": 0.60},
        "Good": {"entertainment": 2.4, "audio_energy": 1.8, "works_standalone": 0.80, "not_filler": 0.90, "cat": "golden_quotes", "conf": 0.72},
    }
    saw_audio = []

    def fake_post(url, headers, payload, **kwargs):
        assert url.endswith("/v1beta/decisions")
        blocks = payload["input"]
        saw_audio.append(any(b.get("type") == "audio" for b in blocks))
        txt = blocks[0]["text"]
        for k, v in scores_by_title.items():
            if f"Title: {k}\n" in txt:
                return {
                    "answers": {
                        "category": {"type": "choice", "choice": v["cat"], "confidence": v["conf"]},
                        "entertainment": {"type": "score", "score": v["entertainment"]},
                        "audio_energy": {"type": "score", "score": v["audio_energy"]},
                        "works_standalone": {"type": "noul", "noul": v["works_standalone"]},
                        "not_filler": {"type": "noul", "noul": v["not_filler"]},
                    }
                }, "ok"
        raise AssertionError("unexpected clip")

    monkeypatch.setattr(clipper, "_http_post_json", fake_post)
    winners = clipper.judge_and_select_clips_with_decisions(candidates, work, limit=2, api_key="test-key")
    assert all(saw_audio) and len(saw_audio) == 3
    assert [w["title"] for w in winners] == ["Banger", "Good"]
    assert winners[0]["category"] == "Humor & Banter"
    assert winners[0]["viral_score"] > winners[1]["viral_score"]
    assert winners[0]["decision_audio_judged"] is True
    # Runner-up MP3 deleted cleanly
    assert not mp3_b.exists()
    # Re-categorized winner moved to matching folder
    assert (work / "Humor_and_Banter" / mp3_a.name).is_file()


def test_sync_clips_catalog_preserves_calibrated_decision_scores(tmp_path):
    releases = [{
        "tag_name": "20261110_1ep",
        "name": "Test Show",
        "published_at": "2026-11-10T12:00:00Z",
        "assets": [
            {"name": "01m00s_Moment.mp3", "size": 200_000, "browser_download_url": "https://gh/01m00s_Moment.mp3"},
            {"name": "20261110_1ep_clips.json", "size": 500, "browser_download_url": "https://gh/clips.json"},
        ],
    }]
    remote_jsons = {
        "https://gh/clips.json": [{
            "title": "Moment",
            "category": "Wild Stories",
            "start_seconds": 60.0,
            "end_seconds": 100.0,
            "duration": 40.0,
            "speakers": ["Logan"],
            "viral_score": 9,
            "reason": "Old uncalibrated score",
            "transcript_snippet": "Some quote",
            "file_path": "01m00s_Moment.mp3",
        }]
    }
    existing = [{
        "release_tag": "20261110_1ep",
        "title": "Moment",
        "category": "Humor & Banter",
        "viral_score": 6.8,
        "decision_judge": "gemini-decision-1",
        "decision_audio_judged": True,
        "decision_breakdown": {"entertainment_0_4": 2.4},
        "file_path": "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/01m00s_Moment.mp3",
    }]
    catalog, _ = sync_cat.build_synced_catalog(
        releases=releases,
        existing_clips=existing,
        summary_by_tag={},
        episodes_dir=tmp_path,
        fetch_remote_json_fn=lambda url: remote_jsons[url],
    )
    assert len(catalog) == 1
    assert catalog[0]["viral_score"] == 6.8
    assert catalog[0]["category"] == "Humor & Banter"
    assert catalog[0]["decision_judge"] == "gemini-decision-1"
    assert catalog[0]["decision_audio_judged"] is True


def test_score_clip_uses_gemini_decision_2_and_falls_back_to_v1(monkeypatch):
    calls = []

    def fake_post(url, headers, payload, **kwargs):
        calls.append(payload["model"])
        if payload["model"] == "gemini-decision-2":
            return None, "http_404"
        return {
            "answers": {
                "category": {"type": "choice", "choice": "humor_banter", "confidence": 0.80},
                "entertainment": {"type": "score", "score": 3.0},
                "audio_energy": {"type": "score", "score": 2.0},
                "works_standalone": {"type": "noul", "noul": 0.85},
                "not_filler": {"type": "noul", "noul": 0.90},
            }
        }, "ok"

    monkeypatch.setattr(clipper, "GEMINI_DECISION_MODEL", "gemini-decision-2")
    monkeypatch.setattr(clipper, "_http_post_json", fake_post)
    res = clipper.score_clip_with_gemini_decisions(
        {"title": "Test Clip", "reason": "Funny", "transcript_snippet": "Haha great punchline"},
        api_key="test-key",
    )
    assert calls == ["gemini-decision-2", "gemini-decision-1"]
    assert res is not None
    assert res["decision_model"] == "gemini-decision-1"
    assert res["category"] == "Humor & Banter"
