import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest import mock

BASE_DIR = os.path.abspath(os.path.join(os.path.dirname(__file__), ".."))
SCRIPTS_DIR = os.path.join(BASE_DIR, "scripts")
if SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, SCRIPTS_DIR)

import build_transcripts_index as bti
import modal_transcribe_client as modal_client


def _episode(tag):
    return {
        "release_tag": tag,
        "title": tag,
        "segments": [{"start": 0.0, "end": 5.0, "speaker": "Alice", "text": "hello"}],
    }


class TestSummaryIndexGuard(unittest.TestCase):
    def _run(self, existing_count, new_count):
        with tempfile.TemporaryDirectory() as tmp:
            tmp_path = Path(tmp)
            summary_path = tmp_path / "summary.json"
            existing = [{"release_tag": f"old{i}"} for i in range(existing_count)]
            summary_path.write_text(json.dumps(existing), encoding="utf-8")
            episodes = [_episode(f"new{i}") for i in range(new_count)]
            with mock.patch.object(bti, "SUMMARY_INDEX_PATH", summary_path), \
                 mock.patch.object(bti, "DIST_SUMMARY_INDEX_PATH", tmp_path / "dist" / "summary.json"), \
                 mock.patch.object(bti, "EPISODES_DIR", tmp_path / "episodes"), \
                 mock.patch.object(bti, "DIST_EPISODES_DIR", tmp_path / "dist_episodes"):
                bti._write_summary_and_episodes(episodes)
            return json.loads(summary_path.read_text(encoding="utf-8"))

    def test_refuses_to_shrink_healthy_index_by_more_than_half(self):
        rows = self._run(existing_count=100, new_count=3)
        self.assertEqual(len(rows), 100)

    def test_refuses_empty_replacement(self):
        rows = self._run(existing_count=5, new_count=0)
        self.assertEqual(len(rows), 5)

    def test_allows_normal_update(self):
        rows = self._run(existing_count=100, new_count=95)
        self.assertEqual(len(rows), 95)


class TestModalLock(unittest.TestCase):
    def test_refuses_when_another_worker_holds_the_lock(self):
        import cloud_transcribe_client as cloud
        with mock.patch.object(cloud, "acquire_release_lock", return_value=False), \
             mock.patch.object(modal_client, "_transcribe_single") as impl:
            with self.assertRaises(RuntimeError):
                modal_client.transcribe_single(release_tag="20260101_abc")
            impl.assert_not_called()

    def test_releases_lock_even_when_transcription_fails(self):
        import cloud_transcribe_client as cloud
        with mock.patch.object(cloud, "acquire_release_lock", return_value=True), \
             mock.patch.object(cloud, "release_lock_only") as release, \
             mock.patch.object(modal_client, "_transcribe_single", side_effect=ValueError("boom")):
            with self.assertRaises(ValueError):
                modal_client.transcribe_single(release_tag="20260101_abc")
            release.assert_called_once()

    def test_no_lock_without_release_tag(self):
        import cloud_transcribe_client as cloud
        with mock.patch.object(cloud, "acquire_release_lock") as acquire, \
             mock.patch.object(modal_client, "_transcribe_single", return_value={"ok": 1}):
            self.assertEqual(modal_client.transcribe_single(audio_url="http://x"), {"ok": 1})
            acquire.assert_not_called()


if __name__ == "__main__":
    unittest.main()
