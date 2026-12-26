import importlib.util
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


def _load_module():
    spec = importlib.util.spec_from_file_location("modal_public_ingest_testmod", MODULE_PATH)
    mod = importlib.util.module_from_spec(spec)
    sys.modules[spec.name] = mod
    spec.loader.exec_module(mod)
    return mod


class TestModalPublicIngestResilience(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.mod = _load_module()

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
                # Decode with ffmpeg fallback path to ensure every chunk is valid 16k mono float32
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

    def test_ai_auto_healer_allowlist_and_excerpt_extraction(self):
        spec = importlib.util.spec_from_file_location("ai_auto_healer_testmod", ROOT / "scripts" / "ai_auto_healer.py")
        healer = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(healer)

        # Safe files allowed; sensitive auth/billing/schema/workflow paths strictly blocked
        self.assertTrue(healer.is_safe_path("scripts/modal_public_ingest.py"))
        self.assertTrue(healer.is_safe_path("functions/_shared/cloudRetry.ts"))
        self.assertFalse(healer.is_safe_path("cloudflare/public-schema.sql"))
        self.assertFalse(healer.is_safe_path("functions/api/auth/google/callback.ts"))
        self.assertFalse(healer.is_safe_path("functions/api/billing/webhook.ts"))
        self.assertFalse(healer.is_safe_path("scripts/verify_public_build_clean.mjs"))
        self.assertFalse(healer.is_safe_path(".github/workflows/ai_auto_healer.yml"))
        self.assertFalse(healer.is_safe_path("../outside.py"))

        # Smart excerpt includes transcribe_chunk_gpu and _decode_audio_to_float32_mono_16k
        ex = healer.extract_relevant_excerpt("scripts/modal_public_ingest.py", "transcribe", "array is too big")
        self.assertIn("def _decode_audio_to_float32_mono_16k", ex)
        self.assertIn("def transcribe_chunk_gpu", ex)


if __name__ == "__main__":
    unittest.main()
