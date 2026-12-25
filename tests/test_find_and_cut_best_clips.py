import json
import os
import re
import subprocess
import sys
from pathlib import Path

import pytest

BASE_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = BASE_DIR / "scripts"
if str(SCRIPTS_DIR) not in sys.path:
    sys.path.insert(0, str(SCRIPTS_DIR))

import find_and_cut_best_clips as clipper


# ---------------------------------------------------------------------------
# Task 1: Config, .env loading, subprocess env isolation, binary validation
# ---------------------------------------------------------------------------


def test_load_env_files_strict_and_allowlisted(tmp_path, monkeypatch):
    env_file = tmp_path / ".env.local"
    env_file.write_text(
        '# comment\n'
        'export COHERE_API_KEY="coh-123"\n'
        'OPENROUTER_API_KEY=""\n'
        'R2_SECRET_ACCESS_KEY=must_not_load\n'
        'BROKEN_LINE_WITHOUT_EQUALS\n',
        encoding="utf-8",
    )
    monkeypatch.delenv("COHERE_API_KEY", raising=False)
    monkeypatch.delenv("OPENROUTER_API_KEY", raising=False)
    monkeypatch.delenv("R2_SECRET_ACCESS_KEY", raising=False)

    warnings = clipper.load_env_files((env_file,))
    assert os.environ["COHERE_API_KEY"] == "coh-123"
    assert "OPENROUTER_API_KEY" not in os.environ
    assert "R2_SECRET_ACCESS_KEY" not in os.environ
    assert any("BROKEN_LINE_WITHOUT_EQUALS" in w for w in warnings)


def test_get_env_secret_treats_blank_and_whitespace_as_none(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "   ")
    assert clipper.get_env_secret("GEMINI_API_KEY") is None
    monkeypatch.setenv("GEMINI_API_KEY", " gem-key ")
    assert clipper.get_env_secret("GEMINI_API_KEY") == "gem-key"


def test_build_subprocess_env_strips_unrelated_secrets(monkeypatch):
    monkeypatch.setenv("COHERE_API_KEY", "secret-cohere")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "secret-r2")
    monkeypatch.setenv("GH_TOKEN", "ghp-123")
    monkeypatch.setenv("GITHUB_TOKEN", "ghp-456")

    agy_env = clipper.build_subprocess_env("agy")
    gh_env = clipper.build_subprocess_env("gh", token="ghp-override")
    ff_env = clipper.build_subprocess_env("ffmpeg")

    for leaked in ("COHERE_API_KEY", "R2_SECRET_ACCESS_KEY"):
        assert leaked not in agy_env
        assert leaked not in gh_env
        assert leaked not in ff_env

    assert "GH_TOKEN" not in agy_env
    assert "GITHUB_TOKEN" not in agy_env
    assert gh_env["GH_TOKEN"] == "ghp-override"
    assert gh_env["GITHUB_TOKEN"] == "ghp-override"


def test_find_ffmpeg_validates_override_binary(tmp_path, monkeypatch):
    fake_bin = tmp_path / "ffmpeg.exe"
    fake_bin.write_text("stub", encoding="utf-8")
    monkeypatch.setenv("FFMPEG_PATH", str(fake_bin))

    monkeypatch.setattr(
        clipper.subprocess,
        "run",
        lambda cmd, **kw: subprocess.CompletedProcess(cmd, 0, "ffmpeg version 7.0", ""),
    )
    assert clipper.find_ffmpeg(validate=True) == str(fake_bin)

    monkeypatch.setattr(
        clipper.subprocess,
        "run",
        lambda cmd, **kw: subprocess.CompletedProcess(cmd, 1, "", "bad binary"),
    )
    monkeypatch.setattr(clipper.shutil, "which", lambda _: None)
    assert clipper.find_ffmpeg(validate=True) is None


# ---------------------------------------------------------------------------
# Task 2: Boundary validation, path traversal guard, filenames, hashes
# ---------------------------------------------------------------------------


def test_validate_repo_slug_and_release_tag():
    assert clipper.validate_repo_slug("owner/repo-1.2") == "owner/repo-1.2"
    assert clipper.validate_release_tag("20261023_1yGBePgdOgoKN") == "20261023_1yGBePgdOgoKN"
    with pytest.raises(ValueError):
        clipper.validate_repo_slug("../evil/repo")
    with pytest.raises(ValueError):
        clipper.validate_repo_slug("only-one-part")
    with pytest.raises(ValueError):
        clipper.validate_release_tag("../escape")
    with pytest.raises(ValueError):
        clipper.validate_release_tag("tag with spaces")


@pytest.mark.parametrize(
    "bad_name",
    ["../pwn.mp3", "..\\pwn.mp3", "sub/file.json", "sub\\file.json", "C:evil.mp3", "a\x00b.mp3", "", ".", ".."],
)
def test_safe_path_under_root_rejects_traversal(tmp_path, bad_name):
    with pytest.raises(ValueError):
        clipper.safe_path_under_root(tmp_path, bad_name)


def test_safe_path_under_root_allows_clean_basename(tmp_path):
    p = clipper.safe_path_under_root(tmp_path, "episode_transcript.json")
    assert p == tmp_path.resolve() / "episode_transcript.json"


def test_sanitize_filename_handles_reserved_names_with_extensions_and_unicode():
    assert clipper.sanitize_filename("CON.txt").lower() == "con_safe.txt"
    assert clipper.sanitize_filename("aux").lower() == "aux_safe"
    assert clipper.sanitize_filename("lpt1.mp3").lower() == "lpt1_safe.mp3"
    cleaned = clipper.sanitize_filename("bad\x07title\nname\u200b")
    assert "\x07" not in cleaned and "\n" not in cleaned
    assert clipper.sanitize_filename("   ") == "clip"


def test_build_clip_filename_deterministic_and_keeps_timestamp_prefix(tmp_path):
    f1 = clipper.build_clip_filename("ep1", 439.0, 469.0, "Same Long Title " * 5, out_dir=tmp_path)
    f1_repeat = clipper.build_clip_filename("ep1", 439.0, 469.0, "Same Long Title " * 5, out_dir=tmp_path)
    f2 = clipper.build_clip_filename("ep1", 439.0, 485.0, "Same Long Title " * 5, out_dir=tmp_path)
    assert f1 == f1_repeat
    assert f1 != f2
    assert re.match(r"^07m19s_.+_[0-9a-f]{6}\.mp3$", f1)
    assert re.match(r"^07m19s_.+_[0-9a-f]{6}\.mp3$", f2)
    assert len(str(tmp_path / f1)) < 245


# ---------------------------------------------------------------------------
# Task 3: Transcript normalization, budgeted windowing, and heuristics
# ---------------------------------------------------------------------------


def test_normalize_transcript_converts_milliseconds_without_breaking_marathon_seconds():
    ms_payload = {
        "title": "MS Space",
        "segments": [
            {"start": 34620, "end": 38361, "speaker": "A", "text": "Hello world one"},
            {"start": 40946, "end": 41411, "speaker": "B", "text": "Oh you did?"},
        ],
    }
    _, segs_ms, stats_ms = clipper.normalize_transcript_payload(ms_payload)
    assert stats_ms["unit_scaled"] == "ms_to_s"
    assert segs_ms[0]["start"] == pytest.approx(34.62)
    assert segs_ms[0]["end"] == pytest.approx(38.361)

    marathon_sec = {
        "title": "54h Space",
        "segments": [
            {"start": 193730.1, "end": 193743.56, "speaker": "Host", "text": "Long space ending"},
            {"start": 23.16, "end": 25.0, "speaker": "Host", "text": "Opening line"},
        ],
    }
    _, segs_s, stats_s = clipper.normalize_transcript_payload(marathon_sec)
    assert stats_s["unit_scaled"] == "none"
    assert segs_s[0]["start"] == pytest.approx(23.16)
    assert segs_s[1]["start"] == pytest.approx(193730.1)

    single_float_long = [{"start": 85.972, "end": 28396.448, "speaker": "Host", "text": "Long single float segment"}]
    _, segs_f, stats_f = clipper.normalize_transcript_payload(single_float_long)
    assert stats_f["unit_scaled"] == "none"
    assert segs_f[0]["end"] == pytest.approx(28396.448)


def test_normalize_transcript_uses_ffprobe_duration_ratio_for_ms():
    payload = [{"start": 45000, "end": 52000, "speaker": "A", "text": "Short clip in ms"}]
    _, segs, stats = clipper.normalize_transcript_payload(payload, media_duration_sec=60.0)
    assert stats["unit_scaled"] == "ms_to_s"
    assert segs[0]["start"] == pytest.approx(45.0)


def test_normalize_transcript_drops_inverted_and_nan_segments():
    payload = [
        {"start": 10.0, "end": 5.0, "speaker": "A", "text": "Inverted"},
        {"start": float("nan"), "end": 12.0, "speaker": "A", "text": "NaN"},
        {"start": -2.0, "end": 4.0, "speaker": "A", "text": "Negative"},
        {"start": 12.0, "end": 18.0, "speaker": "A", "text": "Valid line"},
    ]
    _, segs, stats = clipper.normalize_transcript_payload(payload)
    assert len(segs) == 1
    assert segs[0]["text"] == "Valid line"
    assert stats["dropped_inverted"] == 1


def test_build_transcript_windows_respects_char_budget():
    segs = [
        {"start": float(i * 5), "end": float(i * 5 + 4), "speaker": "Host", "text": "word " * 40}
        for i in range(40)
    ]
    windows = clipper.build_transcript_windows(segs, max_turns=1500, overlap_turns=5, max_chars=1200)
    assert len(windows) > 1
    assert all(len(w["text"]) <= 1200 for w in windows)


def test_heuristic_handles_short_offset_episode_and_word_boundaries():
    segs = [
        {"start": 240.0, "end": 246.0, "speaker": "Host", "text": "Short delayed opening"},
        {"start": 246.5, "end": 252.0, "speaker": "Guest", "text": "Second short line"},
    ]
    clips = clipper.extract_heuristic_highlights(segs, limit=3)
    assert len(clips) == 1
    assert clips[0]["start_seconds"] >= 240.0
    assert clips[0]["end_seconds"] <= 252.0


def test_deduplicate_candidates_uses_interval_overlap():
    cands = [
        {"episode": "ep1", "start_seconds": 10.0, "end_seconds": 50.0, "viral_score": 9},
        {"episode": "ep1", "start_seconds": 30.0, "end_seconds": 70.0, "viral_score": 8},  # 50% overlap!
        {"episode": "ep1", "start_seconds": 100.0, "end_seconds": 130.0, "viral_score": 7},
    ]
    deduped = clipper.deduplicate_candidates(cands, limit=5, start_gap_sec=15.0, overlap_ratio=0.5)
    assert len(deduped) == 2
    assert [c["start_seconds"] for c in deduped] == [10.0, 100.0]


# ---------------------------------------------------------------------------
# Task 4: Tolerant parser, retries, health circuit breaker, Gemini REST, AGY
# ---------------------------------------------------------------------------


def test_extract_json_payload_handles_bom_prose_and_bad_sibling():
    raw = (
        '\ufeffHere are the highlights:\n```json\n'
        '{"clips": ['
        '{"start_seconds": 10, "end_seconds": 45, "title": "Good", "viral_score": 15, "speakers": "Logan, Angela"}, '
        '{"start_seconds": "NaN", "end_seconds": 20, "title": "Bad"}, '
        '{"start_seconds": 100, "end_seconds": 105, "title": "TooShort"}'
        ']}\n```\nHope this helps!'
    )
    parsed = clipper.extract_json_payload(raw)
    valid, reasons = clipper.parse_and_clean_clips(parsed["clips"], min_clip_sec=20.0, max_clip_sec=90.0, provider_name="openrouter")
    assert len(valid) == 1
    assert valid[0]["title"] == "Good"
    assert valid[0]["viral_score"] == 10
    assert valid[0]["speakers"] == ["Logan", "Angela"]
    assert valid[0]["provider"] == "openrouter"
    assert len(reasons) == 2


def test_http_post_json_retries_429_with_retry_after(monkeypatch):
    calls = []
    sleeps = []

    class FakeResp:
        def __init__(self, code, body, headers=None):
            self.status_code = code
            self._body = body
            self.headers = headers or {}
            self.text = json.dumps(body)

        def json(self):
            return self._body

    responses = [
        FakeResp(429, {"error": "rate"}, {"Retry-After": "2"}),
        FakeResp(200, {"choices": [{"message": {"content": "{}"}}]}),
    ]
    monkeypatch.setattr(clipper.requests, "post", lambda *a, **kw: (calls.append(1) or responses.pop(0)))
    monkeypatch.setattr(clipper.time, "sleep", lambda s: sleeps.append(s))
    data, status = clipper._http_post_json("https://example.test", {}, {}, 5.0, 10.0)
    assert status == "ok"
    assert len(calls) == 2
    assert sleeps and sleeps[0] >= 2.0


def test_provider_health_trips_on_permanent_auth_error():
    health = clipper.ProviderHealth(deadline_sec=60.0)
    assert health.is_available("cohere") is True
    health.record_failure("cohere", "permanent", "401 Unauthorized")
    assert health.is_available("cohere") is False


def test_call_agy_uses_stdin_and_kills_tree_on_timeout(monkeypatch):
    monkeypatch.setattr(clipper, "find_agy_cli", lambda: "agy")
    killed = []

    class FakeProc:
        pid = 99999
        returncode = None

        def communicate(self, input=None, timeout=None):
            assert input is not None and "user" in input
            raise subprocess.TimeoutExpired(cmd=["agy"], timeout=timeout)

        def kill(self):
            killed.append("direct_kill")

    captured_cmds = []

    def fake_popen(cmd, **kw):
        captured_cmds.append((cmd, kw))
        return FakeProc()

    monkeypatch.setattr(clipper.subprocess, "Popen", fake_popen)
    monkeypatch.setattr(clipper, "_kill_process_tree", lambda proc: killed.append(proc.pid))

    res = clipper.call_agy_highlight_discovery("[10.0s - 40.0s] Host: hi", limit=2)
    assert res == []
    assert 99999 in killed
    cmd, kw = captured_cmds[0]
    assert "--input-format" in cmd and "stream-json" in cmd
    assert "[10.0s - 40.0s]" not in " ".join(cmd)
    assert "COHERE_API_KEY" not in (kw.get("env") or {})


# ---------------------------------------------------------------------------
# Task 5: ffprobe-verified FFmpeg slicing, VBR buffer, and duration tolerance
# ---------------------------------------------------------------------------


def test_slice_audio_clip_rejects_nan_and_out_of_bounds(tmp_path):
    out = tmp_path / "out.mp3"
    ok, _, err = clipper.slice_audio_clip("in.mp3", float("nan"), 30.0, str(out), media_duration_sec=100.0)
    assert not ok
    assert "finite" in err.lower()

    ok2, _, err2 = clipper.slice_audio_clip("in.mp3", 120.0, 140.0, str(out), media_duration_sec=100.0)
    assert not ok2
    assert "bounds" in err2.lower() or "short" in err2.lower()


def test_slice_audio_clip_hybrid_vbr_seek_30s_and_tolerance(tmp_path, monkeypatch):
    out = tmp_path / "cat" / "02m00s_vbr_abc123.mp3"
    monkeypatch.setattr(clipper, "find_ffmpeg", lambda validate=False: "ffmpeg")
    monkeypatch.setattr(clipper, "find_ffprobe", lambda validate=False: "ffprobe")
    captured_cmds = []

    def fake_run(cmd, **kw):
        captured_cmds.append(cmd)
        if cmd[-1] != "-":
            Path(cmd[-1]).write_bytes(b"ID3valid")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(clipper.subprocess, "run", fake_run)
    # start=120 -> safe_start=118.5 -> pre_input=88.5, in-graph atrim start=30.0; target=22.3s, probed=22.0s (within 0.5s tolerance)
    monkeypatch.setattr(clipper, "probe_audio_duration", lambda p: 22.0)

    ok, actual_dur, err = clipper.slice_audio_clip("in.mp3", 120.0, 140.0, str(out), media_duration_sec=500.0)
    assert ok, err
    assert actual_dur == pytest.approx(22.0)
    assert out.exists()

    cmd = captured_cmds[0]
    i_idx = cmd.index("-i")
    pre_ss_idx = cmd.index("-ss")
    assert pre_ss_idx < i_idx
    assert float(cmd[pre_ss_idx + 1]) == pytest.approx(88.5)
    # Must NOT place `-ss` after `-i` (that causes afade to run on unshifted buffer timestamps)
    assert "-ss" not in cmd[i_idx + 1 :]
    af_val = cmd[cmd.index("-af") + 1]
    assert "atrim=start=30.000:duration=22.300" in af_val
    assert af_val.index("atrim=") < af_val.index("afade=t=in")
    assert "afade=t=out:st=22.00:d=0.30" in af_val


def test_slice_audio_clip_real_ffmpeg_preserves_full_audio_after_vbr_seek(tmp_path):
    ffmpeg_bin = clipper.find_ffmpeg(validate=True)
    if not ffmpeg_bin:
        pytest.skip("ffmpeg not available")

    src = tmp_path / "tone_90s.mp3"
    gen = subprocess.run(
        [
            ffmpeg_bin, "-y", "-nostdin",
            "-f", "lavfi", "-i", "sine=frequency=440:duration=90",
            "-c:a", "libmp3lame", "-b:a", "128k",
            str(src),
        ],
        capture_output=True,
        text=True,
        timeout=30,
    )
    assert gen.returncode == 0, gen.stderr

    # 1) 40s clip past 30s VBR buffer (previously lost last 30s to silence)
    out_40 = tmp_path / "clip_40s.mp3"
    ok40, dur40, err40 = clipper.slice_audio_clip(str(src), 45.0, 82.7, str(out_40), media_duration_sec=90.0)
    assert ok40, err40
    assert dur40 == pytest.approx(40.0, abs=0.4)

    # 2) 22s clip past 30s VBR buffer (previously 100% silent!)
    out_22 = tmp_path / "clip_22s.mp3"
    ok22, dur22, err22 = clipper.slice_audio_clip(str(src), 45.0, 64.7, str(out_22), media_duration_sec=90.0)
    assert ok22, err22
    assert dur22 == pytest.approx(22.0, abs=0.4)

    # 3) 15s clip within first 30s (pre_seek == 0)
    out_15 = tmp_path / "clip_15s.mp3"
    ok15, dur15, err15 = clipper.slice_audio_clip(str(src), 6.5, 19.2, str(out_15), media_duration_sec=90.0)
    assert ok15, err15
    assert dur15 == pytest.approx(15.0, abs=0.4)

    # Verify silence detector finds NO long silence on any of the three outputs
    for p, expected_dur in ((out_40, 40.0), (out_22, 22.0), (out_15, 15.0)):
        healthy, health_err = clipper.probe_clip_audio_health(str(p), expected_dur)
        assert healthy, f"{p.name}: {health_err}"


def _make_latin1_tagged_mp3(ffmpeg_bin, path, source):
    """Copies `source` and writes ID3 tags holding raw Latin-1 bytes (invalid UTF-8).

    ffmpeg echoes input metadata to stderr, so decoding that output as strict UTF-8
    raises UnicodeDecodeError, as seen in CI run 51684556265.
    """
    meta = path.parent / f"{path.stem}_meta.txt"
    meta.write_bytes(b";FFMETADATA1\ntitle=caf\xe9 latin\xff bytes\ncomment=more \xe9\n")
    gen = subprocess.run(
        [ffmpeg_bin, "-y", "-nostdin", "-i", str(source), "-i", str(meta),
         "-map_metadata", "1", "-c", "copy", str(path)],
        capture_output=True,
        timeout=30,
    )
    assert gen.returncode == 0, gen.stderr.decode("utf-8", "replace")
    probe = subprocess.run(
        [ffmpeg_bin, "-hide_banner", "-nostdin", "-i", str(path), "-f", "null", "-"],
        capture_output=True,
        timeout=30,
    )
    with pytest.raises(UnicodeDecodeError):
        probe.stderr.decode("utf-8")


def test_slice_audio_clip_handles_non_utf8_ffmpeg_metadata(tmp_path):
    ffmpeg_bin = clipper.find_ffmpeg(validate=True)
    if not ffmpeg_bin:
        pytest.skip("ffmpeg not available")

    tone = tmp_path / "tone_30s.mp3"
    gen = subprocess.run(
        [ffmpeg_bin, "-y", "-nostdin", "-f", "lavfi", "-i", "sine=frequency=440:duration=30",
         "-c:a", "libmp3lame", "-b:a", "128k", str(tone)],
        capture_output=True,
        timeout=30,
    )
    assert gen.returncode == 0, gen.stderr.decode("utf-8", "replace")
    src = tmp_path / "latin1_tagged.mp3"
    _make_latin1_tagged_mp3(ffmpeg_bin, src, tone)

    out = tmp_path / "clip_latin1.mp3"
    ok, dur, err = clipper.slice_audio_clip(str(src), 5.0, 15.0, str(out), media_duration_sec=30.0)
    assert ok, err
    assert "codec can't decode" not in err
    assert out.exists() and out.stat().st_size > 0
    assert dur == pytest.approx(12.3, abs=0.6)

    # The silence/volume health check must still read ffmpeg's stderr for such files.
    healthy, health_err = clipper.probe_clip_audio_health(str(out), dur or 12.3)
    assert healthy, health_err


def test_probe_clip_audio_health_detects_silence_with_non_utf8_metadata(tmp_path):
    ffmpeg_bin = clipper.find_ffmpeg(validate=True)
    if not ffmpeg_bin:
        pytest.skip("ffmpeg not available")

    silent = tmp_path / "silent_10s.mp3"
    gen = subprocess.run(
        [ffmpeg_bin, "-y", "-nostdin", "-f", "lavfi", "-i", "anullsrc=r=44100:cl=mono",
         "-t", "10", "-c:a", "libmp3lame", "-b:a", "128k", str(silent)],
        capture_output=True,
        timeout=30,
    )
    assert gen.returncode == 0, gen.stderr.decode("utf-8", "replace")
    tagged = tmp_path / "silent_latin1_tagged.mp3"
    _make_latin1_tagged_mp3(ffmpeg_bin, tagged, silent)

    healthy, health_err = clipper.probe_clip_audio_health(str(tagged), 10.0)
    assert not healthy
    assert "silent" in health_err.lower()


def test_slice_cross_part_audio_clip_handles_non_utf8_ffmpeg_metadata(tmp_path):
    ffmpeg_bin = clipper.find_ffmpeg(validate=True)
    if not ffmpeg_bin:
        pytest.skip("ffmpeg not available")

    tone = tmp_path / "tone_20s.mp3"
    gen = subprocess.run(
        [ffmpeg_bin, "-y", "-nostdin", "-f", "lavfi", "-i", "sine=frequency=440:duration=20",
         "-c:a", "libmp3lame", "-b:a", "128k", str(tone)],
        capture_output=True,
        timeout=30,
    )
    assert gen.returncode == 0, gen.stderr.decode("utf-8", "replace")
    part1 = tmp_path / "part1_latin1.mp3"
    part2 = tmp_path / "part2_latin1.mp3"
    _make_latin1_tagged_mp3(ffmpeg_bin, part1, tone)
    _make_latin1_tagged_mp3(ffmpeg_bin, part2, tone)

    out = tmp_path / "cross_latin1.mp3"
    ok, dur, err = clipper.slice_cross_part_audio_clip(
        str(part1), 12.0, 20.0, str(part2), 6.0, str(out)
    )
    assert ok, err
    assert out.exists() and out.stat().st_size > 0


def test_probe_clip_audio_health_rejects_silent_and_trailing_silence(tmp_path, monkeypatch):
    monkeypatch.setattr(clipper, "find_ffmpeg", lambda validate=False: "ffmpeg")

    monkeypatch.setattr(
        clipper.subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(
            a[0], 0, "", "[Parsed_volumedetect_1] max_volume: -91.0 dB\n"
        ),
    )
    ok_silent, err_silent = clipper.probe_clip_audio_health("x.mp3", 25.0)
    assert not ok_silent
    assert "silent" in err_silent.lower()

    monkeypatch.setattr(
        clipper.subprocess,
        "run",
        lambda *a, **kw: subprocess.CompletedProcess(
            a[0],
            0,
            "",
            "[Parsed_silencedetect_0] silence_start: 10.42\n"
            "[Parsed_silencedetect_0] silence_end: 40.70 | silence_duration: 30.28\n"
            "[Parsed_volumedetect_1] max_volume: -0.8 dB\n",
        ),
    )
    ok_trail, err_trail = clipper.probe_clip_audio_health("x.mp3", 40.7)
    assert not ok_trail
    assert "trailing silence" in err_trail.lower()


def test_slice_audio_clip_fails_when_truncated_beyond_tolerance(tmp_path, monkeypatch):
    out = tmp_path / "cat" / "01m30s_eof_abc123.mp3"
    monkeypatch.setattr(clipper, "find_ffmpeg", lambda validate=False: "ffmpeg")
    monkeypatch.setattr(clipper, "find_ffprobe", lambda validate=False: "ffprobe")

    def fake_run(cmd, **kw):
        Path(cmd[-1]).write_bytes(b"ID3short")
        return subprocess.CompletedProcess(cmd, 0, "", "")

    monkeypatch.setattr(clipper.subprocess, "run", fake_run)
    monkeypatch.setattr(clipper, "probe_audio_duration", lambda p: 2.0)

    ok, _, err = clipper.slice_audio_clip("in.mp3", 90.0, 105.0, str(out), media_duration_sec=100.0)
    assert not ok
    assert "truncated" in err.lower() or "short" in err.lower()
    assert not out.exists()


# ---------------------------------------------------------------------------
# Task 6: Atomic/locked catalog writes, Markdown escaping, non-destructive sync
# ---------------------------------------------------------------------------


def test_atomic_write_json_retries_on_permission_error(tmp_path, monkeypatch):
    target = tmp_path / "catalog.json"
    attempts = {"n": 0}
    real_replace = os.replace

    def flaky_replace(src, dst):
        attempts["n"] += 1
        if attempts["n"] < 3:
            raise PermissionError("Windows Defender lock")
        return real_replace(src, dst)

    monkeypatch.setattr(clipper.os, "replace", flaky_replace)
    monkeypatch.setattr(clipper.time, "sleep", lambda _: None)

    clipper.atomic_write_json(target, [{"ok": True}])
    assert attempts["n"] == 3
    assert json.loads(target.read_text(encoding="utf-8")) == [{"ok": True}]


def test_sync_output_to_public_clips_preserves_existing_files_and_angela(tmp_path):
    out_dir = tmp_path / "best_saved_clips"
    pub_dir = tmp_path / "public" / "clips"
    (out_dir / "Humor_&_Banter").mkdir(parents=True)
    (out_dir / "Humor_&_Banter" / "01m00s_new_abc123.mp3").write_bytes(b"new")

    (pub_dir / "Humor_&_Banter").mkdir(parents=True)
    (pub_dir / "Humor_&_Banter" / "00m30s_old_existing.mp3").write_bytes(b"keep-me")
    (pub_dir / "angela").mkdir(parents=True)
    (pub_dir / "angela" / "AQ-0001.wav").write_bytes(b"keep-angela")

    new_clips = [{
        "title": "New [link](https://evil.test)",
        "category": "Humor & Banter",
        "start_seconds": 60.0,
        "end_seconds": 90.0,
        "speakers": ["Alice", "Bob"],
        "viral_score": 9,
        "reason": "Funny *banter*",
        "transcript_snippet": "Line1\nLine2",
        "episode": "ep_2",
        "duration": 30.0,
        "file_path": "best_saved_clips/Humor_&_Banter/01m00s_new_abc123.mp3",
    }]
    clipper.sync_output_to_public_clips(out_dir, pub_dir, new_clips)
    assert (pub_dir / "Humor_&_Banter" / "00m30s_old_existing.mp3").exists()
    assert (pub_dir / "Humor_&_Banter" / "01m00s_new_abc123.mp3").exists()
    assert (pub_dir / "angela" / "AQ-0001.wav").exists()

    md = (pub_dir / "CLIPS_CATALOG.md").read_text(encoding="utf-8")
    assert "[link](https://evil.test)" not in md
    assert "Line1 Line2" in md

    # Re-merging same episode with replace_episodes replaces without duplicating
    clipper.sync_output_to_public_clips(out_dir, pub_dir, new_clips, replace_episodes={"ep_2"})
    cat = json.loads((pub_dir / "clips_catalog.json").read_text(encoding="utf-8"))
    assert len(cat) == 1


# ---------------------------------------------------------------------------
# Task 7 & 8: Release upload verification, manifest, portable paths, E2E
# ---------------------------------------------------------------------------


def test_upload_release_assets_checks_rest_status_and_verifies_assets(tmp_path, monkeypatch):
    f1 = tmp_path / "ep_clips.json"
    f1.write_text("[]", encoding="utf-8")
    monkeypatch.setattr(clipper.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("no gh")))

    class FakeResp:
        def __init__(self, code, payload=None):
            self.status_code = code
            self._payload = payload if payload is not None else {}
            self.text = json.dumps(self._payload)
            self.headers = {}

        def json(self):
            return self._payload

        def raise_for_status(self):
            if self.status_code >= 400:
                raise clipper.requests.HTTPError(f"HTTP {self.status_code}")

    monkeypatch.setattr(clipper.requests, "get", lambda *a, **kw: FakeResp(200, []))
    monkeypatch.setattr(clipper.requests, "post", lambda *a, **kw: FakeResp(500, {"message": "boom"}))
    ok, err = clipper.upload_release_assets("owner/repo", "tag+1", 42, [f1], token="tok")
    assert not ok
    assert "500" in err or "boom" in err


def test_upload_release_assets_verifies_uploaded_assets_after_rest_post(tmp_path, monkeypatch):
    f1 = tmp_path / "ep_clips.json"
    f1.write_text("[]", encoding="utf-8")
    monkeypatch.setattr(clipper.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("no gh")))

    get_calls = {"n": 0}

    class FakeResp:
        def __init__(self, code, payload=None):
            self.status_code = code
            self._payload = payload if payload is not None else {}
            self.text = json.dumps(self._payload)
            self.headers = {}

        def json(self):
            return self._payload

        def raise_for_status(self):
            if self.status_code >= 400:
                raise clipper.requests.HTTPError(f"HTTP {self.status_code}")

    def fake_get(url, **kw):
        get_calls["n"] += 1
        if get_calls["n"] == 1:
            return FakeResp(200, [])
        return FakeResp(200, [{"name": "ep_clips.json", "size": f1.stat().st_size}])

    monkeypatch.setattr(clipper.requests, "get", fake_get)
    monkeypatch.setattr(clipper.requests, "post", lambda *a, **kw: FakeResp(201, {"id": 1}))
    ok, err = clipper.upload_release_assets("owner/repo", "20261023_tag", 42, [f1], token="tok")
    assert ok, err


def test_process_release_rejects_traversal_asset_name(monkeypatch):
    class FakeResp:
        status_code = 200
        headers = {}

        def json(self):
            return {
                "id": 99,
                "assets": [
                    {"name": "../../evil.json", "size": 100, "browser_download_url": "https://example.test/e.json"},
                    {"name": "episode.mp3", "size": 1000, "browser_download_url": "https://example.test/e.mp3"},
                ],
            }

        def raise_for_status(self):
            pass

    monkeypatch.setattr(clipper.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("no gh")))
    monkeypatch.setattr(clipper.requests, "get", lambda *a, **kw: FakeResp())
    res = clipper.process_release("20261023_abc", repo="owner/repo")
    assert res.status == "failed"


def test_process_release_rewrites_persistent_posix_paths_and_skips_sidecar(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    out_dir = tmp_path / "best_saved_clips"

    transcript_bytes = json.dumps({
        "title": "Test Ep",
        "segments": [
            {"start": 10.0, "end": 25.0, "speaker": "Host", "text": "haha that was crazy!"},
            {"start": 25.5, "end": 42.0, "speaker": "Guest", "text": "unbelievable story right there!"},
        ],
    }).encode("utf-8")
    sidecar_bytes = json.dumps({"note": "not a transcript"}).encode("utf-8")
    mp3_bytes = b"ID3fake_mp3_data" * 100

    class FakeResp:
        def __init__(self, code, json_data=None, content=b""):
            self.status_code = code
            self._json = json_data
            self.content = content
            self.text = content.decode("utf-8", "ignore")
            self.headers = {}

        def json(self):
            return self._json

        def raise_for_status(self):
            if self.status_code >= 400:
                raise clipper.requests.HTTPError(f"HTTP {self.status_code}")

        def iter_content(self, chunk_size=1024):
            yield self.content

    def fake_get(url, **kw):
        if "releases/tags/" in url:
            return FakeResp(200, {
                "id": 55,
                "assets": [
                    {"name": "metadata_sidecar.json", "size": len(sidecar_bytes), "updated_at": "2026-12-01T00:00:00Z", "browser_download_url": "https://dl.test/sidecar.json"},
                    {"name": "20261023_ep.json", "size": len(transcript_bytes), "updated_at": "2026-11-01T00:00:00Z", "browser_download_url": "https://dl.test/ep.json"},
                    {"name": "20261023_ep.mp3", "size": len(mp3_bytes), "browser_download_url": "https://dl.test/ep.mp3"},
                ],
            })
        if url.endswith("sidecar.json"):
            return FakeResp(200, content=sidecar_bytes)
        if url.endswith("ep.json"):
            return FakeResp(200, content=transcript_bytes)
        if url.endswith("ep.mp3"):
            return FakeResp(200, content=mp3_bytes)
        raise AssertionError(f"Unexpected URL: {url}")

    monkeypatch.setattr(clipper.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("no gh")))
    monkeypatch.setattr(clipper.requests, "get", fake_get)
    monkeypatch.setattr(clipper, "probe_audio_duration", lambda p: 120.0)
    monkeypatch.setattr(clipper, "call_highlight_discovery", lambda *a, **kw: [])
    monkeypatch.setattr(clipper, "slice_audio_clip", lambda audio, st, en, out_p, **kw: (Path(out_p).parent.mkdir(parents=True, exist_ok=True), Path(out_p).write_bytes(b"mp3"), (True, 32.0, ""))[2])
    monkeypatch.setattr(clipper, "upload_release_assets", lambda *a, **kw: (True, ""))

    res = clipper.process_release("20261023_ep", repo="owner/repo", output_dir=str(out_dir), provider="heuristic")
    assert res.status == "success"
    assert len(res.clips) >= 1
    fp = res.clips[0]["file_path"]
    assert fp.startswith("best_saved_clips/")
    assert "\\" not in fp
    assert "clips_out" not in fp
    assert (out_dir / "20261023_ep_clips.json").exists()
    assert isinstance(json.loads((out_dir / "20261023_ep_clips.json").read_text(encoding="utf-8")), list)
    assert (out_dir / "20261023_ep.clips_manifest.json").exists()


def test_end_to_end_local_episode_cli(tmp_path, monkeypatch):
    monkeypatch.chdir(tmp_path)
    (tmp_path / "public").mkdir()
    t_file = tmp_path / "ep1.json"
    t_file.write_text(json.dumps([
        {"start": 5.0, "end": 22.0, "speaker": "Host", "text": "haha this is hilarious and crazy!"},
        {"start": 22.5, "end": 40.0, "speaker": "Guest", "text": "no way that actually happened!"},
    ]), encoding="utf-8")
    a_file = tmp_path / "ep1.mp3"
    a_file.write_bytes(b"ID3" + b"\x00" * 100)
    out_dir = tmp_path / "best_saved_clips"

    monkeypatch.setattr(clipper, "probe_audio_duration", lambda p: 60.0)
    monkeypatch.setattr(clipper, "slice_audio_clip", lambda audio, st, en, out_p, **kw: (Path(out_p).parent.mkdir(parents=True, exist_ok=True), Path(out_p).write_bytes(b"mp3"), (True, 35.0, ""))[2])
    monkeypatch.setattr(sys, "argv", [
        "find_and_cut_best_clips.py",
        "--json", str(t_file),
        "--audio", str(a_file),
        "--output-dir", str(out_dir),
        "--provider", "heuristic",
        "--limit", "2",
    ])
    clipper.main()
    pub_cat = json.loads((tmp_path / "public" / "clips" / "clips_catalog.json").read_text(encoding="utf-8"))
    assert len(pub_cat) >= 1
    assert pub_cat[0]["end_seconds"] > pub_cat[0]["start_seconds"]
    assert pub_cat[0]["file_path"].startswith("best_saved_clips/")


def test_sync_clips_catalog_strips_deterministic_hash_in_fallback_title():
    import sync_clips_catalog as sync_cat
    info = sync_cat.parse_clip_info("07m19s_Funny_Banter_Moment_a1b2c3.mp3", "Ep Title", "https://cdn.test/clip.mp3")
    assert info["title"] == "Funny Banter Moment"


def test_catalog_file_lock_acquires_and_releases_cleanly(tmp_path):
    cat = tmp_path / "clips_catalog.json"
    lock_file = tmp_path / "clips_catalog.json.lock"
    with clipper.catalog_file_lock(cat, timeout_sec=2.0):
        assert lock_file.exists()
        with pytest.raises(TimeoutError):
            with clipper.catalog_file_lock(cat, timeout_sec=0.15):
                pass
    assert f"pid={os.getpid()}" in lock_file.read_text(encoding="utf-8")
    # Re-acquiring immediately after release must succeed
    with clipper.catalog_file_lock(cat, timeout_sec=2.0):
        pass


def test_call_gemini_api_highlight_discovery_parses_response(monkeypatch):
    monkeypatch.setenv("GEMINI_API_KEY", "gem-test-key")

    class FakeResp:
        status_code = 200
        headers = {}

        def json(self):
            return {
                "candidates": [{
                    "content": {
                        "parts": [{
                            "text": json.dumps({
                                "clips": [{
                                    "title": "Gemini Pick",
                                    "category": "Golden Quotes",
                                    "start_seconds": 15.0,
                                    "end_seconds": 45.0,
                                    "speakers": ["Host"],
                                    "viral_score": 9,
                                    "reason": "Memorable line",
                                    "transcript_snippet": "Host: memorable line",
                                }]
                            })
                        }]
                    }
                }]
            }

    monkeypatch.setattr(clipper.requests, "post", lambda *a, **kw: FakeResp())
    clips = clipper.call_gemini_api_highlight_discovery("[15.0s - 45.0s] Host: memorable line", limit=1)
    assert len(clips) == 1
    assert clips[0]["title"] == "Gemini Pick"
    assert clips[0]["provider"].startswith("gemini_api:")


def test_detect_cross_part_span_identifies_boundary_clips():
    boundaries = [
        (1, {"name": "ep_Part1.mp3"}, 0.0, 36000.0),
        (2, {"name": "ep_Part2.mp3"}, 36000.0, 30000.0),
    ]
    # Straddles 36000s boundary
    span = clipper.detect_cross_part_span(35980.7, 36055.8, boundaries, trailing_pad=0.8)
    assert span == (1, 2, 35980.7, 55.8)

    # Wholly inside Part 1
    assert clipper.detect_cross_part_span(1000.0, 1060.0, boundaries, trailing_pad=0.8) is None
    # Wholly inside Part 2
    assert clipper.detect_cross_part_span(39316.5, 39386.4, boundaries, trailing_pad=0.8) is None




