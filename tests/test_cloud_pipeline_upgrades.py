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
                {"name": "20261125_1gqMbdPonlbpYV_But_why_Part10.mp3", "browser_download_url": "https://example.com/part10.mp3"},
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
            [
                "https://example.com/part1.mp3",
                "https://example.com/part2.mp3",
                "https://example.com/part10.mp3",
            ],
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
        # + 3-turn tiny fragment near axis 0 with sim ~ 0.480 in [0.45, 0.52) -> merge into A
        # + 6-turn fragment with sim ~ 0.47 (< 0.52 strict -> keep isolated!)
        # + 2-turn ambiguous fragment equidistant between A and B (margin 0.0 < min_margin -> keep isolated!)
        emb_a = np.tile(np.array([1.0, 0.0, 0.0], dtype=np.float32), (25, 1))
        emb_b = np.tile(np.array([0.0, 1.0, 0.0], dtype=np.float32), (25, 1))
        tiny_a = np.tile(np.array([0.48, 0.0, 0.877], dtype=np.float32), (3, 1))
        med_split = np.tile(np.array([0.47, 0.0, 0.88], dtype=np.float32), (6, 1))
        tiny_ambig = np.tile(np.array([0.70, 0.70, 0.14], dtype=np.float32), (2, 1))
        mat = np.vstack([emb_a, emb_b, tiny_a, med_split, tiny_ambig])
        mat = mat / np.linalg.norm(mat, axis=1, keepdims=True)
        members = {
            1: list(range(0, 25)),
            2: list(range(25, 50)),
            3: list(range(50, 53)),
            4: list(range(53, 59)),
            5: list(range(59, 61)),
        }
        merged = core.reconcile_micro_clusters(members, mat)
        self.assertIn(1, merged)
        self.assertEqual(len(merged[1]), 28)
        self.assertNotIn(3, merged)
        self.assertIn(4, merged)
        self.assertIn(5, merged)

        orig = [
            {"start": 10.0, "end": 15.0, "speaker": "Logan", "speaker_verified": True, "attribution": {"method": "human_verified"}},
            {"start": 16.0, "end": 20.0, "speaker": "Speaker 2"},
        ]
        updated = [
            {
                "start": 10.2, "end": 14.9, "speaker": "Speaker 9",
                "words": [{"word": "Hi", "start": 10.2, "end": 11.0, "speaker": "Speaker 9"}],
            },
            {"start": 16.0, "end": 20.0, "speaker": "Alana"},
        ]
        preserved = core.preserve_verified_by_iou(orig, updated, iou_threshold=0.80)
        self.assertEqual(preserved[0]["speaker"], "Logan")
        self.assertTrue(preserved[0]["speaker_verified"])
        self.assertEqual(preserved[0]["words"][0]["speaker"], "Logan")
        self.assertEqual(updated[0]["words"][0]["speaker"], "Speaker 9")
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
        clock = {"calls": 0}

        def fake_monotonic():
            clock["calls"] += 1
            return 100.0 if clock["calls"] == 1 else (100.0 + 36000.0)

        with patch.object(queue_mod, "fetch_all_releases", return_value=releases), \
             patch.object(worker_mod, "run_worker_smoke_test"), \
             patch.object(worker_mod, "load_batched_whisper_model", return_value=object()), \
             patch.object(worker_mod, "process_episode_gpu") as mock_proc, \
             patch.object(worker_mod.time, "monotonic", side_effect=fake_monotonic), \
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
                    if bs == 24:
                        raise RuntimeError("CUDA failed with error out of memory")
                    yield types.SimpleNamespace(start=0.0, end=1.5, text="Hello world", words=[])
                return _gen(), {"lang": "en"}

        fake_fw = types.SimpleNamespace(BatchedInferencePipeline=FakeBatched)
        with patch.dict(sys.modules, {"faster_whisper": fake_fw}):
            segs, info = diar_mod._run_batched_or_seq_whisper(object(), np.zeros(1600, dtype=np.float32), "cuda", 1)
        self.assertEqual(calls, [24, 16])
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
                        "sample_audio_url_cdn": "https://example.com/logan_master.mp3",
                    },
                    "Oor": {
                        "identity_verified": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": other_vec.tolist(),
                        "sample_audio_url_cdn": "https://example.com/oor_master.mp3",
                    },
                    "NoAudioRef": {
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

    def test_process_episode_gpu_failure_releases_lock_and_cleans_prefetch(self):
        import shutil, tempfile
        import cloud_gpu_worker as worker_mod
        created_dirs = []

        def fake_prefetch(url, part_idx, token, cancel_event=None):
            td = Path(tempfile.mkdtemp(prefix=f"sp_test_p{part_idx}_"))
            created_dirs.append(td)
            return np.zeros(1600, dtype=np.float32), 0.1, td

        with patch.object(client_mod, "acquire_release_lock", return_value=True), \
             patch.object(client_mod, "fetch_release_details", return_value={
                 "title": "TwoPartEp",
                 "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
                 "assets": [],
             }), \
             patch.object(client_mod, "load_part_checkpoint", return_value=None), \
             patch.object(worker_mod, "_prefetch_and_decode_part", side_effect=fake_prefetch), \
             patch.object(worker_mod.diar_mod, "transcribe_pcm_array_whisper", side_effect=RuntimeError("CUDA boom")), \
             patch.object(client_mod, "release_lock_only", return_value=True) as mock_rel_lock, \
             patch.object(client_mod, "delete_release_asset_by_name") as mock_del_legacy, \
             patch.object(worker_mod.diar_mod, "_clear_speechbrain_encoders"):
            ok = worker_mod.process_episode_gpu("20261128_fail", "o/r", "tok", object(), "worker-1", skip_lock=False)

        self.assertFalse(ok)
        mock_rel_lock.assert_called_once_with("o/r", "20261128_fail", token="tok")
        mock_del_legacy.assert_not_called()
        for td in created_dirs:
            try:
                self.assertFalse(td.exists(), f"Temp dir leaked on failure: {td}")
            finally:
                shutil.rmtree(td, ignore_errors=True)

    def test_process_episode_gpu_renumbers_generic_speakers_and_handles_skip_lock_dot_stem(self):
        import tempfile
        import cloud_gpu_worker as worker_mod
        uploaded_names = []
        uploaded_payloads = []

        def fake_clobber(repo, tag, files, token=None):
            for fp in files:
                uploaded_names.append(fp.name)
                if fp.suffix == ".json":
                    uploaded_payloads.append(json.loads(fp.read_text(encoding="utf-8")))

        def fake_prefetch(url, part_idx, token, cancel_event=None):
            td = Path(tempfile.mkdtemp(prefix=f"sp_ok_p{part_idx}_"))
            return np.zeros(32000, dtype=np.float32), 2.0, td

        p1_ckpt = {
            "part_index": 1,
            "duration_sec": 2.0,
            "segments": [
                {"start": 0.0, "end": 1.0, "speaker": "Logan", "text": "Hi", "words": [{"word": "Hi", "speaker": "Logan"}]},
                {"start": 1.0, "end": 2.0, "speaker": "Speaker 1", "text": "Yo", "words": [{"word": "Yo", "speaker": "Speaker 1"}]},
            ],
        }
        p2_live = [
            {"start": 2.0, "end": 3.0, "speaker": "Speaker 1", "text": "Different guest", "words": [{"word": "Different", "speaker": "Speaker 1"}]},
            {"start": 3.0, "end": 4.0, "speaker": "Oor", "text": "Same verified voice", "words": [{"word": "Same", "speaker": "Oor"}]},
        ]

        with patch.object(client_mod, "fetch_release_details", return_value={
                 "title": ".LeadingDotTitle",
                 "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
                 "assets": [],
             }), \
             patch.object(client_mod, "_download_existing_release_segments", return_value=[]), \
             patch.object(client_mod, "load_part_checkpoint", side_effect=[p1_ckpt, None]), \
             patch.object(worker_mod, "_prefetch_and_decode_part", side_effect=fake_prefetch), \
             patch.object(worker_mod.diar_mod, "transcribe_pcm_array_whisper", return_value=(p2_live, {})), \
             patch.object(worker_mod, "_match_part_speakers_in_memory", side_effect=lambda segs, *a, **kw: segs), \
             patch.object(client_mod, "upload_part_checkpoint"), \
             patch.object(client_mod, "clobber_upload_to_github_release", side_effect=fake_clobber), \
             patch.object(client_mod, "release_checkpoints_only") as mock_rel_ckpts, \
             patch.object(client_mod, "release_lock_and_checkpoints") as mock_rel_all, \
             patch.object(worker_mod.diar_mod, "_clear_speechbrain_encoders"):
            ok = worker_mod.process_episode_gpu(
                "20261128_dot", "o/r", "tok", object(), "worker-1", skip_lock=True, model_name="base"
            )

        self.assertTrue(ok)
        mock_rel_ckpts.assert_called_once()
        mock_rel_all.assert_not_called()
        self.assertIn("LeadingDotTitle.json", uploaded_names)
        self.assertFalse(any(n.startswith(".") for n in uploaded_names))
        segs = uploaded_payloads[0]["segments"]
        self.assertEqual(uploaded_payloads[0]["model"], "faster-whisper/base")
        self.assertEqual([s["speaker"] for s in segs], ["Logan", "Speaker 1", "Speaker 2", "Oor"])
        self.assertEqual(segs[2]["words"][0]["speaker"], "Speaker 2")

    def test_process_episode_gpu_mid_episode_cutoff_preserves_checkpoints(self):
        import cloud_gpu_worker as worker_mod
        p1_ckpt = {"part_index": 1, "duration_sec": 2.0, "segments": [{"start": 0.0, "end": 1.0, "speaker": "Logan", "text": "Hi"}]}

        with patch.object(client_mod, "acquire_release_lock", return_value=True), \
             patch.object(client_mod, "fetch_release_details", return_value={
                 "title": "MarathonCut",
                 "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
                 "assets": [],
             }), \
             patch.object(client_mod, "_download_existing_release_segments", return_value=[]), \
             patch.object(client_mod, "load_part_checkpoint", side_effect=[p1_ckpt, None]), \
             patch.object(worker_mod.time, "monotonic", return_value=500.0), \
             patch.object(client_mod, "release_lock_only", return_value=True) as mock_rel_lock, \
             patch.object(client_mod, "release_lock_and_checkpoints") as mock_rel_all, \
             patch.object(worker_mod.diar_mod, "_clear_speechbrain_encoders"):
            ok = worker_mod.process_episode_gpu(
                "20261128_cut", "o/r", "tok", object(), "worker-1", deadline_monotonic=400.0
            )

        self.assertFalse(ok)
        self.assertTrue(worker_mod.process_episode_gpu.stopped_by_cutoff)
        mock_rel_lock.assert_called_once_with("o/r", "20261128_cut", token="tok")
        mock_rel_all.assert_not_called()

    def test_balanced_dual_gpu_assignments_and_authenticated_segment_download(self):
        import cloud_gpu_worker as worker_mod
        # Ordered strictly newest -> oldest; balancer must keep newest-first order
        # while routing each next most-recent episode to the lighter-loaded GPU.
        items = [
            {"tag": "newest_1", "total_audio_bytes": 1_000_000_000},
            {"tag": "newest_2", "total_audio_bytes": 200_000_000},
            {"tag": "newest_3", "total_audio_bytes": 300_000_000},
            {"tag": "newest_4", "total_audio_bytes": 400_000_000},
            {"tag": "newest_5", "total_audio_bytes": 100_000_000},
            {"tag": "extra_ignored", "total_audio_bytes": 50_000_000},
        ]
        shards = worker_mod.balanced_dual_gpu_assignments(items, total_limit=5, num_gpus=2)
        assigned_tags = [x["tag"] for shard in shards for x in shard]
        self.assertEqual(len(assigned_tags), 5)
        self.assertNotIn("extra_ignored", assigned_tags)
        self.assertEqual(shards[0][0]["tag"], "newest_1")
        self.assertEqual(shards[1][0]["tag"], "newest_2")
        self.assertEqual([x["tag"] for x in shards[1]], ["newest_2", "newest_3", "newest_4", "newest_5"])
        load0 = sum(x["total_audio_bytes"] for x in shards[0])
        load1 = sum(x["total_audio_bytes"] for x in shards[1])
        self.assertEqual((load0, load1), (1_000_000_000, 1_000_000_000))

        now_rels = [
            {"tag_name": "20261128_new", "name": "New_Show", "published_at": "2026-11-28T10:00:00Z", "assets": [{"name": "a.mp3", "size": 10000}]},
            {"tag_name": "20260730_old", "name": "Old_Ingested_Today", "published_at": "2026-11-29T05:00:00Z", "assets": [{"name": "b.mp3", "size": 10000}]},
        ]
        ordered = queue_mod.analyze_releases(now_rels, since_date="2026-10-27")
        self.assertEqual([x["tag"] for x in ordered["recent_untranscribed"]], ["20261128_new", "20260730_old"])

        captured_auth = []

        class _Resp:
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self):
                return json.dumps({"segments": [{"start": 0.0, "end": 1.0, "speaker": "Logan", "text": "ok"}]}).encode("utf-8")

        def fake_urlopen(req, timeout=45):
            captured_auth.append(req.get_header("Authorization"))
            return _Resp()

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            segs = client_mod._download_existing_release_segments(
                {"assets": [{"name": "ep.json", "browser_download_url": "https://api.github.com/asset/1"}]},
                "20261128_tok",
                token="pat_abc",
            )
        self.assertEqual(len(segs), 1)
        self.assertEqual(captured_auth, ["token pat_abc"])

    def test_reconcile_multipart_speakers_collapses_matching_centroids(self):
        v_alice = [1.0] + [0.0] * 191
        v_bob = [0.0, 1.0] + [0.0] * 190
        p1 = [
            {"start": 0.0, "end": 4.0, "speaker": "Speaker 1", "text": "a", "words": [{"word": "a", "speaker": "Speaker 1"}]},
            {"start": 5.0, "end": 9.0, "speaker": "Logan", "text": "b", "words": [{"word": "b", "speaker": "Logan"}]},
        ]
        p2 = [
            {"start": 100.0, "end": 104.0, "speaker": "Speaker 1", "text": "c", "words": [{"word": "c", "speaker": "Speaker 1"}]},
            {"start": 105.0, "end": 109.0, "speaker": "Speaker 2", "text": "d", "words": [{"word": "d", "speaker": "Speaker 2"}]},
        ]
        merged = client_mod.reconcile_multipart_speakers([
            (1, p1, {"Speaker 1": v_alice}),
            (2, p2, {"Speaker 1": v_bob, "Speaker 2": v_alice}),
        ])
        # Part 1's Speaker 1 and Part 2's Speaker 2 share v_alice and collapse into ONE speaker,
        # while Part 2's Speaker 1 (v_bob) stays distinct and Logan stays untouched.
        self.assertEqual(merged[0]["speaker"], merged[3]["speaker"])
        self.assertNotEqual(merged[0]["speaker"], merged[2]["speaker"])
        self.assertEqual(merged[1]["speaker"], "Logan")
        self.assertEqual(merged[3]["words"][0]["speaker"], merged[3]["speaker"])

    def test_qdrant_upsert_batches_retries_on_connection_reset(self):
        import sync_qdrant_transcripts as qdrant_mod
        attempts = {"count": 0}
        sent = []

        class _FakeClient:
            def upsert(self, collection_name, points):
                attempts["count"] += 1
                if attempts["count"] <= 2:
                    raise ConnectionResetError("[Errno 104] Connection reset by peer")
                sent.append((collection_name, len(points)))

        with patch("time.sleep"):
            uploaded = qdrant_mod.upsert_batches_with_retry(
                lambda: _FakeClient(),
                "transcripts",
                [{"id": i} for i in range(150)],
                batch_size=100,
                max_attempts=5,
                base_delay=0.01,
            )
        self.assertEqual(uploaded, 150)
        self.assertEqual(attempts["count"], 4)
        self.assertEqual(sent, [("transcripts", 100), ("transcripts", 50)])

    def test_status_manifest_excludes_music_loops_by_default(self):
        import os, tempfile
        analysis = {
            "total_releases": 922,
            "transcribed": [{"tag": f"ep_{i}"} for i in range(921)],
            "untranscribed": [{"tag": "20261125_1NgyBENnpqyMkz", "name": "24_7_music", "date_display": "Nov 25, 2026", "is_recent": True, "is_music_loop": True}],
            "music_loop_untranscribed": [{"tag": "20261125_1NgyBENnpqyMkz"}],
            "recent_untranscribed": [],
            "failed_history": {},
            "since_date": "2026-10-27",
        }
        with tempfile.TemporaryDirectory() as tmp:
            old_cwd = os.getcwd()
            try:
                os.chdir(tmp)
                queue_mod.save_status_manifest(analysis, include_music_loops=False)
                saved = json.loads(Path("public/transcripts/transcription_status.json").read_text(encoding="utf-8"))
            finally:
                os.chdir(old_cwd)
        self.assertEqual(saved["total_episodes_with_audio"], 921)
        self.assertEqual(saved["transcribed_count"], 921)
        self.assertEqual(saved["untranscribed_count"], 0)
        self.assertEqual(saved["excluded_music_loops_count"], 1)
        self.assertEqual(saved["percent_complete"], 100.0)
        self.assertTrue(saved["is_queue_complete"])
        self.assertEqual(saved["next_in_queue"], [])

    def test_select_best_transcript_asset_picks_newest_and_avoids_m_s_false_positive(self):
        import build_transcripts_index as idx_mod

        # Old AssemblyAI asset sorts alphabetically before newer Kaggle re-diarized asset
        assets = [
            {"id": 100, "name": "20261029_1vKpPNMwnXXKE_BLESSED_BE_ALL_WHO_PASS_HERE.json", "updated_at": "2026-10-30T00:46:18Z", "size": 804636},
            {"id": 101, "name": "03h05m09s_highlight_clip_stub.json", "updated_at": "2026-11-30T01:00:00Z", "size": 1516},
            {"id": 102, "name": "BLESSED_BE_ALL_WHO_PASS_HERE.json", "updated_at": "2026-11-29T22:23:17Z", "size": 1036322},
            {"id": 103, "name": "20261029.embeddings.json", "updated_at": "2026-11-30T02:00:00Z", "size": 9999999},
        ]
        chosen, is_txt = idx_mod.select_best_transcript_asset(assets, rel_tag="20261029_1vKpPNMwnXXKE")
        self.assertFalse(is_txt)
        self.assertIsNotNone(chosen)
        self.assertEqual(chosen["id"], 102)

        # Episodes whose title happens to contain 'm' and 's' in first 7 chars must NOT be skipped
        for valid_name in ("Drama_space.json", "boom.json", "Times.json", "Dimensional.json", "music_kinda.json"):
            c, txt = idx_mod.select_best_transcript_asset(
                [{"id": 200, "name": valid_name, "updated_at": "2026-02-18T00:00:00Z", "size": 50000}],
                rel_tag="20260218_test",
            )
            self.assertFalse(txt)
            self.assertIsNotNone(c, f"{valid_name} was wrongly excluded")
            self.assertEqual(c["name"], valid_name)

        # Clip prefixes with hours/minutes/seconds must still be recognized as clip files
        self.assertTrue(idx_mod._is_clip_prefixed_asset("03h05m09s_Atlantis.json"))
        self.assertTrue(idx_mod._is_clip_prefixed_asset("05m12s_Snippet.mp3"))

    def test_download_existing_release_segments_prefers_newest_non_clip_json(self):
        rel = {
            "assets": [
                {"name": "20261029_OLD.json", "updated_at": "2026-10-30T00:00:00Z", "size": 1000, "browser_download_url": "https://example.com/old.json"},
                {"name": "01h02m03s_clip.json", "updated_at": "2026-11-30T00:00:00Z", "size": 500, "browser_download_url": "https://example.com/clip.json"},
                {"name": "NEW_REDIARIZED.json", "updated_at": "2026-11-29T22:23:17Z", "size": 1200, "browser_download_url": "https://example.com/new.json"},
            ]
        }
        requested = []

        class _Resp:
            def __init__(self, payload):
                self._payload = payload
            def __enter__(self):
                return self
            def __exit__(self, *args):
                return False
            def read(self):
                return json.dumps(self._payload).encode("utf-8")

        def fake_urlopen(req, timeout=45):
            requested.append(req.full_url)
            return _Resp({"segments": [{"start": 0.0, "end": 2.0, "speaker": "Oor", "text": "Fresh"}]})

        with patch("urllib.request.urlopen", side_effect=fake_urlopen):
            segs = client_mod._download_existing_release_segments(rel, "20261029_1vKpPNMwnXXKE")
        self.assertEqual(requested, ["https://example.com/new.json"])
        self.assertEqual(segs[0]["text"], "Fresh")

    def test_load_verified_voice_profiles_requires_audio_reference(self):
        import tempfile, os

        emb = [0.05] * 192
        with tempfile.TemporaryDirectory() as td:
            (Path(td) / "voice_profiles.json").write_text(json.dumps({
                "profiles": {
                    "ValidCdn": {
                        "identity_verified": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": emb,
                        "sample_audio_url_cdn": "https://example.com/valid.mp3",
                    },
                    "ValidSamples": {
                        "identity_verified": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": emb,
                        "samples": [{"url": "https://example.com/s1.mp3"}],
                    },
                    "MissingAudioRef": {
                        "identity_verified": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": emb,
                    },
                    "Paused": {
                        "identity_verified": True,
                        "suggestions_paused": True,
                        "embedding_model": "speechbrain/spkrec-ecapa-voxceleb",
                        "embedding": emb,
                        "sample_audio_url_cdn": "https://example.com/paused.mp3",
                    },
                }
            }), encoding="utf-8")

            orig_cwd = Path.cwd()
            os.chdir(td)
            try:
                loaded = client_mod.load_verified_voice_profiles()
            finally:
                os.chdir(orig_cwd)

        self.assertIn("ValidCdn", loaded)
        self.assertIn("ValidSamples", loaded)
        self.assertNotIn("MissingAudioRef", loaded)
        self.assertNotIn("Paused", loaded)

    def test_zerogpu_exception_triggers_single_part_whisper_fallback(self):
        mock_details = {
            "title": "Single Test",
            "published_at": "2026-11-30T00:00:00Z",
            "body": "",
            "audio_url": "https://example.com/single.mp3",
            "audio_urls": ["https://example.com/single.mp3"],
            "assets": [
                {"name": "20261130_testsingle.mp3", "browser_download_url": "https://example.com/single.mp3"},
            ],
        }
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append((cmd, kwargs))
            class _R:
                returncode = 0
                stdout = ""
                stderr = ""
            return _R()

        with patch.object(sys, "argv", [
                "cloud_transcribe_client.py",
                "--release-tag", "20261130_testsingle",
                "--fallback-engine", "whisper",
             ]), \
             patch.object(client_mod, "fetch_release_details", return_value=mock_details), \
             patch.object(client_mod, "load_verified_voice_profiles", return_value={}), \
             patch.object(client_mod, "call_zerogpu_space", side_effect=RuntimeError("Upstream ZeroGPU AppError")), \
             patch("subprocess.run", side_effect=fake_run):
            client_mod.main()

        self.assertEqual(len(calls), 1)
        cmd = calls[0][0]
        self.assertIn("--engine", cmd)
        self.assertIn("whisper", cmd)
        self.assertIn("--skip-clips", cmd)
        self.assertIn("20261130_testsingle", cmd)

    def test_zerogpu_quota_multipart_dispatches_kaggle(self):
        import os, tempfile

        mock_details = {
            "title": "Multi Test",
            "published_at": "2026-11-28T00:00:00Z",
            "body": "",
            "audio_url": "https://example.com/p1.mp3",
            "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
            "assets": [
                {"name": "20261128_testmulti_Part1.mp3", "browser_download_url": "https://example.com/p1.mp3"},
                {"name": "20261128_testmulti_Part2.mp3", "browser_download_url": "https://example.com/p2.mp3"},
            ],
        }
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append((cmd, kwargs))
            class _R:
                returncode = 0
                stdout = ""
                stderr = ""
            return _R()

        with tempfile.TemporaryDirectory() as td:
            gh_out = Path(td) / "github_output.txt"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(sys, "argv", [
                    "cloud_transcribe_client.py",
                    "--release-tag", "20261128_testmulti",
                    "--fallback-engine", "whisper",
                 ]), \
                 patch.object(client_mod, "fetch_release_details", return_value=mock_details), \
                 patch.object(client_mod, "load_verified_voice_profiles", return_value={}), \
                 patch.object(client_mod, "call_zerogpu_space", return_value={"error": "You have exceeded your free ZeroGPU quota"}), \
                 patch("shutil.which", return_value="/usr/bin/gh"), \
                 patch("subprocess.run", side_effect=fake_run):
                client_mod.main()

            self.assertEqual(gh_out.read_text(encoding="utf-8").strip(), "delegated_to_kaggle=true")

        self.assertEqual(len(calls), 1)
        cmd = calls[0][0]
        self.assertEqual(cmd[:5], ["gh", "workflow", "run", "batch_transcribe_kaggle.yml", "--repo"])
        self.assertIn("tags=20261128_testmulti", cmd)

    def test_zerogpu_quota_multipart_respects_no_kaggle_fallback(self):
        mock_details = {
            "title": "Multi Test",
            "published_at": "2026-12-13T00:00:00Z",
            "body": "",
            "audio_url": "https://example.com/p1.mp3",
            "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
            "assets": [
                {"name": "20261213_testmulti_Part1.mp3", "browser_download_url": "https://example.com/p1.mp3"},
                {"name": "20261213_testmulti_Part2.mp3", "browser_download_url": "https://example.com/p2.mp3"},
            ],
        }
        calls = []

        with patch.object(sys, "argv", [
                "cloud_transcribe_client.py",
                "--release-tag", "20261213_testmulti",
                "--fallback-engine", "whisper",
                "--no-kaggle-fallback",
             ]), \
             patch.object(client_mod, "fetch_release_details", return_value=mock_details), \
             patch.object(client_mod, "load_verified_voice_profiles", return_value={}), \
             patch.object(client_mod, "call_zerogpu_space", return_value={"error": "You have exceeded your ZeroGPU runs limit"}), \
             patch("shutil.which", return_value="/usr/bin/gh"), \
             patch("subprocess.run", side_effect=lambda *a, **kw: calls.append((a, kw))):
            with self.assertRaises(SystemExit) as cm:
                client_mod.main()

        self.assertEqual(cm.exception.code, 1)
        self.assertEqual(calls, [])

    def test_batch_queue_skip_completed_tags_emits_only_untranscribed(self):
        import os, tempfile
        import batch_transcribe_queue as btq

        fake_releases = [
            {
                "tag_name": "20261213_done_ep",
                "name": "Done Episode",
                "published_at": "2026-12-13T00:00:00Z",
                "assets": [
                    {"name": "20261213_done_ep.mp3", "size": 10_000_000},
                    {"name": "20261213_done_ep.json", "size": 50_000},
                ],
            },
            {
                "tag_name": "20261213_todo_ep",
                "name": "Todo Episode",
                "published_at": "2026-12-13T00:00:00Z",
                "assets": [
                    {"name": "20261213_todo_ep_Part1.mp3", "size": 10_000_000},
                    {"name": "20261213_todo_ep_Part2.mp3", "size": 5_000_000},
                ],
            },
        ]

        with tempfile.TemporaryDirectory() as td:
            gh_out = Path(td) / "out_mixed.txt"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(sys, "argv", [
                     "batch_transcribe_queue.py",
                     "--tags", "20261213_done_ep,20261213_todo_ep",
                     "--limit", "0",
                     "--skip-completed-tags",
                     "--emit-matrix",
                 ]), \
                 patch.object(btq, "fetch_all_releases", return_value=fake_releases), \
                 patch.object(btq, "save_status_manifest", return_value=None):
                with self.assertRaises(SystemExit) as cm:
                    btq.main()
            self.assertEqual(cm.exception.code, 0)
            lines = dict(
                line.split("=", 1)
                for line in gh_out.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
            self.assertEqual(lines["has_items"], "true")
            self.assertEqual(lines["count"], "1")
            self.assertEqual(lines["remaining_tags"], "20261213_todo_ep")

            gh_out_done = Path(td) / "out_done.txt"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out_done)}), \
                 patch.object(sys, "argv", [
                     "batch_transcribe_queue.py",
                     "--tags", "20261213_done_ep",
                     "--limit", "0",
                     "--skip-completed-tags",
                     "--emit-matrix",
                 ]), \
                 patch.object(btq, "fetch_all_releases", return_value=fake_releases), \
                 patch.object(btq, "save_status_manifest", return_value=None):
                with self.assertRaises(SystemExit) as cm:
                    btq.main()
            self.assertEqual(cm.exception.code, 0)
            lines_done = dict(
                line.split("=", 1)
                for line in gh_out_done.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
            self.assertEqual(lines_done["has_items"], "false")
            self.assertEqual(lines_done["count"], "0")
            self.assertEqual(lines_done["remaining_tags"], "")

    def test_kaggle_and_transcribe_workflows_prevent_ping_pong_and_silent_push_errors(self):
        import yaml

        kaggle_wf_path = Path(BASE_DIR) / ".github" / "workflows" / "batch_transcribe_kaggle.yml"
        transcribe_wf_path = Path(BASE_DIR) / ".github" / "workflows" / "transcribe_episode.yml"
        kaggle_text = kaggle_wf_path.read_text(encoding="utf-8")
        transcribe_text = transcribe_wf_path.read_text(encoding="utf-8")

        kaggle_yaml = yaml.safe_load(kaggle_text)
        transcribe_yaml = yaml.safe_load(transcribe_text)
        self.assertIn("kaggle_gpu_batch", kaggle_yaml["jobs"])
        self.assertIn("transcribe", transcribe_yaml["jobs"])
        self.assertIn("allow_kaggle_fallback", transcribe_yaml[True]["workflow_dispatch"]["inputs"])
        self.assertIn("Kernel push error", kaggle_text)
        self.assertIn("--skip-completed-tags", kaggle_text)
        self.assertIn('-f allow_kaggle_fallback="false"', kaggle_text)
        self.assertIn('-f engine="modal"', kaggle_text)
        self.assertIn("MODAL_PREFERRED_TAGS", kaggle_text)
        self.assertIn("--no-kaggle-fallback", transcribe_text)
        self.assertIn("--modal-fallback", transcribe_text)
        self.assertIn("delegated_to_modal", transcribe_text)
        # Fallback re-dispatches must never cancel an in-flight (paid) run, must skip if already done,
        # and cancelled runs must release their own orphaned lock.
        self.assertEqual(transcribe_yaml["concurrency"]["cancel-in-progress"], False)
        self.assertIn("Release Orphaned Episode Lock on Cancel or Failure", transcribe_text)
        self.assertIn("skipped=true", transcribe_text)
        self.assertIn("-f force=false", kaggle_text)
        self.assertNotIn("transcription_status.json\", encoding", kaggle_text.split("Dispatch Smart Fallback")[1])

    def test_split_windows_across_gpus_and_parallel_merge_order(self):
        import tempfile
        import numpy as np
        import cloud_gpu_worker as worker_mod

        bounds = [(0.0, 10.0), (10.0, 20.0), (20.0, 30.0), (30.0, 40.0), (40.0, 50.0)]
        buckets = worker_mod.split_windows_across_gpus(bounds, num_gpus=2)
        self.assertEqual([w[0] for w in buckets[0]], [0, 2, 4])
        self.assertEqual([w[0] for w in buckets[1]], [1, 3])

        seen_envs = []

        class _FakeProc:
            def __init__(self, spec_path: Path):
                spec = json.loads(spec_path.read_text(encoding="utf-8"))
                out_path = Path(spec["out_path"])
                completed = []
                for w in spec["windows"]:
                    idx = int(w["idx"])
                    completed.append({
                        "idx": idx,
                        "start": w["start"],
                        "end": w["end"],
                        "segments": [{"start": w["start"] + 1.0, "end": w["start"] + 2.0, "text": f"win-{idx}", "speaker": "Speaker 1"}],
                    })
                out_path.write_text(json.dumps({"completed_windows": completed, "stopped_by_cutoff": False}), encoding="utf-8")

            def wait(self):
                return 0

        def fake_popen(cmd, env=None, **kwargs):
            seen_envs.append((env or {}).get("CUDA_VISIBLE_DEVICES"))
            spec_idx = cmd.index("--window-worker-spec") + 1
            return _FakeProc(Path(cmd[spec_idx]))

        with tempfile.TemporaryDirectory() as td:
            pcm = np.zeros(16000 * 50, dtype=np.float32)
            with patch.object(worker_mod.subprocess, "Popen", side_effect=fake_popen):
                segs, cutoff, done_end = worker_mod._transcribe_windows_parallel_gpus(
                    pcm_array=pcm,
                    tmp_part_dir=Path(td),
                    window_bounds=bounds,
                    parallel_gpu_ids=[0, 1],
                    tag="20261213_testpar",
                    p_idx=1,
                    total_parts=1,
                    cumulative_offset=0.0,
                    asr_engine="whisper",
                    parakeet_onnx_model="nemo-parakeet-tdt-0.6b-v2",
                    vad_chunk_max_sec=180.0,
                    allow_cpu=True,
                )
            self.assertFalse(cutoff)
            self.assertEqual(done_end, 50.0)
            self.assertEqual(seen_envs, ["0", "1"])
            self.assertEqual([s["text"] for s in segs], ["win-0", "win-1", "win-2", "win-3", "win-4"])
            self.assertFalse((Path(td) / "part1_pcm.npy").exists())

    def test_zerogpu_quota_multipart_escalates_to_modal_when_enabled(self):
        import os, tempfile

        mock_details = {
            "title": "Multi Marathon",
            "published_at": "2026-12-13T00:00:00Z",
            "body": "",
            "audio_url": "https://example.com/p1.mp3",
            "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
            "assets": [
                {"name": "20261213_marathon_Part1.mp3", "browser_download_url": "https://example.com/p1.mp3"},
                {"name": "20261213_marathon_Part2.mp3", "browser_download_url": "https://example.com/p2.mp3"},
            ],
        }
        calls = []

        def fake_run(cmd, **kwargs):
            calls.append((cmd, kwargs))
            class _R:
                returncode = 0
                stdout = ""
                stderr = ""
            return _R()

        with tempfile.TemporaryDirectory() as td:
            gh_out = Path(td) / "github_output.txt"
            with patch.dict(os.environ, {
                    "GITHUB_OUTPUT": str(gh_out),
                    "MODAL_TOKEN_ID": "ak-test",
                    "MODAL_TOKEN_SECRET": "as-test",
                 }), \
                 patch.object(sys, "argv", [
                     "cloud_transcribe_client.py",
                     "--release-tag", "20261213_marathon",
                     "--fallback-engine", "whisper",
                     "--no-kaggle-fallback",
                     "--modal-fallback",
                 ]), \
                 patch.object(client_mod, "fetch_release_details", return_value=mock_details), \
                 patch.object(client_mod, "load_verified_voice_profiles", return_value={}), \
                 patch.object(client_mod, "call_zerogpu_space", return_value={"error": "You have exceeded your ZeroGPU runs limit"}), \
                 patch("shutil.which", return_value="/usr/bin/gh"), \
                 patch("subprocess.run", side_effect=fake_run):
                client_mod.main()

            self.assertEqual(gh_out.read_text(encoding="utf-8").strip(), "delegated_to_modal=true")

        self.assertEqual(len(calls), 1)
        cmd = calls[0][0]
        self.assertEqual(cmd[:5], ["gh", "workflow", "run", "transcribe_episode.yml", "--repo"])
        self.assertIn("release_tag=20261213_marathon", cmd)
        self.assertIn("engine=modal", cmd)

    def test_batch_queue_marks_multipart_and_large_episodes_as_modal_preferred(self):
        import os, tempfile
        import batch_transcribe_queue as btq

        fake_releases = [
            {
                "tag_name": "20261213_short_ep",
                "name": "Short Episode",
                "published_at": "2026-12-13T01:00:00Z",
                "assets": [{"name": "20261213_short_ep.mp3", "size": 20_000_000}],
            },
            {
                "tag_name": "20261213_big_single",
                "name": "Big Single Episode",
                "published_at": "2026-12-13T00:30:00Z",
                "assets": [{"name": "20261213_big_single.mp3", "size": 200_000_000}],
            },
            {
                "tag_name": "20261213_multipart",
                "name": "Multipart Marathon",
                "published_at": "2026-12-13T00:00:00Z",
                "assets": [
                    {"name": "20261213_multipart_Part1.mp3", "size": 50_000_000},
                    {"name": "20261213_multipart_Part2.mp3", "size": 10_000_000},
                ],
            },
        ]

        with tempfile.TemporaryDirectory() as td:
            gh_out = Path(td) / "out.txt"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(sys, "argv", [
                     "batch_transcribe_queue.py",
                     "--limit", "10",
                     "--emit-matrix",
                 ]), \
                 patch.object(btq, "fetch_all_releases", return_value=fake_releases), \
                 patch.object(btq, "save_status_manifest", return_value=None):
                with self.assertRaises(SystemExit) as cm:
                    btq.main()
            self.assertEqual(cm.exception.code, 0)
            lines = dict(
                line.split("=", 1)
                for line in gh_out.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
            modal_tags = [t for t in lines["modal_preferred_tags"].split(",") if t]
            self.assertNotIn("20261213_short_ep", modal_tags)
            self.assertIn("20261213_big_single", modal_tags)
            self.assertIn("20261213_multipart", modal_tags)

    def test_modal_multipart_runs_parts_in_parallel_and_preserves_order(self):
        import os, tempfile, time
        import modal_transcribe_client as modal_mod

        fake_release = {
            "name": "Marathon Show",
            "body": "Host: @LoganBlack",
            "assets": [
                {"name": "20261213_ep_Part2.mp3", "browser_download_url": "https://example.com/p2.mp3"},
                {"name": "20261213_ep_Part1.mp3", "browser_download_url": "https://example.com/p1.mp3"},
            ],
        }
        seen_urls = []

        def fake_modal_call(**kwargs):
            url = kwargs["audio_url"]
            seen_urls.append(url)
            if url.endswith("p1.mp3"):
                time.sleep(0.05)  # Part 1 finishes AFTER Part 2 to prove ordering is restored
                return {
                    "duration_sec": 100.0,
                    "segments": [{"start": 1.0, "end": 5.0, "speaker": "Logan", "text": "Part one"}],
                    "speaker_centroids": {},
                }
            return {
                "duration_sec": 30.0,
                "segments": [{"start": 2.0, "end": 6.0, "speaker": "Logan", "text": "Part two"}],
                "speaker_centroids": {},
            }

        with tempfile.TemporaryDirectory() as td:
            orig_cwd = os.getcwd()
            os.chdir(td)
            try:
                with patch.object(modal_mod, "_ensure_free_modal_workspace", return_value=("spacepipe-public", "ak-test", "as-test")), \
                     patch.object(modal_mod, "fetch_release_info", return_value=fake_release), \
                     patch.object(modal_mod, "_probe_duration", return_value=100.0), \
                     patch.object(modal_mod, "_execute_modal_call", side_effect=fake_modal_call), \
                     patch.object(modal_mod, "sync_to_local_transcripts", return_value=None), \
                     patch.object(client_mod, "fetch_release_details", return_value={"assets": []}), \
                     patch.object(client_mod, "_download_existing_release_segments", return_value=[]):
                    res = modal_mod._transcribe_single(
                        release_tag="20261213_ep",
                        upload_assets=False,
                        cut_clips=False,
                    )
            finally:
                os.chdir(orig_cwd)

        self.assertEqual(set(seen_urls), {"https://example.com/p1.mp3", "https://example.com/p2.mp3"})
        self.assertAlmostEqual(res["duration_sec"], 130.0)
        self.assertEqual([s["text"] for s in res["segments"]], ["Part one", "Part two"])
        self.assertAlmostEqual(res["segments"][0]["start"], 1.0)
        self.assertAlmostEqual(res["segments"][1]["start"], 102.0)

    def test_modal_splits_long_parts_into_chunks_and_offsets_timestamps(self):
        import os, tempfile
        import modal_transcribe_client as modal_mod

        fake_release = {
            "name": "Ten Hour Marathon",
            "body": "",
            "assets": [
                {"name": "20261213_long_Part1.mp3", "browser_download_url": "https://example.com/p1.mp3"},
                {"name": "20261213_long_Part2.mp3", "browser_download_url": "https://example.com/p2.mp3"},
            ],
        }
        calls = []

        def fake_probe(src):
            return 5400.0 if src.endswith("p1.mp3") else 600.0

        def fake_download(url, dest, token=None):
            Path(dest).write_bytes(b"src")
            return dest

        def fake_split(src, out_dir, chunk_sec):
            out_dir.mkdir(parents=True, exist_ok=True)
            out = []
            for i in range(3):
                p = out_dir / f"chunk_{i:03d}.flac"
                p.write_bytes(f"chunk{i}".encode())
                out.append((p, 1800.0))
            return out

        def fake_modal_call(**kwargs):
            payload = kwargs.get("raw_local_bytes") or b""
            calls.append((payload, kwargs.get("audio_url"), kwargs.get("call_timeout_sec")))
            dur = 1800.0 if payload else 600.0
            label = payload.decode() if payload else "part2"
            return {"duration_sec": dur, "segments": [{"start": 1.0, "end": 2.0, "speaker": "Logan", "text": label}], "speaker_centroids": {}}

        with tempfile.TemporaryDirectory() as td:
            orig_cwd = os.getcwd()
            os.chdir(td)
            try:
                with patch.object(modal_mod, "_ensure_free_modal_workspace", return_value=("spacepipe-public", "ak-test", "as-test")), \
                     patch.object(modal_mod, "fetch_release_info", return_value=fake_release), \
                     patch.object(modal_mod.shutil, "which", return_value="/usr/bin/ffmpeg"), \
                     patch.object(modal_mod, "_probe_duration", side_effect=fake_probe), \
                     patch.object(modal_mod, "_download_file", side_effect=fake_download), \
                     patch.object(modal_mod, "_split_audio_to_flac_chunks", side_effect=fake_split), \
                     patch.object(modal_mod, "_execute_modal_call", side_effect=fake_modal_call), \
                     patch.object(modal_mod, "sync_to_local_transcripts", return_value=None), \
                     patch.object(client_mod, "fetch_release_details", return_value={"assets": []}), \
                     patch.object(client_mod, "_download_existing_release_segments", return_value=[]):
                    res = modal_mod._transcribe_single(release_tag="20261213_long", upload_assets=False, cut_clips=False)
            finally:
                os.chdir(orig_cwd)

        self.assertEqual(len(calls), 4)  # 3 chunks of Part 1 (sent as bytes) + Part 2 (sent by URL)
        self.assertTrue(all(c[2] == modal_mod.MODAL_CALL_TIMEOUT_SEC for c in calls))
        self.assertEqual([s["text"] for s in res["segments"]], ["chunk0", "chunk1", "chunk2", "part2"])
        self.assertEqual([s["start"] for s in res["segments"]], [1.0, 1801.0, 3601.0, 5401.0])
        self.assertAlmostEqual(res["duration_sec"], 6000.0)

    def test_modal_call_timeout_cancels_and_never_falls_back_to_webhook(self):
        import types
        import modal_transcribe_client as modal_mod

        cancelled = []

        class _FC:
            def get(self, timeout=None):
                raise TimeoutError("deadline exceeded")

            def cancel(self):
                cancelled.append(True)

        class _Fn:
            def spawn(self, **kwargs):
                return _FC()

        fake_modal = types.SimpleNamespace(Function=types.SimpleNamespace(from_name=lambda app, name: _Fn()))
        with patch.object(modal_mod, "_ensure_free_modal_workspace", return_value=("spacepipe-public", "ak-test", "as-test")), \
             patch.dict(sys.modules, {"modal": fake_modal}), \
             patch("requests.Session") as http_session:
            with self.assertRaises(modal_mod.ModalCallTimeout):
                modal_mod._execute_modal_call(
                    post_data={}, modal_endpoint="https://example.com/hook", active_title="t",
                    audio_url="https://example.com/a.mp3", call_timeout_sec=5,
                )
        self.assertEqual(cancelled, [True])
        http_session.assert_not_called()

    def test_modal_unit_retries_once_after_timeout(self):
        import os, tempfile
        import modal_transcribe_client as modal_mod

        fake_release = {"name": "Short", "body": "", "assets": [{"name": "20261213_s.mp3", "browser_download_url": "https://example.com/s.mp3"}]}
        attempts = []

        def flaky(**kwargs):
            attempts.append(1)
            if len(attempts) == 1:
                raise modal_mod.ModalCallTimeout("first try stalled")
            return {"duration_sec": 60.0, "segments": [{"start": 0.0, "end": 1.0, "speaker": "Logan", "text": "ok"}]}

        with tempfile.TemporaryDirectory() as td:
            orig_cwd = os.getcwd()
            os.chdir(td)
            try:
                with patch.object(modal_mod, "_ensure_free_modal_workspace", return_value=("spacepipe-public", "ak-test", "as-test")), \
                     patch.object(modal_mod, "fetch_release_info", return_value=fake_release), \
                     patch.object(modal_mod, "_probe_duration", return_value=60.0), \
                     patch.object(modal_mod, "_execute_modal_call", side_effect=flaky), \
                     patch.object(modal_mod, "sync_to_local_transcripts", return_value=None), \
                     patch.object(client_mod, "fetch_release_details", return_value={"assets": []}), \
                     patch.object(client_mod, "_download_existing_release_segments", return_value=[]):
                    res = modal_mod._transcribe_single(release_tag="20261213_s", upload_assets=False, cut_clips=False)
            finally:
                os.chdir(orig_cwd)

        self.assertEqual(len(attempts), 2)
        self.assertEqual(res["segments"][0]["text"], "ok")

    def test_workflows_fast_startup_10min_kaggle_cutoff_and_wheel_cache(self):
        import yaml
        import importlib.util

        kaggle_text = (Path(BASE_DIR) / ".github" / "workflows" / "batch_transcribe_kaggle.yml").read_text(encoding="utf-8")
        transcribe_text = (Path(BASE_DIR) / ".github" / "workflows" / "transcribe_episode.yml").read_text(encoding="utf-8")
        wheel_wf_text = (Path(BASE_DIR) / ".github" / "workflows" / "sync_kaggle_wheel_cache.yml").read_text(encoding="utf-8")

        yaml.safe_load(kaggle_text)
        yaml.safe_load(transcribe_text)
        wheel_yaml = yaml.safe_load(wheel_wf_text)
        self.assertIn("sync_wheels", wheel_yaml["jobs"])

        # Queue check runs BEFORE pip install kaggle, and MAX_QUEUED_POLLS is 20 (5 min stall failover to shared Modal pool)
        self.assertLess(
            kaggle_text.index("name: Check Remaining Queue"),
            kaggle_text.index("name: Install Light Coordinator Dependencies"),
        )
        self.assertIn("MAX_QUEUED_POLLS=20", kaggle_text)
        self.assertIn("scripts/modal_pool.py", kaggle_text)
        self.assertIn("spacepipe-gpu-wheels", kaggle_text)
        # transcribe_episode.yml uses lightweight Modal deps, shared Modal pool secrets, and --no-clips
        self.assertIn("pip install --quiet modal requests numpy scipy", transcribe_text)
        self.assertIn("MODAL_PUBLIC_TOKEN_ID", transcribe_text)
        self.assertIn("--no-clips", transcribe_text)

        # Verify transcribe_gpu.pip_install_fast tries offline wheel cache first
        tgpu_path = Path(BASE_DIR) / "scripts" / "kaggle_worker" / "transcribe_pkg" / "transcribe_gpu.py"
        spec = importlib.util.spec_from_file_location("transcribe_gpu_testmod", str(tgpu_path))
        tgpu = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(tgpu)

        cmds = []

        def fake_run(cmd, check=True):
            cmds.append(cmd)
            class _R:
                returncode = 0
            return _R()

        with patch.object(tgpu, "run", side_effect=fake_run):
            tgpu.pip_install_fast(["faster-whisper==1.2.1"], wheel_dir=Path("/kaggle/input/spacepipe-gpu-wheels"), no_deps=True)
        self.assertEqual(len(cmds), 1)
        self.assertIn("--no-index", cmds[0])
        self.assertIn("--find-links", cmds[0])

    def test_batch_queue_skip_active_workflow_tags_prevents_kaggle_modal_race(self):
        import os, tempfile
        import batch_transcribe_queue as btq

        fake_releases = [
            {
                "tag_name": "20261213_active_modal",
                "name": "Active On Modal",
                "published_at": "2026-12-13T01:00:00Z",
                "assets": [{"name": "20261213_active_modal.mp3", "size": 50_000_000}],
            },
            {
                "tag_name": "20261213_idle_ep",
                "name": "Idle Episode",
                "published_at": "2026-12-13T00:00:00Z",
                "assets": [{"name": "20261213_idle_ep.mp3", "size": 50_000_000}],
            },
        ]

        with tempfile.TemporaryDirectory() as td:
            gh_out = Path(td) / "out.txt"
            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(sys, "argv", [
                     "batch_transcribe_queue.py",
                     "--limit", "10",
                     "--skip-active-workflow-tags",
                     "--emit-matrix",
                 ]), \
                 patch.object(btq, "fetch_all_releases", return_value=fake_releases), \
                 patch.object(btq, "fetch_active_transcribe_tags", return_value={"20261213_active_modal"}), \
                 patch.object(btq, "save_status_manifest", return_value=None):
                with self.assertRaises(SystemExit) as cm:
                    btq.main()
            self.assertEqual(cm.exception.code, 0)
            lines = dict(
                line.split("=", 1)
                for line in gh_out.read_text(encoding="utf-8").splitlines()
                if "=" in line
            )
            self.assertEqual(lines["has_items"], "true")
            self.assertEqual(lines["count"], "1")
            self.assertEqual(lines["remaining_tags"], "20261213_idle_ep")

    def test_write_split_episode_strips_words_and_preserves_provenance(self):
        import hashlib, tempfile
        import build_transcripts_index as idx_mod

        segments = [
            {
                "start": 1.25,
                "end": 4.75,
                "speaker": "Logan",
                "raw_speaker": "Speaker 1",
                "attribution": {"method": "acoustic", "model": "speechbrain/spkrec-ecapa-voxceleb"},
                "speaker_verified": True,
                "text": "Exact immutable transcript line one.",
                "words": [
                    {"start": 1.25, "end": 1.65, "word": "Exact"},
                    {"start": 1.70, "end": 2.30, "word": "immutable"},
                    {"start": 2.35, "end": 3.00, "word": "transcript"},
                    {"start": 3.05, "end": 3.80, "word": "line"},
                    {"start": 3.85, "end": 4.75, "word": "one."},
                ] * 40,
            }
        ]
        orig_text_hash = hashlib.sha256(segments[0]["text"].encode("utf-8")).hexdigest()

        with tempfile.TemporaryDirectory() as td:
            ep_dir = Path(td)
            res = idx_mod.write_split_episode(ep_dir, "20261128_testsplit", {
                "release_id": 999,
                "release_tag": "20261128_testsplit",
                "title": "Split Test",
                "published_at": "2026-11-28T00:00:00Z",
                "audio_url": "https://example.com/test.mp3",
                "speakers": ["Logan"],
                "segments": segments,
            })

            slim = json.loads(res["episode_file"].read_text(encoding="utf-8"))
            sidecar = json.loads(res["sidecar_file"].read_text(encoding="utf-8"))

            self.assertTrue(slim["has_words"])
            self.assertEqual(slim["words_sidecar"], "20261128_testsplit.words.json")
            self.assertEqual(len(slim["segments"]), 1)
            self.assertNotIn("words", slim["segments"][0])
            self.assertEqual(slim["segments"][0]["speaker"], "Logan")
            self.assertEqual(slim["segments"][0]["raw_speaker"], "Speaker 1")
            self.assertEqual(slim["segments"][0]["attribution"]["method"], "acoustic")
            self.assertEqual(hashlib.sha256(slim["segments"][0]["text"].encode("utf-8")).hexdigest(), orig_text_hash)
            self.assertEqual(len(sidecar), 1)
            self.assertEqual(len(sidecar[0]), 200)
            self.assertEqual(sidecar[0][0], [1.25, 1.65, "Exact"])
            self.assertLess(res["episode_file"].stat().st_size, 500)

    def test_write_split_episode_preserves_existing_sidecar_without_flags(self):
        import tempfile
        import build_transcripts_index as idx_mod

        with tempfile.TemporaryDirectory() as td:
            ep_dir = Path(td)
            sidecar_path = ep_dir / "20261205_keepwords.words.json"
            sidecar_path.write_text('[[[1.0,1.5,"Hello"]]]', encoding="utf-8")

            res = idx_mod.write_split_episode(ep_dir, "20261205_keepwords", {
                "release_tag": "20261205_keepwords",
                "title": "Keep Words",
                "segments": [{"start": 1.0, "end": 1.5, "speaker": "Logan", "text": "Hello"}],
            })

            self.assertTrue(sidecar_path.exists())
            self.assertTrue(res["has_words"])
            slim = json.loads(res["episode_file"].read_text(encoding="utf-8"))
            self.assertTrue(slim["has_words"])
            self.assertEqual(slim["words_sidecar"], "20261205_keepwords.words.json")

    def test_modal_sync_to_local_transcripts_updates_summary_index_and_sidecar(self):
        import tempfile
        import modal_transcribe_client as modal_cli

        with tempfile.TemporaryDirectory() as td:
            fake_root = Path(td)
            fake_scripts = fake_root / "scripts"
            fake_scripts.mkdir(parents=True, exist_ok=True)
            fake_client_path = fake_scripts / "modal_transcribe_client.py"

            summary_path = fake_root / "public" / "transcripts" / "transcripts_summary_index.json"
            summary_path.parent.mkdir(parents=True, exist_ok=True)
            summary_path.write_text(json.dumps([
                {
                    "release_id": 123,
                    "release_tag": "20261204_existing",
                    "title": "Earlier Space",
                    "published_at": "2026-12-04T00:00:00Z",
                    "audio_url": "https://example.com/old.mp3",
                    "segment_count": 1,
                    "duration_sec": 10,
                    "speakers": ["Host"],
                }
            ]), encoding="utf-8")

            orig_file = modal_cli.__file__
            try:
                modal_cli.__file__ = str(fake_client_path)
                modal_cli.sync_to_local_transcripts(
                    "20261205_modaltest",
                    {
                        "duration_sec": 42,
                        "speakers": ["Alana"],
                        "segments": [
                            {
                                "start": 0.5,
                                "end": 2.0,
                                "speaker": "Alana",
                                "text": "Testing sync.",
                                "words": [{"start": 0.5, "end": 1.0, "word": "Testing"}],
                            }
                        ],
                    },
                    "Modal Test Space",
                    "https://example.com/test.mp3",
                )
            finally:
                modal_cli.__file__ = orig_file

            ep_json = fake_root / "public" / "transcripts" / "episodes" / "20261205_modaltest.json"
            words_json = fake_root / "public" / "transcripts" / "episodes" / "20261205_modaltest.words.json"
            self.assertTrue(ep_json.exists())
            self.assertTrue(words_json.exists())
            ep_data = json.loads(ep_json.read_text(encoding="utf-8"))
            self.assertNotIn("words", ep_data["segments"][0])

            updated_summary = json.loads(summary_path.read_text(encoding="utf-8"))
            tags = [row["release_tag"] for row in updated_summary]
            self.assertEqual(tags, ["20261205_modaltest", "20261204_existing"])
            self.assertFalse((fake_root / "public" / "transcripts" / "episodes_summary.json").exists())

    def test_build_episode_record_returns_full_metadata_and_ignores_clips(self):
        import build_transcripts_index as idx_mod

        rel = {
            "id": 470243360,
            "tag_name": "20261205_1ZByyddXekXrMY",
            "name": "Hi.",
            "published_at": "2026-12-05T10:58:03Z",
            "body": "METADATA::EPISODE_DATE::20261205\nMETADATA::HOST::FrontToof\nMETADATA::DURATION::03:23:04",
            "assets": [
                {"id": 1, "name": "01h01m19s_Speaker_clip.mp3", "size": 1486275, "browser_download_url": "https://example.com/clip.mp3"},
                {"id": 2, "name": "20261205_1ZByyddXekXrMY_Hi.mp3", "size": 194990413, "browser_download_url": "https://example.com/full.mp3"},
                {"id": 3, "name": "20261205_1ZByyddXekXrMY.json", "size": 1024, "browser_download_url": "https://example.com/t.json"},
            ],
        }
        raw_json = json.dumps({"segments": [{"start": 433.8, "end": 435.6, "speaker": "Speaker 1", "text": "Hold on."}]})
        rec = idx_mod._build_episode_record(rel, raw_json, rel["assets"][2], False)
        self.assertIsNotNone(rec)
        self.assertEqual(rec["release_id"], 470243360)
        self.assertEqual(rec["published_at"], "2026-12-05T10:58:03Z")
        self.assertEqual(rec["episode_date"], "2026-12-05")
        self.assertEqual(rec["audio_url"], "https://example.com/full.mp3")
        self.assertEqual(rec["segment_count"], 1)

    def test_resolve_unassigned_chunk_speaker_never_falls_back_to_speaker_00(self):
        import spacepipe_transcribe_core as core_mod

        diar_turns = [
            {"start": 10.0, "end": 14.0, "speaker": "SPEAKER_02"},
            {"start": 20.0, "end": 23.0, "speaker": "SPEAKER_04"},
        ]
        # Direct overlap picks SPEAKER_02
        self.assertEqual(
            core_mod.resolve_unassigned_chunk_speaker(11.0, 12.0, diar_turns),
            "SPEAKER_02",
        )
        # Small gap (1.0s) picks nearest neighbor SPEAKER_04
        self.assertEqual(
            core_mod.resolve_unassigned_chunk_speaker(24.0, 24.8, diar_turns, max_gap_sec=2.5),
            "SPEAKER_04",
        )
        # Far gap (> 2.5s) returns SPEAKER_UNASSIGNED instead of SPEAKER_00
        self.assertEqual(
            core_mod.resolve_unassigned_chunk_speaker(40.0, 41.0, diar_turns, max_gap_sec=2.5),
            "SPEAKER_UNASSIGNED",
        )
        # Empty diarization returns SPEAKER_UNASSIGNED
        self.assertEqual(
            core_mod.resolve_unassigned_chunk_speaker(1.0, 2.0, []),
            "SPEAKER_UNASSIGNED",
        )

    def test_split_impure_chunk_clusters_separates_mixed_voices_and_preserves_pure_cluster(self):
        import spacepipe_transcribe_core as core_mod

        vec_a = np.zeros(192, dtype=np.float32)
        vec_a[0] = 1.0
        vec_b = np.zeros(192, dtype=np.float32)
        vec_b[1] = 1.0
        vec_c = np.zeros(192, dtype=np.float32)
        vec_c[2] = 1.0

        segs = [
            # Mixed C1_SPEAKER_00: 2 turns from voice A, 1 short turn near voice A, 2 turns from voice B, 1 short turn near voice B
            {"start": 0.0, "end": 3.0, "chunk_speaker": "C1_SPEAKER_00", "text": "A1"},
            {"start": 4.0, "end": 4.6, "chunk_speaker": "C1_SPEAKER_00", "text": "short near A"},
            {"start": 5.0, "end": 8.0, "chunk_speaker": "C1_SPEAKER_00", "text": "A2"},
            {"start": 50.0, "end": 53.0, "chunk_speaker": "C1_SPEAKER_00", "text": "B1"},
            {"start": 54.0, "end": 54.5, "chunk_speaker": "C1_SPEAKER_00", "text": "short near B"},
            {"start": 55.0, "end": 58.0, "chunk_speaker": "C1_SPEAKER_00", "text": "B2"},
            # Pure C1_SPEAKER_01: 4 turns all voice C
            {"start": 70.0, "end": 73.0, "chunk_speaker": "C1_SPEAKER_01", "text": "C1"},
            {"start": 74.0, "end": 77.0, "chunk_speaker": "C1_SPEAKER_01", "text": "C2"},
            {"start": 78.0, "end": 81.0, "chunk_speaker": "C1_SPEAKER_01", "text": "C3"},
            {"start": 82.0, "end": 85.0, "chunk_speaker": "C1_SPEAKER_01", "text": "C4"},
        ]
        vec_by_idx = {
            0: vec_a,
            2: vec_a,
            3: vec_b,
            5: vec_b,
            6: vec_c,
            7: vec_c,
            8: vec_c,
            9: vec_c,
        }

        updated, sub_embs = core_mod.split_impure_chunk_clusters(segs, vec_by_idx)
        # Voice A turns + short turn near A share one subcluster; Voice B turns + short turn near B share another
        spk_a = updated[0]["chunk_speaker"]
        spk_b = updated[3]["chunk_speaker"]
        self.assertTrue(spk_a.startswith("C1_SPEAKER_00__S"))
        self.assertTrue(spk_b.startswith("C1_SPEAKER_00__S"))
        self.assertNotEqual(spk_a, spk_b)
        self.assertEqual(updated[1]["chunk_speaker"], spk_a)
        self.assertEqual(updated[2]["chunk_speaker"], spk_a)
        self.assertEqual(updated[4]["chunk_speaker"], spk_b)
        self.assertEqual(updated[5]["chunk_speaker"], spk_b)
        # Pure cluster stays unsplit
        for idx in (6, 7, 8, 9):
            self.assertEqual(updated[idx]["chunk_speaker"], "C1_SPEAKER_01")
        # Mean embeddings exist for both split subclusters and pure cluster
        self.assertIn(spk_a, sub_embs)
        self.assertIn(spk_b, sub_embs)
        self.assertIn("C1_SPEAKER_01", sub_embs)

    def test_zerogpu_multipart_matches_each_part_and_reconciles_generic_speakers(self):
        import tempfile, os

        v_guest_a = [1.0] + [0.0] * 191
        v_guest_b = [0.0, 1.0] + [0.0] * 190
        mock_details = {
            "release_id": 777,
            "title": "Two Part ZeroGPU Test",
            "published_at": "2026-12-08T00:00:00Z",
            "body": "",
            "audio_url": "https://example.com/p1.mp3",
            "audio_urls": ["https://example.com/p1.mp3", "https://example.com/p2.mp3"],
            "assets": [],
        }
        rediar_urls = []

        def fake_call(action, audio_url, **kwargs):
            if action == "transcribe":
                if audio_url.endswith("p1.mp3"):
                    return {
                        "duration_seconds": 10.0,
                        "segments": [
                            {"start": 0.0, "end": 4.0, "speaker": "Speaker 1", "text": "Part 1 Logan"},
                            {"start": 5.0, "end": 9.0, "speaker": "Speaker 2", "text": "Part 1 Guest A"},
                        ],
                    }
                return {
                    "duration_seconds": 10.0,
                    "segments": [
                        {"start": 0.0, "end": 4.0, "speaker": "Speaker 1", "text": "Part 2 Guest B"},
                        {"start": 5.0, "end": 9.0, "speaker": "Speaker 2", "text": "Part 2 Guest A"},
                    ],
                }
            rediar_urls.append(audio_url)
            if audio_url.endswith("p1.mp3"):
                return {
                    "segments": [
                        {"start": 0.0, "end": 4.0, "speaker": "Logan", "text": "Part 1 Logan"},
                        {"start": 5.0, "end": 9.0, "speaker": "Speaker 2", "text": "Part 1 Guest A"},
                    ],
                    "matched_speakers": {"Speaker 1": "Logan"},
                    "clusters": {"Speaker 1": [0.0, 0.0, 1.0] + [0.0] * 189, "Speaker 2": v_guest_a},
                }
            return {
                "segments": [
                    {"start": 0.0, "end": 4.0, "speaker": "Speaker 1", "text": "Part 2 Guest B"},
                    {"start": 5.0, "end": 9.0, "speaker": "Speaker 2", "text": "Part 2 Guest A"},
                ],
                "matched_speakers": {},
                "clusters": {"Speaker 1": v_guest_b, "Speaker 2": v_guest_a},
            }

        with tempfile.TemporaryDirectory() as td:
            orig_cwd = os.getcwd()
            os.chdir(td)
            try:
                Path("public/transcripts/episodes").mkdir(parents=True, exist_ok=True)
                with patch.object(sys, "argv", [
                        "cloud_transcribe_client.py",
                        "--release-tag", "20261208_mp_zg",
                        "--no-upload",
                     ]), \
                     patch.object(client_mod, "fetch_release_details", return_value=mock_details), \
                     patch.object(client_mod, "load_verified_voice_profiles", return_value={"Logan": {"embedding": [0.0, 0.0, 1.0] + [0.0] * 189}}), \
                     patch.object(client_mod, "call_zerogpu_space", side_effect=fake_call):
                    client_mod.main()

                saved = json.loads(Path("public/transcripts/episodes/20261208_mp_zg.json").read_text(encoding="utf-8"))
            finally:
                os.chdir(orig_cwd)

        # Both parts went through /rediarize biometric matching
        self.assertEqual(rediar_urls, ["https://example.com/p1.mp3", "https://example.com/p2.mp3"])
        segs = saved["segments"]
        self.assertEqual(segs[0]["speaker"], "Logan")
        # Guest A in Part 1 and Part 2 collapsed into the SAME Speaker label; Guest B stayed distinct
        self.assertEqual(segs[1]["speaker"], segs[3]["speaker"])
        self.assertNotEqual(segs[1]["speaker"], segs[2]["speaker"])


if __name__ == "__main__":
    unittest.main()
