import os
import sys
import time
import subprocess
import shutil
import base64
import io
import asyncio
import threading
import zipfile
import urllib.request
from typing import Optional, Tuple
import modal
from fastapi import Request, Response, HTTPException

app = modal.App("spacepipe-liveportrait")
vol = modal.Volume.from_name("avatar-models-cache", create_if_missing=True)

R2_BUNDLE_URL = os.environ.get(
    "AVATAR_BUNDLE_URL",
    "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/avatar-bundle/joyvasa-models-v1.tar.zst",
)

# Official LivePortrait / JoyVASA 21-keypoint regional index masks
LIP_INDICES = (6, 12, 14, 17, 19, 20)
EYE_INDICES = (11, 13, 15, 16, 18)

liveportrait_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "ffmpeg", "libgl1", "libglib2.0-0", "build-essential", "cmake", "g++", "curl", "zstd")
    .pip_install(
        "torch==2.3.1",
        "torchvision==0.18.1",
        "torchaudio==2.3.1",
        index_url="https://download.pytorch.org/whl/cu121",
    )
    .pip_install(
        "torch==2.3.1",
        "numpy==1.26.4",
        "pyyaml==6.0.1",
        "opencv-python-headless==4.10.0.84",
        "scipy==1.13.1",
        "imageio==2.34.2",
        "imageio-ffmpeg==0.5.1",
        "lmdb==1.4.1",
        "tqdm==4.66.4",
        "rich==13.7.1",
        "ffmpeg-python==0.2.0",
        "onnx==1.16.1",
        "tyro==0.8.5",
        "pillow>=10.2.0",
        "onnxruntime-gpu==1.18.1",
        "insightface==0.7.3",
        "transformers==4.44.2",
        "einops",
        "soundfile",
        "librosa",
        "pykalman",
        "scikit-image",
        "albumentations",
        "omegaconf",
        "accelerate",
        "diffusers",
        "matplotlib",
        "fastapi[standard]",
        "huggingface_hub>=0.23.2,<1.0",
        "requests",
    )
    .run_commands(
        "git clone --depth 1 https://github.com/jdh-algo/JoyVASA.git /opt/JoyVASA"
    )
)


def _weights_complete(bundle_dir: str) -> bool:
    jv_ok = os.path.exists(os.path.join(bundle_dir, "JoyVASA", "motion_generator", "motion_generator_hubert_chinese.pt"))
    lp_ok = os.path.exists(os.path.join(bundle_dir, "liveportrait", "base_models", "spade_generator.pth"))
    insight_ok = (
        os.path.exists(os.path.join(bundle_dir, "insightface", "models", "buffalo_l", "det_10g.onnx"))
        or os.path.exists(os.path.join(bundle_dir, "liveportrait", "insightface", "models", "buffalo_l", "det_10g.onnx"))
    )
    hubert_ok = (
        os.path.exists(os.path.join(bundle_dir, "chinese-hubert-base", "pytorch_model.bin"))
        or os.path.exists(os.path.join(bundle_dir, "chinese-hubert-base", "model.safetensors"))
    )
    return jv_ok and lp_ok and insight_ok and hubert_ok


def ensure_weights_cached(volume: modal.Volume) -> None:
    """Pre-caches JoyVASA, LivePortrait, HuBERT & InsightFace weights inside /models/bundle on the Modal Volume."""
    bundle_dir = "/models/bundle"
    if _weights_complete(bundle_dir):
        return

    os.makedirs(bundle_dir, exist_ok=True)
    updated = False

    # Fast Path: stream pre-built 3.53 GB Cloudflare R2 bundle cleanly
    try:
        head_res = subprocess.run(
            ["curl", "-fsIL", "--max-time", "5", R2_BUNDLE_URL],
            capture_output=True,
        )
        if head_res.returncode == 0:
            print(f"[Weights Cache] Seeding /models/bundle from Cloudflare R2 fast bundle...")
            extract_root = "/tmp/r2_seed"
            shutil.rmtree(extract_root, ignore_errors=True)
            os.makedirs(extract_root, exist_ok=True)
            dl_cmd = f"curl -fSL --retry 2 '{R2_BUNDLE_URL}' | tar --zstd -xf - -C '{extract_root}'"
            res = subprocess.run(["bash", "-c", dl_cmd], capture_output=True, text=True)
            extracted_pw = os.path.join(extract_root, "opt", "JoyVASA", "pretrained_weights")
            if res.returncode == 0 and os.path.isdir(extracted_pw):
                for entry in os.listdir(extracted_pw):
                    src_e = os.path.join(extracted_pw, entry)
                    dst_e = os.path.join(bundle_dir, entry)
                    if os.path.islink(src_e):
                        real_src = os.path.realpath(src_e)
                        if os.path.exists(real_src) and not os.path.exists(dst_e):
                            if os.path.isdir(real_src):
                                shutil.copytree(real_src, dst_e, dirs_exist_ok=True)
                            else:
                                shutil.copy2(real_src, dst_e)
                    elif os.path.isdir(src_e):
                        shutil.copytree(src_e, dst_e, dirs_exist_ok=True)
                    elif os.path.isfile(src_e):
                        shutil.copy2(src_e, dst_e)
                r2_home_insight = os.path.join(extract_root, "root", ".insightface")
                dst_insight = os.path.join(bundle_dir, "insightface")
                if os.path.isdir(r2_home_insight) and not os.path.exists(os.path.join(dst_insight, "models", "buffalo_l", "det_10g.onnx")):
                    shutil.copytree(r2_home_insight, dst_insight, dirs_exist_ok=True)
                updated = True
                print("[Weights Cache] Seeded Modal Volume cleanly from Cloudflare R2.")
            shutil.rmtree(extract_root, ignore_errors=True)
    except Exception as exc:
        print(f"[Weights Cache] R2 fast seed skipped ({exc}); using HuggingFace fallback.")

    # Fallback: fill any missing checkpoints sequentially without tqdm thread races
    if not _weights_complete(bundle_dir):
        os.environ["HF_HUB_DISABLE_PROGRESS_BARS"] = "1"
        try:
            import tqdm
            tqdm.tqdm.set_lock(threading.RLock())
        except Exception:
            pass
        from huggingface_hub import snapshot_download

        jv_target = os.path.join(bundle_dir, "JoyVASA", "motion_generator", "motion_generator_hubert_chinese.pt")
        if not os.path.exists(jv_target):
            print("[Weights Cache] Downloading JoyVASA checkpoints...")
            snapshot_download(repo_id="jdh-algo/JoyVASA", local_dir=os.path.join(bundle_dir, "JoyVASA"), max_workers=6)
            updated = True

        lp_target = os.path.join(bundle_dir, "liveportrait", "base_models", "spade_generator.pth")
        if not os.path.exists(lp_target):
            print("[Weights Cache] Downloading LivePortrait checkpoints...")
            snapshot_download(repo_id="KlingTeam/LivePortrait", local_dir=bundle_dir, max_workers=6)
            updated = True

        det_target = os.path.join(bundle_dir, "insightface", "models", "buffalo_l", "det_10g.onnx")
        if not os.path.exists(det_target) and not os.path.exists(
            os.path.join(bundle_dir, "liveportrait", "insightface", "models", "buffalo_l", "det_10g.onnx")
        ):
            print("[Weights Cache] Downloading InsightFace buffalo_l release zip...")
            os.makedirs(os.path.dirname(det_target), exist_ok=True)
            zip_path = "/tmp/buffalo_l.zip"
            urllib.request.urlretrieve(
                "https://github.com/deepinsight/insightface/releases/download/v0.7/buffalo_l.zip",
                zip_path,
            )
            with zipfile.ZipFile(zip_path, "r") as zf:
                zf.extractall(os.path.dirname(det_target))
            os.remove(zip_path)
            updated = True

        h1 = os.path.join(bundle_dir, "chinese-hubert-base", "pytorch_model.bin")
        h2 = os.path.join(bundle_dir, "chinese-hubert-base", "model.safetensors")
        if not os.path.exists(h1) and not os.path.exists(h2):
            print("[Weights Cache] Downloading Chinese HuBERT...")
            snapshot_download(
                repo_id="TencentGameMate/chinese-hubert-base",
                local_dir=os.path.join(bundle_dir, "chinese-hubert-base"),
                max_workers=6,
            )
            updated = True

    if updated:
        volume.commit()
        print("[Weights Cache] All model weights committed to avatar-models-cache volume.")


def setup_local_symlinks() -> None:
    """Wire cached /models/bundle weights into /opt/JoyVASA/pretrained_weights layout."""
    bundle_dir = "/models/bundle"
    pw_dir = "/opt/JoyVASA/pretrained_weights"
    os.makedirs(pw_dir, exist_ok=True)

    for folder in ("JoyVASA", "liveportrait", "chinese-hubert-base"):
        src = os.path.join(bundle_dir, folder)
        dst = os.path.join(pw_dir, folder)
        if os.path.exists(src) and not os.path.exists(dst):
            if os.path.islink(dst):
                os.unlink(dst)
            os.symlink(src, dst)

    hubert_src = os.path.join(bundle_dir, "chinese-hubert-base")
    if os.path.exists(hubert_src):
        for alias in ("hubert-base-ls960", "TencentGameMate:chinese-hubert-base"):
            dst = os.path.join(pw_dir, alias)
            if not os.path.exists(dst):
                if os.path.islink(dst):
                    os.unlink(dst)
                os.symlink(hubert_src, dst)

    insight_found = next(
        (
            c
            for c in (
                os.path.join(bundle_dir, "insightface"),
                os.path.join(bundle_dir, "liveportrait", "insightface"),
            )
            if os.path.exists(os.path.join(c, "models", "buffalo_l", "det_10g.onnx"))
        ),
        None,
    )
    if insight_found:
        for dst in (
            os.path.join(pw_dir, "insightface"),
            os.path.join(pw_dir, "liveportrait", "insightface"),
            os.path.expanduser("~/.insightface"),
        ):
            parent = os.path.dirname(dst)
            if os.path.exists(parent) or dst.endswith(".insightface"):
                os.makedirs(parent, exist_ok=True)
                if not os.path.exists(dst):
                    if os.path.islink(dst):
                        os.unlink(dst)
                    os.symlink(insight_found, dst)


def _patch_torch_load_legacy():
    import torch
    if getattr(torch.load, "_spacepipe_patched", False):
        return
    orig_load = torch.load

    def _compat_load(*args, **kwargs):
        kwargs.setdefault("weights_only", False)
        return orig_load(*args, **kwargs)

    _compat_load._spacepipe_patched = True
    torch.load = _compat_load


def _sanitize_portrait(raw_bytes: bytes, out_path: str) -> None:
    from PIL import Image, ImageOps
    try:
        img = Image.open(io.BytesIO(raw_bytes))
        img = ImageOps.exif_transpose(img)
        img = img.convert("RGB")
        max_dim = 2048
        if max(img.size) > max_dim:
            img.thumbnail((max_dim, max_dim), Image.Resampling.LANCZOS)
        img.save(out_path, "JPEG", quality=95)
    except Exception as e:
        raise ValueError(f"Invalid portrait image format: {e}")


def _probe_duration(file_path: str) -> float:
    try:
        probe = subprocess.run([
            "ffprobe", "-v", "error", "-show_entries", "format=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", file_path
        ], capture_output=True, text=True, check=True)
        dur = float(probe.stdout.strip())
        if dur > 0:
            return dur
    except Exception:
        pass
    try:
        probe2 = subprocess.run([
            "ffprobe", "-v", "error", "-select_streams", "a:0",
            "-show_entries", "stream=duration",
            "-of", "default=noprint_wrappers=1:nokey=1", file_path
        ], capture_output=True, text=True, check=True)
        dur2 = float(probe2.stdout.strip())
        if dur2 > 0:
            return dur2
    except Exception:
        pass
    raise ValueError("Unable to determine audio duration from provided media.")


def _sanitize_audio(raw_bytes: bytes, raw_in_path: str, clean_out_path: str) -> float:
    with open(raw_in_path, "wb") as f:
        f.write(raw_bytes)

    res = subprocess.run([
        "ffmpeg", "-y", "-i", raw_in_path,
        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le",
        clean_out_path
    ], capture_output=True, text=True)

    if res.returncode != 0:
        raise ValueError(f"FFmpeg failed to decode audio track: {res.stderr[-300:]}")

    duration = _probe_duration(clean_out_path)
    if duration < 0.2:
        raise ValueError(f"Audio duration is too short ({duration:.2f}s). Minimum 0.2s required.")
    if duration > 1800:
        raise ValueError(f"Audio duration is too long ({duration:.1f}s). Maximum 30 minutes supported.")
    return duration


def _has_nvenc() -> bool:
    try:
        res = subprocess.run([
            "ffmpeg", "-f", "lavfi", "-i", "color=c=black:s=64x64",
            "-vframes", "1", "-c:v", "h264_nvenc", "-f", "null", "-"
        ], capture_output=True)
        return res.returncode == 0
    except Exception:
        return False


def _kalman_smooth_deltas(deltas: "np.ndarray", observation_variance: float) -> "np.ndarray":
    import numpy as np
    if deltas.shape[0] <= 3:
        return deltas
    try:
        from pykalman import KalmanFilter
        n_dims = deltas.shape[1]
        kf = KalmanFilter(
            initial_state_mean=np.zeros(n_dims, dtype=np.float64),
            n_dim_obs=n_dims,
            transition_covariance=1e-4 * np.eye(n_dims),
            observation_covariance=observation_variance * np.eye(n_dims),
        )
        smoothed, _ = kf.smooth(deltas[1:].astype(np.float64))
        out = deltas.copy()
        out[1:] = smoothed.astype(np.float32)
        out[0] = 0.0
        return out
    except Exception:
        out = deltas.copy()
        out[1:-1] = 0.25 * deltas[:-2] + 0.50 * deltas[1:-1] + 0.25 * deltas[2:]
        out[0] = 0.0
        return out


def compute_lip_gain(lip_sync_tightness: float) -> float:
    """Gentle lip/jaw curve: 0.35x at 0% -> 0.65x at 50% -> 0.90x at 100%."""
    s = max(0.0, min(100.0, float(lip_sync_tightness)))
    if s <= 50.0:
        return 0.35 + (s / 50.0) * 0.30
    return 0.65 + ((s - 50.0) / 50.0) * 0.25


def compute_cfg_scale(micro_expression_scale: float) -> float:
    """Restrained JoyVASA cfg_scale: 1.10 at 0% -> 1.25 at 40% -> 1.45 at 100%."""
    m = max(0.0, min(100.0, float(micro_expression_scale)))
    if m <= 40.0:
        return 1.10 + (m / 40.0) * 0.15
    return 1.25 + ((m - 40.0) / 60.0) * 0.20


def modulate_motion_sequence(
    motion_list: list,
    head_sway: float,
    lip_sync_tightness: float,
    micro_expression_scale: float,
    observation_variance: float = 3e-7,
) -> list:
    """Restrained relative-delta motion scaling anchored at frame 0 using official masks."""
    import numpy as np
    import cv2

    n = len(motion_list)
    if n <= 1:
        return motion_list

    r_key = "R" if "R" in motion_list[0] else "R_d"
    R_0 = np.array(motion_list[0][r_key], dtype=np.float32).reshape(3, 3)
    exp_0 = np.array(motion_list[0]["exp"], dtype=np.float32).reshape(1, -1, 3).copy()
    t_0 = np.array(motion_list[0]["t"], dtype=np.float32).reshape(1, 3).copy()

    n_kp = exp_0.shape[1]
    lip_gain = compute_lip_gain(lip_sync_tightness)
    m_norm = max(0.0, min(100.0, float(micro_expression_scale))) / 100.0
    eye_gain = 0.25 + m_norm * 0.15
    expr_gain = 0.35 + m_norm * 0.35
    sway_scale = max(0.0, min(1.0, float(head_sway) / 100.0))

    lip_set = set(LIP_INDICES)
    eye_set = set(EYE_INDICES)

    exp_deltas = np.zeros((n, n_kp, 3), dtype=np.float32)
    rvecs = np.zeros((n, 3), dtype=np.float32)
    t_deltas = np.zeros((n, 3), dtype=np.float32)

    for i in range(1, n):
        frame = motion_list[i]
        exp_i = np.array(frame["exp"], dtype=np.float32).reshape(1, n_kp, 3)
        delta_i = (exp_i - exp_0)[0].copy()

        for kp_idx in range(n_kp):
            if kp_idx in lip_set:
                delta_i[kp_idx, :] *= lip_gain
            elif kp_idx in eye_set:
                delta_i[kp_idx, :] *= eye_gain
            else:
                delta_i[kp_idx, :] *= expr_gain

        delta_i[:, 2] *= 0.20
        exp_deltas[i] = delta_i

        R_i = np.array(frame[r_key], dtype=np.float32).reshape(3, 3)
        R_rel = R_i @ R_0.T
        rvec, _ = cv2.Rodrigues(R_rel)
        rvecs[i] = (rvec.reshape(3) * sway_scale).astype(np.float32)

        t_i = np.array(frame["t"], dtype=np.float32).reshape(3)
        t_deltas[i] = ((t_i - t_0.reshape(3)) * sway_scale).astype(np.float32)

    obs_var_exp = max(1e-5, float(observation_variance) * 150.0)
    obs_var_pose = max(5e-5, float(observation_variance) * 350.0)
    exp_deltas_smooth = _kalman_smooth_deltas(exp_deltas.reshape(n, -1), observation_variance=obs_var_exp).reshape(n, n_kp, 3)
    rvecs_smooth = _kalman_smooth_deltas(rvecs, observation_variance=obs_var_pose)
    t_deltas_smooth = _kalman_smooth_deltas(t_deltas, observation_variance=obs_var_pose)

    for i in range(1, n):
        frame = motion_list[i]
        frame["exp"] = (exp_0 + exp_deltas_smooth[i : i + 1]).astype(np.float32)
        R_rel_new, _ = cv2.Rodrigues(rvecs_smooth[i])
        frame[r_key] = (R_rel_new @ R_0).astype(np.float32).reshape(1, 3, 3)
        frame["t"] = (t_0 + t_deltas_smooth[i : i + 1]).astype(np.float32)

    return motion_list


def get_aspect_vf(aspect_ratio: str, render_quality: str) -> Tuple[str, str]:
    is_draft = (render_quality == "draft")
    if aspect_ratio == "9-16":
        w, h = (720, 1280) if is_draft else (1080, 1920)
    elif aspect_ratio == "1-1":
        w, h = (720, 720) if is_draft else (1080, 1080)
    else:
        w, h = (1280, 720) if is_draft else (1920, 1080)
    return f"scale={w}:{h}:force_original_aspect_ratio=increase,crop={w}:{h},setsar=1", f"{w}x{h}"


@app.cls(
    image=liveportrait_image,
    gpu=os.environ.get("MODAL_GPU_TYPE", "L40S"),
    volumes={"/models": vol},
    timeout=600,
    scaledown_window=300,
)
class LivePortraitService:
    @modal.enter()
    def initialize(self):
        import torch
        print("=== LIVEPORTRAIT + JOYVASA FP16 SERVICE INITIALIZING ===")
        if "/opt/JoyVASA" not in sys.path:
            sys.path.insert(0, "/opt/JoyVASA")
        if "/opt/JoyVASA/src" not in sys.path:
            sys.path.insert(0, "/opt/JoyVASA/src")

        self._lock = threading.Lock()
        self._pipeline = None
        self._gpu_name = torch.cuda.get_device_name(0) if torch.cuda.is_available() else "GPU"
        ensure_weights_cached(vol)
        setup_local_symlinks()
        self._get_warm_pipeline()
        print(f"=== LIVEPORTRAIT + JOYVASA {self._gpu_name} WORKER WARM IN VRAM ===")

    def _get_warm_pipeline(self):
        if self._pipeline is not None:
            return self._pipeline
        _patch_torch_load_legacy()
        prev_cwd = os.getcwd()
        os.chdir("/opt/JoyVASA")
        try:
            from src.config.inference_config import InferenceConfig
            from src.config.crop_config import CropConfig
            from src.live_portrait_wmg_pipeline import LivePortraitPipeline

            pw = "/opt/JoyVASA/pretrained_weights"
            inf_cfg = InferenceConfig(
                checkpoint_MotionGenerator=f"{pw}/JoyVASA/motion_generator/motion_generator_hubert_chinese.pt",
                checkpoint_AudioEncoder=f"{pw}/chinese-hubert-base",
                motion_template_path=f"{pw}/JoyVASA/motion_template/motion_template.pkl",
                flag_relative_motion=True,
                flag_do_crop=True,
                flag_pasteback=True,
                flag_stitching=True,
                flag_use_half_precision=True,
                driving_multiplier=0.70,
                driving_smooth_observation_variance=3e-7,
                output_fps=25,
                source_max_dim=1280,
            )
            crop_cfg = CropConfig(
                scale=2.30,
                vy_ratio=-0.125,
                flag_do_rot=True,
            )
            self._pipeline = LivePortraitPipeline(inference_cfg=inf_cfg, crop_cfg=crop_cfg)
            return self._pipeline
        finally:
            os.chdir(prev_cwd)

    def _render_pipeline(self, payload: dict) -> Tuple[bytes, dict]:
        t0 = time.time()
        print("=== JOYVASA + LIVEPORTRAIT FP16 INFERENCE STARTED ===")

        in_dir = "/tmp/avatar_job_in"
        out_dir = "/tmp/avatar_job_out"
        shutil.rmtree(in_dir, ignore_errors=True)
        shutil.rmtree(out_dir, ignore_errors=True)
        os.makedirs(in_dir, exist_ok=True)
        os.makedirs(out_dir, exist_ok=True)

        avatar_b64 = payload.get("avatar_base64") or payload.get("avatarBase64") or ""
        audio_b64 = payload.get("audio_base64") or payload.get("audioBase64") or ""
        if not avatar_b64 or not audio_b64:
            raise ValueError("avatarBase64 and audioBase64 are required parameters.")

        source_img = os.path.join(in_dir, "portrait.jpg")
        raw_audio = os.path.join(in_dir, "raw_audio_input")
        clean_audio = os.path.join(in_dir, "clean_audio.wav")

        portrait_bytes = base64.b64decode(avatar_b64.split(",")[-1])
        _sanitize_portrait(portrait_bytes, source_img)

        audio_bytes = base64.b64decode(audio_b64.split(",")[-1])
        audio_dur = _sanitize_audio(audio_bytes, raw_audio, clean_audio)
        print(f"[Modal Worker] Normalized audio duration: {audio_dur:.2f}s")

        crop_framing = payload.get("cropFraming", "standard")
        aspect_ratio = payload.get("aspectRatio", "16-9")
        micro_expression_scale = float(payload.get("microExpressionScale", 40))
        head_sway = float(payload.get("headSwayAmplitude", 30))
        lip_sync_tightness = float(payload.get("lipSyncTightness", 50))
        render_quality = payload.get("renderQuality", "standard")

        cfg_scale = compute_cfg_scale(micro_expression_scale)
        crop_scale = 2.65 if crop_framing == "wide" else (1.95 if crop_framing == "close-up" else 2.30)

        from src.config.argument_config import ArgumentConfig

        prev_cwd = os.getcwd()
        os.chdir("/opt/JoyVASA")
        infer_start = time.time()
        try:
            with self._lock:
                pipeline = self._get_warm_pipeline()
                inf_cfg = pipeline.live_portrait_wrapper.inference_cfg
                crop_cfg = pipeline.cropper.crop_cfg

                inf_cfg.driving_multiplier = 0.70
                inf_cfg.flag_use_half_precision = True
                inf_cfg.animation_region = "exp" if head_sway == 0 else "all"
                inf_cfg.output_fps = 25
                inf_cfg.source_max_dim = 720 if render_quality == "draft" else 1280
                crop_cfg.scale = crop_scale
                crop_cfg.vx_ratio = 0.0

                args = ArgumentConfig(
                    animation_mode="human",
                    reference=source_img,
                    audio=clean_audio,
                    output_dir=out_dir,
                    cfg_scale=cfg_scale,
                    flag_relative_motion=True,
                    flag_do_crop=True,
                    flag_pasteback=True,
                    flag_stitching=True,
                    flag_use_half_precision=True,
                    driving_multiplier=0.70,
                    driving_smooth_observation_variance=inf_cfg.driving_smooth_observation_variance,
                    animation_region=inf_cfg.animation_region,
                    source_max_dim=inf_cfg.source_max_dim,
                    scale=crop_scale,
                    vx_ratio=0.0,
                    is_smooth_motion=True,
                )

                orig_gen_motion = pipeline.live_portrait_wrapper.gen_motion_sequence

                def hooked_gen_motion(a):
                    dct = orig_gen_motion(a)
                    if isinstance(dct, dict) and isinstance(dct.get("motion"), list):
                        dct["motion"] = modulate_motion_sequence(
                            dct["motion"],
                            head_sway=head_sway,
                            lip_sync_tightness=lip_sync_tightness,
                            micro_expression_scale=micro_expression_scale,
                            observation_variance=inf_cfg.driving_smooth_observation_variance,
                        )
                    return dct

                pipeline.live_portrait_wrapper.gen_motion_sequence = hooked_gen_motion
                try:
                    raw_joyvasa_mp4 = pipeline.execute(args)
                except Exception as exc:
                    err_msg = str(exc)
                    if "No face detected" in err_msg or "Cannot detect" in err_msg:
                        raise ValueError("No human face detected in the portrait. Please upload a clear, front-facing portrait photo.")
                    if "out of memory" in err_msg.lower():
                        raise RuntimeError("GPU memory exhausted during JoyVASA deformation.")
                    raise
                finally:
                    pipeline.live_portrait_wrapper.gen_motion_sequence = orig_gen_motion
        finally:
            os.chdir(prev_cwd)

        print(f"[Modal Worker] Warm JoyVASA FP16 inference finished in {time.time() - infer_start:.2f}s")

        if not raw_joyvasa_mp4 or not os.path.exists(raw_joyvasa_mp4):
            candidates = [
                os.path.join(out_dir, f)
                for f in os.listdir(out_dir)
                if f.endswith(".mp4") and not f.endswith("_temp.mp4")
            ]
            if not candidates:
                raise FileNotFoundError(f"No generated MP4 animations found under {out_dir}")
            candidates.sort(key=lambda x: os.path.getmtime(x), reverse=True)
            raw_joyvasa_mp4 = candidates[0]

        vf_filter, out_res = get_aspect_vf(aspect_ratio, render_quality)
        final_video_file = os.path.join(out_dir, "final_avatar.mp4")

        use_nvenc = _has_nvenc()
        is_draft = (render_quality == "draft")
        if use_nvenc:
            vcodec = ["-c:v", "h264_nvenc", "-preset", "p1" if is_draft else "p4", "-cq", "26" if is_draft else "20"]
        else:
            vcodec = ["-c:v", "libx264", "-preset", "ultrafast" if is_draft else "veryfast", "-crf", "23" if is_draft else "18", "-threads", "0"]

        res = subprocess.run([
            "ffmpeg", "-y", "-i", raw_joyvasa_mp4,
            "-vf", vf_filter,
            *vcodec,
            "-r", "25",
            "-pix_fmt", "yuv420p",
            final_video_file
        ], capture_output=True, text=True)
        if res.returncode != 0:
            subprocess.run([
                "ffmpeg", "-y", "-i", raw_joyvasa_mp4,
                "-vf", vf_filter,
                "-c:v", "libx264", "-preset", "ultrafast" if is_draft else "veryfast", "-crf", "23" if is_draft else "18", "-threads", "0",
                "-r", "25", "-pix_fmt", "yuv420p",
                final_video_file
            ], check=True, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL)

        total_elapsed = round(time.time() - t0, 2)
        gpu_label = getattr(self, "_gpu_name", "GPU")
        print(f"=== MODAL {gpu_label} RENDER FINISHED IN {total_elapsed}s ({out_res}) ===")

        with open(final_video_file, "rb") as f:
            video_bytes = f.read()

        meta = {
            "jobId": f"modal_lp_{int(time.time())}",
            "durationSec": audio_dur,
            "elapsedSec": total_elapsed,
            "fps": 25,
            "resolution": out_res,
            "renderMode": f"Modal JoyVASA + LivePortrait FP16 ({gpu_label})",
        }
        return video_bytes, meta

    @modal.method()
    def render(self, payload: dict) -> dict:
        video_bytes, meta = self._render_pipeline(payload)
        return {
            "ok": True,
            "video_bytes": video_bytes,
            "format": "mp4",
            **meta,
        }

    @modal.fastapi_endpoint(method="POST")
    async def render_endpoint(self, request: Request) -> Response:
        expected_key = os.environ.get("MODAL_AVATAR_API_KEY")
        if expected_key:
            auth_header = request.headers.get("authorization", "")
            if not auth_header.startswith("Bearer ") or auth_header.split(" ", 1)[1] != expected_key:
                raise HTTPException(status_code=401, detail="Invalid avatar bearer credentials.")
        payload = await request.json()
        video_bytes, meta = await asyncio.to_thread(self._render_pipeline, payload)
        headers = {
            "X-Avatar-Job-Id": str(meta.get("jobId", "")),
            "X-Avatar-Duration": str(meta.get("durationSec", 0)),
            "X-Avatar-Fps": str(meta.get("fps", 25)),
            "X-Avatar-Resolution": str(meta.get("resolution", "1920x1080")),
            "X-Avatar-Render-Mode": str(meta.get("renderMode", "Modal JoyVASA + LivePortrait FP16 (L40S)")),
            "X-Avatar-Elapsed": str(meta.get("elapsedSec", 0)),
            "X-Avatar-Format": "mp4",
        }
        return Response(content=video_bytes, media_type="video/mp4", headers=headers)


@app.function(
    image=liveportrait_image,
    volumes={"/models": vol},
    timeout=1200,
)
def warmup():
    """Pre-seeds /models volume cache with JoyVASA, LivePortrait, HuBERT & InsightFace weights."""
    print("=== Modal LivePortrait + JoyVASA Volume Warmup ===")
    if "/opt/JoyVASA" not in sys.path:
        sys.path.insert(0, "/opt/JoyVASA")
    ensure_weights_cached(vol)
    setup_local_symlinks()
    print("=== Warmup Complete. Pretrained weights committed to avatar-models-cache volume. ===")
