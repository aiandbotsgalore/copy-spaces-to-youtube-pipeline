"""
server/modal_voxcpm_service.py

Serverless OpenBMB VoxCPM-2 voice cloning & synthesis API hosted on Modal (L4 24GB GPU).
Scales to zero when idle and caches model weights on a persistent Modal Volume.

Deploy:
    modal deploy server/modal_voxcpm_service.py
"""

import os
import re
import time
import base64
import shutil
import tempfile
import subprocess
from pathlib import Path

import modal

app = modal.App("spacepipe-voxcpm")
vol = modal.Volume.from_name("voxcpm-models-cache", create_if_missing=True)

voxcpm_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "ffmpeg", "libsndfile1")
    .pip_install(
        "torch==2.5.1",
        "torchaudio==2.5.1",
        index_url="https://download.pytorch.org/whl/cu121",
    )
    .pip_install(
        "git+https://github.com/openbmb/VoxCPM.git",
        "soundfile>=0.12.1",
        "numpy>=1.24.0",
        "fastapi[standard]>=0.115.0",
        "huggingface_hub>=0.23.0",
    )
    .env({"HF_HOME": "/models/hf"})
)

MODEL_ID = "openbmb/VoxCPM2"


def _patch_torch_and_audio():
    import torch
    import torchaudio
    import soundfile as sf

    def dummy_compile(model, *args, **kwargs):
        return model

    torch.compile = dummy_compile
    try:
        import torch._dynamo
        torch._dynamo.config.disable = True
    except Exception:
        pass

    def safe_torchaudio_load(filepath, *args, **kwargs):
        try:
            data, sr = sf.read(filepath)
        except Exception:
            tmp_wav = str(filepath) + ".converted.wav"
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(filepath), "-ar", "48000", "-ac", "1", tmp_wav],
                check=True,
                capture_output=True,
            )
            data, sr = sf.read(tmp_wav)
            if os.path.exists(tmp_wav):
                os.remove(tmp_wav)
        if data.ndim > 1:
            data = data.mean(axis=1)
        return torch.from_numpy(data).float().unsqueeze(0), sr

    torchaudio.load = safe_torchaudio_load


def _probe_duration(filepath: str) -> float:
    try:
        out = subprocess.check_output(
            [
                "ffprobe",
                "-v",
                "error",
                "-show_entries",
                "format=duration",
                "-of",
                "default=noprint_wrappers=1:nokey=1",
                filepath,
            ],
            stderr=subprocess.STDOUT,
        ).decode().strip()
        return round(float(out), 2)
    except Exception:
        return 0.0


@app.cls(
    image=voxcpm_image,
    gpu="L4",
    volumes={"/models": vol},
    timeout=300,
    scaledown_window=120,
)
class VoxCPMService:
    @modal.enter()
    def initialize(self):
        os.makedirs("/models/hf", exist_ok=True)
        _patch_torch_and_audio()
        from voxcpm import VoxCPM

        marker = Path("/models/.voxcpm2_cached")
        first_load = not marker.exists()
        print(f"[*] Loading {MODEL_ID} on Modal L4 GPU (first_load={first_load})...")
        t0 = time.time()
        self.model = VoxCPM.from_pretrained(MODEL_ID, load_denoiser=False)
        self.sample_rate = getattr(getattr(self.model, "tts_model", None), "sample_rate", 48000)
        if first_load:
            marker.write_text("cached")
            vol.commit()
            print("[*] Committed VoxCPM2 weights to Modal Volume.")
        print(f"[*] VoxCPM2 ready in {time.time() - t0:.2f}s (sample_rate={self.sample_rate}).")

    def _synthesize_mp3(self, payload: dict) -> tuple[bytes, dict]:
        import torch
        import numpy as np
        import soundfile as sf

        t0 = time.time()
        raw_text = str(payload.get("text") or "").strip()
        clean_text = re.sub(r"\[[^\]]*\]", " ", raw_text)
        clean_text = re.sub(r"\s+", " ", clean_text).strip()
        if not clean_text:
            raise ValueError("Text is empty after cleaning.")

        timesteps = int(payload.get("timesteps") or 15)
        timesteps = max(5, min(50, timesteps))
        cfg_value = float(payload.get("cfg_value") if payload.get("cfg_value") is not None else 2.0)
        cfg_value = max(0.5, min(8.0, cfg_value))

        ref_b64 = payload.get("ref_audio_b64")
        ref_ext = str(payload.get("ref_audio_ext") or ".wav").lower()
        if not ref_ext.startswith("."):
            ref_ext = "." + ref_ext
        ref_text = str(payload.get("ref_text") or "").strip()

        work_dir = Path(tempfile.mkdtemp(prefix="modal_vox_"))
        try:
            gen_kwargs = {
                "cfg_value": cfg_value,
                "inference_timesteps": timesteps,
            }

            if ref_b64:
                raw_ref = work_dir / f"raw_ref{ref_ext}"
                norm_ref = work_dir / "norm_ref.wav"
                raw_ref.write_bytes(base64.b64decode(ref_b64))
                ff_cmd = ["ffmpeg", "-y", "-i", str(raw_ref)]
                if not ref_text:
                    ff_cmd.extend(["-t", "15"])
                ff_cmd.extend(["-ar", "48000", "-ac", "1", "-c:a", "pcm_s16le", str(norm_ref)])
                subprocess.run(ff_cmd, check=True, capture_output=True)

                gen_kwargs["reference_wav_path"] = str(norm_ref)
                if ref_text:
                    gen_kwargs["prompt_wav_path"] = str(norm_ref)
                    gen_kwargs["prompt_text"] = ref_text

            with torch.inference_mode():
                wav_chunk = self.model.generate(text=clean_text + " ", **gen_kwargs)
                if isinstance(wav_chunk, tuple):
                    wav_chunk = wav_chunk[0]
                if isinstance(wav_chunk, torch.Tensor):
                    wav_chunk = wav_chunk.detach().cpu().numpy()
                wav_chunk = wav_chunk.astype(np.float32).flatten()
                max_amp = float(np.max(np.abs(wav_chunk)))
                if max_amp > 0:
                    wav_chunk = (wav_chunk / max_amp) * 0.95

            out_wav = work_dir / "out.wav"
            out_mp3 = work_dir / "out.mp3"
            sf.write(str(out_wav), wav_chunk, self.sample_rate, subtype="PCM_24")
            subprocess.run(
                ["ffmpeg", "-y", "-i", str(out_wav), "-codec:a", "libmp3lame", "-b:a", "192k", str(out_mp3)],
                check=True,
                capture_output=True,
            )
            mp3_bytes = out_mp3.read_bytes()
            dur = _probe_duration(str(out_mp3)) or round(len(wav_chunk) / float(self.sample_rate), 2)
            elapsed = round(time.time() - t0, 2)
            return mp3_bytes, {
                "duration": dur,
                "elapsedSec": elapsed,
                "sampleRate": self.sample_rate,
                "timesteps": timesteps,
                "cfg": cfg_value,
            }
        finally:
            shutil.rmtree(work_dir, ignore_errors=True)

    @modal.asgi_app()
    def api(self):
        import asyncio
        from fastapi import FastAPI, Request, Response, HTTPException

        web_app = FastAPI(title="SpacePipe VoxCPM-2 Modal Service")

        @web_app.get("/health")
        async def health():
            return {"status": "running", "model": MODEL_ID, "gpu": "L4"}

        @web_app.post("/synthesize")
        async def synthesize(request: Request):
            try:
                payload = await request.json()
            except Exception:
                raise HTTPException(status_code=400, detail="Invalid JSON payload")
            try:
                mp3_bytes, meta = await asyncio.to_thread(self._synthesize_mp3, payload)
            except ValueError as ve:
                raise HTTPException(status_code=400, detail=str(ve))
            except Exception as e:
                raise HTTPException(status_code=500, detail=str(e))

            return Response(
                content=mp3_bytes,
                media_type="audio/mpeg",
                headers={
                    "X-Vox-Duration": str(meta["duration"]),
                    "X-Vox-Elapsed": str(meta["elapsedSec"]),
                    "X-Vox-Sample-Rate": str(meta["sampleRate"]),
                    "X-Vox-Model": MODEL_ID,
                },
            )

        return web_app
