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

            # All 3 mentions kept (including "Logan Paul")
            self.assertEqual(manifest["total_hits"], 3)
            # First two grouped into 1 thread (10s <= 45s); third is separate thread (90s - 10s > 45s)
            self.assertEqual(manifest["total_threads"], 2)
            # Angela is named and Logan isn't in speaker roster -> absent_named_roster
            self.assertEqual(manifest["room_episode_counts"]["absent_named_roster"], 1)

            shard = json.loads((out_dir / "2026-07.json").read_text(encoding="utf-8"))
            self.assertEqual(shard[0]["s"], 0.0)
            self.assertEqual(shard[0]["h"][1]["s"], 10.0)
            self.assertEqual(shard[0]["h"][1]["e"], 10.0)  # clamped end >= start
            self.assertTrue(shard[1]["gr"])  # "Hey Logan!" flagged as greeting_only
            self.assertEqual(manifest["episodes"]["20260714_ep1"]["ap"][0]["part"], 1)

    def test_unidentified_roster_separated_from_absent_named_and_overlay_hydrated(self):
        with tempfile.TemporaryDirectory() as td:
            root = Path(td)
            ep_dir = root / "episodes"
            out_dir = root / "out"
            ep_dir.mkdir()

            # Un-diarized / generic-only episode -> unidentified_roster
            ep_unid = {
                "title": "Unlabeled Room",
                "diarization_status": "not_performed",
                "segments": [
                    {"start": 1.0, "end": 4.0, "speaker": "Speaker 1", "text": "Did Logan say that?"}
                ],
            }
            # Episode where CandidateOverlay hydrates Speaker 1 -> Sav (absent_named_roster)
            ep_overlay = {
                "title": "Overlay Room",
                "segments": [
                    {"start": 5.0, "end": 9.0, "speaker": "Speaker 1", "text": "Logan wasn't here last night."}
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
            # Raw episode file remained untouched on disk
            raw_after = json.loads((ep_dir / "20260802_ov.json").read_text(encoding="utf-8"))
            self.assertEqual(raw_after["segments"][0]["speaker"], "Speaker 1")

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

            # Simulate an already-cached AI tag matching by member hit key even if thread id changed
            tags_map = {
                "20260901_big:OLD_ID": {
                    "r": "about_logan",
                    "t": "claim_or_story",
                    "s": "Claim about Logan.",
                    "hk": ["20260901_big:0"],
                }
            }
            pending = tagger.select_priority_threads(out_dir, wave="wave1", tags_map=tags_map)
            # 6 total threads - 1 already matched via hit key = 5 pending
            self.assertEqual(len(pending), 5)


if __name__ == "__main__":
    unittest.main()
