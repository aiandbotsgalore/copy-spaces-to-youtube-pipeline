import array
import importlib.util
import json
import math
import shutil
import subprocess
import sys
import tempfile
import types
import unittest
from pathlib import Path
from unittest import mock

ROOT = Path(__file__).resolve().parents[1]
MODULE_PATH = ROOT / "scripts" / "modal_public_ingest.py"
HEALER_PATH = ROOT / "scripts" / "ai_auto_healer.py"


def _build_modal_stub() -> types.ModuleType:
    """Lightweight stdlib stub so modal_public_ingest.py loads cleanly on bare CI runners without `pip install modal`."""
    stub = types.ModuleType("modal")

    class _Chain:
        def __getattr__(self, _name):
            return lambda *a, **kw: self

    class _Image:
        @staticmethod
        def debian_slim(*_a, **_kw):
            return _Chain()

    class _App:
        def __init__(self, *_a, **_kw):
            pass

        def function(self, *_a, **_kw):
            def _decorator(fn):
                return fn

            return _decorator

    stub.Image = _Image
    stub.App = _App
    stub.Volume = types.SimpleNamespace(from_name=lambda *_a, **_kw: _Chain())
    stub.Secret = types.SimpleNamespace(from_name=lambda *_a, **_kw: _Chain())
    stub.asgi_app = lambda *_a, **_kw: (lambda fn: fn)
    stub.exception = types.SimpleNamespace(TimeoutError=TimeoutError)
    return stub


def _build_numpy_shim() -> types.ModuleType:
    """Minimal pure-stdlib float32 array shim used only if `numpy` is absent on a bare Python runner."""
    shim = types.ModuleType("numpy")
    shim.float32 = "float32"

    class _FloatBuffer:
        def __init__(self, data):
            self._arr = data if isinstance(data, array.array) else array.array("f", data)
            self.ndim = 1

        @property
        def size(self) -> int:
            return len(self._arr)

        def __len__(self) -> int:
            return len(self._arr)

        def copy(self) -> "_FloatBuffer":
            return _FloatBuffer(array.array("f", self._arr))

    def _frombuffer(buf: bytes, dtype="float32") -> _FloatBuffer:
        a = array.array("f")
        a.frombytes(buf)
        return _FloatBuffer(a)

    def _nan_to_num(x: _FloatBuffer, nan=0.0, posinf=0.0, neginf=0.0) -> _FloatBuffer:
        cleaned = array.array(
            "f",
            (
                nan if math.isnan(v) else (posinf if v == float("inf") else (neginf if v == float("-inf") else v))
                for v in x._arr
            ),
        )
        return _FloatBuffer(cleaned)

    shim.frombuffer = _frombuffer
    shim.nan_to_num = _nan_to_num
    shim.ascontiguousarray = lambda x, dtype=None: x if isinstance(x, _FloatBuffer) else _FloatBuffer(x)
    return shim


def _load_module():
    injected: dict[str, types.ModuleType] = {}
    if importlib.util.find_spec("modal") is None and "modal" not in sys.modules:
        injected["modal"] = _build_modal_stub()
    if importlib.util.find_spec("numpy") is None and "numpy" not in sys.modules:
        injected["numpy"] = _build_numpy_shim()
    for name, mod_obj in injected.items():
        sys.modules[name] = mod_obj

    spec = importlib.util.spec_from_file_location("modal_public_ingest_testmod", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


def _load_healer():
    spec = importlib.util.spec_from_file_location("ai_auto_healer_testmod", HEALER_PATH)
    healer = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = healer
    spec.loader.exec_module(healer)
    return healer


class TestModalPublicIngestResilience(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = _load_module()
        cls.healer = _load_healer()

    def test_bare_runner_modal_and_numpy_shims_work_without_third_party_packages(self):
        modal_stub = _build_modal_stub()
        np_shim = _build_numpy_shim()
        raw_bytes = array.array("f", [0.25, float("nan"), -0.5, float("inf")]).tobytes()
        buf = np_shim.frombuffer(raw_bytes, dtype=np_shim.float32).copy()
        cleaned = np_shim.ascontiguousarray(np_shim.nan_to_num(buf, nan=0.0, posinf=0.0, neginf=0.0))
        self.assertEqual(cleaned.size, 4)
        self.assertIsNotNone(modal_stub.App("test"))

    def test_slice_audio_to_16k_chunks_produces_valid_standalone_headers(self):
        if not shutil.which("ffmpeg") or not shutil.which("ffprobe"):
            self.skipTest("ffmpeg/ffprobe not installed")
        tmpdir = Path(tempfile.mkdtemp(prefix="sp_resilience_"))
        try:
            src = tmpdir / "input.wav"
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=440:duration=7",
                    "-ac",
                    "1",
                    "-ar",
                    "44100",
                    str(src),
                ],
                check=True,
            )
            chunks = self.mod._slice_audio_to_16k_chunks(src, tmpdir / "out", 0.0, chunk_sec=3, workers=4)
            self.assertEqual(len(chunks), 3)
            total_dur = 0.0
            for path, offset, dur in chunks:
                self.assertTrue(path.is_file())
                self.assertGreater(path.stat().st_size, 0)
                self.assertAlmostEqual(offset, total_dur, places=2)
                total_dur += dur
                wav_np, sr = self.mod._decode_audio_to_float32_mono_16k(path, force_ffmpeg=True)
                self.assertEqual(sr, 16000)
                self.assertGreater(wav_np.size, 1000)
            self.assertAlmostEqual(total_dur, 7.0, delta=0.25)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def test_decode_falls_back_to_ffmpeg_when_soundfile_reports_huge_header(self):
        if not shutil.which("ffmpeg"):
            self.skipTest("ffmpeg not installed")
        tmpdir = Path(tempfile.mkdtemp(prefix="sp_corrupt_hdr_"))
        try:
            src = tmpdir / "sample.flac"
            subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-f",
                    "lavfi",
                    "-i",
                    "sine=frequency=330:duration=2",
                    "-ac",
                    "1",
                    "-ar",
                    "16000",
                    "-c:a",
                    "flac",
                    str(src),
                ],
                check=True,
            )

            fake_info = types.SimpleNamespace(samplerate=16000, frames=10**15)
            fake_sf = types.SimpleNamespace(
                info=lambda _p: fake_info,
                read=lambda *_a, **_k: (_ for _ in ()).throw(AssertionError("sf.read must not be called on huge header")),
            )
            with mock.patch.dict(sys.modules, {"soundfile": fake_sf}):
                wav_np, sr = self.mod._decode_audio_to_float32_mono_16k(src, force_ffmpeg=False)
            self.assertEqual(sr, 16000)
            self.assertAlmostEqual(wav_np.size / 16000.0, 2.0, delta=0.1)
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def test_ai_auto_healer_allowlist_blocks_leading_dotdot_traversal(self):
        healer = self.healer

        self.assertTrue(healer.is_safe_path("scripts/modal_public_ingest.py"))
        self.assertTrue(healer.is_safe_path("./scripts/modal_public_ingest.py"))
        self.assertTrue(healer.is_safe_path("scripts\\modal_public_ingest.py"))
        self.assertTrue(healer.is_safe_path("functions/_shared/cloudRetry.ts"))

        # Must block leading ../ traversal targeting allowlisted suffixes!
        self.assertFalse(healer.is_safe_path("../scripts/modal_public_ingest.py"))
        self.assertFalse(healer.is_safe_path("../../scripts/modal_public_ingest.py"))
        self.assertFalse(healer.is_safe_path("scripts/../scripts/modal_public_ingest.py"))
        self.assertFalse(healer.is_safe_path("/scripts/modal_public_ingest.py"))
        self.assertFalse(healer.is_safe_path("C:\\scripts\\modal_public_ingest.py"))
        self.assertFalse(healer.is_safe_path("cloudflare/public-schema.sql"))
        self.assertFalse(healer.is_safe_path("functions/api/auth/google/callback.ts"))
        self.assertFalse(healer.is_safe_path("functions/api/billing/webhook.ts"))
        self.assertFalse(healer.is_safe_path("scripts/verify_public_build_clean.mjs"))
        self.assertFalse(healer.is_safe_path(".github/workflows/ai_auto_healer.yml"))

        ex = healer.extract_relevant_excerpt("scripts/modal_public_ingest.py", "transcribe", "array is too big")
        self.assertIn("def _decode_audio_to_float32_mono_16k", ex)
        self.assertIn("def transcribe_chunk_gpu", ex)

    def test_signature_sanitization_and_secret_redaction(self):
        healer = self.healer

        sig = healer.normalize_signature("url_ingest\nevil=1; rm -rf /", "Failed for 12345678")
        self.assertRegex(sig, r"^[a-z0-9-]+-[0-9a-f]{12}$")
        self.assertNotIn("_", sig)
        self.assertNotIn("\n", sig)

        leaked = (
            "URL https://generativelanguage.googleapis.com/v1beta/models?key=AIzaSyDummySecretKey1234567890 "
            "and github_pat_11ABCDEF0123456789_secret and Bearer eyJhbGciOiJIUzI1NiJ9 and ak-1234567890abcdef12 "
            "and hf_abcdefghijklmnopqrstuvwxyz1234 and INGEST_WORKER_SECRET=supersecretvalue999 "
            "and https://discord.com/api/webhooks/123456789/WebhookSecretTokenXYZ "
            "and x-goog-api-key: MyGoogleHeaderSecret12345"
        )
        redacted = healer.redact_secrets(leaked)
        self.assertNotIn("AIzaSyDummySecretKey", redacted)
        self.assertNotIn("github_pat_11ABCDEF", redacted)
        self.assertNotIn("eyJhbGciOiJIUzI1NiJ9", redacted)
        self.assertNotIn("ak-1234567890abcdef12", redacted)
        self.assertNotIn("hf_abcdefghijklmnop", redacted)
        self.assertNotIn("supersecretvalue999", redacted)
        self.assertNotIn("WebhookSecretTokenXYZ", redacted)
        self.assertNotIn("MyGoogleHeaderSecret12345", redacted)

    def test_llm_fence_parsing_and_unique_patch_validation(self):
        healer = self.healer

        fenced = 'Here is the diagnosis:\n```json\n{"diagnosis": "ok", "safe_to_auto_deploy": false, "edits": []}\n```'
        parsed = healer.parse_llm_json_object(fenced)
        self.assertEqual(parsed["diagnosis"], "ok")
        self.assertEqual(parsed["edits"], [])

        # Multi-fence prose + backticks inside JSON string values must not confuse parser
        multi_fenced = (
            'Broken snippet:\n```\n{"example": 1}\n```\n'
            'Fix JSON:\n```json\n'
            '{"diagnosis": "strip ``` fences", "safe_to_auto_deploy": true, '
            '"edits": [{"path": "functions/_shared/cloudRetry.ts", "find": "a", "replace": "b"}]}\n```'
        )
        parsed_multi = healer.parse_llm_json_object(multi_fenced)
        self.assertEqual(parsed_multi["diagnosis"], "strip ``` fences")
        self.assertEqual(len(parsed_multi["edits"]), 1)

        # Reject no-op edit
        with self.assertRaises(ValueError):
            healer.validate_and_prepare_edits(
                [{"path": "functions/_shared/cloudRetry.ts", "find": "const x = 1;", "replace": "const x = 1;"}]
            )

        # Reject ambiguous multi-occurrence replacement
        with self.assertRaises(ValueError):
            healer.apply_single_unique_replacement("alpha\nbeta\nalpha\n", "alpha", "gamma", "test.py")

        # Preserve exact CRLF and LF line endings ON DISK via _read_utf8_raw / _write_utf8_raw
        tmpdir = Path(tempfile.mkdtemp(prefix="sp_crlf_disk_"))
        try:
            crlf_file = tmpdir / "crlf.ts"
            lf_file = tmpdir / "lf.ts"
            crlf_file.write_bytes(b"one\r\ntwo\r\nthree\r\n")
            lf_file.write_bytes(b"one\ntwo\nthree\n")

            raw_crlf = healer._read_utf8_raw(crlf_file)
            self.assertIn("\r\n", raw_crlf)
            healer._write_utf8_raw(
                crlf_file,
                healer.apply_single_unique_replacement(raw_crlf, "two\n", "TWO\n", "crlf.ts"),
            )
            self.assertEqual(crlf_file.read_bytes(), b"one\r\nTWO\r\nthree\r\n")

            raw_lf = healer._read_utf8_raw(lf_file)
            self.assertNotIn("\r\n", raw_lf)
            healer._write_utf8_raw(
                lf_file,
                healer.apply_single_unique_replacement(raw_lf, "two\n", "TWO\n", "lf.ts"),
            )
            self.assertEqual(lf_file.read_bytes(), b"one\nTWO\nthree\n")
        finally:
            shutil.rmtree(tmpdir, ignore_errors=True)

    def test_circuit_breaker_fails_closed_on_live_d1_error(self):
        healer = self.healer
        env_patch = {
            "CLOUDFLARE_API_TOKEN": "tok",
            "CLOUDFLARE_ACCOUNT_ID": "acc",
            "PUBLIC_D1_DATABASE_ID": "db",
        }
        with mock.patch.dict("os.environ", env_patch, clear=False):
            with mock.patch.object(healer, "_d1_query", side_effect=RuntimeError("D1 unreachable")):
                self.assertFalse(healer.check_circuit_breaker("transcribe-deadbeef1234", dry_run=False))
                self.assertTrue(healer.check_circuit_breaker("transcribe-deadbeef1234", dry_run=True))

    def test_replay_failed_space_enforces_duplicate_and_quota_guards(self):
        healer = self.healer
        env_patch = {
            "CLOUDFLARE_API_TOKEN": "tok",
            "CLOUDFLARE_ACCOUNT_ID": "acc",
            "PUBLIC_D1_DATABASE_ID": "db",
            "INGEST_WORKER_URL": "https://example.modal.run",
            "INGEST_WORKER_SECRET": "sec",
        }
        with mock.patch.dict("os.environ", env_patch, clear=False):
            # 1. User already re-queued same source_id -> skip instead of throwing D1 UNIQUE error
            def _dup_d1(sql, params=None):
                if "JOIN users u" in sql:
                    return [
                        {
                            "id": "sp1",
                            "user_id": "u1",
                            "source_url": "https://x.com/i/spaces/1abcDEFghiJKL",
                            "source_id": "xspace:1abcDEFghiJKL",
                            "storage_bytes_used": 0,
                            "storage_bytes_reserved": 0,
                            "storage_quota_bytes": healer.DEFAULT_USER_QUOTA_BYTES,
                        }
                    ]
                if "status NOT IN ('failed', 'deleting')" in sql:
                    return [{"id": "sp2_already_active"}]
                return []

            with mock.patch.object(healer, "_d1_query", side_effect=_dup_d1):
                self.assertFalse(healer.replay_failed_space("sp1", "url_ingest"))

            # 2. User over storage quota -> skip cleanly
            def _over_quota_d1(sql, params=None):
                if "JOIN users u" in sql:
                    return [
                        {
                            "id": "sp1",
                            "user_id": "u1",
                            "source_url": "https://x.com/i/spaces/1abcDEFghiJKL",
                            "source_id": "xspace:1abcDEFghiJKL",
                            "storage_bytes_used": healer.DEFAULT_USER_QUOTA_BYTES,
                            "storage_bytes_reserved": 0,
                            "storage_quota_bytes": healer.DEFAULT_USER_QUOTA_BYTES,
                        }
                    ]
                return []

            with mock.patch.object(healer, "_d1_query", side_effect=_over_quota_d1):
                self.assertFalse(healer.replay_failed_space("sp1", "url_ingest"))

            # 3. Non-202 HTTP response from Modal schedules background retry (`next_retry_at`) instead of orphaning job
            recorded_updates: list[str] = []

            def _non202_d1(sql, params=None):
                recorded_updates.append(sql)
                if "JOIN users u" in sql and "s.status = 'ready'" in sql:
                    return [{"id": "sp_tr", "user_id": "u1", "duration_sec": 300}]
                if "FROM space_parts" in sql:
                    return [{"part_number": 1, "r2_key": "u/u1/spaces/sp_tr/part-1.m4a", "start_sec": 0, "duration_sec": 300}]
                return []

            class _FakeResp:
                status = 204
                def __enter__(self): return self
                def __exit__(self, *a): return False

            with mock.patch.object(healer, "_d1_query", side_effect=_non202_d1):
                with mock.patch("urllib.request.urlopen", return_value=_FakeResp()):
                    self.assertFalse(healer.replay_failed_space("sp_tr", "transcribe"))
            self.assertTrue(any("SET failure_category = 'transient', next_retry_at = ?" in s for s in recorded_updates))

    def test_has_existing_open_pr_queries_pulls_directly_without_search_lag(self):
        healer = self.healer
        sig = "url-ingest-abcdef123456"
        pulls_payload = json.dumps(
            [{"title": f"Auto-Heal Fix ({sig})", "head": {"ref": f"auto-fix/{sig}-9"}}]
        ).encode("utf-8")

        class _FakePullsResp:
            def read(self): return pulls_payload
            def __enter__(self): return self
            def __exit__(self, *a): return False

        with mock.patch.dict("os.environ", {"GH_TOKEN": "tok", "GITHUB_REPOSITORY": "owner/repo"}, clear=False):
            with mock.patch("urllib.request.urlopen", return_value=_FakePullsResp()) as m_open:
                self.assertTrue(healer.has_existing_open_pr(sig))
                called_url = m_open.call_args[0][0].full_url
                self.assertIn("/repos/owner/repo/pulls?state=open", called_url)

    def test_triage_error_with_decisions_skip_proceed_and_fail_open(self):
        healer = self.healer

        def _fake_resp(answers):
            raw = json.dumps({"answers": answers}).encode("utf-8")
            class _R:
                def read(self): return raw
                def __enter__(self): return self
                def __exit__(self, *a): return False
            return _R()

        # 1. External outage with high confidence & low patchability -> skip
        with mock.patch.dict("os.environ", {"GEMINI_API_KEY": "test-key", "HEAL_SKIP_TRIAGE": ""}, clear=False):
            with mock.patch(
                "urllib.request.urlopen",
                return_value=_fake_resp({
                    "error_class": {"choice": "external_outage", "confidence": 0.94},
                    "patchable_in_code": {"noul": 0.04},
                }),
            ):
                res = healer.triage_error_with_decisions("url_ingest", "HTTP 503 Service Unavailable from x.com")
                self.assertTrue(res["triaged"])
                self.assertFalse(res["should_patch"])
                self.assertEqual(res["error_class"], "external_outage")

        # 2. Real Python bug -> proceed to patcher
        with mock.patch.dict("os.environ", {"GEMINI_API_KEY": "test-key", "HEAL_SKIP_TRIAGE": ""}, clear=False):
            with mock.patch(
                "urllib.request.urlopen",
                return_value=_fake_resp({
                    "error_class": {"choice": "code_bug", "confidence": 0.91},
                    "patchable_in_code": {"noul": 0.88},
                }),
            ):
                res = healer.triage_error_with_decisions("transcribe", "ValueError: array is too big in soundfile.read")
                self.assertTrue(res["triaged"])
                self.assertTrue(res["should_patch"])

        # 3. Missing key or API exception -> fail open (should_patch=True)
        with mock.patch.dict("os.environ", {"GEMINI_API_KEY": ""}, clear=False):
            res_missing = healer.triage_error_with_decisions("transcribe", "RuntimeError: boom")
            self.assertTrue(res_missing["should_patch"])
            self.assertFalse(res_missing["triaged"])

        with mock.patch.dict("os.environ", {"GEMINI_API_KEY": "test-key", "HEAL_SKIP_TRIAGE": ""}, clear=False):
            with mock.patch("urllib.request.urlopen", side_effect=RuntimeError("timeout")):
                res_err = healer.triage_error_with_decisions("transcribe", "RuntimeError: boom")
                self.assertTrue(res_err["should_patch"])
                self.assertFalse(res_err["triaged"])

    def test_call_ai_diagnosis_falls_back_from_groq_403_to_gemini_and_skips_thought_parts(self):
        healer = self.healer
        seen_requests: list[tuple[str, dict[str, str]]] = []
        gemini_payload = json.dumps(
            {
                "candidates": [
                    {
                        "content": {
                            "parts": [
                                {"text": "Thinking through the issue first...", "thought": True},
                                {
                                    "text": json.dumps(
                                        {
                                            "diagnosis": "Handle subscriber-only Space error cleanly.",
                                            "safe_to_auto_deploy": True,
                                            "edits": [],
                                        }
                                    )
                                },
                            ]
                        }
                    }
                ]
            }
        ).encode("utf-8")

        class _FakeResp:
            def read(self): return gemini_payload
            def __enter__(self): return self
            def __exit__(self, *a): return False

        def _fake_urlopen(req, timeout=60):
            headers = {k.lower(): v for k, v in req.header_items()}
            seen_requests.append((req.full_url, headers))
            if "api.groq.com" in req.full_url:
                raise healer.urllib.error.HTTPError(
                    req.full_url, 403, "Forbidden", hdrs=None, fp=None
                )
            return _FakeResp()

        with mock.patch.dict(
            "os.environ", {"GROQ_API_KEY": "gsk_test", "GEMINI_API_KEY": "AIza_test"}, clear=False
        ):
            with mock.patch("urllib.request.urlopen", side_effect=_fake_urlopen):
                plan = healer.call_ai_diagnosis("url_ingest", "subscriber-only Space", {"a": "b"})

        self.assertEqual(plan["diagnosis"], "Handle subscriber-only Space error cleanly.")
        self.assertTrue(plan["safe_to_auto_deploy"])
        # All Groq calls must include a non-default User-Agent header and Gemini must use x-goog-api-key header
        groq_reqs = [h for url, h in seen_requests if "api.groq.com" in url]
        gemini_reqs = [(url, h) for url, h in seen_requests if "generativelanguage.googleapis.com" in url]
        self.assertGreaterEqual(len(groq_reqs), 1)
        self.assertTrue(all(h.get("user-agent") == healer.USER_AGENT for h in groq_reqs))
        self.assertEqual(len(gemini_reqs), 1)
        self.assertNotIn("key=", gemini_reqs[0][0])
        self.assertEqual(gemini_reqs[0][1].get("x-goog-api-key"), "AIza_test")

    def test_post_signed_callback_retries_5xx_with_fresh_sig_and_stops_on_401(self):
        import urllib.error

        seen_headers: list[tuple[str, str]] = []

        class _OkResp:
            def read(self):
                return b'{"ok":true}'

            def __enter__(self):
                return self

            def __exit__(self, *a):
                return False

        calls = {"n": 0}

        def _flaky_urlopen(req, timeout=30):
            calls["n"] += 1
            hdrs = {k.lower(): v for k, v in req.header_items()}
            seen_headers.append((hdrs.get("x-spacepipe-timestamp", ""), hdrs.get("x-spacepipe-signature", "")))
            if calls["n"] == 1:
                raise urllib.error.HTTPError(req.full_url, 503, "Service Unavailable", hdrs=None, fp=None)
            return _OkResp()

        with mock.patch("time.sleep") as m_sleep:
            with mock.patch("time.time", side_effect=[1700000000, 1700000005]):
                with mock.patch("urllib.request.urlopen", side_effect=_flaky_urlopen):
                    self.mod._post_signed_callback("https://spacepipe.app/api/cb", "secret", {"status": "ready"})

        self.assertEqual(calls["n"], 2)
        m_sleep.assert_called_once()
        self.assertNotEqual(seen_headers[0][0], seen_headers[1][0])
        self.assertNotEqual(seen_headers[0][1], seen_headers[1][1])

        calls_401 = {"n": 0}

        def _auth_fail(req, timeout=30):
            calls_401["n"] += 1
            raise urllib.error.HTTPError(req.full_url, 401, "Unauthorized", hdrs=None, fp=None)

        with mock.patch("time.sleep") as m_sleep_401:
            with mock.patch("urllib.request.urlopen", side_effect=_auth_fail):
                with self.assertRaises(urllib.error.HTTPError):
                    self.mod._post_signed_callback("https://spacepipe.app/api/cb", "secret", {"status": "ready"})
        self.assertEqual(calls_401["n"], 1)
        m_sleep_401.assert_not_called()

    def test_safe_space_r2_key_and_permanent_not_found_helpers(self):
        self.assertTrue(self.mod._is_safe_space_r2_key("u/u1/spaces/s1/part-1.m4a", "u1", "s1"))
        self.assertFalse(self.mod._is_safe_space_r2_key("u/u1/spaces/s1/", "u1", "s1"))
        self.assertFalse(self.mod._is_safe_space_r2_key("u/u1/spaces/s1/../s2/part-1.m4a", "u1", "s1"))
        self.assertFalse(self.mod._is_safe_space_r2_key("u/u1/spaces/s1/part\\1.m4a", "u1", "s1"))
        self.assertFalse(self.mod._is_safe_space_r2_key("u/u1/spaces/s1/part\x00.m4a", "u1", "s1"))
        self.assertFalse(self.mod._is_safe_space_r2_key("u/u2/spaces/s1/part-1.m4a", "u1", "s1"))

        self.assertTrue(self.mod._is_permanent_not_found("error: unable to download json metadata: http error 404: not found"))
        self.assertTrue(self.mod._is_permanent_not_found("space not found"))
        self.assertTrue(self.mod._is_permanent_not_found("error: [twitter:spaces] 1abc: not found"))
        self.assertFalse(self.mod._is_permanent_not_found("downloaded 1404 bytes of fragment"))
        self.assertFalse(self.mod._is_permanent_not_found("fragment 12 not found, retrying"))
        self.assertFalse(self.mod._is_permanent_not_found("ffmpeg: command not found"))

    def test_transcribe_space_marks_invalid_part_r2_key_as_permanent_failure(self):
        sent_callbacks: list[dict] = []

        def _fake_cb(_url, _secret, data, max_attempts=3):
            sent_callbacks.append(data)

        fake_boto3 = types.ModuleType("boto3")
        fake_boto3.client = lambda *a, **kw: mock.MagicMock()
        fake_boto3_s3 = types.ModuleType("boto3.s3")
        fake_boto3_transfer = types.ModuleType("boto3.s3.transfer")
        fake_boto3_transfer.TransferConfig = lambda **kw: kw
        fake_botocore = types.ModuleType("botocore")
        fake_botocore_config = types.ModuleType("botocore.config")
        fake_botocore_config.Config = lambda **kw: kw

        env_patch = {
            "INGEST_WORKER_SECRET": "sec",
            "PUBLIC_R2_ENDPOINT": "https://example.r2.cloudflarestorage.com",
            "PUBLIC_R2_ACCESS_KEY": "ak",
            "PUBLIC_R2_SECRET_KEY": "sk",
        }
        modules_patch = {
            "boto3": fake_boto3,
            "boto3.s3": fake_boto3_s3,
            "boto3.s3.transfer": fake_boto3_transfer,
            "botocore": fake_botocore,
            "botocore.config": fake_botocore_config,
        }
        fn = (
            self.mod.transcribe_space.local
            if hasattr(self.mod.transcribe_space, "local")
            else self.mod.transcribe_space
        )
        with mock.patch.dict("os.environ", env_patch, clear=False):
            with mock.patch.dict(sys.modules, modules_patch):
                with mock.patch.object(self.mod, "_post_signed_callback", side_effect=_fake_cb):
                    fn(
                        {
                            "callback_url": "https://spacepipe.app/api/cb",
                            "job_id": "j1",
                            "space_id": "s1",
                            "user_id": "u1",
                            "parts": [{"r2_key": "u/u1/spaces/s1/../s2/part-1.m4a"}],
                        }
                    )

        failed = [c for c in sent_callbacks if c.get("status") == "failed"]
        self.assertEqual(len(failed), 1)
        self.assertEqual(failed[0].get("failure_category"), "permanent")
        self.assertIn("storage path", failed[0].get("error_message", "").lower())


if __name__ == "__main__":
    unittest.main()
