import os
import sys
import time
import math
import json
import uuid
import base64
import shutil
import tempfile
import subprocess
from pathlib import Path
from typing import Optional, List, Dict, Any, Tuple
import urllib.request

try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

import modal

# -----------------------------------------------------------------------------
# Modal App & Storage Definitions
# -----------------------------------------------------------------------------
app = modal.App("spacepipe-transcribe")
models_vol = modal.Volume.from_name("spacepipe-transcribe-models", create_if_missing=True)
jobs_vol = modal.Volume.from_name("spacepipe-transcribe-jobs", create_if_missing=True)
DEFAULT_WHISPER_MODEL = "large-v3-turbo"

transcribe_image = (
    modal.Image.debian_slim(python_version="3.11")
    .apt_install("git", "ffmpeg", "libsndfile1", "build-essential")
    .pip_install(
        "torch>=2.5.0",
        "torchaudio>=2.5.0",
    )
    .pip_install(
        "faster-whisper>=1.1.0",
        "ctranslate2>=4.5.0",
        "onnx-asr[hub]>=0.7.0",
        "whisperx>=3.8.0",
        "pyannote.audio>=4.0.0",
        "speechbrain>=1.0.0",
        "soundfile>=0.12.1",
        "scipy>=1.11.0",
        "librosa>=0.10.1",
        "einops>=0.7.0",
        "requests>=2.31.0",
        "fastapi[standard]>=0.115.0",
        "pydantic>=2.0.0",
        "huggingface_hub>=0.24.0"
    )
    .run_commands(
        "pip uninstall -y onnxruntime || true && pip install --no-cache-dir --force-reinstall onnxruntime-gpu>=1.19.0",
        "python -c \"from faster_whisper.utils import download_model; from huggingface_hub import snapshot_download; "
        "download_model('large-v3-turbo', output_dir='/opt/baked_models/whisper-large-v3-turbo'); "
        "snapshot_download('speechbrain/spkrec-ecapa-voxceleb', local_dir='/opt/baked_models/spkrec-ecapa-voxceleb'); "
        "print('Baked Whisper large-v3-turbo + SpeechBrain ECAPA into Studio image')\"",
    )
    .add_local_file(str(Path(__file__).resolve().parents[1] / "spaces/zerogpu-transcriber/spacepipe_transcribe_core.py"),
                    "/root/spacepipe_transcribe_core.py")
    .add_local_file(str(Path(__file__).resolve().parents[1] / "scripts/evidence_enhancement.py"),
                    "/root/evidence_enhancement.py")
    .add_local_file(str(Path(__file__).resolve().parents[1] / "config/pipeline_models.json"),
                    "/root/config/pipeline_models.json")
)

_STUDIO_GPU_CACHE: Dict[str, Any] = {}

CACHE_DIR = "/models/cache"
HF_CACHE = "/models/cache/huggingface"
TORCH_CACHE = "/models/cache/torch"

# -----------------------------------------------------------------------------
# Helpers
# -----------------------------------------------------------------------------
def format_timestamp_srt(seconds: float) -> str:
    millis = int(round(seconds * 1000))
    hrs = millis // 3600000
    millis %= 3600000
    mins = millis // 60000
    millis %= 60000
    secs = millis // 1000
    millis %= 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{millis:03d}"


def get_audio_duration(file_path: Path) -> float:
    cmd = [
        "ffprobe", "-v", "error", "-show_entries", "format=duration",
        "-of", "default=noprint_wrappers=1:nokey=1", str(file_path)
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    try:
        return float(res.stdout.strip())
    except Exception:
        import soundfile as sf
        info = sf.info(str(file_path))
        return float(info.duration)


def condition_audio_to_wav(input_path: Path, output_wav: Path) -> None:
    """Converts audio to 16kHz mono 16-bit PCM WAV across all CPU threads for optimal Whisper/PyAnnote processing."""
    cmd = [
        "ffmpeg", "-y", "-threads", "0", "-i", str(input_path),
        "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le",
        str(output_wav)
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    if res.returncode != 0:
        raise RuntimeError(f"FFmpeg audio conditioning failed: {res.stderr}")


def detect_silence_cut_points(wav_path: Path, max_chunk_sec: float = 4800.0) -> List[float]:
    """
    Detects natural silence intervals to split marathon audio without cutting words.
    Target chunk size: ~75 minutes (4500-5000s).
    """
    duration = get_audio_duration(wav_path)
    if duration <= max_chunk_sec:
        return []

    cmd = [
        "ffmpeg", "-i", str(wav_path),
        "-af", "silencedetect=noise=-30dB:d=1.2",
        "-f", "null", "-"
    ]
    res = subprocess.run(cmd, capture_output=True, text=True, errors="replace")
    output = res.stderr

    import re
    silence_starts = [float(m.group(1)) for m in re.finditer(r"silence_start:\s*([\d.]+)", output)]

    cut_points: List[float] = []
    current_target = max_chunk_sec

    while current_target < duration - 1200:
        candidates = [t for t in silence_starts if abs(t - current_target) < 600]
        if candidates:
            best_cut = min(candidates, key=lambda t: abs(t - current_target))
            cut_points.append(best_cut)
            current_target = best_cut + max_chunk_sec
        else:
            cut_points.append(current_target)
            current_target += max_chunk_sec

    return cut_points


def slice_audio_chunks(wav_path: Path, cut_points: List[float], temp_dir: Path) -> List[Tuple[float, float, Path]]:
    """Slices a marathon WAV into sequential sub-chunks."""
    duration = get_audio_duration(wav_path)
    boundaries = [0.0] + cut_points + [duration]
    chunks: List[Tuple[float, float, Path]] = []

    for i in range(len(boundaries) - 1):
        st = boundaries[i]
        et = boundaries[i + 1]
        length = et - st
        if length < 1.0:
            continue
        chunk_file = temp_dir / f"chunk_{i:03d}.wav"
        cmd = [
            "ffmpeg", "-y", "-ss", f"{st:.3f}", "-i", str(wav_path),
            "-t", f"{length:.3f}", "-c", "copy", str(chunk_file)
        ]
        subprocess.run(cmd, capture_output=True, check=True)
        chunks.append((st, et, chunk_file))

    return chunks


def extract_speaker_embedding(
    sb_classifier: Any,
    audio_data: Any,
    turns: List[Dict[str, Any]],
    device: str,
    sample_rate: int = 16000
) -> Optional[Any]:
    import torch
    import numpy as np

    valid_turns = [t for t in turns if 2.0 <= (t.get("end", 0) - t.get("start", 0)) <= 15.0]
    if not valid_turns:
        valid_turns = turns[:5]

    sample_slices = []
    for t in valid_turns[:8]:
        st_idx = int(t.get("start", 0) * sample_rate)
        end_idx = int(t.get("end", 0) * sample_rate)
        if end_idx > len(audio_data):
            end_idx = len(audio_data)
        slice_wav = audio_data[st_idx:end_idx]
        if len(slice_wav) < sample_rate * 1.5:
            continue
        peak = np.max(np.abs(slice_wav))
        if peak > 1e-6:
            slice_wav = slice_wav / peak
        sample_slices.append(slice_wav)

    if not sample_slices:
        return None

    embeddings = []
    for sw in sample_slices:
        tensor = torch.from_numpy(sw.astype(np.float32)).unsqueeze(0).to(device)
        with torch.no_grad():
            emb = sb_classifier.encode_batch(tensor).squeeze().cpu().numpy()
        norm = np.linalg.norm(emb)
        if norm > 1e-6:
            embeddings.append(emb / norm)

    if not embeddings:
        return None

    mean_emb = np.mean(embeddings, axis=0)
    mean_norm = np.linalg.norm(mean_emb)
    return (mean_emb / mean_norm) if mean_norm > 1e-6 else None


def extract_turn_embeddings_batch(
    sb_classifier: Any,
    audio_data: Any,
    turns: List[Dict[str, float]],
    device: str,
    sample_rate: int = 16000,
    min_dur: float = 1.8,
    max_dur: float = 12.0,
    batch_size: int = 64,
) -> Dict[int, Any]:
    """Extracts L2-normalized SpeechBrain ECAPA embeddings for all turns >= min_dur."""
    import numpy as np
    import torch

    items: List[Tuple[int, Any]] = []
    min_samples = int(sample_rate * min_dur)
    for idx, t in enumerate(turns):
        st = float(t.get("start", 0.0))
        et = float(t.get("end", 0.0))
        if (et - st) < min_dur:
            continue
        st_idx = max(0, int(st * sample_rate))
        end_idx = min(len(audio_data), int(min(et, st + max_dur) * sample_rate))
        if end_idx - st_idx < min_samples:
            continue
        slice_wav = audio_data[st_idx:end_idx]
        peak = float(np.max(np.abs(slice_wav)))
        if peak > 1e-6:
            slice_wav = slice_wav / peak
        items.append((idx, slice_wav.astype(np.float32)))

    if not items:
        return {}

    # Sort by length to minimize zero-padding per batch
    items.sort(key=lambda pair: len(pair[1]))
    vec_by_idx: Dict[int, np.ndarray] = {}

    for b_start in range(0, len(items), batch_size):
        batch = items[b_start:b_start + batch_size]
        max_len = max(len(w) for _, w in batch)
        batch_tensor = torch.zeros((len(batch), max_len), dtype=torch.float32, device=device)
        wav_lens = torch.zeros((len(batch),), dtype=torch.float32, device=device)
        for i, (_, w) in enumerate(batch):
            batch_tensor[i, :len(w)] = torch.from_numpy(w)
            wav_lens[i] = float(len(w)) / float(max_len)
        with torch.no_grad():
            embs = sb_classifier.encode_batch(batch_tensor, wav_lens).reshape(len(batch), -1).cpu().numpy()
        for (orig_idx, _), emb in zip(batch, embs):
            norm = float(np.linalg.norm(emb))
            if norm > 1e-6 and np.isfinite(emb).all():
                vec_by_idx[orig_idx] = (emb / norm).astype(np.float32)

    return vec_by_idx


def _extract_diar_turns(diar_segs: Any) -> List[Dict[str, Any]]:
    """Normalizes PyAnnote/WhisperX diarization output (DataFrame or list) into turn dicts."""
    turns: List[Dict[str, Any]] = []
    if diar_segs is None:
        return turns
    if hasattr(diar_segs, "iterrows"):
        for _, row in diar_segs.iterrows():
            try:
                st = float(row["start"])
                et = float(row["end"])
                spk = str(row["speaker"]).strip()
                if spk and et > st:
                    turns.append({"start": st, "end": et, "speaker": spk})
            except Exception:
                continue
    elif isinstance(diar_segs, list):
        for row in diar_segs:
            if not isinstance(row, dict):
                continue
            try:
                st = float(row.get("start", 0.0))
                et = float(row.get("end", 0.0))
                spk = str(row.get("speaker") or "").strip()
                if spk and et > st:
                    turns.append({"start": st, "end": et, "speaker": spk})
            except Exception:
                continue
    return turns


def _prepare_audio_chunks(
    work_dir: Path,
    audio_bytes: bytes = b"",
    audio_url: str = "",
) -> Tuple[float, List[Tuple[float, float, str]]]:
    """Downloads and conditions audio to 16kHz mono WAV chunks (runs on cheap CPU)."""
    work_dir.mkdir(parents=True, exist_ok=True)
    raw_audio_path = work_dir / "input_audio.bin"
    conditioned_wav = work_dir / "conditioned.wav"

    if audio_url and not audio_bytes:
        print(f"[*] [CPU] Downloading audio stream from URL: {audio_url}...")
        req = urllib.request.Request(audio_url, headers={"User-Agent": "SpacePipe-Modal-Transcribe"})
        with urllib.request.urlopen(req, timeout=600) as resp:
            audio_bytes = resp.read()

    if not audio_bytes:
        raise ValueError("No audio payload or URL provided for transcription.")

    raw_audio_path.write_bytes(audio_bytes)
    print(f"[*] [CPU] Conditioning audio ({len(audio_bytes) / (1024*1024):.1f} MB) via FFmpeg...")
    condition_audio_to_wav(raw_audio_path, conditioned_wav)
    raw_audio_path.unlink(missing_ok=True)

    total_duration = get_audio_duration(conditioned_wav)
    print(f"[✓] [CPU] Audio normalized: {total_duration:.1f}s ({total_duration/60:.1f} min)")

    cut_points = detect_silence_cut_points(conditioned_wav, max_chunk_sec=4800.0)
    if cut_points:
        chunks = slice_audio_chunks(conditioned_wav, cut_points, work_dir)
        conditioned_wav.unlink(missing_ok=True)
    else:
        single_chunk = work_dir / "chunk_000.wav"
        conditioned_wav.replace(single_chunk)
        chunks = [(0.0, total_duration, single_chunk)]

    manifest = [(float(st), float(et), str(p)) for st, et, p in chunks]
    print(f"[*] [CPU] Prepared {len(manifest)} WAV chunk(s) for GPU worker.")
    return total_duration, manifest


def _run_gpu_pipeline_on_chunks(
    chunk_manifest: List[Tuple[float, float, str]],
    total_duration: float,
    title: str = "Twitter Space",
    release_tag: str = "",
    host_handle: str = "",
    hf_token: str = "",
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    whisper_model_name: str = DEFAULT_WHISPER_MODEL,
    language: str = "en",
    vad_onset: float = 0.50,
) -> Dict[str, Any]:
    import torch
    import numpy as np
    import whisperx
    from speechbrain.inference.speaker import EncoderClassifier

    device = "cuda" if torch.cuda.is_available() else "cpu"
    if device == "cuda":
        torch.backends.cuda.matmul.allow_tf32 = True
        torch.backends.cudnn.allow_tf32 = True
    sb_device = "cuda:0" if device == "cuda" else "cpu"
    compute_type = "float16" if device == "cuda" else "int8"
    os.environ["HF_HOME"] = HF_CACHE
    os.environ["TORCH_HOME"] = TORCH_CACHE

    t_start = time.time()
    print(f"=======================================================")
    print(f"[*] SpacePipe Modal WhisperX: {title} ({release_tag or 'ad-hoc'})")
    print(f"    GPU: {torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'}")
    print(f"    Model: {whisper_model_name} ({compute_type}), Language: {language}")
    print(f"=======================================================")

    chunks = [(st, et, Path(p)) for st, et, p in chunk_manifest]
    print(f"[*] Processing in {len(chunks)} chunk(s)...")

    # 1. Load Whisper Model (preferring baked NVMe weights + in-VRAM warm container cache)
    whisper_dir = Path("/models/whisper")
    whisper_dir.mkdir(parents=True, exist_ok=True)
    baked_w_dir = Path("/opt/baked_models/whisper-large-v3-turbo")
    effective_w_name = (
        str(baked_w_dir)
        if whisper_model_name == "large-v3-turbo" and baked_w_dir.is_dir()
        else whisper_model_name
    )
    w_cache_key = f"whisper::{effective_w_name}::{compute_type}::{language}::{vad_onset}"
    model = _STUDIO_GPU_CACHE.get(w_cache_key)
    if model is None:
        print(f"[*] Loading WhisperX model ({effective_w_name}, language={language})...")
        model = whisperx.load_model(
            effective_w_name,
            device=device,
            compute_type=compute_type,
            download_root=str(whisper_dir),
            vad_options={"vad_onset": vad_onset},
            language=language
        )
        _STUDIO_GPU_CACHE[w_cache_key] = model

    # 2. Load Alignment Model
    align_cached = _STUDIO_GPU_CACHE.get("align_en")
    if align_cached is None:
        align_cached = whisperx.load_align_model(language_code="en", device=device)
        _STUDIO_GPU_CACHE["align_en"] = align_cached
    align_model, align_metadata = align_cached

    # 3. Load Diarization Pipeline (PyAnnote Community-1 via pyannote.audio 4.x with 3.1 fallback)
    active_hf_token = hf_token or os.environ.get("HF_TOKEN") or ""
    diar_model_id = os.environ.get("SPACEPIPE_DIARIZATION_MODEL", "pyannote/speaker-diarization-community-1")
    diarize_pipeline = _STUDIO_GPU_CACHE.get(f"diar::{diar_model_id}")
    if diarize_pipeline is None and active_hf_token:
        try:
            print(f"[*] Initializing PyAnnote neural diarization pipeline ({diar_model_id})...")
            from pyannote.audio import Pipeline as PyannotePipeline
            diarize_pipeline = PyannotePipeline.from_pretrained(diar_model_id, token=active_hf_token).to(torch.device(device))
            for _attr in ("segmentation_batch_size", "embedding_batch_size"):
                try:
                    setattr(diarize_pipeline, _attr, 32)
                except Exception:
                    pass
            _STUDIO_GPU_CACHE[f"diar::{diar_model_id}"] = diarize_pipeline
        except Exception as e:
            print(f"[!] Warning: PyAnnote {diar_model_id} init error ({e}); falling back to WhisperX DiarizationPipeline...")
            try:
                from whisperx.diarize import DiarizationPipeline
                try:
                    diarize_pipeline = DiarizationPipeline(token=active_hf_token, device=device)
                except TypeError:
                    diarize_pipeline = DiarizationPipeline(use_auth_token=active_hf_token, device=device)
                _STUDIO_GPU_CACHE[f"diar::{diar_model_id}"] = diarize_pipeline
            except Exception as e2:
                print(f"[!] Warning: PyAnnote fallback initialization error: {e2}")
    elif not active_hf_token:
        print("[!] Warning: No HF_TOKEN provided; skipping PyAnnote diarization.")

    # 4. Load SpeechBrain ECAPA-TDNN Classifier
    sb_classifier = _STUDIO_GPU_CACHE.get("ecapa")
    if sb_classifier is None:
        baked_sb_dir = Path("/opt/baked_models/spkrec-ecapa-voxceleb")
        sb_dir = Path("/models/speechbrain_cache")
        sb_dir.mkdir(parents=True, exist_ok=True)
        sb_src = str(baked_sb_dir) if baked_sb_dir.is_dir() else "speechbrain/spkrec-ecapa-voxceleb"
        sb_save = str(baked_sb_dir) if baked_sb_dir.is_dir() else str(sb_dir)
        print("[*] Initializing SpeechBrain ECAPA-TDNN speaker encoder...")
        sb_classifier = EncoderClassifier.from_hparams(
            source=sb_src,
            savedir=sb_save,
            run_opts={"device": sb_device}
        )
        _STUDIO_GPU_CACHE["ecapa"] = sb_classifier

    # Persist downloaded model weights across cold starts so GPU never re-downloads them
    cache_marker = Path(f"/models/.cached_{whisper_model_name.replace('/', '_')}")
    if not cache_marker.exists():
        try:
            cache_marker.write_text("cached", encoding="utf-8")
            models_vol.commit()
            print("[*] Committed model weights to spacepipe-transcribe-models Volume.")
        except Exception as vol_err:
            print(f"[!] Warning: Could not commit models volume: {vol_err}")

    from spacepipe_transcribe_core import (
        split_multi_turn_segments,
        resolve_unassigned_chunk_speaker,
        split_impure_chunk_clusters,
        reconcile_chunk_speakers,
        match_biometrics_1to1,
        normalize_pyannote_diarization,
        project_diarization_onto_segments,
        attach_overlap_metadata,
        subtract_crosstalk_intervals,
    )

    all_segments: List[Dict[str, Any]] = []
    chunk_speaker_embeddings: Dict[str, List[np.ndarray]] = {}

    # Process each chunk
    for c_idx, (offset_sec, end_sec, chunk_path) in enumerate(chunks, 1):
        print(f"\n--- Processing Chunk {c_idx}/{len(chunks)} ({offset_sec:.1f}s - {end_sec:.1f}s) ---")
        audio_arr = whisperx.load_audio(str(chunk_path))

        # High-throughput GPU batching (24 -> 16 -> 8 -> 4 on VRAM pressure)
        tx_res = None
        for _bs in (24, 16, 8, 4):
            try:
                tx_res = model.transcribe(audio_arr, batch_size=_bs, language=language)
                break
            except (torch.cuda.OutOfMemoryError, RuntimeError) as oom_err:
                if "out of memory" in str(oom_err).lower() and _bs > 4:
                    print(f"[!] Warning: CUDA VRAM pressure at batch_size={_bs}. Reclaiming cache and stepping down...")
                    import gc
                    gc.collect()
                    if torch.cuda.is_available():
                        torch.cuda.empty_cache()
                    continue
                raise
        assert tx_res is not None

        detected_lang = tx_res.get("language") or language or "en"

        # Align word timestamps
        try:
            if detected_lang != "en":
                cur_align_model, cur_meta = whisperx.load_align_model(language_code=detected_lang, device=device)
                aligned_res = whisperx.align(tx_res["segments"], cur_align_model, cur_meta, audio_arr, device)
            else:
                aligned_res = whisperx.align(tx_res["segments"], align_model, align_metadata, audio_arr, device)
        except Exception as align_err:
            print(f"[!] Word alignment for language '{detected_lang}' failed: {align_err}. Retrying with English aligner...")
            try:
                aligned_res = whisperx.align(tx_res["segments"], align_model, align_metadata, audio_arr, device)
            except Exception as fallback_err:
                print(f"[!] Alignment fallback also failed: {fallback_err}. Retaining unaligned segments.")
                aligned_res = tx_res

        # Split long multi-turn segments on natural pauses before word-level speaker assignment
        if aligned_res.get("segments"):
            aligned_res["segments"] = split_multi_turn_segments(
                aligned_res["segments"], max_dur=12.0, min_pause=0.35
            )

        # Diarize using Community-1 dual timelines:
        # - exclusive_speaker_diarization for clean single-speaker word alignment
        # - regular speaker_diarization for overlap metadata & crosstalk subtraction
        diar_turns: List[Dict[str, Any]] = []
        regular_diar_turns: List[Dict[str, Any]] = []
        if diarize_pipeline:
            try:
                diar_raw = diarize_pipeline(
                    {"waveform": torch.from_numpy(audio_arr).unsqueeze(0), "sample_rate": 16000}
                )
                dual = normalize_pyannote_diarization(diar_raw)
                diar_turns = dual["exclusive_turns"]
                regular_diar_turns = dual["regular_turns"]
                if diar_turns:
                    projected_segs = project_diarization_onto_segments(
                        aligned_res.get("segments", []), diar_turns
                    )
                    final_chunk_res = dict(aligned_res, segments=projected_segs)
                else:
                    final_chunk_res = aligned_res
            except Exception as e:
                print(f"[!] PyAnnote diarization failed on chunk {c_idx}: {e}")
                final_chunk_res = aligned_res
        else:
            final_chunk_res = aligned_res

        # Offset timestamps to global timeline & avoid dumping unattributed turns into SPEAKER_00
        chunk_segments = final_chunk_res.get("segments", [])
        local_turn_list: List[Dict[str, float]] = []
        for s in chunk_segments:
            local_start = float(s.get("start", 0.0))
            local_end = float(s.get("end", 0.0))
            local_turn_list.append({"start": local_start, "end": local_end})

            s["start"] = round(offset_sec + local_start, 2)
            s["end"] = round(offset_sec + local_end, 2)
            if "words" in s:
                for w in s["words"]:
                    if "start" in w and "end" in w:
                        w["start"] = round(offset_sec + float(w["start"]), 2)
                        w["end"] = round(offset_sec + float(w["end"]), 2)
                        w["confidence"] = round(float(w.get("score", 0.95)), 2)

            raw_local_spk = str(s.get("speaker") or "").strip()
            if not raw_local_spk:
                raw_local_spk = resolve_unassigned_chunk_speaker(
                    local_start, local_end, diar_turns, max_gap_sec=2.5
                )
            s["chunk_speaker"] = f"C{c_idx}_{raw_local_spk}"

        # Extract turn-level SpeechBrain embeddings & split impure PyAnnote clusters
        vec_by_idx = extract_turn_embeddings_batch(sb_classifier, audio_arr, local_turn_list, sb_device)
        chunk_segments, sub_embs = split_impure_chunk_clusters(
            chunk_segments,
            vec_by_idx,
            min_turns_to_split=4,
            distance_threshold=0.56,
            centroid_merge_sim=0.56,
        )
        for spk_id, emb in sub_embs.items():
            chunk_speaker_embeddings.setdefault(spk_id, []).append(emb)

        # Fallback embedding for clusters whose turns are only 1.5s-1.79s
        spk_turns_fallback: Dict[str, List[Dict[str, float]]] = {}
        for s in chunk_segments:
            spk_id = s["chunk_speaker"]
            if spk_id not in sub_embs:
                spk_turns_fallback.setdefault(spk_id, []).append({
                    "start": float(s["start"]) - offset_sec,
                    "end": float(s["end"]) - offset_sec,
                })
        for spk_id, turns in spk_turns_fallback.items():
            emb = extract_speaker_embedding(sb_classifier, audio_arr, turns, sb_device)
            if emb is not None:
                chunk_speaker_embeddings.setdefault(spk_id, []).append(emb)

        all_segments.extend(chunk_segments)

        # Free chunk tensors & clear PyTorch GPU cache to prevent VRAM fragmentation
        del audio_arr, tx_res, aligned_res, final_chunk_res
        import gc
        gc.collect()
        if torch.cuda.is_available():
            torch.cuda.empty_cache()

    # ---------------------------------------------------------------------
    # Global Cross-Chunk Speaker Clustering & Biometric Matching
    # ---------------------------------------------------------------------
    print("\n[*] Unifying speakers across chunks and matching biometric voiceprints...")
    mean_embeddings = {k: np.mean(v, axis=0) for k, v in chunk_speaker_embeddings.items()}
    turns = [{"speaker": s["chunk_speaker"], "start": s["start"], "end": s["end"]}
             for s in all_segments]
    reconciled, centroids = reconcile_chunk_speakers(turns, mean_embeddings)
    speaker_mapping = {t["raw_speaker"]: t["speaker"] for t in reconciled}
    biometric_matches = match_biometrics_1to1(centroids, enrolled_profiles or {})

    # ---------------------------------------------------------------------
    # Final Output Formatting
    # ---------------------------------------------------------------------
    final_segments = []
    srt_lines = []
    txt_lines = [f"=== TRANSCRIPT: {title} ===\n\n"]
    all_unique_speakers = set()

    for idx, seg in enumerate(all_segments, 1):
        raw_spk = seg.get("chunk_speaker", "")
        assigned_canonical = speaker_mapping.get(raw_spk, "Speaker 1")
        final_speaker_name = biometric_matches.get(assigned_canonical, assigned_canonical)
        all_unique_speakers.add(final_speaker_name)

        start = float(seg["start"])
        end = float(seg["end"])
        text = str(seg.get("text", "")).strip()

        words = []
        for w in seg.get("words", []):
            if "start" in w and "end" in w:
                words.append({
                    "word": str(w.get("word", "")).strip(),
                    "start": float(w["start"]),
                    "end": float(w["end"]),
                    "confidence": float(w.get("confidence", 0.95))
                })

        final_segments.append({
            "start": start,
            "end": end,
            "speaker": final_speaker_name,
            "raw_speaker": assigned_canonical,
            "chunk_speaker": raw_spk,
            "attribution": {"method": "acoustic" if assigned_canonical in biometric_matches else "diarization"},
            "text": text,
            "words": words
        })

        srt_lines.append(f"{idx}\n{format_timestamp_srt(start)} --> {format_timestamp_srt(end)}\n[{final_speaker_name}]: {text}\n")
        txt_lines.append(f"[{format_timestamp_srt(start)}] {final_speaker_name}: {text}\n")

    total_elapsed = time.time() - t_start
    print(f"\n[✓] Transcription Completed Successfully in {total_elapsed:.1f}s!")
    print(f"    • Total Segments: {len(final_segments)}")
    print(f"    • Identified Speakers: {sorted(list(all_unique_speakers))}")

    unmatched_centroids = {
        canonical: vec
        for canonical, vec in (centroids or {}).items()
        if canonical not in biometric_matches and isinstance(vec, list)
    }

    return {
        "title": title,
        "release_tag": release_tag,
        "duration_sec": total_duration,
        "speakers": sorted(list(all_unique_speakers)),
        "speaker_centroids": unmatched_centroids,
        "voice_matching": {
            "status": "completed" if enrolled_profiles else "no_profiles",
            "checked_profiles": len(enrolled_profiles or {}),
            "matched_speakers": sorted(set(biometric_matches.values())),
        },
        "segments": final_segments,
        "srt_content": "\n".join(srt_lines),
        "txt_content": "".join(txt_lines),
        "elapsed_sec": round(total_elapsed, 2)
    }


def _execute_transcription(
    audio_bytes: bytes = b"",
    audio_url: str = "",
    title: str = "Twitter Space",
    release_tag: str = "",
    host_handle: str = "",
    hf_token: str = "",
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    whisper_model_name: str = DEFAULT_WHISPER_MODEL,
    language: str = "en",
    vad_onset: float = 0.50,
) -> Dict[str, Any]:
    """Compatibility wrapper for local/in-process callers."""
    with tempfile.TemporaryDirectory() as temp_dir_str:
        total_duration, manifest = _prepare_audio_chunks(Path(temp_dir_str), audio_bytes=audio_bytes, audio_url=audio_url)
        return _run_gpu_pipeline_on_chunks(
            chunk_manifest=manifest,
            total_duration=total_duration,
            title=title,
            release_tag=release_tag,
            host_handle=host_handle,
            hf_token=hf_token,
            enrolled_profiles=enrolled_profiles,
            whisper_model_name=whisper_model_name,
            language=language,
            vad_onset=vad_onset,
        )


def _dispatch_cpu_then_gpu(
    audio_bytes: bytes = b"",
    audio_url: str = "",
    title: str = "Twitter Space",
    release_tag: str = "",
    host_handle: str = "",
    hf_token: str = "",
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    whisper_model_name: str = DEFAULT_WHISPER_MODEL,
    language: str = "en",
    vad_onset: float = 0.50,
) -> Dict[str, Any]:
    """Prepares audio chunks on CPU, runs GPU inference on L4/T4, and cleans up /jobs."""
    job_id = uuid.uuid4().hex[:12]
    job_dir = Path("/jobs") / job_id
    try:
        total_duration, manifest = _prepare_audio_chunks(job_dir, audio_bytes=audio_bytes, audio_url=audio_url)
        jobs_vol.commit()
        return _transcribe_chunks_gpu.remote(
            chunk_manifest=manifest,
            total_duration=total_duration,
            title=title,
            release_tag=release_tag,
            host_handle=host_handle,
            hf_token=hf_token,
            enrolled_profiles=enrolled_profiles,
            whisper_model_name=whisper_model_name,
            language=language,
            vad_onset=vad_onset,
        )
    finally:
        shutil.rmtree(job_dir, ignore_errors=True)
        try:
            jobs_vol.commit()
        except Exception:
            pass


# -----------------------------------------------------------------------------
# Modal Entrypoints & Endpoints
# -----------------------------------------------------------------------------
@app.function(
    image=transcribe_image,
    gpu=["L4", "A10G", "T4"],
    cpu=4.0,
    memory=16384,
    max_containers=32,
    timeout=3600,
    scaledown_window=20,
    volumes={"/models": models_vol, "/jobs": jobs_vol},
    secrets=[modal.Secret.from_name("spacepipe-secrets")]
)
def _transcribe_chunks_gpu(
    chunk_manifest: List[Tuple[float, float, str]],
    total_duration: float,
    title: str = "Twitter Space",
    release_tag: str = "",
    host_handle: str = "",
    hf_token: str = "",
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    whisper_model_name: str = DEFAULT_WHISPER_MODEL,
    language: str = "en",
    vad_onset: float = 0.50,
) -> Dict[str, Any]:
    try:
        jobs_vol.reload()
    except Exception as e:
        print(f"[!] Warning: jobs_vol.reload() failed: {e}")
    try:
        models_vol.reload()
    except Exception as e:
        print(f"[!] Warning: models_vol.reload() failed: {e}")
    return _run_gpu_pipeline_on_chunks(
        chunk_manifest=chunk_manifest,
        total_duration=total_duration,
        title=title,
        release_tag=release_tag,
        host_handle=host_handle,
        hf_token=hf_token,
        enrolled_profiles=enrolled_profiles,
        whisper_model_name=whisper_model_name,
        language=language,
        vad_onset=vad_onset,
    )


@app.function(
    image=transcribe_image,
    cpu=8.0,
    memory=8192,
    max_containers=32,
    timeout=3600,
    scaledown_window=20,
    volumes={"/jobs": jobs_vol},
    secrets=[modal.Secret.from_name("spacepipe-secrets")]
)
def transcribe_job(
    audio_bytes: bytes = b"",
    audio_url: str = "",
    title: str = "Twitter Space",
    release_tag: str = "",
    host_handle: str = "",
    hf_token: str = "",
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    whisper_model_name: str = DEFAULT_WHISPER_MODEL,
    language: str = "en",
    vad_onset: float = 0.50,
) -> Dict[str, Any]:
    return _dispatch_cpu_then_gpu(
        audio_bytes=audio_bytes,
        audio_url=audio_url,
        title=title,
        release_tag=release_tag,
        host_handle=host_handle,
        hf_token=hf_token,
        enrolled_profiles=enrolled_profiles,
        whisper_model_name=whisper_model_name,
        language=language,
        vad_onset=vad_onset,
    )


@app.function(
    image=transcribe_image,
    cpu=8.0,
    memory=8192,
    max_containers=32,
    timeout=3600,
    scaledown_window=20,
    volumes={"/jobs": jobs_vol},
    secrets=[modal.Secret.from_name("spacepipe-secrets")]
)
@modal.fastapi_endpoint(method="POST")
def transcribe_endpoint(payload: Dict[str, Any]) -> Dict[str, Any]:
    audio_url = payload.get("audio_url")
    audio_base64 = payload.get("audio_base64")
    title = payload.get("title") or "Twitter Space"
    release_tag = payload.get("release_tag") or ""
    host_handle = payload.get("host_handle") or ""
    hf_token = payload.get("hf_token") or os.environ.get("HF_TOKEN") or ""
    language = payload.get("language") or "en"
    whisper_model_name = payload.get("whisper_model_name") or DEFAULT_WHISPER_MODEL
    enrolled_profiles = payload.get("enrolled_profiles")

    if not enrolled_profiles:
        try:
            url = "https://raw.githubusercontent.com/aiandbotsgalore/copy-spaces-to-youtube-pipeline/master/voice_profiles.json"
            req = urllib.request.Request(url, headers={"User-Agent": "SpacePipe-Modal-Transcribe"})
            with urllib.request.urlopen(req, timeout=10) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                enrolled_profiles = data.get("profiles", {})
        except Exception as e:
            print(f"[!] Warning: Could not fetch default voice_profiles.json: {e}")

    if audio_url:
        print(f"[*] Processing audio from URL: {audio_url}")
        return _dispatch_cpu_then_gpu(
            audio_url=audio_url,
            title=title,
            release_tag=release_tag,
            host_handle=host_handle,
            hf_token=hf_token,
            enrolled_profiles=enrolled_profiles,
            whisper_model_name=whisper_model_name,
            language=language
        )
    elif audio_base64:
        clean_b64 = audio_base64.split(",")[-1] if "," in audio_base64 else audio_base64
        audio_bytes = base64.b64decode(clean_b64)
    else:
        return {"error": "Either audio_url or audio_base64 must be provided in request payload."}

    if not audio_bytes:
        return {"error": "Audio payload was empty."}

    return _dispatch_cpu_then_gpu(
        audio_bytes=audio_bytes,
        title=title,
        release_tag=release_tag,
        host_handle=host_handle,
        hf_token=hf_token,
        enrolled_profiles=enrolled_profiles,
        whisper_model_name=whisper_model_name,
        language=language
    )


@app.function(
    image=transcribe_image,
    gpu="T4",
    volumes={"/models": models_vol, "/jobs": jobs_vol},
    secrets=[modal.Secret.from_name("spacepipe-secrets")],
    timeout=300,
)
def enhance_passage_gpu(
    episode_tag: str,
    audio_url: str,
    start_sec: float,
    end_sec: float,
    context_pad_sec: float = 15.0,
    original_segments: Optional[List[Dict[str, Any]]] = None,
    voice_profiles: Optional[Dict[str, Any]] = None,
    cache_key: str = "",
    force_refresh: bool = False,
    model_versions: Optional[Dict[str, str]] = None,
) -> Dict[str, Any]:
    """
    Cloud-independent Selective Evidence Enhancement worker (Modal T4).
    Runs dual-engine ASR (Parakeet TDT + Whisper large-v3-turbo), Pyannote Community-1
    dual-timeline diarization (regular overlaps + exclusive turns), and ranked voiceprint
    scoring — with persistent Volume caching so reopening costs 0 GPU seconds.
    """
    import numpy as np
    import soundfile as sf
    import torch
    from faster_whisper import WhisperModel
    from pyannote.audio import Pipeline as PyannotePipeline
    from speechbrain.inference.speaker import EncoderClassifier

    sys.path.insert(0, "/root")
    from spacepipe_transcribe_core import (
        ECAPA_MODEL_ID,
        extract_profile_embedding,
        normalize_pyannote_diarization,
        subtract_crosstalk_intervals,
        transcribe_pcm_parakeet_vad,
    )
    from evidence_enhancement import (
        diff_dual_transcripts,
        load_cached_enhancement,
        save_cached_enhancement,
    )

    cache_dir = Path("/jobs/evidence_enhancements")
    if cache_key and not force_refresh:
        jobs_vol.reload()
        cached = load_cached_enhancement(cache_dir, cache_key)
        if cached is not None:
            return cached

    ctx_start = max(0.0, float(start_sec) - max(0.0, float(context_pad_sec)))
    ctx_end = float(end_sec) + max(0.0, float(context_pad_sec))
    dur = ctx_end - ctx_start
    if dur <= 0 or dur > 240.0:
        return {"error": "Passage window (including context padding) must be in (0, 240] seconds."}

    with tempfile.TemporaryDirectory(prefix="sp_enh_") as td:
        wav_path = Path(td) / "passage.wav"
        subprocess.run([
            "ffmpeg", "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
            "-ss", f"{ctx_start:.3f}", "-i", audio_url, "-t", f"{dur:.3f}",
            "-vn", "-ar", "16000", "-ac", "1", "-c:a", "pcm_s16le", str(wav_path),
        ], check=True)
        audio_data, sr = sf.read(str(wav_path), dtype="float32")
        if audio_data.ndim > 1:
            audio_data = np.mean(audio_data, axis=1).astype(np.float32)

        # 1. Dual ASR: Whisper large-v3-turbo + Parakeet TDT
        wm = WhisperModel("large-v3-turbo", device="cuda", compute_type="float16", download_root="/models/whisper_cache")
        w_segs = [
            {"start": round(ctx_start + float(s.start), 3), "end": round(ctx_start + float(s.end), 3), "text": (s.text or "").strip()}
            for s in wm.transcribe(audio_data, beam_size=5, word_timestamps=True, vad_filter=True)[0]
            if (s.text or "").strip()
        ]
        del wm
        torch.cuda.empty_cache()

        pk_model = (model_versions or {}).get("parakeet") or "nemo-parakeet-tdt-0.6b-v2"
        p_segs = transcribe_pcm_parakeet_vad(audio_data, model_name=pk_model, time_offset=ctx_start, vad_chunk_max_sec=180.0)
        p_text = " ".join(s["text"] for s in p_segs if s.get("text")).strip()
        w_text = " ".join(s["text"] for s in w_segs if s.get("text")).strip()
        orig_text = " ".join((s.get("text") or "").strip() for s in (original_segments or [])).strip()
        diff_res = diff_dual_transcripts(parakeet_text=p_text, whisper_text=w_text, original_text=orig_text)

        # 2. Pyannote Community-1 dual-timeline diarization
        hf_tok = os.environ.get("HF_TOKEN") or ""
        diar_model = (model_versions or {}).get("diarization") or "pyannote/speaker-diarization-community-1"
        pipe = PyannotePipeline.from_pretrained(diar_model, token=hf_tok).to(torch.device("cuda"))
        diar_raw = pipe({"waveform": torch.from_numpy(audio_data).unsqueeze(0), "sample_rate": sr}, min_speakers=1, max_speakers=10)
        dual = normalize_pyannote_diarization(diar_raw)
        del pipe
        torch.cuda.empty_cache()

        # 3. Ranked voiceprint candidate audit (strictly model-locked; never compares cross-model vectors)
        profiles = (voice_profiles or {}).get("profiles", voice_profiles or {})
        active_vp_model = ECAPA_MODEL_ID
        sb = EncoderClassifier.from_hparams(source=active_vp_model, savedir="/models/speechbrain_cache", run_opts={"device": "cuda"})
        clean_ivs = subtract_crosstalk_intervals(dual["regular_turns"], min_duration_sec=2.0)
        spk_embs: Dict[str, List[np.ndarray]] = {}
        for iv in clean_ivs:
            sl = audio_data[int(iv["start"] * sr): int(iv["end"] * sr)]
            if len(sl) < int(2.0 * sr):
                continue
            with torch.no_grad():
                v = sb.encode_batch(torch.from_numpy(sl).unsqueeze(0).to("cuda")).squeeze().detach().cpu().numpy().astype(np.float32)
            spk_embs.setdefault(iv["speaker"], []).append(v)

        speaker_candidates: Dict[str, Any] = {}
        for cid, vecs in spk_embs.items():
            c_vec = np.mean(np.stack(vecs, axis=0), axis=0)
            c_norm = float(np.linalg.norm(c_vec))
            ranked = []
            if c_norm > 1e-6 and isinstance(profiles, dict):
                c_unit = c_vec / c_norm
                for pname, pdata in profiles.items():
                    p_unit = extract_profile_embedding(
                        pdata,
                        expected_embedding_model=active_vp_model,
                        require_verified=True,
                    )
                    if p_unit is not None and p_unit.shape == c_unit.shape:
                        ranked.append((pname, round(float(np.dot(c_unit, p_unit)), 4)))
            ranked.sort(key=lambda x: -x[1])
            top1 = ranked[0] if ranked else ("Unknown", 0.0)
            top2 = ranked[1] if len(ranked) > 1 else ("Unknown", 0.0)
            speaker_candidates[cid] = {
                "top_candidate": top1[0],
                "top_similarity": top1[1],
                "margin": round(top1[1] - top2[1], 4),
                "alternatives": [{"speaker": n, "similarity": s} for n, s in ranked[:3]],
            }

        def _shift(turns_list):
            return [{**t, "start": round(ctx_start + float(t["start"]), 3), "end": round(ctx_start + float(t["end"]), 3)} for t in turns_list]

        result = {
            "status": "success",
            "cache_hit": False,
            "cache_key": cache_key,
            "episode_tag": episode_tag,
            "audio_url": audio_url,
            "passage_bounds": {
                "start_sec": float(start_sec),
                "end_sec": float(end_sec),
                "context_start_sec": ctx_start,
                "context_end_sec": ctx_end,
            },
            "model_versions": model_versions or {},
            "original_segments_preserved": original_segments or [],
            "asr_comparison": {
                "parakeet": p_segs,
                "parakeet_text": p_text,
                "whisper": w_segs,
                "whisper_text": w_text,
                "diff": diff_res,
            },
            "diarization_and_speakers": {
                "diarization_model": diar_model,
                "exclusive_turns": _shift(dual["exclusive_turns"]),
                "regular_turns": _shift(dual["regular_turns"]),
                "overlaps": _shift(dual["overlaps"]),
                "speaker_candidates": speaker_candidates,
            },
        }
        if cache_key:
            save_cached_enhancement(cache_dir, cache_key, result)
            jobs_vol.commit()
        return result


ALLOWED_ENHANCE_HOSTS = {
    "github.com",
    "objects.githubusercontent.com",
    "raw.githubusercontent.com",
    "release-assets.githubusercontent.com",
    "huggingface.co",
    "cdn-lfs.huggingface.co",
    "archive.org",
    "cf-ipfs.com",
}


def _validate_enhance_audio_url(url: str) -> str:
    import urllib.parse
    parsed = urllib.parse.urlparse(url)
    if parsed.scheme != "https":
        raise ValueError("audio_url must use https")
    host = (parsed.hostname or "").lower()
    if not host:
        raise ValueError("audio_url missing hostname")
    if host in ALLOWED_ENHANCE_HOSTS or host.endswith(".r2.dev") or host.endswith(".githubusercontent.com"):
        return url
    raise ValueError(f"Host '{host}' is not on the SpacePipe audio allowlist")


try:
    from fastapi import Header as _FastAPIHeader
except ImportError:
    def _FastAPIHeader(default=None):
        return default


@app.function(
    image=transcribe_image,
    volumes={"/jobs": jobs_vol},
    secrets=[
        modal.Secret.from_name("spacepipe-secrets"),
        modal.Secret.from_name("spacepipe-api-auth"),
    ],
    timeout=320,
)
@modal.fastapi_endpoint(method="POST")
def enhance_passage_web(
    request: Dict[str, Any],
    authorization: Optional[str] = _FastAPIHeader(default=None),
) -> Dict[str, Any]:
    """
    Authenticated Cloud HTTPS Fallback API for Selective Evidence Enhancement.
    Protected by fail-closed SPACE_API_KEY verification and an HTTPS host allowlist
    so unauthorized callers cannot consume Modal credits.
    """
    import hmac
    from fastapi import HTTPException

    expected_key = (os.environ.get("SPACE_API_KEY") or "").strip()
    if not expected_key:
        raise HTTPException(status_code=503, detail="SPACE_API_KEY is not configured on Modal service")

    provided_key = ""
    if authorization and authorization.lower().startswith("bearer "):
        provided_key = authorization[7:].strip()
    elif isinstance(request, dict) and request.get("api_key"):
        provided_key = str(request.get("api_key")).strip()

    if not provided_key or not hmac.compare_digest(provided_key, expected_key):
        raise HTTPException(status_code=401, detail="Unauthorized: invalid or missing SPACE_API_KEY")

    audio_url = str(request.get("audio_url") or "").strip()
    if not audio_url:
        raise HTTPException(status_code=400, detail="audio_url is required")
    try:
        _validate_enhance_audio_url(audio_url)
    except ValueError as exc:
        raise HTTPException(status_code=403, detail=str(exc))

    return enhance_passage_gpu.remote(
        episode_tag=str(request.get("episode_tag") or ""),
        audio_url=audio_url,
        start_sec=float(request.get("start_sec", 0.0)),
        end_sec=float(request.get("end_sec", 30.0)),
        context_pad_sec=float(request.get("context_pad_sec", 15.0)),
        original_segments=request.get("original_segments") or [],
        voice_profiles=request.get("voice_profiles") or {},
        cache_key=str(request.get("cache_key") or ""),
        force_refresh=bool(request.get("force_refresh", False)),
        model_versions=request.get("model_versions") or {},
    )


@app.local_entrypoint()
def main(
    audio: str = r"public\speaker_samples\Logan\master_reference.wav",
    title: str = "Test Audio",
    output: str = r"public\output\test_modal_transcript.json",
):
    print("=== Modal Transcribe Local Test Trigger ===")
    if not os.path.exists(audio):
        raise FileNotFoundError(f"Audio file not found: {audio}")

    with open(audio, "rb") as f:
        audio_bytes = f.read()

    profiles = {}
    vp_path = Path("voice_profiles.json")
    if vp_path.exists():
        with open(vp_path, "r", encoding="utf-8") as f:
            profiles = json.load(f).get("profiles", {})

    print(f"[*] Dispatching to Modal GPU worker...")
    res = transcribe_job.remote(
        audio_bytes=audio_bytes,
        title=title,
        release_tag="test_tag",
        host_handle="loganblack",
        enrolled_profiles=profiles
    )

    out_path = Path(output)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    with open(out_path, "w", encoding="utf-8") as f:
        json.dump(res, f, indent=2)

    print(f"[✓] Success! Saved output to: {out_path.resolve()}")
    print(f"    Duration: {res.get('duration_sec')}s, Elapsed: {res.get('elapsed_sec')}s")
    print(f"    Speakers: {res.get('speakers')}")
    print(f"    Segments: {len(res.get('segments', []))}")
