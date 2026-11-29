import datetime
import json
import sys
import unittest
from pathlib import Path
from unittest.mock import patch

try:
    import torch  # Load torch DLLs on Windows before soundfile/numpy extensions
except Exception:
    pass
import numpy as np

BASE_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = BASE_DIR / "scripts"
SPACES_DIR = BASE_DIR / "spaces" / "zerogpu-transcriber"
for p in (str(BASE_DIR), str(SCRIPTS_DIR), str(SPACES_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import batch_transcribe_queue as queue_mod
import cloud_transcribe_client as client_mod
import spacepipe_transcribe_core as core


class TestCloudPipelineUpgrades(unittest.TestCase):
    def test_music_loop_demotion_preserves_large_real_marathons(self):
        """Demote 24/7 music streams by title while keeping large real multi-part shows prioritized."""
        self.assertTrue(queue_mod.is_music_loop_title("24_7_WANT_A_SLOT_DM_US_MUSIC_TILL_NEXT_SHOW_SPACES_TOKEN_LIVE"))
        self.assertTrue(queue_mod.is_music_loop_title("24/7 Chill Beats Radio Loop"))
        self.assertFalse(queue_mod.is_music_loop_title("But_why"))
        self.assertFalse(queue_mod.is_music_loop_title("Interview_w_an_Idiot_Savant._Who_s_the_fool_now"))
        self.assertFalse(queue_mod.is_music_loop_title("i_wana_know_what_love_is"))

        releases = [
            {
                "id": 1,
                "tag_name": "20261125_1NgyBENnpqyMkz",
                "name": "24_7_WANT_A_SLOT_DM_US_MUSIC_TILL_NEXT_SHOW_SPACES_TOKEN_LIVE",
                "published_at": "2026-11-28T12:00:00Z",
                "assets": [
                    {"name": "20261125_1NgyBENnpqyMkz_Part1.mp3", "size": 3454000000}
                ],
            },
            {
                "id": 2,
                "tag_name": "20261125_1gqMbdPonlbpYV",
                "name": "But_why",
                "published_at": "2026-11-28T01:20:00Z",
                "assets": [
                    {"name": "20261125_1gqMbdPonlbpYV_But_why_Part1.mp3", "size": 700000000},
                    {"name": "20261125_1gqMbdPonlbpYV_But_why_Part2.mp3", "size": 656000000},
                ],
            },
            {
                "id": 3,
                "tag_name": "20261104_1QnmnMQeNoWkKJ",
                "name": "i_wana_know_what_love_is",
                "published_at": "2026-11-04T10:00:00Z",
                "assets": [
                    {"name": f"part{i}.mp3", "size": 650000000} for i in range(1, 6)
                ],
            },
        ]
        analysis = queue_mod.analyze_releases(releases, since_date="2026-10-27")
        recent_tags = [x["tag"] for x in analysis["recent_untranscribed"]]
        ordered_tags = [x["tag"] for x in analysis["untranscribed"]]

        self.assertIn("20261125_1gqMbdPonlbpYV", recent_tags)
        self.assertIn("20261104_1QnmnMQeNoWkKJ", recent_tags)
        self.assertNotIn("20261125_1NgyBENnpqyMkz", recent_tags)
        self.assertEqual(ordered_tags[-1], "20261125_1NgyBENnpqyMkz")

    def test_lock_staleness_guard(self):
        now = datetime.datetime(2026, 11, 28, 12, 0, 0, tzinfo=datetime.timezone.utc)
        fresh = {"worker_id": "w1", "started_at": "2026-11-28T09:30:00+00:00"}
        stale = {"worker_id": "w1", "started_at": "2026-11-28T07:59:00+00:00"}
        self.assertFalse(client_mod.is_lock_stale(fresh, stale_hours=4.0, now_utc=now))
        self.assertTrue(client_mod.is_lock_stale(stale, stale_hours=4.0, now_utc=now))
        self.assertTrue(client_mod.is_lock_stale({}, stale_hours=4.0, now_utc=now))

    def test_multipart_asset_sorting_excludes_clips(self):
        mock_release = {
            "id": 42,
            "name": "But_why",
            "published_at": "2026-11-28T01:20:29Z",
            "body": "",
            "assets": [
                {"name": "0h10m12s_clip.mp3", "browser_download_url": "https://example.com/clip.mp3"},
                {"name": "20261125_1gqMbdPonlbpYV_But_why_Part2.mp3", "browser_download_url": "https://example.com/part2.mp3"},
                {"name": "20261125_1gqMbdPonlbpYV_But_why_Part1.mp3", "browser_download_url": "https://example.com/part1.mp3"},
            ],
        }

        class _FakeResp:
            def __init__(self, payload):
                self._payload = json.dumps(payload).encode("utf-8")
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self):
                return self._payload

        with patch("urllib.request.urlopen", return_value=_FakeResp(mock_release)):
            details = client_mod.fetch_release_details("o/r", "20261125_1gqMbdPonlbpYV")
        self.assertEqual(
            details["audio_urls"],
            ["https://example.com/part1.mp3", "https://example.com/part2.mp3"],
        )

    def test_pcm_exact_duration_and_word_split(self):
        samples = np.zeros(16000 * 12 + 8000, dtype=np.float32)
        self.assertAlmostEqual(core.compute_pcm_duration_sec(samples, 16000), 12.5)

        seg = {
            "start": 0.0,
            "end": 14.0,
            "speaker": "Speaker 1",
            "text": "Spider -Man is great. What do you think?",
            "words": [
                {"word": "Spider", "start": 0.0, "end": 0.8},
                {"word": "-Man", "start": 0.81, "end": 1.3},
                {"word": "is", "start": 1.35, "end": 1.6},
                {"word": "great.", "start": 1.65, "end": 3.2},
                {"word": "What", "start": 5.0, "end": 5.4},
                {"word": "do", "start": 5.45, "end": 5.7},
                {"word": "you", "start": 5.75, "end": 6.0},
                {"word": "think?", "start": 6.05, "end": 14.0},
            ],
        }
        split = core.split_multi_turn_segments([seg], max_dur=12.0, min_pause=0.35)
        self.assertEqual(len(split), 2)
        self.assertEqual(split[0]["text"], "Spider-Man is great.")
        self.assertEqual(split[1]["text"], "What do you think?")

    def test_micro_cluster_reconciliation_and_iou_preservation(self):
        # 25 members on axis 0 (major A), 25 members on axis 1 (major B)
        # + 3-turn tiny fragment near axis 0 (sim ~ 0.90 >= 0.45 -> merge)
        # + 6-turn fragment with sim ~ 0.47 (< 0.52 strict -> keep isolated!)
        emb_a = np.tile(np.array([1.0, 0.0, 0.0], dtype=np.float32), (25, 1))
        emb_b = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (25, 1))
        tiny_a = np.tile(np.array([0.9, 0.1, 0.42], dtype=np.float32), (3, 1))
        med_split = np.tile(np.array([0.47, 0.0, 0.88], dtype=np.float32), (6, 1))
        mat = np.vstack([emb_a, emb_b, tiny_a, med_split])
        mat = mat / np.linalg.norm(mat, axis=1, keepdims=True)
        members = {
            1: list(range(0, 25)),
            2: list(range(25, 50)),
            3: list(range(50, 53)),
            4: list(range(53, 59)),
        }
        merged = core.reconcile_micro_clusters(members, mat)
        self.assertIn(1, merged)
        self.assertEqual(len(merged[1]), 28)
        self.assertNotIn(3, merged)
        self.assertIn(4, merged)

        orig = [
            {"start": 10.0, "end": 15.0, "speaker": "Logan", "speaker_verified": True, "attribution": {"method": "human_verified"}},
            {"start": 16.0, "end": 20.0, "speaker": "Speaker 2"},
        ]
        updated = [
            {"start": 10.2, "end": 14.9, "speaker": "Speaker 9"},
            {"start": 16.0, "end": 20.0, "speaker": "Alana"},
        ]
        preserved = core.preserve_verified_by_iou(orig, updated, iou_threshold=0.80)
        self.assertEqual(preserved[0]["speaker"], "Logan")
        self.assertTrue(preserved[0]["speaker_verified"])
        self.assertEqual(preserved[1]["speaker"], "Alana")

    def test_speechbrain_and_batched_whisper_imports(self):
        from speechbrain.inference.speaker import EncoderClassifier
        from faster_whisper import BatchedInferencePipeline
        self.assertIsNotNone(EncoderClassifier)
        self.assertIsNotNone(BatchedInferencePipeline)

    def test_github_release_dot_normalization_and_checkpoint_isolation(self):
        self.assertTrue(client_mod._is_lock_asset_name(".transcribing.lock"))
        self.assertTrue(client_mod._is_lock_asset_name("default.transcribing.lock"))
        self.assertTrue(client_mod._is_lock_asset_name("spacepipe.transcribing.lock"))
        self.assertFalse(client_mod._is_lock_asset_name("transcript.json"))

        self.assertEqual(client_mod._parse_checkpoint_part_index(".part1.checkpoint.json"), 1)
        self.assertEqual(client_mod._parse_checkpoint_part_index("default.part2.checkpoint.json"), 2)
        self.assertEqual(client_mod._parse_checkpoint_part_index("spacepipe.part3.checkpoint.json"), 3)
        self.assertIsNone(client_mod._parse_checkpoint_part_index("episode.json"))

        now_iso = datetime.datetime.now(datetime.timezone.utc).isoformat()
        releases = [
            {
                "tag_name": "20261125_ep_partial",
                "name": "Partial_Checkpointed_Episode",
                "published_at": "2026-11-28T02:00:00Z",
                "assets": [
                    {"name": "20261125_ep_partial.mp3", "size": 50_000_000},
                    {"name": "default.transcribing.lock", "size": 140, "updated_at": now_iso},
                    {"name": "default.part1.checkpoint.json", "size": 25_000},
                ],
            }
        ]
        res = queue_mod.analyze_releases(releases, since_date="2026-10-27")
        self.assertEqual(len(res["untranscribed"]), 1)
        self.assertTrue(res["untranscribed"][0]["is_locked"])
        self.assertEqual(len(res["transcribed"]), 0)

    def test_worker_graceful_max_hours_cutoff_exits_cleanly(self):
        import cloud_gpu_worker as worker_mod
        releases = [
            {
                "id": 101,
                "tag_name": "20261128_ep1",
                "name": "Episode_One",
                "published_at": "2026-11-28T02:00:00Z",
                "assets": [{"name": "20261128_ep1.mp3", "size": 50_000_000}],
            }
        ]
        with patch.object(queue_mod, "fetch_all_releases", return_value=releases), \
             patch.object(worker_mod, "run_worker_smoke_test"), \
             patch.object(worker_mod, "load_batched_whisper_model", return_value=object()), \
             patch.object(worker_mod, "process_episode_gpu") as mock_proc, \
             patch.object(worker_mod.time, "monotonic", side_effect=[100.0, 100.0 + 36000.0]), \
             patch.object(sys, "argv", ["cloud_gpu_worker.py", "--allow-cpu", "--max-hours", "9.0"]):
            worker_mod.main()
            mock_proc.assert_not_called()

    def test_decode_audio_16k_mono_handles_non_utf8_ffmpeg_stderr(self):
        import tempfile, soundfile as sf
        import transcribe_and_diarize as diar_mod

        def fake_run(cmd, **kwargs):
            self.assertEqual(kwargs.get("errors"), "replace")
            wav_p = Path(cmd[-1])
            sf.write(str(wav_p), np.zeros(1600, dtype=np.float32), 16000)
            class _R:
                returncode = 0
                stdout = ""
                stderr = "Title: bad\ufffdtag"
            return _R()

        with tempfile.TemporaryDirectory() as td:
            mp3 = Path(td) / "test.mp3"
            mp3.write_bytes(b"ID3")
            with patch.object(diar_mod.subprocess, "run", side_effect=fake_run):
                arr, wav_p, tmp_d = diar_mod._decode_audio_16k_mono(mp3)
                try:
                    self.assertIsNotNone(arr)
                    self.assertEqual(len(arr), 1600)
                finally:
                    if tmp_d:
                        import shutil
                        shutil.rmtree(tmp_d, ignore_errors=True)

    def test_batched_whisper_oom_retry_catches_lazy_generator_error(self):
        import types
        import transcribe_and_diarize as diar_mod
        calls = []

        class FakeBatched:
            def __init__(self, model=None):
                pass
            def transcribe(self, inp, **kwargs):
                bs = kwargs.get("batch_size")
                calls.append(bs)
                def _gen():
                    if bs == 12:
                        raise RuntimeError("CUDA failed with error out of memory")
                    yield types.SimpleNamespace(start=0.0, end=1.5, text="Hello world", words=[])
                return _gen(), {"lang": "en"}

        fake_fw = types.SimpleNamespace(BatchedInferencePipeline=FakeBatched)
        with patch.dict(sys.modules, {"faster_whisper": fake_fw}):
            segs, info = diar_mod._run_batched_or_seq_whisper(object(), np.zeros(1600, dtype=np.float32), "cuda", 5)
        self.assertEqual(calls, [12, 8])
        self.assertEqual(len(segs), 1)
        self.assertEqual(segs[0].text, "Hello world")

    def test_many_to_one_multi_cluster_biometric_labeling_and_words_sync(self):
        import tempfile, torch
        import transcribe_and_diarize as diar_mod

        logan_vec = np.zeros(192, dtype=np.float32)
        logan_vec[0] = 1.0
        other_vec = np.zeros(192, dtype=np.float32)
        other_vec[1] = 1.0

        with tempfile.TemporaryDirectory() as td:
            prof_path = Path(td) / "voice_profiles.json"
            prof_path.write_text(json.dumps({
                "profiles": {
                    "Logan": {
                        "identity_verified": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": logan_vec.tolist(),
                    },
                    "Oor": {
                        "identity_verified": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": other_vec.tolist(),
                    },
                }
            }), encoding="utf-8")

            class FakeClassifier:
                def encode_batch(self, wav_batch, wav_lens=None):
                    # Return Logan-like embedding for every sample
                    b = wav_batch.shape[0]
                    out = torch.zeros((b, 1, 192), dtype=torch.float32)
                    out[:, 0, 0] = 1.0
                    return out

            pcm = np.ones(16000 * 40, dtype=np.float32) * 0.1
            segs = [
                {
                    "start": 36000.0, "end": 36006.0, "speaker": "Speaker 1",
                    "text": "One two three four five six seven eight",
                    "words": [{"word": "One", "start": 36000.0, "end": 36001.0, "confidence": 0.95, "speaker": "Speaker 1"}],
                },
                {
                    "start": 36020.0, "end": 36026.0, "speaker": "Chunk2_Speaker 3",
                    "text": "Two two three four five six seven eight",
                    "words": [{"word": "Two", "start": 36020.0, "end": 36021.0, "confidence": 0.95, "speaker": "Chunk2_Speaker 3"}],
                },
            ]
            with patch.object(diar_mod, "_get_speechbrain_encoder", return_value=FakeClassifier()), \
                 patch.object(torch.cuda, "is_available", return_value=False):
                # Point default profiles lookup via cwd / monkeypatching Path.exists or call acoustically + resolve
                orig_cwd = Path.cwd()
                import os
                os.chdir(td)
                try:
                    resolved, mappings = diar_mod.resolve_speakers_intelligently(
                        segs, predecoded_audio=pcm, time_offset=36000.0
                    )
                finally:
                    os.chdir(orig_cwd)
            self.assertEqual(mappings.get("Speaker 1"), "Logan")
            self.assertEqual(mappings.get("Chunk2_Speaker 3"), "Logan")
            self.assertEqual(resolved[0]["speaker"], "Logan")
            self.assertEqual(resolved[1]["speaker"], "Logan")
            self.assertEqual(resolved[0]["words"][0]["speaker"], "Logan")
            self.assertEqual(resolved[1]["words"][0]["speaker"], "Logan")


if __name__ == "__main__":
    unittest.main()
