import json
import os
import sys
import tempfile
import unittest
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent.parent / "scripts"))

import ingest as ingest_mod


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


class TestIngestEngine(unittest.TestCase):
    def test_read_next_queue_url_handles_comments_crlf_and_non_urls(self):
        with tempfile.TemporaryDirectory() as td:
            q = Path(td) / "batch_queue.txt"
            q.write_bytes(b"\r\n# comment line\r\nnot-a-url\r\n  https://x.com/i/spaces/1lgdQpMkyKEZXp # live space\r\n")
            self.assertEqual(ingest_mod.read_next_queue_url(q), "https://x.com/i/spaces/1lgdQpMkyKEZXp")

    def test_resolve_episode_date_handles_na_and_timestamps(self):
        self.assertEqual(ingest_mod.resolve_episode_date({"release_date": "NA", "upload_date": "20261129"}), "20261129")
        self.assertEqual(ingest_mod.resolve_episode_date({"release_date": "NA", "timestamp": 1735689600}), "20250101")
        today = ingest_mod.resolve_episode_date({"release_date": "NA"})
        self.assertRegex(today, r"^\d{8}$")

    def test_manual_url_always_sets_should_dequeue_false(self):
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            gh_out = td_p / "gh_out.txt"
            quarantine = td_p / "quarantined_spaces.json"
            quarantine.write_text(json.dumps({"quarantined_spaces": []}), encoding="utf-8")

            cfg = ingest_mod.Config(
                work_dir=td_p / "work",
                queue_file=td_p / "batch_queue.txt",
                quarantine_file=quarantine,
                manual_release_tag="",
                manual_url="https://x.com/i/spaces/1lgdQpMkyKEZXp",
                record_live=False,
                audio_bitrate="128k",
                lame_quality="5",
                concurrent_fragments=24,
                encode_workers=2,
                max_duration_secs=41400,
                chunk_secs=36000,
                clean_work_dir=True,
                github_token="",
                github_repo="",
            )
            gh = ingest_mod.GitHubClient("", "")

            fake_mp3 = cfg.work_dir / "20261129_1lgdQpMkyKEZXp_Test.mp3"

            def fake_dl(**kwargs):
                cfg.work_dir.mkdir(parents=True, exist_ok=True)
                fake_mp3.write_bytes(b"ID3DATA")
                return 0, fake_mp3, ""

            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(ingest_mod, "probe_metadata", return_value=({"id": "1lgdQpMkyKEZXp", "live_status": "was_live", "title": "My\nShow"}, "")), \
                 patch.object(ingest_mod, "git_tag_exists", return_value=False), \
                 patch.object(ingest_mod, "run_ytdlp_download", side_effect=fake_dl), \
                 patch.object(ingest_mod, "probe_duration_secs", return_value=120.0):
                rc = ingest_mod.process_url_ingest(cfg, gh)

            self.assertEqual(rc, 0)
            outputs = _parse_gh_outputs(gh_out)
            self.assertEqual(outputs["ingest_status"], "ingested")
            self.assertEqual(outputs["should_dequeue"], "false")
            self.assertEqual(outputs["already_exists"], "false")
            self.assertEqual(outputs["space_title"], "My Show")

    def test_queue_run_deferred_live_keeps_queue_while_ingested_dequeues(self):
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            gh_out = td_p / "gh_out.txt"
            q = td_p / "batch_queue.txt"
            q.write_text("https://x.com/i/spaces/1lgdQpMkyKEZXp\n", encoding="utf-8")
            cfg = ingest_mod.Config(
                work_dir=td_p / "work",
                queue_file=q,
                quarantine_file=td_p / "q.json",
                manual_release_tag="",
                manual_url="",
                record_live=False,
                audio_bitrate="128k",
                lame_quality="5",
                concurrent_fragments=24,
                encode_workers=2,
                max_duration_secs=41400,
                chunk_secs=36000,
                clean_work_dir=True,
                github_token="",
                github_repo="",
            )
            gh = ingest_mod.GitHubClient("", "")

            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(ingest_mod, "probe_metadata", return_value=({"id": "1lgdQpMkyKEZXp", "live_status": "is_live"}, "")), \
                 patch.object(ingest_mod, "git_tag_exists", return_value=False):
                rc = ingest_mod.process_url_ingest(cfg, gh)

            self.assertEqual(rc, 0)
            outputs = _parse_gh_outputs(gh_out)
            self.assertEqual(outputs["ingest_status"], "deferred_live")
            self.assertEqual(outputs["should_dequeue"], "false")

    def test_parallel_transcode_presplits_to_mka_with_reset_timestamps_and_drops_empty_tail(self):
        commands = []

        def fake_run(cmd, **kwargs):
            commands.append(cmd)
            if "-f" in cmd and "segment" in cmd:
                pattern = Path(cmd[-1])
                pattern.parent.mkdir(parents=True, exist_ok=True)
                (pattern.parent / "seg_000.mka").write_bytes(b"SEG0")
                (pattern.parent / "seg_001.mka").write_bytes(b"SEG1")
                (pattern.parent / "seg_002.mka").write_bytes(b"")  # empty tail must be skipped
            elif cmd[0] == "ffmpeg":
                Path(cmd[-1]).write_bytes(b"MP3DATA")
            return type("R", (), {"returncode": 0, "stdout": "", "stderr": ""})()

        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            src = td_p / "input.webm"
            src.write_bytes(b"WEBM")
            dest = td_p / "output.mp3"
            with patch.object(ingest_mod.shutil, "which", return_value="/usr/bin/ffmpeg"), \
                 patch.object(ingest_mod, "probe_duration_secs", return_value=3600.0), \
                 patch.object(ingest_mod.subprocess, "run", side_effect=fake_run):
                ingest_mod.parallel_transcode_to_mp3(src, dest, "128k", "5", workers=4)

            self.assertTrue(dest.exists())
            seg_cmd = commands[0]
            self.assertIn("segment", seg_cmd)
            self.assertIn("-reset_timestamps", seg_cmd)
            self.assertTrue(str(seg_cmd[-1]).endswith(".mka"))
            # Only 2 non-empty segments should be encoded (+ 1 segment cmd + 1 concat mux = 4)
            self.assertEqual(len(commands), 4)

    def test_staged_release_reads_host_and_defers_asset_delete(self):
        with tempfile.TemporaryDirectory() as td:
            td_p = Path(td)
            gh_out = td_p / "gh_out.txt"
            cfg = ingest_mod.Config(
                work_dir=td_p / "work",
                queue_file=td_p / "q.txt",
                quarantine_file=td_p / "quar.json",
                manual_release_tag="20261129_1abcde1234567",
                manual_url="",
                record_live=False,
                audio_bitrate="128k",
                lame_quality="5",
                concurrent_fragments=24,
                encode_workers=2,
                max_duration_secs=41400,
                chunk_secs=36000,
                clean_work_dir=True,
                github_token="tok",
                github_repo="owner/repo",
            )
            gh = ingest_mod.GitHubClient("owner/repo", "tok")
            fake_rel = {
                "name": "Staged Show",
                "body": "METADATA::HOST::@AngelaMaggard3\nMETADATA::SOURCE_ID::1abcde1234567",
                "assets": [{"id": 999, "name": "raw_audio.m4a", "size": 50000, "browser_download_url": "https://example.com/a.m4a"}],
            }

            def fake_dl(asset, dest: Path):
                dest.write_bytes(b"M4A")

            def fake_transcode(**kwargs):
                kwargs["dest_path"].write_bytes(b"MP3")

            with patch.dict(os.environ, {"GITHUB_OUTPUT": str(gh_out)}), \
                 patch.object(gh, "get_release_by_tag", return_value=fake_rel), \
                 patch.object(gh, "download_asset", side_effect=fake_dl), \
                 patch.object(ingest_mod, "parallel_transcode_to_mp3", side_effect=fake_transcode), \
                 patch.object(ingest_mod, "probe_duration_secs", return_value=600.0):
                rc = ingest_mod.process_staged_release(cfg, gh)

            self.assertEqual(rc, 0)
            outputs = _parse_gh_outputs(gh_out)
            self.assertEqual(outputs["host_handle"], "AngelaMaggard3")
            self.assertEqual(outputs["delete_asset_id"], "999")
            self.assertEqual(outputs["needs_release_upload"], "true")

    def test_validate_and_split_rejects_zero_duration_and_permanent_regex_ignores_ffmpeg(self):
        self.assertIsNone(ingest_mod.PERMANENT_ERROR_RE.search("ffmpeg: not found"))
        self.assertIsNotNone(ingest_mod.PERMANENT_ERROR_RE.search("ERROR: [twitter:spaces] 1abc: Twitter Space not found"))
        with tempfile.TemporaryDirectory() as td:
            mp3 = Path(td) / "empty.mp3"
            mp3.write_bytes(b"abc")
            with patch.object(ingest_mod, "probe_duration_secs", return_value=0.0):
                with self.assertRaises(RuntimeError):
                    ingest_mod.validate_and_split_mp3(mp3, Path(td), 41400, 36000)

    def test_config_reads_max_live_record_secs_from_env(self):
        with patch.dict(os.environ, {"MAX_LIVE_RECORD_SECS": "1234"}):
            cfg = ingest_mod.Config.from_env()
            self.assertEqual(cfg.max_live_record_secs, 1234)
        with patch.dict(os.environ, {}, clear=False):
            os.environ.pop("MAX_LIVE_RECORD_SECS", None)
            cfg_default = ingest_mod.Config.from_env()
            self.assertEqual(cfg_default.max_live_record_secs, ingest_mod.DEFAULT_MAX_LIVE_RECORD_SECS)

    def test_live_record_limit_stops_process_and_recovers_part_file(self):
        with tempfile.TemporaryDirectory() as td:
            work_dir = Path(td)
            part_file = work_dir / "20261204_1abcde1234567_Live.ts.part"
            (work_dir / "20261204_1abcde1234567_Live.jpg").write_bytes(b"JPG")

            class FakeProc:
                def __init__(self, *args, **kwargs):
                    self.pid = 99999
                    self._terminated = False
                    self.stdout = iter(["[download] capturing live stream...\n"])
                    part_file.write_bytes(b"TS_AUDIO_STREAM_BYTES")

                def poll(self):
                    return 0 if self._terminated else None

                def wait(self, timeout=None):
                    return -15

            fake_proc = FakeProc()

            def fake_stop(proc):
                proc._terminated = True

            # Force timer to fire immediately for deterministic unit testing
            class ImmediateTimer:
                def __init__(self, interval, fn):
                    self._fn = fn
                    self.daemon = False

                def start(self):
                    self._fn()

                def cancel(self):
                    pass

            with patch.object(ingest_mod.subprocess, "Popen", return_value=fake_proc), \
                 patch.object(ingest_mod, "_stop_process_tree", side_effect=fake_stop) as stop_mock, \
                 patch.object(ingest_mod.threading, "Timer", ImmediateTimer):
                rc, media_path, err = ingest_mod.run_ytdlp_download(
                    url="https://x.com/i/spaces/1abcde1234567",
                    cookie_args=[],
                    work_dir=work_dir,
                    live_status="is_live",
                    concurrent_fragments=24,
                    episode_date="20261204",
                    space_id="1abcde1234567",
                    info_json_path=None,
                    max_live_record_secs=5,
                )

            self.assertEqual(rc, 0)
            self.assertEqual(err, "")
            stop_mock.assert_called_once_with(fake_proc)
            self.assertIsNotNone(media_path)
            assert media_path is not None
            self.assertEqual(media_path.name, "20261204_1abcde1234567_Live.ts")
            self.assertTrue(media_path.exists())
            self.assertEqual(media_path.read_bytes(), b"TS_AUDIO_STREAM_BYTES")
            self.assertFalse(part_file.exists())

    def test_default_max_duration_is_10h_for_youtube_compliance(self):
        self.assertEqual(ingest_mod.DEFAULT_MAX_DURATION_SECS, 36000)

    def test_zero_byte_batch_queue_falls_back_to_space_queue(self):
        prev_cwd = os.getcwd()
        with tempfile.TemporaryDirectory() as td:
            try:
                os.chdir(td)
                Path("batch_queue.txt").write_text("", encoding="utf-8")
                Path("space_queue.txt").write_text(
                    "# comment\nhttps://x.com/i/spaces/1lgdQpMkyKEZXp\n",
                    encoding="utf-8",
                )
                with patch.dict(os.environ, {}, clear=False):
                    os.environ.pop("QUEUE_FILE", None)
                    cfg = ingest_mod.Config.from_env()
                self.assertEqual(cfg.queue_file.name, "space_queue.txt")
            finally:
                os.chdir(prev_cwd)

    def test_download_fallback_ladder_retries_transient_errors_and_steps_down_concurrency(self):
        with tempfile.TemporaryDirectory() as td:
            work_dir = Path(td)
            info_json = work_dir / "space.info.json"
            info_json.write_text("{}", encoding="utf-8")
            final_mp3 = work_dir / "out.m4a"
            final_mp3.write_bytes(b"AUDIO")
            calls = []

            def fake_runner(**kw):
                calls.append({
                    "info": kw["info_json_path"],
                    "conc": kw["concurrent_fragments"],
                    "cookies": list(kw["cookie_args"]),
                })
                if len(calls) < 3:
                    return 1, None, "ERROR: HTTP Error 429: Too Many Requests"
                return 0, final_mp3, ""

            rc, out, err = ingest_mod.download_media_with_fallbacks(
                url="https://x.com/i/spaces/1abcde1234567",
                cookie_args=["--cookies", "cookies.txt"],
                work_dir=work_dir,
                live_status="was_live",
                concurrent_fragments=24,
                episode_date="20261208",
                space_id="1abcde1234567",
                info_json_path=info_json,
                max_live_record_secs=18900,
                runner=fake_runner,
                sleep_fn=lambda _s: None,
            )
            self.assertEqual(rc, 0)
            self.assertEqual(out, final_mp3)
            self.assertEqual(err, "")
            self.assertEqual(len(calls), 3)
            self.assertEqual(calls[0]["conc"], 24)
            self.assertIsNotNone(calls[0]["info"])
            self.assertEqual(calls[1]["conc"], 4)
            self.assertIsNone(calls[1]["info"])
            self.assertEqual(calls[2]["conc"], 1)
            self.assertEqual(calls[2]["cookies"], [])

    def test_download_fallback_ladder_stops_immediately_on_permanent_error(self):
        with tempfile.TemporaryDirectory() as td:
            calls = []

            def fake_runner(**kw):
                calls.append(kw)
                return 1, None, "ERROR: This Space is no longer available (replay is disabled)"

            rc, out, _ = ingest_mod.download_media_with_fallbacks(
                url="https://x.com/i/spaces/1abcde1234567",
                cookie_args=["--cookies", "cookies.txt"],
                work_dir=Path(td),
                live_status="was_live",
                concurrent_fragments=24,
                episode_date="20261208",
                space_id="1abcde1234567",
                info_json_path=None,
                max_live_record_secs=18900,
                runner=fake_runner,
                sleep_fn=lambda _s: None,
            )
            self.assertEqual(rc, 1)
            self.assertIsNone(out)
            self.assertEqual(len(calls), 1)


if __name__ == "__main__":
    unittest.main()
