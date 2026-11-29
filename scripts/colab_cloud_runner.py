#!/usr/bin/env python3
"""
scripts/colab_cloud_runner.py

On-demand Google Colab T4 GPU burst runner (used via google-colab MCP or interactive notebook).
Preserves Colab's CUDA PyTorch, installs faster-whisper==1.2.1 + speechbrain==1.1.2 safely,
runs CUDA + SpeechBrain EncoderClassifier smoke checks, and executes scripts/cloud_gpu_worker.py.
"""

import os
import sys
import shutil
import subprocess
from pathlib import Path
from typing import Optional


def bootstrap_colab_environment(repo_dir: Optional[Path] = None) -> None:
    """Installs inference packages without replacing Colab's preinstalled CUDA PyTorch."""
    import torch
    if not torch.cuda.is_available():
        raise RuntimeError(
            "Colab T4 GPU runtime required (found CPU or non-CUDA runtime). "
            "Switch runtime accelerator to NVIDIA T4 GPU (do not use v5e-1 TPU for faster-whisper)."
        )
    print(f"[*] Colab CUDA ready: torch={torch.__version__}, device={torch.cuda.get_device_name(0)}", flush=True)

    subprocess.run(
        [sys.executable, "-m", "pip", "install", "--quiet", "--no-deps", "faster-whisper==1.2.1", "speechbrain==1.1.2"],
        check=True,
    )
    subprocess.run(
        [
            sys.executable, "-m", "pip", "install", "--quiet",
            "ctranslate2>=4.5.0", "tokenizers>=0.20", "onnxruntime", "av>=11",
            "huggingface_hub==2.4.0", "hyperpyyaml", "sentencepiece", "soundfile", "scipy",
            "joblib", "packaging", "tqdm", "nvidia-cublas-cu12", "nvidia-cudnn-cu12",
        ],
        check=True,
    )
    import site
    nvidia_libs = []
    for sp in list(site.getsitepackages()) + [site.getusersitepackages()]:
        nv_root = Path(sp) / "nvidia"
        if nv_root.is_dir():
            for lib_dir in sorted(nv_root.glob("*/lib")):
                if lib_dir.is_dir():
                    nvidia_libs.append(str(lib_dir))
    if nvidia_libs:
        prev_ld = os.environ.get("LD_LIBRARY_PATH", "")
        os.environ["LD_LIBRARY_PATH"] = ":".join(nvidia_libs + ([prev_ld] if prev_ld else []))

    if not shutil.which("ffmpeg"):
        subprocess.run(["apt-get", "install", "-y", "-qq", "ffmpeg"], check=False)
    assert torch.cuda.is_available(), "CUDA PyTorch was unexpectedly clobbered during pip install!"
    subprocess.run([
        sys.executable, "-c",
        "import ctypes, torch; assert torch.cuda.is_available(); "
        "ctypes.CDLL('libcublas.so.12'); ctypes.CDLL('libcublasLt.so.12'); "
        "from speechbrain.inference.speaker import EncoderClassifier; "
        "from faster_whisper import WhisperModel, BatchedInferencePipeline; "
        "print('Colab T4 + CUDA12 + Whisper + SpeechBrain smoke test passed!')",
    ], check=True)
    if repo_dir:
        os.chdir(str(repo_dir))


def main():
    import argparse
    parser = argparse.ArgumentParser(description="SpacePipe Google Colab T4 Burst Runner")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    parser.add_argument("--tags", type=str, default="", help="Comma-separated release tags (e.g. 20261125_1gqMbdPonlbpYV)")
    parser.add_argument("--limit", type=int, default=3)
    parser.add_argument("--since", type=str, default="2026-10-27")
    parser.add_argument("--skip-pip", action="store_true", help="Skip package installation when already provisioned")
    args = parser.parse_args()

    repo_root = Path(__file__).resolve().parent.parent
    if not args.skip_pip:
        bootstrap_colab_environment(repo_root)

    cmd = [
        sys.executable,
        str(repo_root / "scripts" / "cloud_gpu_worker.py"),
        "--repo", args.repo,
        "--limit", str(args.limit),
        "--since", args.since,
    ]
    if args.tags:
        cmd.extend(["--tags", args.tags])
    subprocess.run(cmd, check=True)


if __name__ == "__main__":
    main()
