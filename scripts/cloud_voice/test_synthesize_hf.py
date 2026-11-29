import tempfile
import unittest
import sys
from pathlib import Path
from unittest.mock import patch

sys.path.insert(0, str(Path(__file__).resolve().parent))

from synthesize_hf import (
    collect_hf_tokens,
    find_speaker_reference,
    write_output_audio,
)


class SynthesizeHfHelpersTests(unittest.TestCase):
    def test_missing_credentials_are_reported(self):
        with self.assertRaisesRegex(RuntimeError, "HF_TOKEN"):
            collect_hf_tokens({})

    def test_missing_logan_reference_is_reported_without_fallback(self):
        with tempfile.TemporaryDirectory() as tmp:
            self.assertEqual(find_speaker_reference(Path(tmp), "Logan"), (None, None))

    def test_non_logan_reference_is_rejected(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(ValueError, "Only the Logan reference"):
                find_speaker_reference(Path(tmp), "Angela")

    def test_configured_logan_reference_is_selected(self):
        with tempfile.TemporaryDirectory() as tmp:
            ref_dir = Path(tmp) / "public" / "speaker_samples" / "Logan"
            ref_dir.mkdir(parents=True)
            ref = ref_dir / "master_reference.mp3"
            ref.write_bytes(b"reference" * 300)
            selected, _ = find_speaker_reference(Path(tmp), "Logan")
            self.assertEqual(selected, ref)

    def test_missing_space_output_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            with self.assertRaisesRegex(RuntimeError, "returned no readable audio"):
                write_output_audio(Path(tmp) / "missing.wav", Path(tmp) / "out.mp3")

    def test_output_conversion_failure_is_reported(self):
        with tempfile.TemporaryDirectory() as tmp:
            source = Path(tmp) / "take.wav"
            source.write_bytes(b"wav")
            with patch("synthesize_hf.shutil.which", return_value="ffmpeg"), patch(
                "synthesize_hf.subprocess.run"
            ) as run:
                run.return_value.returncode = 1
                run.return_value.stderr = "encoder failed"
                with self.assertRaisesRegex(RuntimeError, "ffmpeg failed"):
                    write_output_audio(source, Path(tmp) / "out.mp3")


if __name__ == "__main__":
    unittest.main()
