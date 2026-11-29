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
import json
import time
import shutil
import socket
import argparse
import tempfile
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


def _prefetch_and_decode_part(url: str, part_idx: int, token: Optional[str]) -> Tuple[Any, float, Path]:
    """
    Downloads one MP3 part to a temp file, decodes once into 16kHz mono float32 PCM,
    deletes the MP3 immediately to protect RAM/disk, and returns (pcm_array, exact_sec, tmp_mp3_copy_or_wav_path).
    Wait: resolves acoustic matching directly from a temporary WAV slice dir if needed, cleaning up afterward.
    """
    tmp_dir = Path(tempfile.mkdtemp(prefix=f"sp_gpu_p{part_idx}_"))
    mp3_path = tmp_dir / f"part_{part_idx}.mp3"
    headers = {"User-Agent": "SpacePipe-GPUWorker"}
    if token:
        headers["Authorization"] = f"token {token}"

    try:
        with requests.get(url, headers=headers, stream=True, timeout=300) as resp:
            resp.raise_for_status()
            with open(mp3_path, "wb") as f_out:
                for chunk in resp.iter_content(chunk_size=1048576):
                    if chunk:
                        f_out.write(chunk)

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
) -> List[Dict[str, Any]]:
    """
    Matches generic Speaker N clusters from an in-memory 16kHz float32 array against verified voice profiles,
    extracting only the tiny selected representative slices cleanly without writing full multi-hour WAVs.
    """
    profiles = client_mod.load_verified_voice_profiles()
    if not profiles:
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
    )
    for orig_s, res_s in zip(segments, resolved_rel):
        new_spk = res_s.get("speaker", orig_s.get("speaker"))
        orig_s["speaker"] = new_spk
        orig_s["raw_speaker"] = res_s.get("raw_speaker", new_spk)
        if res_s.get("attribution"):
            orig_s["attribution"] = res_s["attribution"]
        for w in (orig_s.get("words") or []):
            w["speaker"] = new_spk
    return segments


def process_episode_gpu(
    tag: str,
    repo: str,
    token: Optional[str],
    whisper_model: Any,
    worker_id: str,
    skip_lock: bool = False,
) -> bool:
    """Claims lock, transcribes/diarizes all parts with 1-ahead prefetch & checkpoints, uploads final assets."""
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
            client_mod.release_lock_and_checkpoints(repo, tag, token=token)
        return False

    # Preserve any prior human-verified annotations if this release already had transcript JSON
    prior_segments = client_mod._download_existing_release_segments(details, tag)

    all_segments: List[Dict[str, Any]] = []
    cumulative_offset = 0.0
    total_parts = len(audio_urls)

    # Identify first un-checkpointed part so prefetch starts cleanly
    part_checkpoints: Dict[int, Optional[Dict[str, Any]]] = {}
    for p_idx in range(1, total_parts + 1):
        part_checkpoints[p_idx] = client_mod.load_part_checkpoint(repo, tag, p_idx, token=token)

    try:
        with ThreadPoolExecutor(max_workers=1) as pool:
            next_future = None
            first_needed = next((i for i in range(1, total_parts + 1) if not part_checkpoints.get(i)), None)
            if first_needed is not None:
                next_future = pool.submit(_prefetch_and_decode_part, audio_urls[first_needed - 1], first_needed, token)

            for p_idx in range(1, total_parts + 1):
                ckpt = part_checkpoints.get(p_idx)
                if ckpt and isinstance(ckpt.get("segments"), list):
                    p_segs = ckpt["segments"]
                    p_dur = float(ckpt.get("duration_sec") or 0.0)
                    print(f"  [↻] Resumed {tag} Part {p_idx}/{total_parts} from cloud checkpoint ({len(p_segs)} segs, {p_dur:.1f}s)", flush=True)
                    all_segments.extend(p_segs)
                    cumulative_offset += p_dur
                    continue

                if next_future is None:
                    next_future = pool.submit(_prefetch_and_decode_part, audio_urls[p_idx - 1], p_idx, token)

                pcm_array, exact_sec, tmp_part_dir = next_future.result()
                next_future = None

                # Prefetch strictly AT MOST 1 part ahead (Part N+1) while GPU processes Part N
                next_needed = next((j for j in range(p_idx + 1, total_parts + 1) if not part_checkpoints.get(j)), None)
                if next_needed is not None:
                    next_future = pool.submit(_prefetch_and_decode_part, audio_urls[next_needed - 1], next_needed, token)

                try:
                    print(f"  [*] [{tag}] GPU transcribing & diarizing Part {p_idx}/{total_parts} ({exact_sec:.1f}s PCM, offset={cumulative_offset:.1f}s)...", flush=True)
                    part_segs, _ = diar_mod.transcribe_pcm_array_whisper(
                        decoded_audio=pcm_array,
                        audio_label=f"{tag}_part{p_idx}",
                        time_offset=cumulative_offset,
                        cached_model=whisper_model,
                    )
                    part_segs = _match_part_speakers_in_memory(part_segs, pcm_array, cumulative_offset, title)
                    all_segments.extend(part_segs)
                    cumulative_offset += exact_sec
                    client_mod.upload_part_checkpoint(repo, tag, p_idx, part_segs, exact_sec, token=token)
                finally:
                    del pcm_array
                    shutil.rmtree(tmp_part_dir, ignore_errors=True)
                    gc.collect()

        if prior_segments:
            all_segments = preserve_verified_by_iou(prior_segments, all_segments, iou_threshold=0.80)
        align_raw_speaker_tags(all_segments)

        # Release-first upload (.json, .srt, .txt) — zero git push races
        safe_stem = re.sub(r"[^a-zA-Z0-9._-]", "_", title).strip("_") or tag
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

            payload = {
                "title": title,
                "release_tag": tag,
                "audio_url": audio_urls[0],
                "duration_seconds": round(cumulative_offset, 2),
                "model": f"faster-whisper/{os.environ.get('WHISPER_MODEL', 'large-v3-turbo')}",
                "diarization_method": "speechbrain_ecapa_tdnn_gpu",
                "speakers_detected": ordered_spks,
                "speaker_talk_time": talk_time,
                "segments": all_segments,
            }
            json_p.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
            srt_p.write_text(client_mod.generate_srt_content(all_segments), encoding="utf-8")
            txt_p.write_text(client_mod.generate_txt_content(all_segments), encoding="utf-8")

            client_mod.clobber_upload_to_github_release(repo, tag, [json_p, srt_p, txt_p], token=token)
            print(f"[✓] Uploaded release-first transcript for {tag}: {len(all_segments)} segments, speakers={ordered_spks}", flush=True)

        client_mod.release_lock_and_checkpoints(repo, tag, token=token)
        diar_mod._clear_speechbrain_encoders()
        return True
    except Exception as exc:
        import traceback
        process_episode_gpu.last_error = str(exc)
        print(f"[!] Episode {tag} failed: {exc}", flush=True)
        traceback.print_exc()
        # Keep part checkpoints for resume; release only lock on clean failure so retry can pick up
        client_mod.delete_release_asset_by_name(repo, tag, ".transcribing.lock", token=token)
        diar_mod._clear_speechbrain_encoders()
        return False


def main():
    run_started = time.monotonic()
    parser = argparse.ArgumentParser(description="SpacePipe Unified Cloud GPU Batch Worker (Kaggle T4 x2 / Colab T4)")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    parser.add_argument("--limit", type=int, default=10, help="Max episodes per worker shard (0 for all)")
    parser.add_argument("--tags", type=str, default="", help="Comma-separated release tags (e.g. canary)")
    parser.add_argument("--since", type=str, default="2026-10-27")
    parser.add_argument("--include-music-loops", action="store_true")
    parser.add_argument("--shard-index", type=int, default=0)
    parser.add_argument("--num-shards", type=int, default=1)
    parser.add_argument("--max-hours", type=float, default=float(os.environ.get("KAGGLE_MAX_HOURS", "9.0")), help="Graceful wall-clock cutoff in hours (0 to disable)")
    parser.add_argument("--dual-gpu", action="store_true", help="Spawn 2 parallel shard workers across CUDA_VISIBLE_DEVICES=0,1")
    parser.add_argument("--allow-cpu", action="store_true", help="Allow CPU mode for unit smoke tests")
    args = parser.parse_args()

    token = os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")

    if args.dual_gpu and not args.allow_cpu:
        import torch
        n_gpus = torch.cuda.device_count() if torch.cuda.is_available() else 0
        if n_gpus >= 2:
            print(f"[⚡] Dual-GPU mode active ({n_gpus} GPUs detected). Launching 2 parallel sharded workers...", flush=True)
            procs = []
            for gpu_idx in (0, 1):
                child_env = {**os.environ, "CUDA_VISIBLE_DEVICES": str(gpu_idx)}
                cmd = [
                    sys.executable, __file__,
                    "--repo", args.repo,
                    "--limit", str(args.limit),
                    "--since", args.since,
                    "--max-hours", str(args.max_hours),
                    "--shard-index", str(gpu_idx),
                    "--num-shards", "2",
                ]
                if args.tags:
                    cmd.extend(["--tags", args.tags])
                if args.include_music_loops:
                    cmd.append("--include-music-loops")
                procs.append(subprocess.Popen(cmd, env=child_env))
            exit_codes = [p.wait() for p in procs]
            if any(rc != 0 for rc in exit_codes):
                sys.exit(1)
            return

    run_worker_smoke_test(require_cuda=not args.allow_cpu)

    releases = queue_mod.fetch_all_releases(args.repo, token)
    analysis = queue_mod.analyze_releases(releases, since_date=args.since)

    explicit_tags = [t.strip() for t in (args.tags or "").split(",") if t.strip()]
    if explicit_tags:
        by_tag = {item["tag"]: item for item in (analysis["untranscribed"] + analysis["transcribed"])}
        queue = [by_tag[t] for t in explicit_tags if t in by_tag]
    else:
        recent = analysis.get("recent_untranscribed", [])
        base_queue = list(recent) if recent else list(analysis["untranscribed"])
        queue = [
            i for i in base_queue
            if (args.include_music_loops or not i.get("is_music_loop")) and not i.get("is_locked")
        ]

    if args.num_shards > 1:
        queue = [item for i, item in enumerate(queue) if (i % args.num_shards) == args.shard_index]

    target_items = queue if args.limit <= 0 else queue[:args.limit]
    if not target_items:
        print(f"[✓] Shard {args.shard_index}/{args.num_shards}: 0 episodes to process.", flush=True)
        return

    import torch
    device = "cuda" if torch.cuda.is_available() else "cpu"
    whisper_model = load_batched_whisper_model(device=device)
    worker_id = f"{socket.gethostname()}-gpu{os.environ.get('CUDA_VISIBLE_DEVICES', '0')}-pid{os.getpid()}"

    succeeded = 0
    attempted = 0
    max_seconds = max(0.0, float(args.max_hours or 0.0) * 3600.0)
    for idx, item in enumerate(target_items, 1):
        elapsed = time.monotonic() - run_started
        if max_seconds > 0 and elapsed >= max_seconds:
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
        if process_episode_gpu(item["tag"], args.repo, token, whisper_model, worker_id=worker_id):
            succeeded += 1
        else:
            last_err = getattr(process_episode_gpu, "last_error", "").lower()
            if device == "cuda" and ("cuda" in last_err or "out of memory" in last_err):
                print("[*] Resetting CUDA WhisperModel after GPU error so subsequent episodes run cleanly...", flush=True)
                try:
                    del whisper_model
                except Exception:
                    pass
                diar_mod._clear_speechbrain_encoders()
                whisper_model = load_batched_whisper_model(device=device)

    print(f"\n[✓] Shard {args.shard_index} finished: {succeeded}/{attempted} attempted ({len(target_items)} queued).", flush=True)
    if attempted > 0 and succeeded == 0:
        sys.exit(1)


if __name__ == "__main__":
    main()
