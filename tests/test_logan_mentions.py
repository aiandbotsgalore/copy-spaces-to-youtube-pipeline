import json
import sys
import tempfile
import unittest
from pathlib import Path

BASE_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = BASE_DIR / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import build_logan_mentions as builder
import tag_logan_mentions as tagger


class TestLoganMentionsPipeline(unittest.TestCase):
    def test_zero_false_positive_deletion_and_timestamp_clamping(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ep_dir = root / "episodes"
            out_dir = root / "out"
            ep_dir.mkdir()

            ep1 = {
                "title": "Test Space Alpha",
                "segments": [
                    {"start": -5.0, "end": -1.0, "speaker": "Angela", "text": "Logan Paul is on TV."},
                    {"start": 10.0, "end": 5.0, "speaker": "Angela", "text": "And Logan told me yesterday."},
                    {"start": 90.0, "end": 95.0, "speaker": "Speaker 2", "text": "Hey Logan!"},
                ],
            }
            (ep_dir / "20260714_ep1.json").write_text(json.dumps(ep1), encoding="utf-8")

            summary = [
                {
                    "release_tag": "20260714_ep1",
                    "title": "Test Space Alpha",
                    "published_at": "2026-07-14T20:00:00Z",
                    "audio_url": "https://example.com/ep1.mp3",
                    "audio_parts": [
                        {"part": 1, "label": "Part 1", "audio_url": "https://example.com/p1.mp3", "start_sec": 0, "end_sec": 36000}
                    ],
                }
            ]
            summary_path = root / "summary.json"
            summary_path.write_text(json.dumps(summary), encoding="utf-8")

            manifest = builder.build_logan_mentions_index(
                episodes_dir=ep_dir,
                summary_path=summary_path,
                candidates_path=root / "none_cands.json",
                overrides_path=root / "none_ov.json",
                out_dir=out_dir,
                thread_gap_sec=45.0,
            )

            self.assertEqual(manifest["total_hits"], 3)
            self.assertEqual(manifest["total_threads"], 2)
            self.assertEqual(manifest["room_episode_counts"]["absent_named_roster"], 1)
            self.assertEqual(manifest["priority_slice_file"], "not_in_room.json")
            self.assertTrue((out_dir / "not_in_room.json").is_file())

            shard = json.loads((out_dir / "2026-07.json").read_text(encoding="utf-8"))
            self.assertEqual(shard[0]["s"], 0.0)
            self.assertEqual(shard[0]["h"][1]["s"], 10.0)
            self.assertEqual(shard[0]["h"][1]["e"], 10.0)
            self.assertTrue(shard[1]["gr"])
            self.assertEqual(manifest["episodes"]["20260714_ep1"]["ap"][0]["part"], 1)

    def test_unidentified_roster_separated_from_absent_named_and_overlay_hydrated(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ep_dir = root / "episodes"
            out_dir = root / "out"
            ep_dir.mkdir()

            ep_unid = {
                "title": "Unlabeled Room",
                "diarization_status": "not_performed",
                "segments": [
                    {"start": 1.0, "end": 4.0, "speaker": "Speaker 1", "text": "Did Logan say that?"}
                ],
            }
            ep_overlay = {
                "title": "Overlay Room",
                "segments": [
                    {"start": 1.0, "end": 4.0, "speaker": "Speaker 1", "text": "Earlier we were talking about the clip."},
                    {"start": 5.0, "end": 9.0, "speaker": "Speaker 1", "text": "Logan wasn't here last night."},
                    {"start": 10.0, "end": 13.0, "speaker": "Speaker 2", "text": "Right, nobody told him."},
                ],
            }
            (ep_dir / "20260801_unid.json").write_text(json.dumps(ep_unid), encoding="utf-8")
            (ep_dir / "20260802_ov.json").write_text(json.dumps(ep_overlay), encoding="utf-8")

            cands = {
                "candidates": [
                    {
                        "id": "c1",
                        "episode_id": "20260802_ov",
                        "raw_speaker": "Speaker 1",
                        "resolved_name": "Sav",
                        "scope": "cluster",
                        "status": "human_verified",
                    }
                ]
            }
            cands_path = root / "cands.json"
            cands_path.write_text(json.dumps(cands), encoding="utf-8")

            manifest = builder.build_logan_mentions_index(
                episodes_dir=ep_dir,
                summary_path=root / "none_sum.json",
                candidates_path=cands_path,
                overrides_path=root / "none_ov.json",
                out_dir=out_dir,
            )

            self.assertEqual(manifest["room_episode_counts"]["unidentified_roster"], 1)
            self.assertEqual(manifest["room_episode_counts"]["absent_named_roster"], 1)
            shard = json.loads((out_dir / "2026-08.json").read_text(encoding="utf-8"))
            ov_thread = next(t for t in shard if t["ep"] == "20260802_ov")
            self.assertEqual(ov_thread["sp"], ["Sav"])
            # Surrounding before/after context lines and context-aware audio boundaries
            self.assertEqual(len(ov_thread.get("px", [])), 1)
            self.assertEqual(len(ov_thread.get("nx", [])), 1)
            self.assertLessEqual(ov_thread["as"], 1.0)
            self.assertGreaterEqual(ov_thread["ae"], 13.0)
            # Raw episode untouched
            raw_after = json.loads((ep_dir / "20260802_ov.json").read_text(encoding="utf-8"))
            self.assertEqual(raw_after["segments"][1]["speaker"], "Speaker 1")

    def test_shard_splitting_and_regroup_safe_ai_tag_lookup(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ep_dir = root / "episodes"
            out_dir = root / "out"
            ep_dir.mkdir()

            segs = [
                {"start": float(i * 100), "end": float(i * 100 + 5), "speaker": "Angela", "text": f"Logan mention {i}."}
                for i in range(6)
            ]
            (ep_dir / "20260901_big.json").write_text(json.dumps({"title": "Big", "segments": segs}), encoding="utf-8")

            manifest = builder.build_logan_mentions_index(
                episodes_dir=ep_dir,
                summary_path=root / "none_sum.json",
                candidates_path=root / "none_cands.json",
                overrides_path=root / "none_ov.json",
                out_dir=out_dir,
                max_threads_per_shard=2,
            )

            m_entry = manifest["months"][0]
            self.assertEqual(len(m_entry["files"]), 3)
            self.assertEqual(m_entry["files"], ["2026-09_p01.json", "2026-09_p02.json", "2026-09_p03.json"])

            tags_map = {
                "20260901_big:OLD_ID": {
                    "r": "about_logan",
                    "t": "claim_or_story",
                    "s": "Claim about Logan.",
                    "hk": ["20260901_big:0"],
                }
            }
            pending = tagger.select_priority_threads(out_dir, wave="wave1", tags_map=tags_map)
            self.assertEqual(len(pending), 5)

    def test_giant_unsplit_block_marks_approximate_timing_and_preserves_aliases(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ep_dir = root / "episodes"
            out_dir = root / "out"
            ep_dir.mkdir()

            filler_a = "word " * 250  # 1250 chars
            filler_b = "more " * 300  # 1500 chars
            giant_text = f"{filler_a}First Angela claimed Logan hid the clip. {filler_b}Later she insisted Logan called twice."
            ep = {
                "title": "Giant Unsplit Space",
                "segments": [
                    {"start": 120.0, "end": 480.0, "speaker": "Angela", "text": giant_text}
                ],
            }
            (ep_dir / "20260215_giant.json").write_text(json.dumps(ep), encoding="utf-8")

            manifest = builder.build_logan_mentions_index(
                episodes_dir=ep_dir,
                summary_path=root / "none_sum.json",
                candidates_path=root / "none_cands.json",
                overrides_path=root / "none_ov.json",
                out_dir=out_dir,
            )

            self.assertEqual(manifest["total_hits"], 2)
            self.assertEqual(manifest["total_threads"], 2)
            self.assertEqual(manifest["approx_timing_threads"], 2)

            shard = json.loads((out_dir / "2026-02.json").read_text(encoding="utf-8"))
            self.assertTrue(shard[0].get("apx"))
            self.assertTrue(shard[1].get("apx"))
            # Neither timestamp is fabricated; both keep the real 120.0 start
            self.assertEqual(shard[0]["s"], 120.0)
            self.assertEqual(shard[1]["s"], 120.0)
            # Both excerpts actually contain "Logan"
            self.assertIn("Logan", shard[0]["h"][0]["tx"])
            self.assertIn("Logan", shard[1]["h"][0]["tx"])
            # First hit retains canonical key; second hit maps via id_aliases.json
            self.assertEqual(shard[0]["h"][0]["k"], "20260215_giant:120000")
            self.assertEqual(shard[1]["h"][0]["pk"], "20260215_giant:120000")
            aliases = json.loads((out_dir / "id_aliases.json").read_text(encoding="utf-8"))["aliases"]
            self.assertEqual(aliases[shard[1]["h"][0]["k"]], "20260215_giant:120000")

            # Tagger snippet ALWAYS includes Logan even when originally past char 1250
            ep_cache = {}
            snip = tagger._format_thread_snippet(
                shard[0], manifest["episodes"]["20260215_giant"], episodes_dir=ep_dir, ep_cache=ep_cache
            )
            self.assertIn("Logan", snip)

            # Truncated v1 tag detection flags this cached tag for regeneration
            stale_v1 = {
                "20260215_giant:120000": {
                    "r": "about_logan",
                    "t": "casual_neutral",
                    "s": "No mention of Logan in this excerpt.",
                    "hk": ["20260215_giant:120000"],
                }
            }
            affected = tagger.find_truncated_or_broken_threads(out_dir, stale_v1, episodes_dir=ep_dir)
            self.assertGreaterEqual(len(affected), 1)
            self.assertTrue(tagger.is_invalid_summary("No mention of Logan in this excerpt."))

            # Quota guard raises FreeQuotaExhaustedError on HTTP 402
            with self.assertRaises(tagger.FreeQuotaExhaustedError):
                tagger._check_quota_error(402, "insufficient_quota")


if __name__ == "__main__":
    unittest.main()
