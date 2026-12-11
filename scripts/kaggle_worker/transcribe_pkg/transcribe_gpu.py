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

WORK_DIR = Path("/tmp/spacepipe")


def run(cmd, check=True):
    print(f"[*] $ {' '.join(cmd)}", flush=True)
    return subprocess.run(cmd, check=check)


def main():
    import torch
    assert torch.cuda.is_available(), "Expected Kaggle CUDA GPU, but torch.cuda.is_available() is False!"
    print(f"[*] Kaggle CUDA ready: torch={torch.__version__}, gpus={torch.cuda.device_count()}", flush=True)

    # Install inference packages WITHOUT overwriting Kaggle's CUDA torch/torchaudio
    run([sys.executable, "-m", "pip", "install", "--quiet", "--no-deps", "faster-whisper==1.2.1", "speechbrain==1.1.2"])
    extra_pkgs = [
        "ctranslate2>=4.5.0", "tokenizers>=0.20", "av>=11",
        "huggingface_hub==2.4.0", "hyperpyyaml", "sentencepiece", "soundfile", "scipy",
        "joblib", "packaging", "tqdm", "nvidia-cublas-cu12", "nvidia-cudnn-cu12",
    ]
    if os.environ.get("ASR_ENGINE", "").strip().lower() == "parakeet":
        extra_pkgs.append("onnx-asr[hub]")
    run([sys.executable, "-m", "pip", "install", "--quiet", *extra_pkgs])
    # Ensure CPU onnxruntime does not shadow onnxruntime-gpu CUDAExecutionProvider
    run([sys.executable, "-m", "pip", "uninstall", "-y", "onnxruntime"], check=False)
    run([sys.executable, "-m", "pip", "install", "--quiet", "--force-reinstall", "onnxruntime-gpu>=1.19.0"])

    # Export nvidia/*/lib directories on LD_LIBRARY_PATH so ctranslate2 finds libcublas.so.12 + libcudnn on CUDA 13 images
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
        merged = ":".join(nvidia_libs + ([prev_ld] if prev_ld else []))
        os.environ["LD_LIBRARY_PATH"] = merged
        print(f"[*] Exported {len(nvidia_libs)} NVIDIA cu12 lib dir(s) to LD_LIBRARY_PATH", flush=True)

    if not shutil.which("ffmpeg"):
        run(["apt-get", "update", "-qq"], check=False)
        run(["apt-get", "install", "-y", "-qq", "ffmpeg"], check=False)
    assert shutil.which("ffmpeg"), "ffmpeg binary missing on Kaggle worker!"

    assert torch.cuda.is_available(), "CUDA torch was unexpectedly replaced during pip install!"
    # Smoke-test in a fresh child process so updated LD_LIBRARY_PATH is actually resolved by ld.so
    run([
        sys.executable, "-c",
        "import ctypes, torch, ctranslate2; assert torch.cuda.is_available(); "
        "t = torch.zeros(2, device='cuda'); assert ctranslate2.get_cuda_device_count() >= 1; "
        "ctypes.CDLL('libcublas.so.12'); ctypes.CDLL('libcublasLt.so.12'); "
        "from speechbrain.inference.speaker import EncoderClassifier; "
        "from faster_whisper import WhisperModel, BatchedInferencePipeline; "
        "print('Child CUDA12 + Whisper + SpeechBrain smoke OK')",
    ], check=True)
    print("[✓] Kaggle GPU runtime + CUDA12 cuBLAS/Whisper/SpeechBrain/FFmpeg smoke test passed!", flush=True)

    repo = os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    pat = os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or ""
    clone_url = f"https://x-access-token:{pat}@github.com/{repo}.git" if pat else f"https://github.com/{repo}.git"

    if WORK_DIR.exists():
        run(["git", "-C", str(WORK_DIR), "pull", "--ff-only"])
    else:
        run(["git", "clone", "--depth", "1", clone_url, str(WORK_DIR)])

    os.chdir(str(WORK_DIR))
    limit = os.environ.get("KAGGLE_BATCH_LIMIT", "22")
    tags = os.environ.get("KAGGLE_TARGET_TAGS", "").strip()
    since = os.environ.get("KAGGLE_SINCE", "2026-10-27").strip()
    max_hours = os.environ.get("KAGGLE_MAX_HOURS", "9.0").strip()

    cmd = [
        sys.executable,
        "scripts/cloud_gpu_worker.py",
        "--repo", repo,
        "--limit", str(limit),
        "--since", since,
        "--max-hours", max_hours,
        "--dual-gpu",
    ]
    if tags:
        cmd.extend(["--tags", tags])
    if os.environ.get("INCLUDE_MUSIC_LOOPS", "").lower() in ("1", "true", "yes"):
        cmd.append("--include-music-loops")
    if os.environ.get("REDIARIZE_ONLY", "").lower() in ("1", "true", "yes"):
        cmd.append("--rediarize-only")

    run(cmd, check=True)


if __name__ == "__main__":
    main()
