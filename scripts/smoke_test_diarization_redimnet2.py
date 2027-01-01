#!/usr/bin/env python3
"""
scripts/smoke_test_diarization_redimnet2.py

Stage 1 RTX 4060 Ti / CUDA smoke test for SpacePipe's upgraded diarization & voiceprint path:
  1. Verifies CUDA + HF_TOKEN + pyannote/speaker-diarization-community-1 access + audio decoding.
  2. Runs the actual worker path in FP32 FIRST, then mixed precision (FP16), comparing:
     - Exclusive vs regular turn counts and overlap intervals
     - Frame-level speaker agreement between FP32 and FP16
     - Wall-clock runtime and peak GPU VRAM (allocated + reserved)
  3. Verifies regular-timeline crosstalk subtraction (>= 2.0s) + ReDimNet2 cluster-level
     L2-normalized embeddings + 3-tier cosine matching + UNKNOWN_XX schema compliance.
  4. Never mutates production voice_profiles.json or transcript files.

Usage:
    .cache/cuda-diar-venv/Scripts/python.exe scripts/smoke_test_diarization_redimnet2.py \\
        --audio public/candidate_samples/shane_show_intro_first_minutes.mp3 \\
        --max-sec 90 --variant b6
"""

from __future__ import annotations

import argparse
import gc
import json
import os
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
for p in (str(REPO_ROOT), str(REPO_ROOT / "spaces" / "zerogpu-transcriber"), str(REPO_ROOT / "scripts")):
    if p not in sys.path:
        sys.path.insert(0, p)

import spacepipe_transcribe_core as core


def load_local_env() -> None:
    for fn in (".env.local", ".env"):
        p = REPO_ROOT / fn
        if not p.exists():
            continue
        for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
            s = line.strip()
            if s and not s.startswith("#") and "=" in s:
                k, v = s.split("=", 1)
                os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))


def _frame_label_agreement(
    turns_a: List[Dict[str, Any]],
    turns_b: List[Dict[str, Any]],
    duration_sec: float,
    step_sec: float = 0.05,
) -> Dict[str, Any]:
    """Computes best-aligned frame agreement between two exclusive diarization timelines."""
    n = max(1, int(round(duration_sec / step_sec)))
    grid_a = ["__SIL__"] * n
    grid_b = ["__SIL__"] * n
    for t in turns_a:
        i0 = max(0, int(round(float(t["start"]) / step_sec)))
        i1 = min(n, int(round(float(t["end"]) / step_sec)))
        for i in range(i0, i1):
            grid_a[i] = str(t["speaker"])
    for t in turns_b:
        i0 = max(0, int(round(float(t["start"]) / step_sec)))
        i1 = min(n, int(round(float(t["end"]) / step_sec)))
        for i in range(i0, i1):
            grid_b[i] = str(t["speaker"])

    # Greedy 1-to-1 label alignment between A and B speaker IDs
    co: Dict[Tuple[str, str], int] = {}
    for a, b in zip(grid_a, grid_b):
        if a != "__SIL__" and b != "__SIL__":
            co[(a, b)] = co.get((a, b), 0) + 1
    mapping: Dict[str, str] = {"__SIL__": "__SIL__"}
    used_b = set()
    for (a, b), _cnt in sorted(co.items(), key=lambda kv: kv[1], reverse=True):
        if a not in mapping and b not in used_b:
            mapping[a] = b
            used_b.add(b)

    total_agree = sum(1 for a, b in zip(grid_a, grid_b) if mapping.get(a, a) == b)
    speech_frames = sum(1 for a, b in zip(grid_a, grid_b) if a != "__SIL__" or b != "__SIL__")
    speech_agree = sum(
        1 for a, b in zip(grid_a, grid_b)
        if (a != "__SIL__" or b != "__SIL__") and mapping.get(a, a) == b
    )
    return {
        "all_frame_agreement": round(total_agree / float(n), 4),
        "speech_frame_agreement": round(speech_agree / float(max(1, speech_frames)), 4),
        "label_mapping": {k: v for k, v in mapping.items() if k != "__SIL__"},
    }


def _run_pyannote_pass(
    pipeline: Any,
    audio_data: np.ndarray,
    sr: int,
    device: str,
    use_fp16: bool,
) -> Dict[str, Any]:
    import torch

    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()
        torch.cuda.reset_peak_memory_stats()

    waveform = torch.from_numpy(audio_data).unsqueeze(0)
    diar_input = {"waveform": waveform, "sample_rate": sr}

    t0 = time.perf_counter()
    with torch.inference_mode():
        if use_fp16 and device == "cuda":
            with torch.amp.autocast("cuda", dtype=torch.float16):
                diar_out = pipeline(diar_input)
        else:
            diar_out = pipeline(diar_input)
    if device == "cuda":
        torch.cuda.synchronize()
    elapsed = time.perf_counter() - t0

    peak_alloc_mb = round(torch.cuda.max_memory_allocated() / (1024 * 1024), 1) if device == "cuda" else 0.0
    peak_res_mb = round(torch.cuda.max_memory_reserved() / (1024 * 1024), 1) if device == "cuda" else 0.0

    dual = core.normalize_pyannote_diarization(diar_out)
    has_exclusive_attr = hasattr(diar_out, "exclusive_speaker_diarization") and getattr(
        diar_out, "exclusive_speaker_diarization", None
    ) is not None
    overlap_sec = sum(float(o["end"]) - float(o["start"]) for o in dual["overlaps"])
    exclusive_overlaps = core.compute_overlap_intervals(dual["exclusive_turns"], min_overlap_sec=0.05)

    return {
        "precision": "fp16_mixed" if use_fp16 else "fp32",
        "elapsed_sec": round(elapsed, 3),
        "peak_vram_allocated_mb": peak_alloc_mb,
        "peak_vram_reserved_mb": peak_res_mb,
        "has_exclusive_attr": has_exclusive_attr,
        "exclusive_turns_count": len(dual["exclusive_turns"]),
        "regular_turns_count": len(dual["regular_turns"]),
        "exclusive_speakers": sorted({t["speaker"] for t in dual["exclusive_turns"]}),
        "regular_speakers": sorted({t["speaker"] for t in dual["regular_turns"]}),
        "regular_overlap_count": len(dual["overlaps"]),
        "regular_overlap_sec": round(overlap_sec, 2),
        "exclusive_overlap_count": len(exclusive_overlaps),
        "dual": dual,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="SpacePipe PyAnnote Community-1 + ReDimNet2 CUDA smoke test")
    parser.add_argument(
        "--audio",
        default=str(REPO_ROOT / "public" / "candidate_samples" / "shane_show_intro_first_minutes.mp3"),
        help="Path to a multi-speaker audio clip",
    )
    parser.add_argument("--max-sec", type=float, default=90.0, help="Trim clip to first N seconds (0 = full audio)")
    parser.add_argument("--variant", default="b6", help="ReDimNet2 variant (b6, b2, b3, b0)")
    parser.add_argument("--dataset", default=None, help="ReDimNet2 dataset (default: vb2+vox2_v0 for b6)")
    parser.add_argument("--min-sim", type=float, default=0.65, help="Auto-assign cosine similarity threshold (default 0.65)")
    parser.add_argument("--review-min-sim", type=float, default=0.55, help="Borderline review lower bound (default 0.55)")
    parser.add_argument("--min-margin", type=float, default=0.06, help="Minimum lead over runner-up (default 0.06)")
    parser.add_argument("--gallery", default="", help="Optional ReDimNet2 candidate gallery JSON for cosine matching")
    parser.add_argument("--diar-model", default="pyannote/speaker-diarization-community-1")
    parser.add_argument("--skip-whisper", action="store_true", help="Skip faster-whisper step (diarization + ReDimNet2 only)")
    parser.add_argument("--compare-fp16", action="store_true", help="Also run FP16 autocast comparison pass for PyAnnote")
    parser.add_argument("--save-transcript", default="", help="Optional path to save full canary transcript JSON for ear review")
    parser.add_argument("--out", default=str(REPO_ROOT / ".cache" / "smoke_test_result.json"))
    args = parser.parse_args()

    load_local_env()

    import soundfile as sf
    import torch
    import pyannote.audio
    from pyannote.audio import Pipeline

    hf_token = (os.environ.get("HF_TOKEN") or "").strip()
    if not hf_token:
        raise RuntimeError("HF_TOKEN is required (not found in env or .env.local)")

    device = "cuda" if torch.cuda.is_available() else "cpu"
    gpu_name = torch.cuda.get_device_name(0) if device == "cuda" else "CPU"
    print(f"[*] Runtime: torch={torch.__version__}, device={device} ({gpu_name}), pyannote.audio={pyannote.audio.__version__}", flush=True)

    # Check TorchCodec status (informational — our worker passes in-memory soundfile waveform dicts)
    try:
        import torchcodec  # noqa: F401
        torchcodec_status = f"installed ({getattr(torchcodec, '__version__', '?')})"
    except Exception as tc_err:
        torchcodec_status = f"unavailable ({type(tc_err).__name__}: using soundfile in-memory waveform)"
    print(f"[*] Audio decode check: {torchcodec_status}", flush=True)

    audio_path = Path(args.audio)
    if not audio_path.exists():
        raise FileNotFoundError(f"Audio clip not found: {audio_path}")

    with tempfile.TemporaryDirectory(prefix="sp_smoke_") as tmp_dir:
        wav_path = Path(tmp_dir) / "conditioned_16k.wav"
        core.condition_audio_to_16k_mono(str(audio_path), str(wav_path))
        audio_data, sr = sf.read(str(wav_path), dtype="float32")
        if audio_data.ndim > 1:
            audio_data = audio_data.mean(axis=1)
        if args.max_sec > 0:
            max_samples = int(round(args.max_sec * sr))
            audio_data = audio_data[:max_samples]
        duration_sec = round(len(audio_data) / float(sr), 2)
        print(f"[*] Conditioned clip: {audio_path.name} -> {duration_sec}s @ {sr}Hz mono float32", flush=True)

        # 1. Load PyAnnote Community-1
        t_load = time.perf_counter()
        diar_pipe = Pipeline.from_pretrained(args.diar_model, token=hf_token).to(torch.device(device))
        for attr in ("segmentation_batch_size", "embedding_batch_size"):
            try:
                setattr(diar_pipe, attr, 32)
            except Exception:
                pass
        diar_load_sec = round(time.perf_counter() - t_load, 3)
        print(f"[*] Loaded {args.diar_model} in {diar_load_sec}s", flush=True)

        # 2. Run PyAnnote Community-1 in FP32 (verified safe; FP16 autocast causes clustering NaNs)
        fp32_res = _run_pyannote_pass(diar_pipe, audio_data, sr, device, use_fp16=False)
        print(
            f"[FP32] {fp32_res['elapsed_sec']}s | peak VRAM alloc={fp32_res['peak_vram_allocated_mb']} MB "
            f"(reserved={fp32_res['peak_vram_reserved_mb']} MB) | exclusive={fp32_res['exclusive_turns_count']} turns "
            f"(overlaps={fp32_res['exclusive_overlap_count']}) | regular={fp32_res['regular_turns_count']} turns "
            f"(overlaps={fp32_res['regular_overlap_count']}, {fp32_res['regular_overlap_sec']}s)",
            flush=True,
        )

        fp16_res = None
        comparison = None
        if args.compare_fp16:
            fp16_res = _run_pyannote_pass(diar_pipe, audio_data, sr, device, use_fp16=True)
            print(
                f"[FP16] {fp16_res['elapsed_sec']}s | peak VRAM alloc={fp16_res['peak_vram_allocated_mb']} MB "
                f"(reserved={fp16_res['peak_vram_reserved_mb']} MB) | exclusive={fp16_res['exclusive_turns_count']} turns "
                f"(overlaps={fp16_res['exclusive_overlap_count']}) | regular={fp16_res['regular_turns_count']} turns "
                f"(overlaps={fp16_res['regular_overlap_count']}, {fp16_res['regular_overlap_sec']}s)",
                flush=True,
            )
            comparison = _frame_label_agreement(
                fp32_res["dual"]["exclusive_turns"],
                fp16_res["dual"]["exclusive_turns"],
                duration_sec=duration_sec,
            )
            print(
                f"[DIFF] FP32 vs FP16 agreement: all_frames={comparison['all_frame_agreement']:.4f}, "
                f"speech_frames={comparison['speech_frame_agreement']:.4f}",
                flush=True,
            )

        # Always use FP32 diarization output (FP16 autocast degrades PyAnnote clustering)
        dual = fp32_res["dual"]
        del diar_pipe
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

        # 3. Extract cluster-level ReDimNet2 embeddings using REGULAR timeline to strip crosstalk (>= 2.0s)
        if device == "cuda":
            torch.cuda.reset_peak_memory_stats()
        t_rd_load = time.perf_counter()
        rd_model = core.load_redimnet2_encoder(variant=args.variant, dataset=args.dataset, device=device)
        rd_load_sec = round(time.perf_counter() - t_rd_load, 3)

        t_rd_inf = time.perf_counter()
        cluster_centroids, cluster_stats = core.extract_cluster_embeddings_from_diarization(
            audio_16k=audio_data,
            regular_turns=dual["regular_turns"],
            embed_fn=lambda sl: core.extract_redimnet2_embedding(rd_model, sl, device=device, use_fp16=False),
            sample_rate=sr,
            min_duration_sec=2.0,
            max_segment_sec=12.0,
            max_segments_per_cluster=8,
        )
        if device == "cuda":
            torch.cuda.synchronize()
        rd_inf_sec = round(time.perf_counter() - t_rd_inf, 3)
        rd_peak_mb = round(torch.cuda.max_memory_allocated() / (1024 * 1024), 1) if device == "cuda" else 0.0

        norms = {k: round(float(np.linalg.norm(v)), 6) for k, v in cluster_centroids.items()}
        dims = {k: int(v.shape[0]) for k, v in cluster_centroids.items()}
        pairwise_sims: Dict[str, float] = {}
        cids = sorted(cluster_centroids.keys())
        for i in range(len(cids)):
            for j in range(i + 1, len(cids)):
                pairwise_sims[f"{cids[i]}_vs_{cids[j]}"] = round(
                    core.compute_cosine_similarity(cluster_centroids[cids[i]], cluster_centroids[cids[j]]), 4
                )

        print(
            f"[ReDimNet2-{args.variant}] load={rd_load_sec}s, embed={rd_inf_sec}s, peak_vram={rd_peak_mb} MB, "
            f"clusters={len(cluster_centroids)}, dims={dims}, norms={norms}",
            flush=True,
        )

        # Optional gallery match test (using candidate ReDimNet2 gallery if provided, NEVER comparing against ECAPA)
        model_ver = core.redimnet2_model_version(args.variant)
        gallery_profiles: Dict[str, Any] = {}
        if args.gallery and Path(args.gallery).exists():
            raw_gal = json.loads(Path(args.gallery).read_text(encoding="utf-8"))
            gallery_profiles = raw_gal.get("profiles", raw_gal) if isinstance(raw_gal, dict) else {}

        match_res = core.match_biometrics_detailed(
            cluster_centroids=cluster_centroids,
            enrolled_profiles=gallery_profiles,
            min_similarity=args.min_sim,
            review_min_similarity=args.review_min_sim,
            min_margin=args.min_margin,
            expected_embedding_model=model_ver,
        )

        # Verify cross-model rejection against production ECAPA gallery
        prod_vp = REPO_ROOT / "voice_profiles.json"
        cross_model_matches = {}
        if prod_vp.exists():
            prod_profiles = json.loads(prod_vp.read_text(encoding="utf-8")).get("profiles", {})
            cross_model_matches = core.match_biometrics_detailed(
                cluster_centroids=cluster_centroids,
                enrolled_profiles=prod_profiles,
                min_similarity=0.10,
                review_min_similarity=0.05,
                min_margin=0.0,
                expected_embedding_model=model_ver,
            )["matches"]
        assert cross_model_matches == {}, f"Cross-model isolation FAILED! Matched ECAPA profiles: {cross_model_matches}"

        del rd_model
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

        # 4. Run faster-whisper + align onto exclusive_speaker_diarization + validate SpacePipe JSON schema
        segments: List[Dict[str, Any]] = []
        whisper_sec = 0.0
        if not args.skip_whisper:
            from faster_whisper import WhisperModel
            t_w = time.perf_counter()
            w_model = WhisperModel("large-v3-turbo", device=device, compute_type="float16" if device == "cuda" else "int8")
            seg_gen, _info = w_model.transcribe(audio_data, beam_size=5, word_timestamps=True, vad_filter=True)
            for seg in seg_gen:
                words = [
                    {"word": w.word, "start": round(float(w.start), 3), "end": round(float(w.end), 3), "confidence": round(float(w.probability), 3)}
                    for w in (seg.words or [])
                ]
                segments.append({
                    "start": round(float(seg.start), 3),
                    "end": round(float(seg.end), 3),
                    "speaker": "Unknown",
                    "raw_speaker": "Unknown",
                    "text": (seg.text or "").strip(),
                    "words": words,
                })
            whisper_sec = round(time.perf_counter() - t_w, 3)
            del w_model
            gc.collect()
            if device == "cuda":
                torch.cuda.empty_cache()
        else:
            # Build synthetic segments from exclusive turns for schema verification
            segments = [
                {
                    "start": round(float(t["start"]), 3),
                    "end": round(float(t["end"]), 3),
                    "speaker": t["speaker"],
                    "raw_speaker": t["speaker"],
                    "text": f"Turn {i + 1}",
                    "words": [{"word": f"turn{i + 1}", "start": round(float(t["start"]), 3), "end": round(float(t["end"]), 3), "confidence": 0.99}],
                }
                for i, t in enumerate(dual["exclusive_turns"])
            ]

        projected = core.project_diarization_onto_segments(segments, dual["exclusive_turns"])
        projected = core.split_segments_by_word_speakers(projected, min_words_for_switch=2)

        # Apply matched known names while keeping unmatched & borderline speakers as generic clusters
        speaker_remap: Dict[str, str] = dict(match_res["matches"])
        for s in projected:
            cid = str(s.get("raw_speaker") or s.get("speaker") or "")
            if cid in match_res["matches"]:
                assigned = match_res["matches"][cid]
                info = match_res["match_scores"][cid]
                s["speaker"] = assigned
                s["attribution"] = {
                    "method": "acoustic",
                    "model": model_ver,
                    "score": info["score"],
                    "margin": info["margin"],
                    "identity_verified": True,
                }
                for w in (s.get("words") or []):
                    w["speaker"] = assigned

        pre_labels = [str(s.get("raw_speaker") or s.get("speaker") or "") for s in projected]
        final_segments, borderline_speakers = core.assign_stable_unknown_labels(
            projected, borderline_by_cluster=match_res["borderline"], prefix="UNKNOWN"
        )
        for old_lbl, seg in zip(pre_labels, final_segments):
            if old_lbl and old_lbl not in speaker_remap:
                speaker_remap[old_lbl] = str(seg.get("speaker") or old_lbl)
        core.attach_overlap_metadata(final_segments, dual["regular_turns"], speaker_map=speaker_remap)

        transcript_payload = {
            "title": f"Smoke Test: {audio_path.name}",
            "release_tag": "smoke_test",
            "duration_sec": duration_sec,
            "speakers": sorted({s["speaker"] for s in final_segments}),
            "voice_matching": {
                "status": "completed" if gallery_profiles else "no_profiles",
                "model": model_ver,
                "diarization_model": args.diar_model,
                "checked_profiles": len(gallery_profiles),
                "matched_speakers": sorted(set(match_res["matches"].values())),
                "borderline_speakers": borderline_speakers,
            },
            "borderline_speakers": borderline_speakers,
            "segments": final_segments,
        }

        # Validate schema assertions
        assert isinstance(transcript_payload["segments"], list) and len(transcript_payload["segments"]) > 0
        for seg in transcript_payload["segments"]:
            assert isinstance(seg["start"], (int, float))
            assert isinstance(seg["end"], (int, float)) and seg["end"] >= seg["start"]
            assert isinstance(seg["speaker"], str) and seg["speaker"].strip()
            assert isinstance(seg["text"], str)
            assert isinstance(seg.get("attribution"), dict)

        if args.save_transcript:
            tx_path = Path(args.save_transcript)
            tx_path.parent.mkdir(parents=True, exist_ok=True)
            tx_path.write_text(json.dumps(transcript_payload, indent=2, ensure_ascii=False), encoding="utf-8")
            print(f"[✓] Saved full canary transcript JSON to {tx_path}", flush=True)

        summary = {
            "ok": True,
            "runtime": {
                "torch": torch.__version__,
                "device": device,
                "gpu_name": gpu_name,
                "pyannote_audio": pyannote.audio.__version__,
                "torchcodec": torchcodec_status,
            },
            "audio": {"path": str(audio_path), "duration_sec": duration_sec, "sample_rate": sr},
            "diarization": {
                "model": args.diar_model,
                "load_sec": diar_load_sec,
                "fp32": {k: v for k, v in fp32_res.items() if k != "dual"},
                **({"fp16_mixed": {k: v for k, v in fp16_res.items() if k != "dual"}} if fp16_res else {}),
                **({"fp32_vs_fp16": comparison} if comparison else {}),
            },
            "redimnet2": {
                "variant": args.variant,
                "dataset": args.dataset or core.REDIMNET2_DATASETS_BY_VARIANT.get(args.variant.lower(), "vox2"),
                "model_version": model_ver,
                "thresholds": {"min_sim": args.min_sim, "review_min_sim": args.review_min_sim, "min_margin": args.min_margin},
                "load_sec": rd_load_sec,
                "embed_sec": rd_inf_sec,
                "peak_vram_allocated_mb": rd_peak_mb,
                "clusters_embedded": len(cluster_centroids),
                "cluster_dims": dims,
                "cluster_norms": norms,
                "cluster_stats": cluster_stats,
                "pairwise_cosine_sims": pairwise_sims,
                "cross_model_ecapa_rejected": cross_model_matches == {},
                "matches": match_res["matches"],
                "match_scores": match_res["match_scores"],
                "borderline": borderline_speakers,
                "rejected": match_res["rejected"],
            },
            "whisper_sec": whisper_sec,
            "schema_check": {
                "segment_count": len(final_segments),
                "speakers": transcript_payload["speakers"],
                "sample_segment": {k: v for k, v in final_segments[0].items() if k != "words"},
            },
        }

        out_path = Path(args.out)
        out_path.parent.mkdir(parents=True, exist_ok=True)
        out_path.write_text(json.dumps(summary, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"\n[✓] Smoke test PASSED! Report written to {out_path}", flush=True)
        print(json.dumps(summary, indent=2, ensure_ascii=False), flush=True)
        return 0


if __name__ == "__main__":
    raise SystemExit(main())
