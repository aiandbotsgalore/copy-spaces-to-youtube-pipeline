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


def find_wheel_cache_dir():
    """Returns mounted private Kaggle wheel-cache directory if present and populated."""
    candidates = [
        Path("/kaggle/input/spacepipe-gpu-wheels"),
        Path("/kaggle/input/datasets/loganblackjbjb/spacepipe-gpu-wheels"),
    ]
    kaggle_in = Path("/kaggle/input")
    if kaggle_in.is_dir():
        for child in sorted(kaggle_in.glob("*wheel*")):
            if child not in candidates:
                candidates.append(child)
    for cand in candidates:
        if cand.is_dir() and any(cand.glob("*.whl")):
            return cand
    return None


def pip_install_fast(pkgs, wheel_dir=None, no_deps=False, force_reinstall=False):
    """Installs packages from mounted Kaggle wheel cache when available, falling back cleanly to PyPI."""
    base_flags = ["--quiet"]
    if no_deps:
        base_flags.append("--no-deps")
    if force_reinstall:
        base_flags.append("--force-reinstall")

    if wheel_dir is not None:
        offline_cmd = [
            sys.executable, "-m", "pip", "install",
            *base_flags, "--no-index", "--find-links", str(wheel_dir), *pkgs,
        ]
        res = run(offline_cmd, check=False)
        if res.returncode == 0:
            return
        print("[!] Wheel cache missed one or more packages for this Python/CUDA ABI; falling back to hybrid cache + PyPI...", flush=True)
        run([
            sys.executable, "-m", "pip", "install",
            *base_flags, "--find-links", str(wheel_dir), *pkgs,
        ])
        return

    run([sys.executable, "-m", "pip", "install", *base_flags, *pkgs])


def main():
    import torch
    assert torch.cuda.is_available(), "Expected Kaggle CUDA GPU, but torch.cuda.is_available() is False!"
    print(f"[*] Kaggle CUDA ready: torch={torch.__version__}, gpus={torch.cuda.device_count()}", flush=True)

    wheel_dir = find_wheel_cache_dir()
    if wheel_dir is not None:
        print(f"[⚡] Found mounted Kaggle wheel cache at {wheel_dir}; using fast offline install!", flush=True)

    # Install inference packages WITHOUT overwriting Kaggle's CUDA torch/torchaudio
    pip_install_fast(["faster-whisper==1.2.1", "speechbrain==1.1.2"], wheel_dir=wheel_dir, no_deps=True)
    extra_pkgs = [
        "ctranslate2>=4.5.0", "tokenizers>=0.20", "av>=11",
        "huggingface_hub==2.4.0", "hyperpyyaml", "sentencepiece", "soundfile", "scipy",
        "joblib", "packaging", "tqdm", "nvidia-cublas-cu12", "nvidia-cudnn-cu12",
    ]
    if os.environ.get("ASR_ENGINE", "").strip().lower() == "parakeet":
        extra_pkgs.append("onnx-asr[hub]")
    use_community1_canary = (
        os.environ.get("DIARIZATION_ENGINE", "").strip().lower() in ("pyannote", "pyannote-community-1", "community-1")
        or os.environ.get("VOICEPRINT_MODEL", "").strip().lower().startswith("redimnet2")
    )
    if use_community1_canary:
        extra_pkgs.append("einops>=0.7.0")
    pip_install_fast(extra_pkgs, wheel_dir=wheel_dir)
    if use_community1_canary:
        print("[*] Opt-in canary enabled: installing pyannote.audio 4.x (--no-deps) without overwriting Kaggle CUDA torch...", flush=True)
        pip_install_fast(["pyannote.audio>=4.0.0,<5.0.0"], wheel_dir=wheel_dir, no_deps=True)
        pip_install_fast([
            "pyannote-core>=5.0.0", "pyannote-database>=5.0.0", "pyannote-metrics>=3.2.0",
            "pyannote-pipeline>=3.0.1", "asteroid-filterbanks>=0.4.0", "julius>=0.2.3",
            "optuna>=3.1", "pytorch-metric-learning>=2.1.0", "rich>=12.0.0",
            "semver>=3.0.0", "sortedcontainers>=2.0.4", "ruamel.yaml>=0.17.21",
        ], wheel_dir=wheel_dir, no_deps=False)
    # Ensure CPU onnxruntime does not shadow onnxruntime-gpu CUDAExecutionProvider
    run([sys.executable, "-m", "pip", "uninstall", "-y", "onnxruntime"], check=False)
    pip_install_fast(["onnxruntime-gpu>=1.19.0"], wheel_dir=wheel_dir, force_reinstall=True)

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
    smoke_expr = (
        "import ctypes, torch, ctranslate2; assert torch.cuda.is_available(); "
        "t = torch.zeros(2, device='cuda'); assert ctranslate2.get_cuda_device_count() >= 1; "
        "ctypes.CDLL('libcublas.so.12'); ctypes.CDLL('libcublasLt.so.12'); "
        "from speechbrain.inference.speaker import EncoderClassifier; "
        "from faster_whisper import WhisperModel, BatchedInferencePipeline; "
    )
    if use_community1_canary:
        smoke_expr += "import einops; from pyannote.audio import Pipeline; "
    smoke_expr += "print('Child CUDA12 + Whisper + Diarizer smoke OK')"
    run([sys.executable, "-c", smoke_expr], check=True)
    print("[✓] Kaggle GPU runtime + CUDA12 cuBLAS/Whisper/SpeechBrain/FFmpeg smoke test passed!", flush=True)

    repo = os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    pat = os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or ""
    clone_url = f"https://x-access-token:{pat}@github.com/{repo}.git" if pat else f"https://github.com/{repo}.git"

    if WORK_DIR.exists():
        run(["git", "-C", str(WORK_DIR), "pull", "--ff-only"])
    else:
        run(["git", "clone", "--depth", "1", clone_url, str(WORK_DIR)])

    os.chdir(str(WORK_DIR))
    limit = os.environ.get("KAGGLE_BATCH_LIMIT", "0")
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
