import os
import sys
import time
import subprocess
import shutil
import base64
import io
import asyncio
import threading
import traceback
from typing import Optional, Tuple
import uvicorn
from fastapi import FastAPI, Request, Response, HTTPException
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import JSONResponse

app = FastAPI(title="SpacePipe Studio - JoyVASA + LivePortrait Vast.ai Worker")

app.add_middleware(
    CORSMiddleware,
    allow_origins=["*"],
    allow_credentials=True,
    allow_methods=["*"],
    allow_headers=["*"],
)

START_TIME = time.time()
LAST_ACTIVITY_TIME = time.time()
PIPELINE_LOCK = threading.Lock()
_WARM_PIPELINE = None
_WARMUP_ERROR: Optional[str] = None
_RENDER_STAGE: str = "idle"
_RENDER_STAGE_UPDATED_AT: float = time.time()

# Official LivePortrait / JoyVASA 21-keypoint regional index masks
# Verified against upstream KwaiVGI/LivePortrait/src/live_portrait_pipeline.py
# and jdh-algo/JoyVASA/src/live_portrait_wmg_pipeline.py.
LIP_INDICES = (6, 12, 14, 17, 19, 20)
EYE_INDICES = (11, 13, 15, 16, 18)

# Ensure JoyVASA is on sys.path
if "/opt/JoyVASA" not in sys.path:
    sys.path.insert(0, "/opt/JoyVASA")
if "/opt/JoyVASA/src" not in sys.path:
    sys.path.insert(0, "/opt/JoyVASA/src")


def set_render_stage(stage: str) -> None:
    global _RENDER_STAGE, _RENDER_STAGE_UPDATED_AT
    _RENDER_STAGE = stage
    _RENDER_STAGE_UPDATED_AT = time.time()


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


def get_warm_pipeline():
    global _WARM_PIPELINE
    if _WARM_PIPELINE is not None:
        return _WARM_PIPELINE
    _patch_torch_load_legacy()
    from src.config.inference_config import InferenceConfig
    from src.config.crop_config import CropConfig
    from src.live_portrait_wmg_pipeline import LivePortraitPipeline

    pw = "/opt/JoyVASA/pretrained_weights"
    # FP16 enabled for WarpingNetwork & SPADE via LivePortraitWrapper.inference_ctx(),
    # while coordinate transforms, rotation matrices, and stitching remain Float32.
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
    _WARM_PIPELINE = LivePortraitPipeline(inference_cfg=inf_cfg, crop_cfg=crop_cfg)
    return _WARM_PIPELINE


def get_gpu_info() -> dict:
    try:
        import torch
        if torch.cuda.is_available():
            name = torch.cuda.get_device_name(0)
            mem = round(torch.cuda.get_device_properties(0).total_memory / (1024 ** 3), 1)
            return {"name": name, "vramGb": mem}
    except Exception:
        pass
    return {"name": "CPU/Unknown", "vramGb": 0}


def sanitize_portrait(raw_bytes: bytes, out_path: str) -> None:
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


def probe_duration(file_path: str) -> float:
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


def sanitize_audio(raw_bytes: bytes, raw_in_path: str, clean_out_path: str) -> float:
    with open(raw_in_path, "wb") as f:
        f.write(raw_bytes)

    res = subprocess.run([
        "ffmpeg", "-y", "-i", raw_in_path,
        "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le",
        clean_out_path
    ], capture_output=True, text=True)

    if res.returncode != 0:
        raise ValueError(f"FFmpeg failed to decode audio track: {res.stderr[-300:]}")

    duration = probe_duration(clean_out_path)
    if duration < 0.2:
        raise ValueError(f"Audio duration is too short ({duration:.2f}s). Minimum 0.2s required.")
    if duration > 1800:
        raise ValueError(f"Audio duration is too long ({duration:.1f}s). Maximum 30 minutes supported.")
    return duration


def has_nvenc() -> bool:
    try:
        res = subprocess.run([
            "ffmpeg", "-f", "lavfi", "-i", "color=c=black:s=64x64",
            "-vframes", "1", "-c:v", "h264_nvenc", "-f", "null", "-"
        ], capture_output=True)
        return res.returncode == 0
    except Exception:
        return False


def _kalman_smooth_deltas(deltas: "np.ndarray", observation_variance: float) -> "np.ndarray":
    """Temporally smooth [N, D] relative motion deltas while preserving frame 0 == 0."""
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
        # Lightweight 3-tap fallback if pykalman hits ill-conditioned covariance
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
    """
    Applies conservative relative-delta motion scaling anchored strictly at frame 0.
    - Frame 0 (exp_0, R_0, t_0) is never shifted so flag_relative_motion anchors cleanly.
    - Lip curve [0.35x..0.90x] affects ONLY official lip indices [6, 12, 14, 17, 19, 20].
    - Official eye indices [11, 13, 15, 16, 18] are damped to [0.25x..0.40x] with zero synthetic blink pulses.
    - Non-lip expressions scale cleanly within [0.35x..0.70x].
    - Expression Z-depth deltas are damped to 0.20x across all keypoints to stop eyeball bulge.
    - Head pose & translation deltas scale gently by (head_sway / 100.0) and are Kalman-smoothed.
    """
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
    eye_gain = 0.25 + m_norm * 0.15       # 0.25x .. 0.40x
    expr_gain = 0.35 + m_norm * 0.35      # 0.35x .. 0.70x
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

        # Attenuate Z-depth expression deformation to eliminate forward eyeball/orbit bulge
        delta_i[:, 2] *= 0.20
        exp_deltas[i] = delta_i

        R_i = np.array(frame[r_key], dtype=np.float32).reshape(3, 3)
        R_rel = R_i @ R_0.T
        rvec, _ = cv2.Rodrigues(R_rel)
        rvecs[i] = (rvec.reshape(3) * sway_scale).astype(np.float32)

        t_i = np.array(frame["t"], dtype=np.float32).reshape(3)
        t_deltas[i] = ((t_i - t_0.reshape(3)) * sway_scale).astype(np.float32)

    # Temporal smoothing aligned with driving_smooth_observation_variance (scaled safely for keypoint deltas)
    obs_var_exp = max(1e-5, float(observation_variance) * 150.0)
    obs_var_pose = max(5e-5, float(observation_variance) * 350.0)
    exp_deltas_flat = _kalman_smooth_deltas(exp_deltas.reshape(n, -1), observation_variance=obs_var_exp)
    exp_deltas_smooth = exp_deltas_flat.reshape(n, n_kp, 3)
    rvecs_smooth = _kalman_smooth_deltas(rvecs, observation_variance=obs_var_pose)
    t_deltas_smooth = _kalman_smooth_deltas(t_deltas, observation_variance=obs_var_pose)

    # Reconstruct frame 1..N-1 in Float32 while keeping frame 0 untouched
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


def render_joyvasa_pipeline(payload: dict) -> Tuple[bytes, dict]:
    global LAST_ACTIVITY_TIME
    LAST_ACTIVITY_TIME = time.time()
    t0 = time.time()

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

    # 1. Decode & sanitize portrait
    portrait_bytes = base64.b64decode(avatar_b64.split(",")[-1])
    sanitize_portrait(portrait_bytes, source_img)

    # 2. Decode & sanitize driving audio
    audio_bytes = base64.b64decode(audio_b64.split(",")[-1])
    audio_dur = sanitize_audio(audio_bytes, raw_audio, clean_audio)

    # 3. Real Performance Rig Parameters
    crop_framing = payload.get("cropFraming", "standard")
    aspect_ratio = payload.get("aspectRatio", "16-9")
    micro_expression_scale = float(payload.get("microExpressionScale", 25))
    head_sway = float(payload.get("headSwayAmplitude", 15))
    lip_sync_tightness = float(payload.get("lipSyncTightness", 40))
    render_quality = payload.get("renderQuality", "standard")

    cfg_scale = compute_cfg_scale(micro_expression_scale)

    # Map crop framing directly to LivePortrait crop_cfg.scale
    if crop_framing == "wide":
        crop_scale = 2.65
    elif crop_framing == "close-up":
        crop_scale = 1.95
    else:  # standard
        crop_scale = 2.30

    # 4. Run pre-warmed JoyVASA + LivePortrait FP16 pipeline in GPU VRAM
    from src.config.argument_config import ArgumentConfig

    prev_cwd = os.getcwd()
    os.chdir("/opt/JoyVASA")
    infer_start = time.time()
    try:
        with PIPELINE_LOCK:
            pipeline = get_warm_pipeline()
            inf_cfg = pipeline.live_portrait_wrapper.inference_cfg
            crop_cfg = pipeline.cropper.crop_cfg

            # Lock global driving_multiplier to restrained 0.70 (decoupled from lipSyncTightness)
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
                set_render_stage("motion")
                dct = orig_gen_motion(a)
                if isinstance(dct, dict) and isinstance(dct.get("motion"), list):
                    dct["motion"] = modulate_motion_sequence(
                        dct["motion"],
                        head_sway=head_sway,
                        lip_sync_tightness=lip_sync_tightness,
                        micro_expression_scale=micro_expression_scale,
                        observation_variance=inf_cfg.driving_smooth_observation_variance,
                    )
                set_render_stage("rendering")
                return dct

            pipeline.live_portrait_wrapper.gen_motion_sequence = hooked_gen_motion
            try:
                set_render_stage("motion")
                raw_joyvasa_mp4 = pipeline.execute(args)
            except Exception as exc:
                set_render_stage("idle")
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

    print(f"[Vast Worker] Warm JoyVASA FP16 inference finished in {time.time() - infer_start:.2f}s (quality={render_quality})")
    set_render_stage("encoding")

    if not raw_joyvasa_mp4 or not os.path.exists(raw_joyvasa_mp4):
        candidates = [
            os.path.join(out_dir, f) for f in os.listdir(out_dir)
            if f.endswith(".mp4") and not f.endswith("_temp.mp4")
        ]
        if not candidates:
            raise FileNotFoundError(f"No generated MP4 animations found under {out_dir}")
        candidates.sort(key=lambda x: os.path.getmtime(x), reverse=True)
        raw_joyvasa_mp4 = candidates[0]

    # 5. Aspect-ratio frame & encode MP4 at native 25 FPS (NVENC with CPU x264 fallback)
    vf_filter, out_res = get_aspect_vf(aspect_ratio, render_quality)
    final_video_file = os.path.join(out_dir, "final_avatar.mp4")

    use_nvenc = has_nvenc()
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
    print(f"[Vast Worker] Render finished in {total_elapsed}s (mp4, {out_res})")

    with open(final_video_file, "rb") as f:
        video_bytes = f.read()

    gpu_info = get_gpu_info()
    meta = {
        "jobId": f"vast_avatar_{int(time.time())}",
        "durationSec": audio_dur,
        "elapsedSec": total_elapsed,
        "fps": 25,
        "resolution": out_res,
        "renderMode": f"Vast.ai JoyVASA + LivePortrait FP16 ({gpu_info['name']})",
    }
    return video_bytes, meta


@app.on_event("startup")
def warmup_pipeline():
    global _WARMUP_ERROR
    try:
        prev_cwd = os.getcwd()
        os.chdir("/opt/JoyVASA")
        try:
            get_warm_pipeline()
            _WARMUP_ERROR = None
            print("[Vast Worker] Warm JoyVASA + LivePortrait FP16 pipeline pre-loaded into GPU VRAM.")
        finally:
            os.chdir(prev_cwd)
    except Exception as exc:
        _WARMUP_ERROR = f"{exc}\n{traceback.format_exc()}"
        print(f"[Vast Worker] Startup warmup ERROR:\n{_WARMUP_ERROR}")


@app.get("/health")
def health():
    now = time.time()
    gpu_info = get_gpu_info()
    return {
        "ok": _WARM_PIPELINE is not None,
        "ready": _WARM_PIPELINE is not None,
        "warmupError": _WARMUP_ERROR,
        "renderStage": _RENDER_STAGE,
        "renderStageElapsedSec": round(now - _RENDER_STAGE_UPDATED_AT, 1),
        "gpu": gpu_info["name"],
        "vramGb": gpu_info["vramGb"],
        "fps": 25,
        "uptimeSec": round(now - START_TIME, 1),
        "idleSec": round(now - LAST_ACTIVITY_TIME, 1),
    }


@app.post("/render")
async def render_endpoint(request: Request):
    expected_key = os.environ.get("AVATAR_API_KEY")
    if expected_key:
        auth_header = request.headers.get("authorization", "")
        if not auth_header.startswith("Bearer ") or auth_header.split(" ", 1)[1] != expected_key:
            raise HTTPException(status_code=401, detail="Invalid avatar bearer credentials.")

    try:
        payload = await request.json()
        video_bytes, meta = await asyncio.to_thread(render_joyvasa_pipeline, payload)
    except HTTPException:
        raise
    except Exception as exc:
        tb = traceback.format_exc()
        print(f"[Vast Worker] /render FAILED: {exc}\n{tb}", flush=True)
        return JSONResponse(status_code=500, content={"error": str(exc), "trace": tb[-1500:]})
    finally:
        set_render_stage("idle")

    headers = {
        "X-Avatar-Job-Id": str(meta.get("jobId", "")),
        "X-Avatar-Duration": str(meta.get("durationSec", 0)),
        "X-Avatar-Fps": str(meta.get("fps", 25)),
        "X-Avatar-Resolution": str(meta.get("resolution", "1920x1080")),
        "X-Avatar-Render-Mode": str(meta.get("renderMode", "")),
        "X-Avatar-Elapsed": str(meta.get("elapsedSec", 0)),
        "X-Avatar-Format": "mp4",
    }
    return Response(content=video_bytes, media_type="video/mp4", headers=headers)


if __name__ == "__main__":
    port = int(os.environ.get("PORT", 8188))
    uvicorn.run(app, host="0.0.0.0", port=port)
