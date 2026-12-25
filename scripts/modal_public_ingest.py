#!/usr/bin/env python3
"""
SpacePipe Public Cloud Ingest & Multi-GPU Transcription Worker (Modal)

Strictly isolated from any personal SpacePipe resources:
  - Uses ONLY dedicated public Modal secrets:
      PUBLIC_R2_ACCESS_KEY
      PUBLIC_R2_SECRET_KEY
      PUBLIC_R2_ENDPOINT
      PUBLIC_R2_BUCKET       (default: "spacepipe-public-spaces")
      INGEST_WORKER_SECRET   (HMAC shared with Cloudflare Pages)
  - Never touches personal X cookies, personal GitHub repos, or personal R2 buckets.

High-throughput architecture:
  1. Async FastAPI webhook verifies HMAC-SHA256 + ±5 min replay window and uses
     non-blocking `.spawn.aio(...)` to respond HTTP 202 in <250ms.
  2. `ingest_space` runs on 8 CPU cores / 8 GB RAM:
     - Single-pass `yt-dlp` with `--concurrent-fragments 64` + `--buffer-size 16M`
     - Lossless stream-copy fast-path when source AAC is already <= 72 kbps, or
       8-core parallel segment AAC transcoding + lossless faststart muxing
     - 16-thread parallel multipart S3/R2 uploads
  3. `transcribe_space` orchestrates parallel multi-GPU transcription:
     - Slices audio into 15-minute 16 kHz mono FLAC chunks in a single 8-core FFmpeg pass
     - Fans chunks out simultaneously across up to 32 NVIDIA A10G / L4 GPU containers
     - Each GPU runs TF32-accelerated PyAnnote 3.1 (batch=32) + `BatchedInferencePipeline`
       (`large-v3-turbo`, batch=24) + SpeechBrain ECAPA speaker centroid extraction
     - Reconciles speaker identities seamlessly across all chunks via cosine clustering
       and streams live progress callbacks back to Cloudflare D1.
"""

import concurrent.futures
import hashlib
import hmac
import json
import math
import os
import re
import shutil
import subprocess
import tempfile
import time
import urllib.parse
import urllib.request
from collections import Counter
from pathlib import Path
from typing import Any

import modal

APP_NAME = "spacepipe-public-ingest"
ALLOWED_HOST_SET = {
    "x.com",
    "www.x.com",
    "mobile.x.com",
    "twitter.com",
    "www.twitter.com",
    "mobile.twitter.com",
    "youtube.com",
    "www.youtube.com",
    "m.youtube.com",
    "youtu.be",
    "clubhouse.com",
    "www.clubhouse.com",
    "soundcloud.com",
    "www.soundcloud.com",
    "m.soundcloud.com",
    "linkedin.com",
    "www.linkedin.com",
}
ALLOWED_EXTRACTORS = [
    "twitter:spaces:idfix",
    "twitter:spaces",
    "youtube",
    "soundcloud",
    "clubhouse",
    "linkedin",
]
MAX_PART_DURATION_SEC = 36000       # 10 hours (YouTube 12h compliance)
MAX_CLOCK_SKEW_SEC = 300            # ±5 minute replay window
DEFAULT_BITRATE = "48k"
GPU_CHUNK_DURATION_SEC = 900        # 15-min slices fanned out across parallel GPUs
MAX_PARALLEL_GPU_CONTAINERS = 32    # Up to 32 concurrent A10G/L4 GPUs per job/pool

PLUGIN_DIR = Path(__file__).resolve().parent / "ytdlp_plugins"

image = (
    modal.Image.debian_slim(python_version="3.12")
    .apt_install("ffmpeg", "aria2")
    .pip_install("yt-dlp", "boto3", "fastapi[standard]", "numpy", "scikit-learn")
)
if PLUGIN_DIR.is_dir():
    image = image.add_local_dir(str(PLUGIN_DIR), remote_path="/app/ytdlp_plugins")

transcribe_gpu_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("ffmpeg", "libsndfile1")
    .pip_install("torch>=2.5.0", "torchaudio>=2.5.0")
    .pip_install(
        "nvidia-cublas-cu12",
        "nvidia-cudnn-cu12",
        "faster-whisper>=1.1.0",
        "ctranslate2>=4.5.0",
        "pyannote.audio>=3.3.0,<4.0.0",
        "speechbrain>=1.0.0",
        "scikit-learn>=1.3.0",
        "soundfile>=0.12.1",
        "boto3>=1.35.0",
        "huggingface_hub>=0.24.0,<1.0.0",
    )
    .run_commands(
        "python -c \"import pathlib, site; "
        "dirs = sorted(str(d) for sp in site.getsitepackages() for d in (pathlib.Path(sp)/'nvidia').glob('*/lib') if d.is_dir()); "
        "pathlib.Path('/etc/ld.so.conf.d/nvidia-cu12.conf').write_text('\\n'.join(dirs) + '\\n'); "
        "print('Registered NVIDIA lib dirs:', len(dirs))\"",
        "ldconfig",
        "python -c \"import ctypes, ctranslate2; ctypes.CDLL('libcublas.so.12'); ctypes.CDLL('libcublasLt.so.12'); print('cuBLAS 12 verified OK')\"",
        "python -c \"from faster_whisper.utils import download_model; from huggingface_hub import snapshot_download; "
        "download_model('large-v3-turbo', output_dir='/opt/baked_models/whisper-large-v3-turbo'); "
        "snapshot_download('speechbrain/spkrec-ecapa-voxceleb', local_dir='/opt/baked_models/spkrec-ecapa-voxceleb'); "
        "print('Baked Whisper large-v3-turbo + SpeechBrain ECAPA into local NVMe image layer')\"",
    )
)

_PUBLIC_GPU_MODELS: dict[str, Any] = {}

models_vol = modal.Volume.from_name("spacepipe-public-transcribe-models", create_if_missing=True)

app = modal.App(APP_NAME, image=image)
public_secret = modal.Secret.from_name("spacepipe-public-ingest-secrets")


def _verify_hmac(secret: str, timestamp_header: str, signature_header: str, raw_body: bytes) -> bool:
    if not secret or not timestamp_header or not signature_header:
        return False
    try:
        ts = int(timestamp_header.strip())
    except ValueError:
        return False
    if abs(int(time.time()) - ts) > MAX_CLOCK_SKEW_SEC:
        return False
    provided = signature_header.strip().lower().removeprefix("sha256=")
    payload = f"{ts}.".encode("utf-8") + raw_body
    expected = hmac.new(secret.encode("utf-8"), payload, hashlib.sha256).hexdigest()
    return hmac.compare_digest(provided, expected)


def _post_signed_callback(callback_url: str, secret: str, data: dict[str, Any]) -> None:
    parsed = urllib.parse.urlparse(callback_url)
    if parsed.scheme != "https" and parsed.hostname not in ("localhost", "127.0.0.1"):
        raise ValueError("Callback URL must use https://")
    body = json.dumps(data, separators=(",", ":")).encode("utf-8")
    ts = str(int(time.time()))
    sig = hmac.new(
        secret.encode("utf-8"),
        f"{ts}.".encode("utf-8") + body,
        hashlib.sha256,
    ).hexdigest()
    req = urllib.request.Request(
        callback_url,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-SpacePipe-Timestamp": ts,
            "X-SpacePipe-Signature": f"sha256={sig}",
            "User-Agent": "SpacePipe-Public-Ingest/2.0",
        },
    )
    with urllib.request.urlopen(req, timeout=30) as resp:
        resp.read()


def _validate_url(raw_url: str) -> str:
    trimmed = (raw_url or "").strip()
    parsed = urllib.parse.urlparse(trimmed)
    if parsed.scheme != "https":
        raise ValueError("Only https:// links are allowed.")
    if parsed.username or parsed.password:
        raise ValueError("URLs with credentials are not allowed.")
    host = (parsed.hostname or "").lower()
    if host not in ALLOWED_HOST_SET:
        raise ValueError(f"Unsupported host: {host}")
    if host.endswith("x.com") or host.endswith("twitter.com"):
        if not re.search(r"/i/spaces/[A-Za-z0-9]{12,18}(?:[/?#]|$)", parsed.path, re.IGNORECASE):
            raise ValueError("Link must be a direct X Space URL.")
    return trimmed


def _probe_media_info(media_path: Path) -> tuple[float, str, int]:
    """Returns (duration_sec, codec_name, bit_rate_bps)."""
    res = subprocess.run(
        [
            "ffprobe",
            "-v",
            "error",
            "-select_streams",
            "a:0",
            "-show_entries",
            "format=duration,bit_rate:stream=codec_name,bit_rate",
            "-of",
            "json",
            str(media_path),
        ],
        capture_output=True,
        text=True,
        timeout=60,
        check=True,
    )
    info = json.loads(res.stdout or "{}")
    fmt = info.get("format") or {}
    streams = info.get("streams") or [{}]
    st0 = streams[0] if streams else {}
    dur = max(0.0, float(fmt.get("duration") or 0.0))
    codec = str(st0.get("codec_name") or "").strip().lower()
    br_raw = st0.get("bit_rate") or fmt.get("bit_rate") or 0
    try:
        bitrate = int(br_raw)
    except (ValueError, TypeError):
        bitrate = 0
    return dur, codec, bitrate


def _probe_duration_sec(media_path: Path) -> float:
    dur, _, _ = _probe_media_info(media_path)
    return dur


def _transcode_to_faststart_m4a(src: Path, dest: Path, workers: int = 8) -> float:
    """
    Optimizes audio into fast-start .m4a across all 8 CPU cores:
      1. Fast-path (~1.5s): if source is already low-bitrate AAC (<= 72 kbps),
         remuxes losslessly with `-c:a copy -movflags +faststart`.
      2. Parallel multi-core path: for longer files (>= 10 min), pre-splits into
         stream-copied `.mka` slices, encodes all slices to 48k mono AAC across
         8 parallel FFmpeg workers, and concatenates losslessly with `+faststart`.
    Returns probed duration in seconds.
    """
    dur, codec, bitrate = _probe_media_info(src)

    if codec == "aac" and 0 < bitrate <= 72_000:
        copy_cmd = ["ffmpeg", "-y", "-threads", "0", "-i", str(src), "-vn", "-c:a", "copy"]
        if src.suffix.lower() in (".ts", ".aac"):
            copy_cmd.extend(["-bsf:a", "aac_adtstoasc"])
        copy_cmd.extend(["-movflags", "+faststart", str(dest)])
        res = subprocess.run(copy_cmd, capture_output=True, timeout=600)
        if res.returncode == 0 and dest.is_file() and dest.stat().st_size > 0:
            return _probe_duration_sec(dest)

    if workers > 1 and dur >= 600.0:
        num_slices = min(workers, max(2, int(dur // 300)))
        slice_sec = dur / num_slices
        seg_dir = dest.parent / "parallel_aac"
        seg_dir.mkdir(parents=True, exist_ok=True)
        try:
            split_res = subprocess.run(
                [
                    "ffmpeg",
                    "-y",
                    "-hide_banner",
                    "-loglevel",
                    "error",
                    "-i",
                    str(src),
                    "-vn",
                    "-map",
                    "0:a:0",
                    "-c",
                    "copy",
                    "-f",
                    "segment",
                    "-segment_time",
                    f"{slice_sec:.3f}",
                    "-reset_timestamps",
                    "1",
                    str(seg_dir / "seg_%03d.mka"),
                ],
                capture_output=True,
                timeout=600,
            )
            raw_segs = sorted(p for p in seg_dir.glob("seg_*.mka") if p.stat().st_size > 0)
            if split_res.returncode == 0 and len(raw_segs) >= 2:
                out_segs = [seg_dir / f"enc_{i:03d}.m4a" for i in range(len(raw_segs))]

                def _enc_one(idx: int) -> None:
                    subprocess.run(
                        [
                            "ffmpeg",
                            "-y",
                            "-hide_banner",
                            "-loglevel",
                            "error",
                            "-i",
                            str(raw_segs[idx]),
                            "-vn",
                            "-c:a",
                            "aac",
                            "-b:a",
                            DEFAULT_BITRATE,
                            "-ac",
                            "1",
                            "-ar",
                            "44100",
                            str(out_segs[idx]),
                        ],
                        check=True,
                        capture_output=True,
                        timeout=900,
                    )

                with concurrent.futures.ThreadPoolExecutor(max_workers=min(workers, len(raw_segs))) as pool:
                    for fut in [pool.submit(_enc_one, i) for i in range(len(raw_segs))]:
                        fut.result()

                concat_txt = seg_dir / "concat.txt"
                concat_txt.write_text(
                    "\n".join(f"file '{p.resolve().as_posix()}'" for p in out_segs if p.is_file()) + "\n",
                    encoding="utf-8",
                )
                subprocess.run(
                    [
                        "ffmpeg",
                        "-y",
                        "-hide_banner",
                        "-loglevel",
                        "error",
                        "-f",
                        "concat",
                        "-safe",
                        "0",
                        "-i",
                        str(concat_txt),
                        "-c",
                        "copy",
                        "-movflags",
                        "+faststart",
                        str(dest),
                    ],
                    check=True,
                    capture_output=True,
                    timeout=600,
                )
                if dest.is_file() and dest.stat().st_size > 0:
                    return _probe_duration_sec(dest)
        except Exception as par_err:
            print(f"[ingest_space] parallel AAC fallback to single-pass: {par_err}", flush=True)
        finally:
            shutil.rmtree(seg_dir, ignore_errors=True)

    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-threads",
            "0",
            "-i",
            str(src),
            "-vn",
            "-c:a",
            "aac",
            "-b:a",
            DEFAULT_BITRATE,
            "-ac",
            "1",
            "-ar",
            "44100",
            "-movflags",
            "+faststart",
            str(dest),
        ],
        check=True,
        capture_output=True,
        timeout=3000,
    )
    return _probe_duration_sec(dest)


def _split_m4a_if_needed(src_m4a: Path, duration_sec: float, out_dir: Path) -> list[dict[str, Any]]:
    if duration_sec <= MAX_PART_DURATION_SEC:
        return [
            {
                "part_number": 1,
                "label": "",
                "path": src_m4a,
                "duration_sec": int(round(duration_sec)),
                "start_sec": 0,
                "end_sec": int(round(duration_sec)),
            }
        ]

    part_count = math.ceil(duration_sec / MAX_PART_DURATION_SEC)
    parts: list[dict[str, Any]] = []
    for idx in range(part_count):
        part_num = idx + 1
        start_s = idx * MAX_PART_DURATION_SEC
        end_s = min(duration_sec, (idx + 1) * MAX_PART_DURATION_SEC)
        part_path = out_dir / f"part-{part_num}.m4a"
        subprocess.run(
            [
                "ffmpeg",
                "-y",
                "-ss",
                str(int(start_s)),
                "-t",
                str(int(math.ceil(end_s - start_s))),
                "-i",
                str(src_m4a),
                "-c",
                "copy",
                "-movflags",
                "+faststart",
                str(part_path),
            ],
            check=True,
            capture_output=True,
            timeout=900,
        )
        part_dur = _probe_duration_sec(part_path)
        parts.append(
            {
                "part_number": part_num,
                "label": f"(Part {part_num})",
                "path": part_path,
                "duration_sec": int(round(part_dur)),
                "start_sec": int(round(start_s)),
                "end_sec": int(round(end_s)),
            }
        )
    return parts


@app.function(timeout=5400, cpu=8.0, memory=8192, secrets=[public_secret])
def ingest_space(payload: dict[str, Any]) -> None:
    import boto3
    from boto3.s3.transfer import TransferConfig
    from botocore.config import Config

    secret = os.environ["INGEST_WORKER_SECRET"].strip()
    callback_url = str(payload["callback_url"])
    job_id = str(payload["job_id"])
    space_id = str(payload["space_id"])
    user_id = str(payload["user_id"])
    max_allowed_bytes = int(payload.get("max_allowed_bytes") or 0)
    completion_id = f"{job_id}:{int(time.time() * 1000)}"

    def send_progress(status: str, stage_label: str, progress_pct: int) -> None:
        try:
            _post_signed_callback(
                callback_url,
                secret,
                {
                    "job_id": job_id,
                    "space_id": space_id,
                    "user_id": user_id,
                    "status": status,
                    "stage_label": stage_label,
                    "progress_pct": progress_pct,
                },
            )
        except Exception:
            pass

    def send_failure(message: str) -> None:
        _post_signed_callback(
            callback_url,
            secret,
            {
                "job_id": job_id,
                "space_id": space_id,
                "user_id": user_id,
                "status": "failed",
                "completion_id": completion_id,
                "error_message": message[:300],
            },
        )

    tmpdir = Path(tempfile.mkdtemp(prefix="sp_pub_"))
    try:
        source_url = _validate_url(str(payload["source_url"]))
        send_progress("downloading", "Downloading audio at high speed (64 streams)…", 15)

        plugin_args = ["--plugin-dirs", "/app/ytdlp_plugins"] if Path("/app/ytdlp_plugins").is_dir() else []

        # Single-handshake high-concurrency download with live streamed progress callbacks
        cmd = [
            "yt-dlp",
            "--no-playlist",
            "--newline",
            "--match-filter",
            "!is_live & live_status!=is_live",
            "--concurrent-fragments",
            "64",
            "--buffer-size",
            "16M",
            "--retries",
            "5",
            "--fragment-retries",
            "8",
            "--write-info-json",
            "--ies",
            ",".join(ALLOWED_EXTRACTORS),
            "-f",
            "bestaudio/best",
            "-o",
            str(tmpdir / "raw.%(ext)s"),
            *plugin_args,
            source_url,
        ]

        pct_re = re.compile(r"\[download\]\s+(\d+(?:\.\d+)?)%")
        out_tail: list[str] = []
        last_dl_cb = time.monotonic()
        last_dl_pct = 15
        dl_deadline = time.monotonic() + 4200.0
        dl_returncode = 1

        proc = subprocess.Popen(
            cmd,
            stdout=subprocess.PIPE,
            stderr=subprocess.STDOUT,
            text=True,
            bufsize=1,
        )
        try:
            assert proc.stdout is not None
            for line in proc.stdout:
                if time.monotonic() > dl_deadline:
                    proc.kill()
                    send_failure(
                        "Download timed out after 70 minutes — if this Space is still live on X, wait until it finishes and submit the link again."
                    )
                    return
                stripped = line.strip()
                if stripped:
                    m = pct_re.search(stripped)
                    if m:
                        raw_pct = min(100.0, max(0.0, float(m.group(1))))
                        mapped_pct = min(58, max(last_dl_pct, 15 + int(raw_pct * 0.43)))
                        now_m = time.monotonic()
                        if mapped_pct > last_dl_pct and (now_m - last_dl_cb >= 2.5 or raw_pct >= 99.5):
                            last_dl_pct = mapped_pct
                            last_dl_cb = now_m
                            send_progress(
                                "downloading",
                                f"Downloading Space audio ({int(round(raw_pct))}%)…",
                                mapped_pct,
                            )
                    else:
                        out_tail.append(stripped)
                        if len(out_tail) > 80:
                            out_tail.pop(0)
            dl_returncode = proc.wait(timeout=30)
        except subprocess.TimeoutExpired:
            proc.kill()
            send_failure(
                "Download timed out after 70 minutes — if this Space is still live on X, wait until it finishes and submit the link again."
            )
            return

        combined_out = "\n".join(out_tail)
        if "does not pass filter" in combined_out.lower() and "is_live" in combined_out.lower():
            send_failure(
                "This Space is still live on X. Wait until it ends and paste the link again (or add a Public X List in Auto-Watchers)."
            )
            return

        if dl_returncode != 0:
            print(f"[modal_public_ingest] yt-dlp failed rc={dl_returncode}: {combined_out[:600]}", flush=True)
            err_text = combined_out.lower()
            if "replay is disabled" in err_text or "no longer available" in err_text:
                send_failure("This Space replay is disabled or no longer available on X.")
            elif "not found" in err_text:
                send_failure("Space not found. Double-check the link and try again.")
            else:
                send_failure("Could not download audio from this link. Try uploading an .mp3 or .m4a file instead.")
            return

        info_files = list(tmpdir.glob("raw*.info.json"))
        meta: dict[str, Any] = {}
        if info_files:
            try:
                meta = json.loads(info_files[0].read_text(encoding="utf-8"))
            except Exception:
                meta = {}

        if meta.get("is_live") is True or str(meta.get("live_status") or "").lower() == "is_live":
            send_failure(
                "This Space is still live on X. Wait until it ends and paste the link again (or add a Public X List in Auto-Watchers)."
            )
            return

        media_candidates = [
            p
            for p in tmpdir.iterdir()
            if p.is_file()
            and not p.name.endswith((".json", ".part", ".ytdl", ".jpg", ".png", ".webp"))
        ]
        if not media_candidates:
            send_failure("Download finished but no audio file was found.")
            return
        raw_path = max(media_candidates, key=lambda p: p.stat().st_size)

        send_progress("splitting", "Optimizing audio across 8 CPU cores…", 60)
        normalized_m4a = tmpdir / "normalized.m4a"
        total_duration = _transcode_to_faststart_m4a(raw_path, normalized_m4a, workers=8)
        raw_path.unlink(missing_ok=True)
        parts = _split_m4a_if_needed(normalized_m4a, total_duration, tmpdir)

        total_bytes = sum(p["path"].stat().st_size for p in parts)
        if max_allowed_bytes > 0 and total_bytes > max_allowed_bytes:
            send_failure("Storage quota exceeded for this download.")
            return

        r2_endpoint = os.environ["PUBLIC_R2_ENDPOINT"].strip()
        r2_bucket = os.environ.get("PUBLIC_R2_BUCKET", "spacepipe-public-spaces").strip()
        s3 = boto3.client(
            "s3",
            endpoint_url=r2_endpoint,
            aws_access_key_id=os.environ["PUBLIC_R2_ACCESS_KEY"].strip(),
            aws_secret_access_key=os.environ["PUBLIC_R2_SECRET_KEY"].strip(),
            region_name="auto",
            config=Config(signature_version="s3v4", max_pool_connections=32),
        )
        transfer_cfg = TransferConfig(
            multipart_threshold=8 * 1024 * 1024,
            multipart_chunksize=8 * 1024 * 1024,
            max_concurrency=16,
            use_threads=True,
        )

        send_progress("splitting", "Uploading to cloud archive (16 parallel streams)…", 85)

        def _upload_part(p: dict[str, Any]) -> dict[str, Any]:
            r2_key = f"u/{user_id}/spaces/{space_id}/part-{p['part_number']}.m4a"
            part_size = p["path"].stat().st_size
            s3.upload_file(
                str(p["path"]),
                r2_bucket,
                r2_key,
                ExtraArgs={
                    "ContentType": "audio/mp4",
                    "CacheControl": "public, max-age=31536000, immutable",
                },
                Config=transfer_cfg,
            )
            head = s3.head_object(Bucket=r2_bucket, Key=r2_key)
            return {
                "part_number": p["part_number"],
                "label": p["label"],
                "r2_key": r2_key,
                "mime_type": "audio/mp4",
                "size_bytes": part_size,
                "etag": str(head.get("ETag", "")).strip('"'),
                "duration_sec": p["duration_sec"],
                "start_sec": p["start_sec"],
                "end_sec": p["end_sec"],
            }

        with concurrent.futures.ThreadPoolExecutor(max_workers=min(4, max(1, len(parts)))) as up_pool:
            uploaded_parts = list(up_pool.map(_upload_part, parts))
        uploaded_parts.sort(key=lambda item: int(item["part_number"]))

        title = str(meta.get("title") or meta.get("fulltitle") or "Untitled Space").strip()[:160]
        host_handle = str(meta.get("uploader_id") or "").lstrip("@").strip()[:60]
        upload_date = str(meta.get("upload_date") or "").strip()
        recorded_at = None
        if re.fullmatch(r"\d{8}", upload_date):
            recorded_at = f"{upload_date[:4]}-{upload_date[4:6]}-{upload_date[6:8]}T12:00:00.000Z"
        elif meta.get("timestamp"):
            try:
                recorded_at = time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime(float(meta["timestamp"])))
            except Exception:
                recorded_at = None

        _post_signed_callback(
            callback_url,
            secret,
            {
                "job_id": job_id,
                "space_id": space_id,
                "user_id": user_id,
                "status": "ready",
                "completion_id": completion_id,
                "title": title,
                "host_handle": host_handle,
                "description": str(meta.get("description") or "").strip()[:1000],
                "recorded_at": recorded_at,
                "duration_sec": int(round(total_duration)),
                "total_bytes": total_bytes,
                "parts": uploaded_parts,
            },
        )
    except Exception as exc:
        try:
            send_failure(f"Download failed unexpectedly: {exc}")
        except Exception:
            pass
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def _assign_speaker_for_span(
    start: float,
    end: float,
    diar_turns: list[tuple[float, float, str]],
    speaker_map: dict[str, str],
) -> str:
    if not diar_turns:
        return "Speaker 1"
    overlaps: dict[str, float] = {}
    mid = (start + end) * 0.5
    nearest_spk: str | None = None
    nearest_dist = float("inf")

    for ds, de, raw_spk in diar_turns:
        ov = max(0.0, min(end, de) - max(start, ds))
        if ov > 0:
            overlaps[raw_spk] = overlaps.get(raw_spk, 0.0) + ov
        dist = 0.0 if ds <= mid <= de else min(abs(mid - ds), abs(mid - de))
        if dist < nearest_dist:
            nearest_dist = dist
            nearest_spk = raw_spk

    chosen = max(overlaps.items(), key=lambda kv: kv[1])[0] if overlaps else (nearest_spk or "SPEAKER_00")
    if chosen not in speaker_map:
        speaker_map[chosen] = f"Speaker {len(speaker_map) + 1}"
    return speaker_map[chosen]


def _split_words_by_speaker(
    words_out: list[dict[str, Any]],
    fallback_speaker: str,
    offset: float,
    s_local: float,
    e_local: float,
    fallback_text: str,
) -> list[dict[str, Any]]:
    if not words_out:
        return [
            {
                "start": round(offset + s_local, 2),
                "end": round(offset + e_local, 2),
                "speaker": fallback_speaker,
                "text": fallback_text,
                "words": [],
            }
        ]

    n = len(words_out)
    if n >= 3:
        for i in range(1, n - 1):
            prev_s = words_out[i - 1]["speaker"]
            next_s = words_out[i + 1]["speaker"]
            if prev_s == next_s and words_out[i]["speaker"] != prev_s:
                words_out[i]["speaker"] = prev_s

    groups: list[list[dict[str, Any]]] = []
    for w in words_out:
        if groups and groups[-1][0]["speaker"] == w["speaker"]:
            groups[-1].append(w)
        else:
            groups.append([w])

    if len(groups) > 1:
        merged: list[list[dict[str, Any]]] = []
        for g in groups:
            g_dur = max(0.0, float(g[-1]["end"]) - float(g[0]["start"]))
            if len(g) == 1 and g_dur < 0.35 and merged:
                g[0]["speaker"] = merged[-1][0]["speaker"]
                merged[-1].append(g[0])
            else:
                merged.append(g)
        groups = merged

    out: list[dict[str, Any]] = []
    for g in groups:
        txt = " ".join(w["word"] for w in g).strip()
        if not txt:
            continue
        out.append(
            {
                "start": g[0]["start"],
                "end": g[-1]["end"],
                "speaker": g[0]["speaker"],
                "text": txt,
                "words": g,
            }
        )
    return out


def _extract_speaker_centroids_ecapa(
    wav_np: Any,
    sr: int,
    segments: list[dict[str, Any]],
    offset: float,
    encoder: Any,
) -> dict[str, list[float]]:
    """
    Computes L2-normalized SpeechBrain ECAPA speaker centroids (batched on GPU)
    for every speaker present in a chunk so parallel GPU chunks can unify speakers.
    """
    import numpy as np
    import torch

    if encoder is None or not segments:
        return {}

    by_spk: dict[str, list[Any]] = {}
    total_samples = len(wav_np)
    for seg in segments:
        spk = str(seg.get("speaker") or "Speaker 1")
        s_local = max(0.0, float(seg["start"]) - offset)
        e_local = max(s_local, float(seg["end"]) - offset)
        dur = e_local - s_local
        if dur < 1.2:
            continue
        if len(by_spk.get(spk, [])) >= 12:
            continue
        if dur > 10.0:
            mid = 0.5 * (s_local + e_local)
            s_local = max(0.0, mid - 5.0)
            e_local = mid + 5.0
        i0 = int(round(s_local * sr))
        i1 = min(total_samples, int(round(e_local * sr)))
        if i1 - i0 < int(1.0 * sr):
            continue
        clip = wav_np[i0:i1]
        peak = float(np.max(np.abs(clip)))
        if peak > 1e-6:
            clip = (clip / peak).astype(np.float32)
        by_spk.setdefault(spk, []).append(clip)

    centroids: dict[str, list[float]] = {}
    for spk, clips in by_spk.items():
        if not clips:
            continue
        clips.sort(key=len)
        max_len = max(len(c) for c in clips)
        batch_t = torch.zeros((len(clips), max_len), dtype=torch.float32, device="cuda")
        lens_t = torch.zeros((len(clips),), dtype=torch.float32, device="cuda")
        for i, c in enumerate(clips):
            batch_t[i, : len(c)] = torch.from_numpy(np.ascontiguousarray(c, dtype=np.float32))
            lens_t[i] = float(len(c)) / float(max_len)
        with torch.inference_mode():
            embs = encoder.encode_batch(batch_t, lens_t).reshape(len(clips), -1).detach().cpu().numpy()
        valid = []
        for e in embs:
            n = float(np.linalg.norm(e))
            if n > 1e-6 and np.isfinite(e).all():
                valid.append(e / n)
        if valid:
            mean_v = np.mean(valid, axis=0)
            mean_n = float(np.linalg.norm(mean_v))
            if mean_n > 1e-6:
                centroids[spk] = (mean_v / mean_n).astype(np.float32).tolist()
    return centroids


def _diarize_segments_ecapa_batched(
    wav_np: Any,
    sr: int,
    part_segments: list[dict[str, Any]],
    offset: float,
    encoder: Any,
) -> tuple[bool, dict[str, list[float]]]:
    """
    Batched GPU SpeechBrain ECAPA-TDNN diarizer (zero HF token needed),
    returning (did_diarize, speaker_centroids).
    """
    import numpy as np
    import torch
    from sklearn.cluster import AgglomerativeClustering

    if encoder is None or len(part_segments) < 2:
        return False, {}

    items: list[tuple[int, Any]] = []
    total_samples = len(wav_np)

    for idx, seg in enumerate(part_segments):
        s_local = max(0.0, float(seg["start"]) - offset)
        e_local = max(s_local, float(seg["end"]) - offset)
        if e_local - s_local < 0.45:
            continue
        if e_local - s_local > 10.0:
            mid = 0.5 * (s_local + e_local)
            s_local = max(0.0, mid - 5.0)
            e_local = mid + 5.0
        i0 = int(round(s_local * sr))
        i1 = min(total_samples, int(round(e_local * sr)))
        if i1 - i0 < int(0.4 * sr):
            continue
        clip = wav_np[i0:i1]
        peak = float(np.max(np.abs(clip)))
        if peak > 1e-6:
            clip = (clip / peak).astype(np.float32)
        items.append((idx, clip))

    if len(items) < 2:
        return False, {}

    items.sort(key=lambda pair: len(pair[1]))
    vec_by_idx: dict[int, Any] = {}
    batch_size = 64
    with torch.inference_mode():
        for b0 in range(0, len(items), batch_size):
            batch = items[b0 : b0 + batch_size]
            max_len = max(len(c) for _, c in batch)
            bt = torch.zeros((len(batch), max_len), dtype=torch.float32, device="cuda")
            lt = torch.zeros((len(batch),), dtype=torch.float32, device="cuda")
            for i, (_, c) in enumerate(batch):
                bt[i, : len(c)] = torch.from_numpy(np.ascontiguousarray(c, dtype=np.float32))
                lt[i] = float(len(c)) / float(max_len)
            embs = encoder.encode_batch(bt, lt).reshape(len(batch), -1).detach().cpu().numpy()
            for (seg_idx, _), emb in zip(batch, embs):
                norm = float(np.linalg.norm(emb))
                if norm > 1e-6 and np.isfinite(emb).all():
                    vec_by_idx[seg_idx] = (emb / norm).astype(np.float32)

    valid_indices = sorted(vec_by_idx.keys())
    if len(valid_indices) < 2:
        return False, {}

    mat = np.vstack([vec_by_idx[i] for i in valid_indices])
    clustering = AgglomerativeClustering(
        n_clusters=None,
        metric="cosine",
        linkage="average",
        distance_threshold=0.68,
    )
    raw_labels = list(clustering.fit_predict(mat))

    label_counts = Counter(raw_labels)
    major_labels = [lbl for lbl, cnt in label_counts.items() if cnt >= 3]
    if major_labels and len(major_labels) < len(label_counts):
        centroids_map = {}
        for lbl in major_labels:
            idxs = [i for i, l in enumerate(raw_labels) if l == lbl]
            c = mat[idxs].mean(axis=0)
            cn = float(np.linalg.norm(c))
            if cn > 1e-6:
                centroids_map[lbl] = c / cn
        for i, lbl in enumerate(raw_labels):
            if lbl not in centroids_map and centroids_map:
                best_lbl, best_sim = max(
                    ((ml, float(np.dot(mat[i], cv))) for ml, cv in centroids_map.items()),
                    key=lambda kv: kv[1],
                )
                if best_sim >= 0.25:
                    raw_labels[i] = best_lbl

    speaker_map: dict[str, str] = {}
    idx_to_speaker: dict[int, str] = {}
    spk_vecs: dict[str, list[Any]] = {}
    for pos, (seg_i, cluster_id) in enumerate(zip(valid_indices, raw_labels)):
        raw_key = f"ECAPA_{int(cluster_id)}"
        if raw_key not in speaker_map:
            speaker_map[raw_key] = f"Speaker {len(speaker_map) + 1}"
        spk_name = speaker_map[raw_key]
        idx_to_speaker[seg_i] = spk_name
        spk_vecs.setdefault(spk_name, []).append(mat[pos])

    last_spk = next(iter(idx_to_speaker.values()), "Speaker 1")
    for seg_i, seg in enumerate(part_segments):
        spk = idx_to_speaker.get(seg_i, last_spk)
        last_spk = spk
        seg["speaker"] = spk
        for w in seg.get("words") or []:
            w["speaker"] = spk

    out_centroids: dict[str, list[float]] = {}
    for spk_name, vecs in spk_vecs.items():
        mv = np.mean(vecs, axis=0)
        mn = float(np.linalg.norm(mv))
        if mn > 1e-6:
            out_centroids[spk_name] = (mv / mn).astype(np.float32).tolist()
    return True, out_centroids


@app.function(
    image=transcribe_gpu_image,
    gpu=["L4", "A10G"],
    cpu=4.0,
    memory=16384,
    timeout=3600,
    scaledown_window=25,
    max_containers=MAX_PARALLEL_GPU_CONTAINERS,
    volumes={"/models": models_vol},
    secrets=[public_secret],
)
def transcribe_chunk_gpu(
    chunk_index: int,
    flac_bytes: bytes,
    offset_sec: float,
    chunk_dur_sec: float,
) -> dict[str, Any]:
    """
    Runs TF32-accelerated PyAnnote 3.1 + Batched faster-whisper large-v3-turbo +
    SpeechBrain ECAPA speaker centroid extraction on a single 15-min FLAC slice.
    Prioritizes NVIDIA L4 Ada Lovelace Tensor Core GPUs (27% lower cost/sec, instant
    A10G overflow), loads baked weights from local NVMe, caches models in GPU VRAM,
    and overlaps PyAnnote + CTranslate2 Whisper execution concurrently.
    """
    os.environ["HF_HOME"] = "/models/hf"
    os.environ["TORCH_HOME"] = "/models/torch"
    os.environ["TORCH_FORCE_NO_WEIGHTS_ONLY_LOAD"] = "1"
    os.makedirs("/models/hf", exist_ok=True)
    os.makedirs("/models/torch", exist_ok=True)
    os.makedirs("/models/speechbrain", exist_ok=True)

    import numpy as np
    import soundfile as sf
    import torch
    import torchaudio
    from faster_whisper import BatchedInferencePipeline, WhisperModel

    # Enable NVIDIA TensorFloat-32 Tensor Cores on L4 / A10G GPUs (~2.5x faster matmuls)
    torch.backends.cuda.matmul.allow_tf32 = True
    torch.backends.cudnn.allow_tf32 = True

    if not hasattr(torchaudio, "list_audio_backends"):
        torchaudio.list_audio_backends = lambda: ["soundfile"]  # type: ignore[attr-defined]
    if not hasattr(torchaudio, "AudioMetaData"):
        class _AudioMetaData:  # type: ignore[no-redef]
            pass
        torchaudio.AudioMetaData = _AudioMetaData  # type: ignore[attr-defined]
    if not hasattr(torchaudio, "set_audio_backend"):
        torchaudio.set_audio_backend = lambda *a, **kw: None  # type: ignore[attr-defined]

    tmpdir = Path(tempfile.mkdtemp(prefix=f"sp_chk_{chunk_index}_"))
    try:
        flac_path = tmpdir / "slice.flac"
        flac_path.write_bytes(flac_bytes)
        wav_np, wav_sr = sf.read(str(flac_path), dtype="float32")
        if getattr(wav_np, "ndim", 1) > 1:
            wav_np = wav_np.mean(axis=1).astype(np.float32)
        wav_np = np.ascontiguousarray(wav_np, dtype=np.float32)

        whisper_model = _PUBLIC_GPU_MODELS.get("whisper_model")
        if whisper_model is None:
            baked_whisper = "/opt/baked_models/whisper-large-v3-turbo"
            model_ref = baked_whisper if Path(baked_whisper).is_dir() else "large-v3-turbo"
            try:
                whisper_model = WhisperModel(
                    model_ref,
                    device="cuda",
                    compute_type="int8_float16",
                    download_root="/models/whisper",
                )
            except Exception:
                whisper_model = WhisperModel(
                    model_ref,
                    device="cuda",
                    compute_type="float16",
                    download_root="/models/whisper",
                )
            _PUBLIC_GPU_MODELS["whisper_model"] = whisper_model

        batched = _PUBLIC_GPU_MODELS.get("batched")
        if batched is None:
            batched = BatchedInferencePipeline(model=whisper_model)
            _PUBLIC_GPU_MODELS["batched"] = batched

        hf_token = os.environ.get("HF_TOKEN", "").strip()
        diar_pipeline = _PUBLIC_GPU_MODELS.get("diar_pipeline")
        if diar_pipeline is None and hf_token and not _PUBLIC_GPU_MODELS.get("diar_failed"):
            try:
                from pyannote.audio import Pipeline

                try:
                    diar_pipeline = Pipeline.from_pretrained(
                        "pyannote/speaker-diarization-3.1",
                        token=hf_token,
                    )
                except TypeError:
                    diar_pipeline = Pipeline.from_pretrained(
                        "pyannote/speaker-diarization-3.1",
                        use_auth_token=hf_token,
                    )
                if diar_pipeline is not None:
                    diar_pipeline.to(torch.device("cuda"))
                    for attr in ("segmentation_batch_size", "embedding_batch_size"):
                        try:
                            setattr(diar_pipeline, attr, 32)
                        except Exception:
                            pass
                    _PUBLIC_GPU_MODELS["diar_pipeline"] = diar_pipeline
            except Exception as diar_err:
                print(f"[chunk {chunk_index}] pyannote load skipped: {diar_err}", flush=True)
                _PUBLIC_GPU_MODELS["diar_failed"] = True
                diar_pipeline = None

        diar_engine = "pyannote-3.1" if diar_pipeline is not None else "none"

        ecapa_encoder = _PUBLIC_GPU_MODELS.get("ecapa_encoder")
        if ecapa_encoder is None and not _PUBLIC_GPU_MODELS.get("ecapa_failed"):
            try:
                from speechbrain.inference.speaker import EncoderClassifier

                baked_sb = "/opt/baked_models/spkrec-ecapa-voxceleb"
                sb_source = baked_sb if Path(baked_sb).is_dir() else "speechbrain/spkrec-ecapa-voxceleb"
                sb_save = baked_sb if Path(baked_sb).is_dir() else "/models/speechbrain/spkrec-ecapa-voxceleb"
                ecapa_encoder = EncoderClassifier.from_hparams(
                    source=sb_source,
                    savedir=sb_save,
                    run_opts={"device": "cuda"},
                )
                _PUBLIC_GPU_MODELS["ecapa_encoder"] = ecapa_encoder
            except Exception as sb_err:
                print(f"[chunk {chunk_index}] SpeechBrain ECAPA load skipped: {sb_err}", flush=True)
                _PUBLIC_GPU_MODELS["ecapa_failed"] = True
                ecapa_encoder = None

        vad_params = {"max_speech_duration_s": 12, "min_silence_duration_ms": 350, "speech_pad_ms": 200}

        def _run_pyannote() -> list[tuple[float, float, str]]:
            turns_local: list[tuple[float, float, str]] = []
            if diar_pipeline is None:
                return turns_local
            try:
                waveform = torch.from_numpy(wav_np).unsqueeze(0)
                diarization = diar_pipeline({"waveform": waveform, "sample_rate": int(wav_sr)})
                for turn, _, spk in diarization.itertracks(yield_label=True):
                    turns_local.append((float(turn.start), float(turn.end), str(spk)))
            except Exception as dr_err:
                print(f"[chunk {chunk_index}] pyannote run failed: {dr_err}", flush=True)
            return turns_local

        def _run_whisper() -> tuple[list[Any], Any]:
            for bs in (24, 16, 8):
                try:
                    seg_iter, inf = batched.transcribe(
                        wav_np,
                        batch_size=bs,
                        beam_size=1,
                        vad_filter=True,
                        vad_parameters=vad_params,
                        word_timestamps=True,
                    )
                    return list(seg_iter), inf
                except RuntimeError as oom_err:
                    if "out of memory" in str(oom_err).lower() or "cuda" in str(oom_err).lower():
                        torch.cuda.empty_cache()
                        continue
                    raise
            seg_iter, inf = whisper_model.transcribe(
                wav_np,
                beam_size=2,
                vad_filter=True,
                vad_parameters=vad_params,
                word_timestamps=True,
            )
            return list(seg_iter), inf

        # Run PyAnnote neural diarization and CTranslate2 batched Whisper concurrently on the 24 GB GPU
        with concurrent.futures.ThreadPoolExecutor(max_workers=2) as gpu_pool:
            fut_diar = gpu_pool.submit(_run_pyannote)
            fut_whisp = gpu_pool.submit(_run_whisper)
            diar_turns = fut_diar.result()
            raw_segs, info = fut_whisp.result()

        detected_lang = str(getattr(info, "language", None) or "en")
        speaker_map: dict[str, str] = {}
        chunk_segments: list[dict[str, Any]] = []

        for seg in raw_segs:
            text = (seg.text or "").strip()
            if not text:
                continue
            s_local = float(seg.start or 0.0)
            e_local = float(seg.end or s_local)
            speaker = _assign_speaker_for_span(s_local, e_local, diar_turns, speaker_map)
            words_out: list[dict[str, Any]] = []
            for w in getattr(seg, "words", None) or []:
                wt = (getattr(w, "word", "") or "").strip()
                if not wt:
                    continue
                ws = float(getattr(w, "start", s_local) or s_local)
                we = float(getattr(w, "end", ws) or ws)
                w_spk = _assign_speaker_for_span(ws, we, diar_turns, speaker_map) if diar_turns else speaker
                words_out.append(
                    {
                        "word": wt,
                        "start": round(offset_sec + ws, 2),
                        "end": round(offset_sec + we, 2),
                        "confidence": round(float(getattr(w, "probability", 0.95) or 0.95), 3),
                        "speaker": w_spk,
                    }
                )
            if diar_turns and words_out:
                chunk_segments.extend(
                    _split_words_by_speaker(words_out, speaker, offset_sec, s_local, e_local, text)
                )
            else:
                chunk_segments.append(
                    {
                        "start": round(offset_sec + s_local, 2),
                        "end": round(offset_sec + e_local, 2),
                        "speaker": speaker,
                        "text": text,
                        "words": words_out,
                    }
                )

        centroids: dict[str, list[float]] = {}
        if diar_turns:
            centroids = _extract_speaker_centroids_ecapa(wav_np, int(wav_sr), chunk_segments, offset_sec, ecapa_encoder)
        elif len(chunk_segments) >= 2 and ecapa_encoder is not None:
            did_ecapa, centroids = _diarize_segments_ecapa_batched(
                wav_np, int(wav_sr), chunk_segments, offset_sec, ecapa_encoder
            )
            if did_ecapa:
                diar_engine = "speechbrain-ecapa"

        if not Path("/models/.weights_committed_v2").exists():
            try:
                Path("/models/.weights_committed_v2").write_text("ok", encoding="utf-8")
                models_vol.commit()
            except Exception:
                pass

        actual_dur = len(wav_np) / float(wav_sr) if wav_sr else chunk_dur_sec
        return {
            "chunk_index": chunk_index,
            "duration_sec": actual_dur,
            "language": detected_lang,
            "diar_engine": diar_engine,
            "segments": chunk_segments,
            "centroids": centroids,
        }
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


def _unify_speakers_across_chunks(chunk_results: list[dict[str, Any]]) -> list[dict[str, Any]]:
    """
    Unifies local speaker labels (`C0::Speaker 1`, `C1::Speaker 2`, ...) across
    parallel GPU chunks using cosine-distance AgglomerativeClustering on their
    L2-normalized ECAPA centroids, then numbers speakers contiguously 1..N.
    """
    import numpy as np
    from sklearn.cluster import AgglomerativeClustering

    if len(chunk_results) == 1:
        segs = list(chunk_results[0].get("segments") or [])
    else:
        keys: list[str] = []
        vecs: list[Any] = []
        for c_res in chunk_results:
            c_idx = int(c_res["chunk_index"])
            for local_spk, vec in (c_res.get("centroids") or {}).items():
                arr = np.asarray(vec, dtype=np.float32)
                norm = float(np.linalg.norm(arr))
                if norm > 1e-6:
                    keys.append(f"C{c_idx}::{local_spk}")
                    vecs.append(arr / norm)

        global_map: dict[str, str] = {}
        if len(vecs) >= 2:
            mat = np.vstack(vecs)
            labels = AgglomerativeClustering(
                n_clusters=None,
                metric="cosine",
                linkage="average",
                distance_threshold=0.44,
            ).fit_predict(mat)
            for k, lbl in zip(keys, labels):
                global_map[k] = f"GLOBAL_{int(lbl)}"
        elif len(vecs) == 1:
            global_map[keys[0]] = "GLOBAL_0"

        segs = []
        for c_res in chunk_results:
            c_idx = int(c_res["chunk_index"])
            for seg in c_res.get("segments") or []:
                s_copy = dict(seg)
                raw_local = str(s_copy.get("speaker") or "Speaker 1")
                ck = f"C{c_idx}::{raw_local}"
                s_copy["speaker"] = global_map.get(ck, ck)
                if s_copy.get("words"):
                    new_words = []
                    for w in s_copy["words"]:
                        wc = dict(w)
                        w_local = str(wc.get("speaker") or raw_local)
                        w_ck = f"C{c_idx}::{w_local}"
                        wc["speaker"] = global_map.get(w_ck, s_copy["speaker"])
                        new_words.append(wc)
                    s_copy["words"] = new_words
                segs.append(s_copy)

    contiguous: dict[str, str] = {}
    for seg in segs:
        orig = str(seg.get("speaker") or "Speaker 1")
        if orig not in contiguous:
            contiguous[orig] = f"Speaker {len(contiguous) + 1}"
        clean = contiguous[orig]
        seg["speaker"] = clean
        seg["raw_speaker"] = clean
        for w in seg.get("words") or []:
            wo = str(w.get("speaker") or orig)
            if wo not in contiguous:
                contiguous[wo] = f"Speaker {len(contiguous) + 1}"
            w["speaker"] = contiguous[wo]
    return segs


def _slice_audio_to_16k_flac_chunks(audio_path: Path, out_dir: Path, base_offset: float) -> list[tuple[Path, float, float]]:
    """
    Single-pass 8-core FFmpeg decode + segment into sample-exact 15-min 16 kHz mono FLAC chunks.
    Returns list of (chunk_flac_path, global_offset_sec, chunk_duration_sec).
    """
    out_dir.mkdir(parents=True, exist_ok=True)
    subprocess.run(
        [
            "ffmpeg",
            "-y",
            "-threads",
            "0",
            "-hide_banner",
            "-loglevel",
            "error",
            "-i",
            str(audio_path),
            "-vn",
            "-ac",
            "1",
            "-ar",
            "16000",
            "-f",
            "segment",
            "-segment_time",
            str(GPU_CHUNK_DURATION_SEC),
            "-reset_timestamps",
            "1",
            "-c:a",
            "flac",
            str(out_dir / "chunk_%04d.flac"),
        ],
        check=True,
        capture_output=True,
        timeout=900,
    )
    chunk_files = sorted(p for p in out_dir.glob("chunk_*.flac") if p.stat().st_size > 0)
    out: list[tuple[Path, float, float]] = []
    running_offset = base_offset
    for cf in chunk_files:
        dur = _probe_duration_sec(cf)
        out.append((cf, running_offset, dur))
        running_offset += dur
    return out


@app.function(
    image=image,
    cpu=8.0,
    memory=16384,
    timeout=5400,
    secrets=[public_secret],
)
def transcribe_space(payload: dict[str, Any]) -> None:
    """
    8-core CPU coordinator that downloads R2 audio parts in parallel, slices them into
    15-min FLAC units, dispatches all units concurrently across up to 32 A10G/L4 GPUs,
    streams real-time progress callbacks, and unifies speaker labels across chunks.
    """
    import boto3
    from boto3.s3.transfer import TransferConfig
    from botocore.config import Config

    secret = os.environ["INGEST_WORKER_SECRET"].strip()
    callback_url = str(payload["callback_url"])
    job_id = str(payload["job_id"])
    space_id = str(payload["space_id"])
    user_id = str(payload["user_id"])
    parts = list(payload.get("parts") or [])
    completion_id = f"tr:{job_id}:{int(time.time() * 1000)}"

    def send_cb(data: dict[str, Any]) -> None:
        try:
            _post_signed_callback(
                callback_url,
                secret,
                {
                    "job_type": "transcribe",
                    "job_id": job_id,
                    "space_id": space_id,
                    "user_id": user_id,
                    **data,
                },
            )
        except Exception as cb_err:
            print(f"[transcribe_space] callback warning: {cb_err}", flush=True)

    tmpdir = Path(tempfile.mkdtemp(prefix="sp_tr_coord_"))
    try:
        if not parts:
            send_cb({"status": "failed", "completion_id": completion_id, "error_message": "No audio parts found to transcribe."})
            return

        r2_endpoint = os.environ["PUBLIC_R2_ENDPOINT"].strip()
        r2_bucket = os.environ.get("PUBLIC_R2_BUCKET", "spacepipe-public-spaces").strip()
        s3 = boto3.client(
            "s3",
            endpoint_url=r2_endpoint,
            aws_access_key_id=os.environ["PUBLIC_R2_ACCESS_KEY"].strip(),
            aws_secret_access_key=os.environ["PUBLIC_R2_SECRET_KEY"].strip(),
            region_name="auto",
            config=Config(signature_version="s3v4", max_pool_connections=32),
        )
        dl_cfg = TransferConfig(max_concurrency=16, use_threads=True)

        send_cb({"status": "downloading", "stage_label": "Preparing audio slices for parallel GPUs…", "progress_pct": 12})

        all_chunks: list[tuple[int, bytes, float, float]] = []
        running_total_dur = 0.0
        chunk_counter = 0

        for idx, p in enumerate(parts):
            r2_key = str(p["r2_key"])
            if not r2_key.startswith(f"u/{user_id}/spaces/{space_id}/"):
                raise ValueError("Invalid R2 key namespace")

            local_audio = tmpdir / f"part_{idx + 1}.audio"
            s3.download_file(r2_bucket, r2_key, str(local_audio), Config=dl_cfg)
            part_base_offset = float(p.get("start_sec") or running_total_dur)
            part_chunks = _slice_audio_to_16k_flac_chunks(local_audio, tmpdir / f"chunks_{idx + 1}", part_base_offset)
            local_audio.unlink(missing_ok=True)

            for cf_path, c_off, c_dur in part_chunks:
                all_chunks.append((chunk_counter, cf_path.read_bytes(), c_off, c_dur))
                running_total_dur = max(running_total_dur, c_off + c_dur)
                cf_path.unlink(missing_ok=True)
                chunk_counter += 1

        if not all_chunks:
            send_cb({"status": "failed", "completion_id": completion_id, "error_message": "Audio contained no decodable speech chunks."})
            return

        num_chunks = len(all_chunks)
        gpu_count = min(num_chunks, MAX_PARALLEL_GPU_CONTAINERS)
        send_cb(
            {
                "status": "downloading",
                "stage_label": (
                    f"Transcribing on {gpu_count} parallel GPU{'s' if gpu_count != 1 else ''} (0/{num_chunks} chunks)…"
                    if num_chunks > 1
                    else "Transcribing & labeling speakers on A10G/L4 GPU…"
                ),
                "progress_pct": 22,
            }
        )

        # Spawn all GPU chunk containers concurrently and collect as they finish for live progress
        handles = [
            (c_idx, transcribe_chunk_gpu.spawn(c_idx, c_bytes, c_off, c_dur))
            for (c_idx, c_bytes, c_off, c_dur) in all_chunks
        ]
        # Free raw FLAC bytes from coordinator RAM immediately after spawning
        all_chunks.clear()

        results_by_idx: dict[int, dict[str, Any]] = {}
        pending = dict(handles)
        highest_pct = 22
        last_heartbeat = time.monotonic()
        while pending:
            done_now: list[int] = []
            for c_idx, fc in list(pending.items()):
                try:
                    res = fc.get(timeout=0.4)
                    results_by_idx[c_idx] = res
                    done_now.append(c_idx)
                except (TimeoutError, modal.exception.TimeoutError):
                    continue
            for c_idx in done_now:
                pending.pop(c_idx, None)
            if done_now:
                completed = len(results_by_idx)
                highest_pct = max(highest_pct, min(94, 22 + int((completed / num_chunks) * 72)))
                last_heartbeat = time.monotonic()
                send_cb(
                    {
                        "status": "downloading",
                        "stage_label": (
                            f"Transcribing on {gpu_count} parallel GPUs ({completed}/{num_chunks} chunks done)…"
                            if num_chunks > 1
                            else "Finalizing speaker labels…"
                        ),
                        "progress_pct": highest_pct,
                    }
                )
            elif pending:
                now_hb = time.monotonic()
                if now_hb - last_heartbeat >= 4.0:
                    last_heartbeat = now_hb
                    completed = len(results_by_idx)
                    cap = 48 if completed == 0 else min(93, highest_pct + 2)
                    if highest_pct < cap:
                        highest_pct = min(cap, highest_pct + 4)
                        send_cb(
                            {
                                "status": "downloading",
                                "stage_label": (
                                    f"Transcribing & separating speakers on {gpu_count} parallel GPUs ({completed}/{num_chunks} chunks)…"
                                    if num_chunks > 1
                                    else "Transcribing & separating speakers on A10G/L4 GPU…"
                                ),
                                "progress_pct": highest_pct,
                            }
                        )
                time.sleep(1.0)

        send_cb(
            {
                "status": "downloading",
                "stage_label": "Matching speaker voices & saving transcript…",
                "progress_pct": max(highest_pct, 97),
            }
        )
        ordered_results = [results_by_idx[i] for i in range(num_chunks)]
        all_segments = _unify_speakers_across_chunks(ordered_results)

        langs = [str(r.get("language") or "en") for r in ordered_results if r.get("language")]
        detected_lang = Counter(langs).most_common(1)[0][0] if langs else "en"
        engines = [str(r.get("diar_engine") or "none") for r in ordered_results if r.get("diar_engine") != "none"]
        diar_engine = engines[0] if engines else "none"

        unique_speakers = sorted({str(s.get("speaker") or "Speaker 1") for s in all_segments})
        transcript_doc = {
            "id": space_id,
            "speech_model": "whisper-large-v3-turbo",
            "diarized": diar_engine != "none",
            "diarization_engine": diar_engine,
            "speaker_count": len(unique_speakers),
            "language_code": detected_lang,
            "audio_duration": int(round(running_total_dur)),
            "segments": all_segments,
        }
        transcript_bytes = json.dumps(transcript_doc, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
        transcript_key = f"u/{user_id}/spaces/{space_id}/transcript.json"

        s3.put_object(
            Bucket=r2_bucket,
            Key=transcript_key,
            Body=transcript_bytes,
            ContentType="application/json; charset=utf-8",
            CacheControl="private, no-store",
        )

        _post_signed_callback(
            callback_url,
            secret,
            {
                "job_type": "transcribe",
                "job_id": job_id,
                "space_id": space_id,
                "user_id": user_id,
                "status": "ready",
                "completion_id": completion_id,
                "transcript_r2_key": transcript_key,
                "segment_count": len(all_segments),
                "duration_sec": int(round(running_total_dur)),
            },
        )
    except Exception as exc:
        print(f"[transcribe_space] failed: {exc}", flush=True)
        try:
            _post_signed_callback(
                callback_url,
                secret,
                {
                    "job_type": "transcribe",
                    "job_id": job_id,
                    "space_id": space_id,
                    "user_id": user_id,
                    "status": "failed",
                    "completion_id": completion_id,
                    "error_message": f"Transcription failed: {str(exc)[:220]}",
                },
            )
        except Exception:
            pass
    finally:
        shutil.rmtree(tmpdir, ignore_errors=True)


@app.function(secrets=[public_secret])
@modal.asgi_app()
def enqueue_ingest():
    from fastapi import FastAPI, Request
    from fastapi.responses import JSONResponse

    web = FastAPI()

    @web.post("/")
    async def handle_ingest(request: Request):
        secret = os.environ.get("INGEST_WORKER_SECRET", "").strip()
        raw_body = await request.body()
        ts_hdr = request.headers.get("x-spacepipe-timestamp", "")
        sig_hdr = request.headers.get("x-spacepipe-signature", "")

        if not _verify_hmac(secret, ts_hdr, sig_hdr, raw_body):
            return JSONResponse({"ok": False, "error": "Invalid signature"}, status_code=401)

        try:
            payload = json.loads(raw_body.decode("utf-8"))
            _validate_url(str(payload.get("source_url", "")))
            required = ("job_id", "space_id", "user_id", "callback_url", "max_allowed_bytes")
            for k in required:
                if k not in payload:
                    return JSONResponse({"ok": False, "error": f"Missing field: {k}"}, status_code=400)
        except Exception as exc:
            return JSONResponse({"ok": False, "error": str(exc)}, status_code=400)

        await ingest_space.spawn.aio(payload)
        return JSONResponse({"ok": True, "accepted": True}, status_code=202)

    @web.post("/transcribe")
    async def handle_transcribe(request: Request):
        secret = os.environ.get("INGEST_WORKER_SECRET", "").strip()
        raw_body = await request.body()
        ts_hdr = request.headers.get("x-spacepipe-timestamp", "")
        sig_hdr = request.headers.get("x-spacepipe-signature", "")

        if not _verify_hmac(secret, ts_hdr, sig_hdr, raw_body):
            return JSONResponse({"ok": False, "error": "Invalid signature"}, status_code=401)

        try:
            payload = json.loads(raw_body.decode("utf-8"))
            for k in ("job_id", "space_id", "user_id", "callback_url", "parts"):
                if k not in payload:
                    return JSONResponse({"ok": False, "error": f"Missing field: {k}"}, status_code=400)
        except Exception as exc:
            return JSONResponse({"ok": False, "error": f"Missing or invalid payload: {exc}"}, status_code=400)

        await transcribe_space.spawn.aio(payload)
        return JSONResponse({"ok": True, "accepted": True}, status_code=202)

    return web
