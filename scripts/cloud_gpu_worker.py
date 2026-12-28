#!/usr/bin/env python3
"""
scripts/cloud_gpu_worker.py

Unified GPU Transcription & Biometric Diarization Worker for:
- Kaggle GPU T4 x2 (dual-process sharding: CUDA_VISIBLE_DEVICES=0 & 1)
- Google Colab T4 GPU (interactive burst lane)

Architecture:
- Startup smoke test: verifies CUDA availability and SpeechBrain EncoderClassifier import
- Cross-lane .transcribing.lock claim (< 4h stale guard) and cleanup
- Strictly 1-part-ahead background download + 16kHz PCM decode (raw MP3 unlinked immediately)
- Exact PCM duration offsets: len(samples) / 16000.0 (no VBR header drift)
- Cloud-backed .partN.checkpoint.json uploaded to GitHub Releases per part
- Batched faster-whisper large-v3-turbo (int8_float16, batch_size 16 -> 8 on OOM) + Silero VAD
- Explicit del + gc.collect() after each part to stay safely within system RAM limits
- Release-first publishing (uploads .json/.srt/.txt directly via GitHub API, zero git push races)
"""

import os
import re
import gc
import sys
import math
import json
import time
import shutil
import socket
import argparse
import tempfile
import threading
import subprocess
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests

ROOT_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = Path(__file__).resolve().parent
for p in (str(ROOT_DIR), str(SCRIPTS_DIR)):
    if p not in sys.path:
        sys.path.insert(0, p)

import batch_transcribe_queue as queue_mod
import cloud_transcribe_client as client_mod
import transcribe_and_diarize as diar_mod
from spacepipe_transcribe_core import (
    align_raw_speaker_tags,
    compute_pcm_duration_sec,
    preserve_verified_by_iou,
)


def run_worker_smoke_test(require_cuda: bool = True) -> None:
    """Fails fast if SpeechBrain or required CUDA runtime is missing/broken."""
    import torch
    from speechbrain.inference.speaker import EncoderClassifier  # noqa: F401

    if require_cuda and not torch.cuda.is_available():
        raise RuntimeError(
            "CUDA GPU is required for cloud_gpu_worker but torch.cuda.is_available() is False. "
            "Check that CPU torch did not overwrite the environment's CUDA build."
        )
    print(
        f"[✓] Smoke test passed: torch={torch.__version__}, cuda={torch.cuda.is_available()}, "
        f"gpus={torch.cuda.device_count() if torch.cuda.is_available() else 0}",
        flush=True,
    )


def load_batched_whisper_model(device: str = "cuda"):
    """Loads faster-whisper large-v3-turbo once per GPU worker process."""
    from faster_whisper import WhisperModel

    model_size = os.environ.get("WHISPER_MODEL", "large-v3-turbo" if device == "cuda" else "base")
    compute_type = os.environ.get("WHISPER_COMPUTE_TYPE", "int8_float16" if device == "cuda" else "int8")
    print(f"[*] Loading WhisperModel({model_size}, device={device}, compute_type={compute_type})...", flush=True)
    try:
        return WhisperModel(model_size, device=device, compute_type=compute_type)
    except Exception as exc:
        if device == "cuda" and compute_type == "int8_float16":
            print(f"[!] int8_float16 load failed ({exc}); retrying with float16...", flush=True)
            return WhisperModel(model_size, device=device, compute_type="float16")
        raise


def _prefetch_and_decode_part(
    url: str,
    part_idx: int,
    token: Optional[str],
    cancel_event: Optional[threading.Event] = None,
) -> Tuple[Any, float, Path]:
    """
    Downloads one MP3 part to a temp file, decodes once into 16kHz mono float32 PCM,
    deletes the MP3 immediately to protect RAM/disk, and returns (pcm_array, exact_sec, tmp_dir).
    Aborts promptly and removes all temp artifacts if cancel_event is set.
    """
    if cancel_event and cancel_event.is_set():
        raise RuntimeError(f"Prefetch cancelled before start for part {part_idx}")

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"sp_gpu_p{part_idx}_"))
    part_ext = ".m4a" if url.lower().split("?")[0].endswith(".m4a") else ".mp3"
    mp3_path = tmp_dir / f"part_{part_idx}{part_ext}"
    headers = {"User-Agent": "SpacePipe-GPUWorker"}
    if token:
        headers["Authorization"] = f"token {token}"

    try:
        with requests.get(url, headers=headers, stream=True, timeout=300) as resp:
            resp.raise_for_status()
            with open(mp3_path, "wb") as f_out:
                for chunk in resp.iter_content(chunk_size=4194304):
                    if cancel_event and cancel_event.is_set():
                        raise RuntimeError(f"Prefetch cancelled during download for part {part_idx}")
                    if chunk:
                        f_out.write(chunk)

        if cancel_event and cancel_event.is_set():
            raise RuntimeError(f"Prefetch cancelled before decode for part {part_idx}")

        pcm_array, wav_path, wav_tmp_dir = diar_mod._decode_audio_16k_mono(mp3_path)
        mp3_path.unlink(missing_ok=True)
        if wav_path and wav_path.exists():
            wav_path.unlink(missing_ok=True)
        if wav_tmp_dir:
            shutil.rmtree(wav_tmp_dir, ignore_errors=True)
        if pcm_array is None:
            raise RuntimeError(f"FFmpeg PCM decode returned None for part {part_idx}")
        exact_sec = compute_pcm_duration_sec(pcm_array, 16000)
        return pcm_array, exact_sec, tmp_dir
    except Exception:
        shutil.rmtree(tmp_dir, ignore_errors=True)
        raise


def _match_part_speakers_in_memory(
    segments: List[Dict[str, Any]],
    pcm_array: Any,
    time_offset: float,
    title: str,
    clear_encoder_cache: bool = True,
) -> List[Dict[str, Any]]:
    """
    Matches generic Speaker N clusters from an in-memory 16kHz float32 array against verified voice profiles,
    extracting only the tiny selected representative slices cleanly without writing full multi-hour WAVs.
    """
    profiles = client_mod.load_verified_voice_profiles()
    if not profiles:
        print("[!] Warning: 0 verified voice profiles loaded; keeping generic Speaker N labels.", flush=True)
        for orig_s in segments:
            orig_s.setdefault("raw_speaker", orig_s.get("speaker", "Speaker 1"))
        return segments

    rel_segs = []
    for s in segments:
        sc = dict(s)
        sc["start"] = max(0.0, float(s.get("start", 0.0)) - time_offset)
        sc["end"] = max(sc["start"], float(s.get("end", 0.0)) - time_offset)
        rel_segs.append(sc)
    resolved_rel, _ = diar_mod.resolve_speakers_intelligently(
        rel_segs,
        title=title,
        predecoded_audio=pcm_array,
        clear_encoder_cache=clear_encoder_cache,
    )
    for orig_s, res_s in zip(segments, resolved_rel):
        orig_raw = orig_s.get("raw_speaker") or orig_s.get("speaker") or "Speaker 1"
        new_spk = res_s.get("speaker", orig_s.get("speaker"))
        orig_s["speaker"] = new_spk
        orig_s["raw_speaker"] = res_s.get("raw_speaker") or orig_raw
        if res_s.get("attribution"):
            orig_s["attribution"] = res_s["attribution"]
        for w in (orig_s.get("words") or []):
            w["speaker"] = new_spk
    return segments


_GENERIC_SPEAKER_RE = re.compile(r"^(?:Speaker\s+|UNKNOWN_|SPEAKER_)(\d+)$", re.IGNORECASE)


def _renumber_part_generic_speakers(
    part_segs: List[Dict[str, Any]],
    next_speaker_num: int,
) -> Tuple[List[Dict[str, Any]], int]:
    """
    Prevents unmatched generic labels ('Speaker 1', 'UNKNOWN_00', 'SPEAKER_00', ...) from
    colliding across independently diarized parts by assigning non-overlapping sequential
    generic IDs across parts. Preserves the UNKNOWN_XX format when inputs use UNKNOWN_XX
    and Speaker N format for legacy transcripts. Verified biometric names are untouched.
    """
    generic_nums: Dict[str, int] = {}
    uses_unknown_prefix = False
    for seg in part_segs:
        spk = str(seg.get("speaker") or "").strip()
        m = _GENERIC_SPEAKER_RE.match(spk)
        if m and spk not in generic_nums:
            generic_nums[spk] = int(m.group(1))
            if spk.upper().startswith("UNKNOWN_"):
                uses_unknown_prefix = True

    if not generic_nums:
        return part_segs, next_speaker_num

    mapping: Dict[str, str] = {}
    cur_num = next_speaker_num
    for orig_label, _ in sorted(generic_nums.items(), key=lambda kv: (kv[1], kv[0])):
        mapping[orig_label] = f"UNKNOWN_{cur_num - 1:02d}" if uses_unknown_prefix else f"Speaker {cur_num}"
        cur_num += 1

    renumbered: List[Dict[str, Any]] = []
    for seg in part_segs:
        s_copy = dict(seg)
        spk = str(s_copy.get("speaker") or "").strip()
        if spk in mapping:
            mapped = mapping[spk]
            s_copy["speaker"] = mapped
            if not s_copy.get("raw_speaker") or _GENERIC_SPEAKER_RE.match(str(s_copy.get("raw_speaker"))):
                s_copy["raw_speaker"] = mapped
            if s_copy.get("words"):
                s_copy["words"] = [dict(w, speaker=mapped) for w in s_copy["words"]]
        renumbered.append(s_copy)
    return renumbered, cur_num


def balanced_dual_gpu_assignments(
    items: List[Dict[str, Any]],
    total_limit: int,
    num_gpus: int = 2,
) -> List[List[Dict[str, Any]]]:
    """
    Applies the global --limit across the queue while preserving strict newest-first
    execution order, assigning each next most-recent episode to the GPU with the
    lightest cumulative byte load so neither GPU sits idle nor runs old marathons first.
    """
    capped = list(items) if total_limit <= 0 else list(items[:total_limit])
    shards: List[List[Dict[str, Any]]] = [[] for _ in range(max(1, num_gpus))]
    loads = [0 for _ in range(max(1, num_gpus))]
    for item in capped:
        target_idx = min(range(len(shards)), key=lambda i: (loads[i], len(shards[i]), i))
        shards[target_idx].append(item)
        loads[target_idx] += max(1, int(item.get("total_audio_bytes") or item.get("mp3_count") or 1))
    return shards


def split_windows_across_gpus(
    window_bounds: List[Tuple[float, float]],
    num_gpus: int = 2,
) -> List[List[Tuple[int, float, float]]]:
    """
    Round-robin distributes intra-part audio windows across GPUs so a single long
    episode (e.g. a 10h marathon) utilizes both Kaggle T4 GPUs in parallel with
    balanced speech density instead of leaving GPU 1 idle.
    """
    gpu_count = max(1, int(num_gpus))
    buckets: List[List[Tuple[int, float, float]]] = [[] for _ in range(gpu_count)]
    for idx, (w_start, w_end) in enumerate(window_bounds):
        buckets[idx % gpu_count].append((idx, float(w_start), float(w_end)))
    return buckets


def _run_window_worker_spec(spec_path: Path) -> None:
    """Child process entrypoint: transcribes a subset of windows from a shared mmap PCM file on one GPU."""
    import numpy as np
    import torch

    spec = json.loads(spec_path.read_text(encoding="utf-8"))
    pcm_path = Path(spec["pcm_path"])
    out_path = Path(spec["out_path"])
    tag = str(spec["tag"])
    p_idx = int(spec["part_idx"])
    total_parts = int(spec["total_parts"])
    cumulative_offset = float(spec["cumulative_offset"])
    windows = list(spec.get("windows") or [])
    asr_engine = str(spec.get("asr_engine") or "whisper").strip().lower()
    parakeet_onnx_model = str(spec.get("parakeet_onnx_model") or "nemo-parakeet-tdt-0.6b-v2")
    vad_chunk_max_sec = float(spec.get("vad_chunk_max_sec") or 180.0)
    max_seconds = spec.get("max_seconds")
    allow_cpu = bool(spec.get("allow_cpu", False))
    total_windows = int(spec.get("total_windows") or len(windows))
    gpu_label = os.environ.get("CUDA_VISIBLE_DEVICES", "0")

    started = time.monotonic()
    deadline = (started + float(max_seconds)) if (max_seconds is not None and float(max_seconds) > 0) else None

    device = "cuda" if (torch.cuda.is_available() and not allow_cpu) else "cpu"
    whisper_model = None
    transcribe_pcm_parakeet_vad = None
    if asr_engine == "parakeet":
        try:
            from spacepipe_transcribe_core import transcribe_pcm_parakeet_vad as _parakeet_fn
            transcribe_pcm_parakeet_vad = _parakeet_fn
        except Exception:
            transcribe_pcm_parakeet_vad = None
    if asr_engine != "parakeet" or transcribe_pcm_parakeet_vad is None:
        whisper_model = load_batched_whisper_model(device=device)

    pcm_mmap = np.load(pcm_path, mmap_mode="r")
    completed_windows: List[Dict[str, Any]] = []
    stopped_by_cutoff = False

    def _flush_out() -> None:
        tmp_out = out_path.with_suffix(".tmp")
        tmp_out.write_text(
            json.dumps(
                {
                    "completed_windows": completed_windows,
                    "stopped_by_cutoff": stopped_by_cutoff,
                },
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        os.replace(tmp_out, out_path)

    try:
        for w in windows:
            if deadline is not None and time.monotonic() >= deadline:
                print(
                    f"  [⏳] [GPU {gpu_label}][{tag}] Reached wall-clock cutoff before window "
                    f"{int(w['idx']) + 1}/{total_windows}; saving completed windows.",
                    flush=True,
                )
                stopped_by_cutoff = True
                break

            w_idx = int(w["idx"])
            w_start = float(w["start"])
            w_end = float(w["end"])
            s_idx0 = int(round(w_start * 16000))
            s_idx1 = int(round(w_end * 16000))
            win_pcm = np.array(pcm_mmap[s_idx0:s_idx1], dtype=np.float32, copy=True)
            win_abs_offset = cumulative_offset + w_start
            print(
                f"  [*] [GPU {gpu_label}][{tag}] GPU transcribing Part {p_idx}/{total_parts} "
                f"window {w_idx + 1}/{total_windows} [{w_start:.0f}s-{w_end:.0f}s] via {asr_engine}...",
                flush=True,
            )
            if asr_engine == "parakeet" and transcribe_pcm_parakeet_vad is not None:
                raw_win_segs = transcribe_pcm_parakeet_vad(
                    win_pcm,
                    model_name=parakeet_onnx_model,
                    time_offset=win_abs_offset,
                    vad_chunk_max_sec=vad_chunk_max_sec,
                )
                win_segs = diar_mod._diarize_segments_speechbrain(
                    Path(f"{tag}_part{p_idx}_w{w_idx + 1}"),
                    raw_win_segs,
                    time_offset=win_abs_offset,
                    predecoded_audio=win_pcm,
                    clear_encoder_cache=False,
                )
            else:
                win_segs, _ = diar_mod.transcribe_pcm_array_whisper(
                    decoded_audio=win_pcm,
                    audio_label=f"{tag}_part{p_idx}_w{w_idx + 1}",
                    time_offset=win_abs_offset,
                    cached_model=whisper_model,
                    clear_encoder_cache=False,
                )
            del win_pcm
            completed_windows.append(
                {
                    "idx": w_idx,
                    "start": w_start,
                    "end": w_end,
                    "segments": win_segs,
                }
            )
            _flush_out()
        _flush_out()
    finally:
        del pcm_mmap
        if whisper_model is not None:
            del whisper_model
        diar_mod._clear_speechbrain_encoders()
        diar_mod._release_torch_cuda_cache()
        gc.collect()


def _transcribe_windows_parallel_gpus(
    pcm_array: Any,
    tmp_part_dir: Path,
    window_bounds: List[Tuple[float, float]],
    parallel_gpu_ids: List[int],
    tag: str,
    p_idx: int,
    total_parts: int,
    cumulative_offset: float,
    asr_engine: str,
    parakeet_onnx_model: str,
    vad_chunk_max_sec: float,
    deadline_monotonic: Optional[float] = None,
    allow_cpu: bool = False,
) -> Tuple[List[Dict[str, Any]], bool, float]:
    """
    Runs intra-part windows across multiple GPUs in parallel using isolated child
    processes sharing a read-only memory-mapped PCM file.
    Returns (ordered_segments, stopped_by_cutoff, contiguous_completed_until_sec).
    """
    import numpy as np

    active_gpus = [int(g) for g in parallel_gpu_ids[: max(1, len(window_bounds))]]
    buckets = split_windows_across_gpus(window_bounds, num_gpus=len(active_gpus))
    pcm_path = tmp_part_dir / f"part{p_idx}_pcm.npy"
    np.save(pcm_path, pcm_array)

    remaining_secs = (
        max(1.0, deadline_monotonic - time.monotonic())
        if deadline_monotonic is not None
        else None
    )
    procs: List[Tuple[int, subprocess.Popen, Path]] = []
    try:
        print(
            f"  [⚡] [{tag}] Splitting Part {p_idx}/{total_parts} ({len(window_bounds)} window(s)) "
            f"across {len(active_gpus)} GPU(s): {active_gpus}",
            flush=True,
        )
        for slot_idx, gpu_id in enumerate(active_gpus):
            assigned = buckets[slot_idx]
            if not assigned:
                continue
            spec_path = tmp_part_dir / f"part{p_idx}_gpu{gpu_id}_spec.json"
            out_path = tmp_part_dir / f"part{p_idx}_gpu{gpu_id}_out.json"
            spec_payload = {
                "pcm_path": str(pcm_path),
                "out_path": str(out_path),
                "tag": tag,
                "part_idx": p_idx,
                "total_parts": total_parts,
                "cumulative_offset": cumulative_offset,
                "total_windows": len(window_bounds),
                "windows": [
                    {"idx": w_idx, "start": w_start, "end": w_end}
                    for w_idx, w_start, w_end in assigned
                ],
                "asr_engine": asr_engine,
                "parakeet_onnx_model": parakeet_onnx_model,
                "vad_chunk_max_sec": vad_chunk_max_sec,
                "max_seconds": remaining_secs,
                "allow_cpu": allow_cpu,
            }
            spec_path.write_text(json.dumps(spec_payload), encoding="utf-8")
            child_env = {**os.environ, "CUDA_VISIBLE_DEVICES": str(gpu_id)}
            cmd = [sys.executable, __file__, "--window-worker-spec", str(spec_path)]
            procs.append((gpu_id, subprocess.Popen(cmd, env=child_env), out_path))

        failed_gpus = []
        for gpu_id, proc, _ in procs:
            rc = proc.wait()
            if rc != 0:
                failed_gpus.append((gpu_id, rc))
        if failed_gpus:
            raise RuntimeError(f"Parallel GPU window worker(s) failed: {failed_gpus}")

        by_idx: Dict[int, Dict[str, Any]] = {}
        any_cutoff = False
        for _, _, out_path in procs:
            if not out_path.exists():
                continue
            data = json.loads(out_path.read_text(encoding="utf-8"))
            if data.get("stopped_by_cutoff"):
                any_cutoff = True
            for w_res in data.get("completed_windows") or []:
                by_idx[int(w_res["idx"])] = w_res

        merged_segs: List[Dict[str, Any]] = []
        contiguous_end = window_bounds[0][0] if window_bounds else 0.0
        all_done = True
        for orig_idx in range(len(window_bounds)):
            w_res = by_idx.get(orig_idx)
            if w_res is None:
                all_done = False
                break
            merged_segs.extend(w_res.get("segments") or [])
            contiguous_end = float(w_res.get("end") or window_bounds[orig_idx][1])

        return merged_segs, (any_cutoff or not all_done), contiguous_end
    finally:
        pcm_path.unlink(missing_ok=True)


def process_episode_gpu(
    tag: str,
    repo: str,
    token: Optional[str],
    whisper_model: Any,
    worker_id: str,
    skip_lock: bool = False,
    deadline_monotonic: Optional[float] = None,
    model_name: Optional[str] = None,
    rediarize_only: bool = False,
    parallel_gpu_ids: Optional[List[int]] = None,
    allow_cpu: bool = False,
) -> bool:
    """Claims lock, transcribes/diarizes all parts with 1-ahead prefetch & checkpoints, uploads final assets."""
    process_episode_gpu.stopped_by_cutoff = False
    if not skip_lock:
        if not client_mod.acquire_release_lock(repo, tag, worker_id=worker_id, token=token, stale_hours=4.0):
            print(f"[Skip] {tag} is currently claimed by another active worker.", flush=True)
            return False

    details = client_mod.fetch_release_details(repo, tag, token)
    title = details.get("title") or tag
    audio_urls: List[str] = list(details.get("audio_urls") or [])
    if not audio_urls and details.get("audio_url"):
        audio_urls = [details["audio_url"]]
    if not audio_urls:
        print(f"[!] No audio assets found on release {tag}.", flush=True)
        if not skip_lock:
            client_mod.release_lock_only(repo, tag, token=token)
        return False

    # Preserve any prior human-verified annotations if this release already had transcript JSON
    prior_segments = client_mod._download_existing_release_segments(details, tag, token=token)
    if rediarize_only and not prior_segments:
        print(f"[!] --rediarize-only skipped for {tag}: no existing transcript segments found.", flush=True)
        if not skip_lock:
            client_mod.release_lock_only(repo, tag, token=token)
        return False

    part_bundles: List[Tuple[int, List[Dict[str, Any]], Dict[str, List[float]]]] = []
    cumulative_offset = 0.0
    total_parts = len(audio_urls)

    # Identify first un-checkpointed part so prefetch starts cleanly
    part_checkpoints: Dict[int, Optional[Dict[str, Any]]] = {}
    for p_idx in range(1, total_parts + 1):
        raw_ckpt = client_mod.load_part_checkpoint(repo, tag, p_idx, token=token)
        part_checkpoints[p_idx] = raw_ckpt

    # Resolve active ASR engine & model-version fingerprint from config/pipeline_models.json + env
    try:
        from spacepipe_transcribe_core import load_pipeline_model_config, transcribe_pcm_parakeet_vad
        _p_cfg = load_pipeline_model_config(str(REPO_ROOT))
    except Exception:
        _p_cfg = {}
        transcribe_pcm_parakeet_vad = None

    asr_cfg = _p_cfg.get("asr") or {}
    asr_engine = (os.environ.get("ASR_ENGINE") or asr_cfg.get("default_engine") or "whisper").strip().lower()
    parakeet_onnx_model = (
        os.environ.get("PARAKEET_MODEL")
        or (asr_cfg.get("parakeet") or {}).get("onnx_asr_v2")
        or "nemo-parakeet-tdt-0.6b-v2"
    )
    resolved_asr_version = (
        f"parakeet:{parakeet_onnx_model}"
        if asr_engine == "parakeet"
        else f"whisper:{model_name or os.environ.get('WHISPER_MODEL') or 'large-v3-turbo'}"
    )
    active_model_versions = {
        "asr": resolved_asr_version,
        "diarization": os.environ.get("DIARIZATION_MODEL") or (_p_cfg.get("diarization") or {}).get("default_model") or "pyannote/speaker-diarization-community-1",
        "voiceprint": os.environ.get("VOICEPRINT_MODEL") or (_p_cfg.get("voiceprints") or {}).get("default_model") or "speechbrain/spkrec-ecapa-voxceleb",
    }
    intra_window_secs = float(
        os.environ.get("INTRA_PART_WINDOW_SECS")
        or (_p_cfg.get("checkpointing") or {}).get("intra_part_window_secs")
        or 1800
    )

    def _is_part_complete(ckpt: Optional[Dict[str, Any]]) -> bool:
        return (
            client_mod.is_checkpoint_compatible(ckpt, active_model_versions)
            and not bool((ckpt or {}).get("partial", False))
        )

    pool = ThreadPoolExecutor(max_workers=1)
    next_future = None
    cancel_event = threading.Event()
    hit_cutoff = False
    try:
        first_needed = next((i for i in range(1, total_parts + 1) if not _is_part_complete(part_checkpoints.get(i))), None)
        if first_needed is not None and not (deadline_monotonic is not None and time.monotonic() >= deadline_monotonic):
            next_future = pool.submit(
                _prefetch_and_decode_part, audio_urls[first_needed - 1], first_needed, token, cancel_event
            )

        for p_idx in range(1, total_parts + 1):
            ckpt = part_checkpoints.get(p_idx)
            if _is_part_complete(ckpt):
                p_dur = float(ckpt.get("duration_sec") or 0.0)
                p_centroids = ckpt.get("speaker_centroids") or {}
                print(f"  [↻] Resumed {tag} Part {p_idx}/{total_parts} from cloud checkpoint ({len(ckpt['segments'])} segs, {p_dur:.1f}s)", flush=True)
                part_bundles.append((p_idx, ckpt["segments"], p_centroids))
                cumulative_offset += p_dur
                continue

            if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
                print(
                    f"  [⏳] [{tag}] Reached wall-clock cutoff before Part {p_idx}/{total_parts}; preserving uploaded checkpoints and releasing lock cleanly.",
                    flush=True,
                )
                hit_cutoff = True
                break

            if next_future is None:
                next_future = pool.submit(_prefetch_and_decode_part, audio_urls[p_idx - 1], p_idx, token, cancel_event)

            pcm_array, exact_sec, tmp_part_dir = next_future.result()
            next_future = None

            # Prefetch strictly AT MOST 1 part ahead (Part N+1) unless already at cutoff
            if not (deadline_monotonic is not None and time.monotonic() >= deadline_monotonic):
                next_needed = next((j for j in range(p_idx + 1, total_parts + 1) if not _is_part_complete(part_checkpoints.get(j))), None)
                if next_needed is not None:
                    next_future = pool.submit(
                        _prefetch_and_decode_part, audio_urls[next_needed - 1], next_needed, token, cancel_event
                    )

            try:
                if rediarize_only:
                    win_start = float("-inf") if p_idx == 1 else cumulative_offset
                    win_end = float("inf") if p_idx == total_parts else (cumulative_offset + exact_sec)
                    part_slice = [
                        s for s in prior_segments
                        if win_start <= float(s.get("start", 0.0)) < win_end
                    ]
                    print(f"  [*] [{tag}] GPU re-diarizing Part {p_idx}/{total_parts} ({len(part_slice)} segs, {exact_sec:.1f}s PCM, offset={cumulative_offset:.1f}s)...", flush=True)
                    prep = []
                    for s in part_slice:
                        sc = dict(s)
                        is_v = bool(sc.get("speaker_verified")) or (
                            isinstance(sc.get("attribution"), dict) and sc["attribution"].get("method") == "human_verified"
                        )
                        if not is_v:
                            sc["speaker"] = "Speaker 1"
                            sc.pop("raw_speaker", None)
                            sc.pop("attribution", None)
                            sc.pop("diarization_status", None)
                        prep.append(sc)
                    part_segs = diar_mod._diarize_segments_speechbrain(
                        Path(f"{tag}_part{p_idx}"),
                        prep,
                        time_offset=cumulative_offset,
                        predecoded_audio=pcm_array,
                        clear_encoder_cache=False,
                    )
                else:
                    # Resume from compatible partial intra-part window checkpoint if present
                    part_segs = []
                    resume_local_sec = 0.0
                    if (
                        isinstance(ckpt, dict)
                        and ckpt.get("partial") is True
                        and client_mod.is_checkpoint_compatible(ckpt, active_model_versions)
                    ):
                        part_segs = list(ckpt.get("segments") or [])
                        resume_local_sec = float(ckpt.get("completed_until_local_sec") or 0.0)
                        print(
                            f"  [↻] Resuming {tag} Part {p_idx}/{total_parts} mid-part from {resume_local_sec:.1f}s "
                            f"({len(part_segs)} cached segs)...",
                            flush=True,
                        )

                    # Process in bounded intra-part windows; in Dual-GPU mode always split >= 2m episodes across both GPUs so GPU 1 never sits idle!
                    num_par_gpus = len(parallel_gpu_ids) if parallel_gpu_ids else 1
                    if num_par_gpus >= 2 and exact_sec >= 120.0:
                        win_size = min(900.0, max(120.0, math.ceil((exact_sec - resume_local_sec) / num_par_gpus)))
                        window_bounds = []
                        cur_w = resume_local_sec
                        while cur_w < exact_sec - 0.5:
                            nxt_w = min(exact_sec, cur_w + win_size)
                            window_bounds.append((cur_w, nxt_w))
                            cur_w = nxt_w
                    else:
                        win_size = max(300.0, intra_window_secs)
                        if exact_sec <= win_size * 1.25 and resume_local_sec <= 0.0:
                            window_bounds = [(0.0, exact_sec)]
                        else:
                            window_bounds = []
                            cur_w = resume_local_sec
                            while cur_w < exact_sec - 0.5:
                                nxt_w = min(exact_sec, cur_w + win_size)
                                window_bounds.append((cur_w, nxt_w))
                                cur_w = nxt_w

                    part_interrupted = False
                    if parallel_gpu_ids and len(window_bounds) >= 1:
                        par_segs, par_cutoff, par_end = _transcribe_windows_parallel_gpus(
                            pcm_array=pcm_array,
                            tmp_part_dir=tmp_part_dir,
                            window_bounds=window_bounds,
                            parallel_gpu_ids=parallel_gpu_ids,
                            tag=tag,
                            p_idx=p_idx,
                            total_parts=total_parts,
                            cumulative_offset=cumulative_offset,
                            asr_engine=asr_engine,
                            parakeet_onnx_model=parakeet_onnx_model,
                            vad_chunk_max_sec=float((asr_cfg.get("parakeet") or {}).get("vad_chunk_max_sec") or 180.0),
                            deadline_monotonic=deadline_monotonic,
                            allow_cpu=allow_cpu,
                        )
                        part_segs.extend(par_segs)
                        if par_cutoff:
                            if par_segs and par_end > resume_local_sec:
                                client_mod.upload_part_checkpoint(
                                    repo, tag, p_idx, part_segs, exact_sec,
                                    token=token,
                                    partial=True,
                                    completed_until_sec=par_end,
                                    absolute_start_sec=cumulative_offset,
                                    completed_stages=["asr", "diarization"],
                                    model_versions=active_model_versions,
                                )
                            part_interrupted = True
                            hit_cutoff = True
                    else:
                        for w_idx, (w_start, w_end) in enumerate(window_bounds, start=1):
                            if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
                                print(
                                    f"  [⏳] [{tag}] Reached wall-clock cutoff mid-Part {p_idx} before window {w_idx}/{len(window_bounds)} "
                                    f"({w_start:.0f}s); partial checkpoint already saved.",
                                    flush=True,
                                )
                                part_interrupted = True
                                hit_cutoff = True
                                break

                            s_idx0 = int(round(w_start * 16000))
                            s_idx1 = int(round(w_end * 16000))
                            win_pcm = pcm_array[s_idx0:s_idx1]
                            win_abs_offset = cumulative_offset + w_start
                            print(
                                f"  [*] [{tag}] GPU transcribing Part {p_idx}/{total_parts} window {w_idx}/{len(window_bounds)} "
                                f"[{w_start:.0f}s-{w_end:.0f}s] via {asr_engine}...",
                                flush=True,
                            )
                            if asr_engine == "parakeet" and transcribe_pcm_parakeet_vad is not None:
                                raw_win_segs = transcribe_pcm_parakeet_vad(
                                    win_pcm,
                                    model_name=parakeet_onnx_model,
                                    time_offset=win_abs_offset,
                                    vad_chunk_max_sec=float((asr_cfg.get("parakeet") or {}).get("vad_chunk_max_sec") or 180.0),
                                )
                                win_segs = diar_mod._diarize_segments_speechbrain(
                                    Path(f"{tag}_part{p_idx}_w{w_idx}"),
                                    raw_win_segs,
                                    time_offset=win_abs_offset,
                                    predecoded_audio=win_pcm,
                                    clear_encoder_cache=False,
                                )
                            else:
                                win_segs, _ = diar_mod.transcribe_pcm_array_whisper(
                                    decoded_audio=win_pcm,
                                    audio_label=f"{tag}_part{p_idx}_w{w_idx}",
                                    time_offset=win_abs_offset,
                                    cached_model=whisper_model,
                                    clear_encoder_cache=False,
                                )
                            part_segs.extend(win_segs)

                            # Sync incremental intra-part checkpoint to GitHub Release when more windows remain
                            if len(window_bounds) > 1 and w_idx < len(window_bounds):
                                client_mod.upload_part_checkpoint(
                                    repo, tag, p_idx, part_segs, exact_sec,
                                    token=token,
                                    partial=True,
                                    completed_until_sec=w_end,
                                    absolute_start_sec=cumulative_offset,
                                    completed_stages=["asr", "diarization"],
                                    model_versions=active_model_versions,
                                )

                    if part_interrupted:
                        break

                part_segs = _match_part_speakers_in_memory(
                    part_segs, pcm_array, cumulative_offset, title, clear_encoder_cache=False
                )
                part_centroids = diar_mod.extract_generic_speaker_centroids(
                    part_segs,
                    predecoded_audio=pcm_array,
                    time_offset=cumulative_offset,
                    clear_encoder_cache=False,
                )
                client_mod.upload_part_checkpoint(
                    repo, tag, p_idx, part_segs, exact_sec,
                    token=token,
                    speaker_centroids=part_centroids,
                    partial=False,
                    completed_until_sec=exact_sec,
                    absolute_start_sec=cumulative_offset,
                    completed_stages=["asr", "diarization", "voiceprints"],
                    model_versions=active_model_versions,
                )
                part_bundles.append((p_idx, part_segs, part_centroids))
                cumulative_offset += exact_sec
            finally:
                del pcm_array
                shutil.rmtree(tmp_part_dir, ignore_errors=True)
                gc.collect()

        if hit_cutoff:
            process_episode_gpu.stopped_by_cutoff = True
            if not skip_lock:
                client_mod.release_lock_only(repo, tag, token=token)
            diar_mod._clear_speechbrain_encoders()
            return False

        all_segments = client_mod.reconcile_multipart_speakers(part_bundles)

        if prior_segments:
            all_segments = preserve_verified_by_iou(prior_segments, all_segments, iou_threshold=0.80)
        align_raw_speaker_tags(all_segments)

        # Release-first upload (.json, .srt, .txt) — zero git push races
        safe_stem = re.sub(r"[^a-zA-Z0-9._-]", "_", title).strip("._") or tag
        resolved_model_name = model_name or os.environ.get("WHISPER_MODEL") or "large-v3-turbo"
        with tempfile.TemporaryDirectory(prefix="sp_gpu_out_") as out_dir_str:
            out_dir = Path(out_dir_str)
            json_p = out_dir / f"{safe_stem}.json"
            srt_p = out_dir / f"{safe_stem}.srt"
            txt_p = out_dir / f"{safe_stem}.txt"

            talk_time: Dict[str, float] = {}
            for s in all_segments:
                spk = str(s.get("speaker") or "Speaker 1")
                talk_time[spk] = round(talk_time.get(spk, 0.0) + max(0.0, float(s.get("end", 0)) - float(s.get("start", 0))), 2)
            ordered_spks = [k for k, _ in sorted(talk_time.items(), key=lambda x: -x[1])]

            loaded_profiles = client_mod.load_verified_voice_profiles()
            matched_named = sorted(
                spk for spk in ordered_spks
                if not _GENERIC_SPEAKER_RE.match(spk) and spk.lower() not in ("unknown", "multiple speakers")
            )
            payload = {
                "title": title,
                "release_tag": tag,
                "audio_url": audio_urls[0],
                "duration_seconds": round(cumulative_offset, 2),
                "model": f"faster-whisper/{resolved_model_name}",
                "diarization_method": "speechbrain_ecapa_tdnn_gpu",
                "speakers_detected": ordered_spks,
                "speaker_talk_time": talk_time,
                "voice_matching": {
                    "status": "completed" if loaded_profiles else "no_profiles",
                    "checked_profiles": len(loaded_profiles),
                    "matched_speakers": matched_named,
                },
                "segments": all_segments,
            }
            json_p.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
            srt_p.write_text(client_mod.generate_srt_content(all_segments), encoding="utf-8")
            txt_p.write_text(client_mod.generate_txt_content(all_segments), encoding="utf-8")

            client_mod.clobber_upload_to_github_release(repo, tag, [json_p, srt_p, txt_p], token=token)
            print(f"[✓] Uploaded release-first transcript for {tag}: {len(all_segments)} segments, speakers={ordered_spks}", flush=True)

        if skip_lock:
            client_mod.release_checkpoints_only(repo, tag, token=token)
        else:
            client_mod.release_lock_and_checkpoints(repo, tag, token=token)
        diar_mod._clear_speechbrain_encoders()
        return True
    except Exception as exc:
        import traceback
        process_episode_gpu.last_error = str(exc)
        print(f"[!] Episode {tag} failed: {exc}", flush=True)
        traceback.print_exc()
        # Keep part checkpoints for resume; release only lock when owned so retry can pick up
        if not skip_lock:
            client_mod.release_lock_only(repo, tag, token=token)
        diar_mod._clear_speechbrain_encoders()
        return False
    finally:
        cancel_event.set()
        if next_future is not None:
            if not next_future.cancel():
                try:
                    _, _, leftover_dir = next_future.result(timeout=10)
                    shutil.rmtree(leftover_dir, ignore_errors=True)
                except Exception:
                    pass
        pool.shutdown(wait=False, cancel_futures=True)


def main():
    run_started = time.monotonic()
    parser = argparse.ArgumentParser(description="SpacePipe Unified Cloud GPU Batch Worker (Kaggle T4 x2 / Colab T4)")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    parser.add_argument("--limit", type=int, default=0, help="Total max episodes across active run (0 for all)")
    parser.add_argument("--tags", type=str, default="", help="Comma-separated release tags (e.g. canary)")
    parser.add_argument("--since", type=str, default="2026-10-27")
    parser.add_argument("--include-music-loops", action="store_true")
    parser.add_argument("--shard-index", type=int, default=0)
    parser.add_argument("--num-shards", type=int, default=1)
    parser.add_argument("--max-hours", type=float, default=float(os.environ.get("KAGGLE_MAX_HOURS", "9.0")), help="Graceful wall-clock cutoff in hours (0 to disable)")
    parser.add_argument("--dual-gpu", action="store_true", help="Spawn 2 parallel shard workers across CUDA_VISIBLE_DEVICES=0,1")
    parser.add_argument("--rediarize-only", action="store_true", help="Re-diarize and re-label existing transcripts on GPU without running Whisper")
    parser.add_argument("--allow-cpu", action="store_true", help="Allow CPU mode for unit smoke tests")
    parser.add_argument("--window-worker-spec", type=str, default="", help="Internal: run single-GPU window worker from JSON spec")
    args = parser.parse_args()

    if args.window_worker_spec:
        _run_window_worker_spec(Path(args.window_worker_spec))
        return

    token = os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")

    def _build_queue() -> List[Dict[str, Any]]:
        releases = queue_mod.fetch_all_releases(args.repo, token)
        analysis = queue_mod.analyze_releases(releases, since_date=args.since)
        explicit_tags = [t.strip() for t in (args.tags or "").split(",") if t.strip()]
        if explicit_tags:
            by_tag = {item["tag"]: item for item in (analysis["untranscribed"] + analysis["transcribed"])}
            return [by_tag[t] for t in explicit_tags if t in by_tag]
        recent = analysis.get("recent_untranscribed", [])
        base_queue = list(recent) if recent else list(analysis["untranscribed"])
        return [
            i for i in base_queue
            if (args.include_music_loops or not i.get("is_music_loop")) and not i.get("is_locked")
        ]

    if args.dual_gpu and not args.allow_cpu:
        import torch
        n_gpus = torch.cuda.device_count() if torch.cuda.is_available() else 0
        if n_gpus >= 2:
            full_queue = _build_queue()
            shards = balanced_dual_gpu_assignments(full_queue, args.limit, num_gpus=2)
            if len(shards[0]) == 1 and len(shards[1]) == 0 and not args.rediarize_only:
                single_item = shards[0][0]
                print(
                    f"[⚡] Dual-GPU intra-episode mode active ({n_gpus} GPUs detected, 1 episode queued): "
                    f"splitting {single_item['tag']} windows across GPUs [0, 1] in parallel (~2x faster).",
                    flush=True,
                )
                run_worker_smoke_test(require_cuda=True)
                resolved_model_name = os.environ.get("WHISPER_MODEL") or "large-v3-turbo"
                worker_id = f"{socket.gethostname()}-dual-gpu-pid{os.getpid()}"
                max_seconds = max(0.0, float(args.max_hours or 0.0) * 3600.0)
                deadline_monotonic = (run_started + max_seconds) if max_seconds > 0 else None
                ok = process_episode_gpu(
                    single_item["tag"],
                    args.repo,
                    token,
                    whisper_model=None,
                    worker_id=worker_id,
                    deadline_monotonic=deadline_monotonic,
                    model_name=resolved_model_name,
                    rediarize_only=False,
                    parallel_gpu_ids=[0, 1],
                )
                if not ok and not getattr(process_episode_gpu, "stopped_by_cutoff", False):
                    sys.exit(1)
                return
            print(
                f"[⚡] Dual-GPU mode active ({n_gpus} GPUs detected). Balanced queue: "
                f"GPU0={len(shards[0])} eps, GPU1={len(shards[1])} eps.",
                flush=True,
            )
            procs = []
            for gpu_idx in (0, 1):
                if not shards[gpu_idx]:
                    print(f"[✓] GPU {gpu_idx}: 0 episodes assigned; skipping child launch.", flush=True)
                    continue
                shard_tags = ",".join(item["tag"] for item in shards[gpu_idx])
                child_env = {**os.environ, "CUDA_VISIBLE_DEVICES": str(gpu_idx)}
                cmd = [
                    sys.executable, __file__,
                    "--repo", args.repo,
                    "--limit", "0",
                    "--tags", shard_tags,
                    "--since", args.since,
                    "--max-hours", str(args.max_hours),
                    "--shard-index", str(gpu_idx),
                    "--num-shards", "1",
                ]
                if args.include_music_loops:
                    cmd.append("--include-music-loops")
                if args.rediarize_only:
                    cmd.append("--rediarize-only")
                procs.append(subprocess.Popen(cmd, env=child_env))
            exit_codes = [p.wait() for p in procs]
            if any(rc != 0 for rc in exit_codes):
                sys.exit(1)
            return

    run_worker_smoke_test(require_cuda=not args.allow_cpu)

    queue = _build_queue()
    if args.num_shards > 1:
        queue = [item for i, item in enumerate(queue) if (i % args.num_shards) == args.shard_index]

    target_items = queue if args.limit <= 0 else queue[:args.limit]
    if not target_items:
        print(f"[✓] Shard {args.shard_index}/{args.num_shards}: 0 episodes to process.", flush=True)
        return

    import torch
    device = "cuda" if torch.cuda.is_available() else "cpu"
    resolved_model_name = os.environ.get("WHISPER_MODEL") or ("base" if device == "cpu" else "large-v3-turbo")
    whisper_model = None if args.rediarize_only else load_batched_whisper_model(device=device)
    worker_id = f"{socket.gethostname()}-gpu{os.environ.get('CUDA_VISIBLE_DEVICES', '0')}-pid{os.getpid()}"

    succeeded = 0
    attempted = 0
    stopped_by_cutoff = False
    max_seconds = max(0.0, float(args.max_hours or 0.0) * 3600.0)
    deadline_monotonic = (run_started + max_seconds) if max_seconds > 0 else None
    for idx, item in enumerate(target_items, 1):
        elapsed = time.monotonic() - run_started
        if deadline_monotonic is not None and time.monotonic() >= deadline_monotonic:
            stopped_by_cutoff = True
            print(
                f"\n[⏳] [Shard {args.shard_index}] Reached graceful runtime budget "
                f"({elapsed / 3600.0:.2f}h >= {args.max_hours:.2f}h); exiting cleanly before {item['tag']} so finalize_index can deploy progress.",
                flush=True,
            )
            break
        attempted += 1
        process_episode_gpu.last_error = ""
        print(f"\n>>> [Shard {args.shard_index}] ({idx}/{len(target_items)}) {item['tag']} - {item['name']}", flush=True)
        diar_mod._release_torch_cuda_cache()
        if process_episode_gpu(
            item["tag"],
            args.repo,
            token,
            whisper_model,
            worker_id=worker_id,
            deadline_monotonic=deadline_monotonic,
            model_name=resolved_model_name,
            rediarize_only=args.rediarize_only,
        ):
            succeeded += 1
        else:
            if getattr(process_episode_gpu, "stopped_by_cutoff", False):
                stopped_by_cutoff = True
                break
            last_err = getattr(process_episode_gpu, "last_error", "").lower()
            if device == "cuda" and ("cuda" in last_err or "out of memory" in last_err):
                print("[*] Resetting CUDA SpeechBrain/Whisper after GPU error so subsequent episodes run cleanly...", flush=True)
                try:
                    if whisper_model is not None:
                        del whisper_model
                except Exception:
                    pass
                diar_mod._clear_speechbrain_encoders()
                whisper_model = None if args.rediarize_only else load_batched_whisper_model(device=device)

    print(f"\n[✓] Shard {args.shard_index} finished: {succeeded}/{attempted} attempted ({len(target_items)} queued).", flush=True)
    if attempted > 0 and succeeded == 0 and not stopped_by_cutoff:
        sys.exit(1)


if __name__ == "__main__":
    main()
