#!/usr/bin/env bash
set -e

echo "=== SpacePipe Studio: Vast.ai JoyVASA + LivePortrait Fast Bootstrap ==="
START_TIME=$(date +%s)
LOG_FILE="/workspace/avatar_worker.log"
export PYTHONUNBUFFERED=1
export PIP_PROGRESS_BAR=off
export HF_HUB_DISABLE_PROGRESS_BARS=1
exec > >(tee -a "$LOG_FILE") 2>&1
trap 'rc=$?; if [ "$rc" -ne 0 ]; then echo "[BOOTSTRAP_FAILED] Bootstrap aborted at line $LINENO (exit $rc)"; fi' ERR

if [ -f /venv/main/bin/activate ]; then
    source /venv/main/bin/activate
fi

PW_DIR="/opt/JoyVASA/pretrained_weights"
WORKER_READY_DEPS="import fastapi, uvicorn, insightface, transformers, diffusers, librosa, pykalman, soundfile, cv2"

has_all_weights() {
    [ -f "$PW_DIR/JoyVASA/motion_generator/motion_generator_hubert_chinese.pt" ] && \
    [ -f "$PW_DIR/liveportrait/base_models/spade_generator.pth" ] && \
    [ -f "$PW_DIR/insightface/models/buffalo_l/det_10g.onnx" ] && \
    ( [ -f "$PW_DIR/chinese-hubert-base/pytorch_model.bin" ] || [ -f "$PW_DIR/chinese-hubert-base/model.safetensors" ] )
}

ensure_symlinks() {
    mkdir -p "$PW_DIR"
    if [ -d "$PW_DIR/chinese-hubert-base" ]; then
        ln -sfn "$PW_DIR/chinese-hubert-base" "$PW_DIR/hubert-base-ls960"
        ln -sfn "$PW_DIR/chinese-hubert-base" "$PW_DIR/TencentGameMate:chinese-hubert-base"
    fi
    if [ -d "$PW_DIR/insightface" ]; then
        ln -sfn "$PW_DIR/insightface" /root/.insightface
        if [ -d "$PW_DIR/liveportrait" ] && [ ! -e "$PW_DIR/liveportrait/insightface" ]; then
            ln -sfn "$PW_DIR/insightface" "$PW_DIR/liveportrait/insightface"
        fi
    elif [ -d "$PW_DIR/liveportrait/insightface" ]; then
        ln -sfn "$PW_DIR/liveportrait/insightface" "$PW_DIR/insightface"
        ln -sfn "$PW_DIR/liveportrait/insightface" /root/.insightface
    fi
}

# ── FAST PATH 0: PAUSED / ALREADY-WARMED CONTAINER RESUME ──
if has_all_weights && python3 -c "$WORKER_READY_DEPS" >/dev/null 2>&1 && command -v ffmpeg >/dev/null 2>&1; then
    echo "[STAGE 2/5] Cached dependencies verified on disk (skipping reinstall)."
    echo "[STAGE 3/5] Cached JoyVASA + LivePortrait weights verified (~0s)."
    ensure_symlinks
else
    echo "[STAGE 2/5] Installing JoyVASA & LivePortrait dependencies (fast uv + preboot)..."
    export DEBIAN_FRONTEND=noninteractive

    # Wait briefly if --onstart-cmd apt-get is already finishing in background
    if pgrep -x apt-get >/dev/null 2>&1; then
        echo "Waiting for preboot apt-get..."
        while pgrep -x apt-get >/dev/null 2>&1; do sleep 1; done
    fi

    if ! command -v ffmpeg >/dev/null 2>&1 || ! command -v zstd >/dev/null 2>&1 || ! command -v git >/dev/null 2>&1; then
        apt-get update -qq
        apt-get install -y -qq --no-install-recommends ffmpeg libgl1 libglib2.0-0 git curl zstd
    fi

    # Check if an R2 fast bundle exists (downloads in background while Python packages install!)
    BUNDLE_PID=""
    BUNDLE_FLAG="/tmp/r2_bundle_ok"
    rm -f "$BUNDLE_FLAG"
    if [ -n "${AVATAR_BUNDLE_URL:-}" ] && curl -fsIL --max-time 5 "$AVATAR_BUNDLE_URL" >/dev/null 2>&1; then
        echo "[STAGE 3/5] Streaming pre-built R2 model bundle in parallel..."
        (
            mkdir -p /opt /root
            curl -fSL --retry 2 "$AVATAR_BUNDLE_URL" | tar --zstd -xf - -C /
            touch "$BUNDLE_FLAG"
            echo "R2 pre-built model bundle extracted cleanly."
        ) &
        BUNDLE_PID=$!
    fi

    # Install uv for ~5-10x faster parallel wheel installs
    python3 -m pip install --no-input -q uv || true

    PIP_BIN="python3 -m pip install --no-input -q"
    if command -v uv >/dev/null 2>&1; then
        PIP_BIN="uv pip install --system -q"
    fi

    if ! python3 -c "import torch; major, minor = map(int, torch.__version__.split('+')[0].split('.')[:2]); assert (major > 2 or (major == 2 and minor >= 3)) and torch.cuda.is_available()" 2>/dev/null; then
        $PIP_BIN "torch==2.3.1" "torchvision==0.18.1" "torchaudio==2.3.1" --index-url https://download.pytorch.org/whl/cu121
    else
        echo "Preinstalled PyTorch + CUDA verified, skipping torch download."
    fi

    $PIP_BIN \
        "numpy==1.26.4" \
        "pyyaml==6.0.1" \
        "opencv-python-headless==4.10.0.84" \
        "scipy==1.13.1" \
        "imageio==2.34.2" \
        "imageio-ffmpeg==0.5.1" \
        "tqdm==4.66.4" \
        "rich==13.7.1" \
        "ffmpeg-python==0.2.0" \
        "onnx==1.16.1" \
        "tyro==0.8.5" \
        "pillow>=10.2.0" \
        "onnxruntime-gpu==1.18.1" \
        "insightface==0.7.3" \
        "transformers==4.44.2" \
        "einops" \
        "soundfile" \
        "librosa" \
        "pykalman" \
        "scikit-image" \
        "albumentations" \
        "omegaconf" \
        "accelerate" \
        "diffusers" \
        "lmdb" \
        "matplotlib" \
        "fastapi" \
        "uvicorn[standard]" \
        "huggingface_hub>=0.23.2,<1.0" \
        "requests"

    if [ -n "$BUNDLE_PID" ]; then
        wait "$BUNDLE_PID" || true
    fi

    if [ ! -f "$BUNDLE_FLAG" ] || ! has_all_weights; then
        echo "[STAGE 3/5] Downloading JoyVASA, LivePortrait, HuBERT & InsightFace weights (~2.5 GB)..."
        mkdir -p /opt
        if [ ! -d "/opt/JoyVASA/.git" ]; then
            git clone --depth 1 https://github.com/jdh-algo/JoyVASA.git /opt/JoyVASA
        fi
        mkdir -p "$PW_DIR"

        python3 -u -c "
import os, threading, urllib.request, zipfile
os.environ['HF_HUB_DISABLE_PROGRESS_BARS'] = '1'
try:
    import tqdm
    tqdm.tqdm.set_lock(threading.RLock())
except Exception:
    pass
from huggingface_hub import snapshot_download

pw = '$PW_DIR'

jv_target = os.path.join(pw, 'JoyVASA', 'motion_generator', 'motion_generator_hubert_chinese.pt')
if not os.path.exists(jv_target):
    print('Downloading JoyVASA...')
    snapshot_download(repo_id='jdh-algo/JoyVASA', local_dir=os.path.join(pw, 'JoyVASA'), max_workers=6)

lp_target = os.path.join(pw, 'liveportrait', 'base_models', 'spade_generator.pth')
if not os.path.exists(lp_target):
    print('Downloading LivePortrait & InsightFace...')
    snapshot_download(repo_id='KlingTeam/LivePortrait', local_dir=pw, max_workers=6)

det_target = os.path.join(pw, 'insightface', 'models', 'buffalo_l', 'det_10g.onnx')
if not os.path.exists(det_target):
    print('Downloading InsightFace buffalo_l release zip...')
    os.makedirs(os.path.dirname(det_target), exist_ok=True)
    zip_path = os.path.join(pw, 'buffalo_l.zip')
    urllib.request.urlretrieve('https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip', zip_path)
    with zipfile.ZipFile(zip_path, 'r') as zf:
        zf.extractall(os.path.dirname(det_target))
    os.remove(zip_path)

t1 = os.path.join(pw, 'chinese-hubert-base', 'pytorch_model.bin')
t2 = os.path.join(pw, 'chinese-hubert-base', 'model.safetensors')
if not os.path.exists(t1) and not os.path.exists(t2):
    print('Downloading Chinese HuBERT...')
    snapshot_download(repo_id='TencentGameMate/chinese-hubert-base', local_dir=os.path.join(pw, 'chinese-hubert-base'), max_workers=6)
"
    fi

    ensure_symlinks

    # Optional zero-block background cache upload to Cloudflare R2 if this was a fresh cold download
    if [ -n "${AVATAR_BUNDLE_UPLOAD_URL:-}" ] && [ ! -f "$BUNDLE_FLAG" ] && has_all_weights; then
        (
            echo "Caching JoyVASA + LivePortrait bundle to Cloudflare R2 in background for future fast boots..."
            tar --zstd -cf /tmp/joyvasa_bundle.tar.zst -C / opt/JoyVASA root/.insightface >/dev/null 2>&1 && \
            curl -fsS -X PUT -T /tmp/joyvasa_bundle.tar.zst "$AVATAR_BUNDLE_UPLOAD_URL" >/dev/null 2>&1 && \
            echo "Cloudflare R2 fast-boot bundle cached successfully." || true
            rm -f /tmp/joyvasa_bundle.tar.zst
        ) &
    fi
fi

echo "[STAGE 4/5] Starting FastAPI worker & loading models into GPU VRAM..."
cp /workspace/vast_liveportrait_worker.py /opt/JoyVASA/vast_liveportrait_worker.py
export AVATAR_API_KEY="${AVATAR_API_KEY:-}"

# Terminate any stale worker before binding 8188
pkill -f vast_liveportrait_worker.py >/dev/null 2>&1 || true

cd /opt/JoyVASA
nohup python3 -u vast_liveportrait_worker.py > /workspace/uvicorn.log 2>&1 &

echo "Waiting for worker /health endpoint to report VRAM ready..."
for i in $(seq 1 90); do
    if curl -s http://127.0.0.1:8188/health | grep -Eq '"ready"[[:space:]]*:[[:space:]]*true'; then
        echo "[STAGE 5/5] Warm & Ready"
        echo "=== JoyVASA + LivePortrait Worker is READY on port 8188 ==="
        touch /workspace/worker_ready.flag
        ELAPSED=$(( $(date +%s) - START_TIME ))
        echo "Bootstrap completed in ${ELAPSED}s"
        exit 0
    fi
    sleep 2
done

echo "ERROR: Worker failed to become ready within 180 seconds."
tail -n 40 /workspace/uvicorn.log
exit 1
