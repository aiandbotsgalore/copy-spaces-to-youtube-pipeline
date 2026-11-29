#!/usr/bin/env python3
"""
scripts/kaggle_worker/transcribe_pkg/transcribe_gpu.py

Kaggle GPU T4 x2 private worker entrypoint.
Preserves Kaggle's preinstalled CUDA PyTorch, installs faster-whisper==1.2.1 + speechbrain==1.1.2,
runs smoke checks, pulls latest voice_profiles.json & shared pipeline from GitHub,
and spawns dual-T4 workers via scripts/cloud_gpu_worker.py --dual-gpu.
"""

import os
import sys
import shutil
import subprocess
from pathlib import Path

WORK_DIR = Path("/kaggle/working/spacepipe")


def run(cmd, check=True):
    print(f"[*] $ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, check=check)


def main():
    import torch
    assert torch.cuda.is_available(), "Expected Kaggle CUDA GPU, but torch.cuda.is_available() is False!"
    print(f"[*] Kaggle CUDA ready: torch={torch.__version__}, gpus={torch.cuda.device_count()}", flush=True)

    # Install inference packages WITHOUT overwriting Kaggle's CUDA torch/torchaudio
    run([sys.executable, "-m", "pip", "install", "--quiet", "--no-deps", "faster-whisper==1.2.1", "speechbrain==1.1.2"])
    run([sys.executable, "-m", "pip", "install", "--quiet", "ctranslate2>=4.5.0", "tokenizers>=0.20", "onnxruntime", "av>=11", "huggingface_hub==2.4.0", "hyperpyyaml", "sentencepiece", "soundfile", "scipy", "joblib", "packaging", "tqdm"])

    if not shutil.which("ffmpeg"):
        run(["apt-get", "update", "-qq"], check=False)
        run(["apt-get", "install", "-y", "-qq", "ffmpeg"], check=False)
    assert shutil.which("ffmpeg"), "ffmpeg binary missing on Kaggle worker!"

    assert torch.cuda.is_available(), "CUDA torch was unexpectedly replaced during pip install!"
    from speechbrain.inference.speaker import EncoderClassifier  # noqa: F401
    from faster_whisper import WhisperModel, BatchedInferencePipeline  # noqa: F401
    print("[✓] Kaggle GPU runtime + Whisper/SpeechBrain/FFmpeg smoke test passed!", flush=True)

    repo = os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    pat = os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or ""
    clone_url = f"https://x-access-token:{pat}@github.com/{repo}.git" if pat else f"https://github.com/{repo}.git"

    if WORK_DIR.exists():
        run(["git", "-C", str(WORK_DIR), "pull", "--ff-only"])
    else:
        run(["git", "clone", "--depth", "1", clone_url, str(WORK_DIR)])

    os.chdir(str(WORK_DIR))
    limit = os.environ.get("KAGGLE_BATCH_LIMIT", "12")
    tags = os.environ.get("KAGGLE_TARGET_TAGS", "").strip()
    since = os.environ.get("KAGGLE_SINCE", "2026-10-27").strip()

    cmd = [
        sys.executable,
        "scripts/cloud_gpu_worker.py",
        "--repo", repo,
        "--limit", str(limit),
        "--since", since,
        "--dual-gpu",
    ]
    if tags:
        cmd.extend(["--tags", tags])
    if os.environ.get("INCLUDE_MUSIC_LOOPS", "").lower() in ("1", "true", "yes"):
        cmd.append("--include-music-loops")

    run(cmd, check=True)


if __name__ == "__main__":
    main()
