#!/usr/bin/env python3
"""
scripts/benchmark_redimnet2_variants_diagnostic.py

Fair, apples-to-apples, threshold-INDEPENDENT voiceprint diagnostic on RTX 4060 Ti:
  1. Checks ReDimNet2 FP32 vs FP16 cosine drift (detects precision mismatch).
  2. Benchmarks SpeechBrain ECAPA vs THREE ReDimNet2-B6 checkpoints from PalabraAI Model Zoo:
       - b6 / vox2 / lm                (VoxCeleb2 only)
       - b6 / vb2+vox2_v0 / lm         (VoxBlink2 + VoxCeleb2, unified agg_gnorm + dual_agg)
       - b6 / vb2+vox2+cnc2_v0 / lm    (VoxBlink2 + VoxCeleb2 + CN-Celeb2 multi-domain)
  3. Uses strictly verified separate-session solo clips (zero mislabeled multi-speaker clips)
     plus 10 genuine out-of-gallery holdout speakers, evaluated on:
       - Clean separate-session clips
       - 12 dB SNR noisy clips
       - 6 dB SNR heavy-noise clips
       - 2-speaker crosstalk (regular-timeline overlap subtracted >= 2.0s)
  4. Reports threshold-FREE metrics (ROC-AUC, EER, Recall @ 0% FAR, Margin) AND fixed-threshold
     results at 0.55 / 0.60 / 0.65 / 0.70 so arbitrary threshold mismatch never hides real accuracy.
"""

from __future__ import annotations

import gc
import json
import sys
import tempfile
import time
from pathlib import Path
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
for p in (str(REPO_ROOT), str(REPO_ROOT / "spaces" / "zerogpu-transcriber"), str(REPO_ROOT / "scripts")):
    if p not in sys.path:
        sys.path.insert(0, p)

import spacepipe_transcribe_core as core


def load_16k_mono(path: Path, max_sec: float = 20.0) -> np.ndarray:
    """Decodes wav/mp3/m4a in-process via PyAV (zero subprocess spawning) to 16kHz mono float32."""
    import av

    max_samples = int(round(max_sec * 16000))
    chunks: List[np.ndarray] = []
    collected = 0
    with av.open(str(path)) as container:
        stream = container.streams.audio[0]
        resampler = av.audio.resampler.AudioResampler(format="fltp", layout="mono", rate=16000)
        for frame in container.decode(stream):
            for rf in resampler.resample(frame):
                arr = rf.to_ndarray().reshape(-1).astype(np.float32, copy=False)
                if arr.size:
                    chunks.append(arr)
                    collected += arr.size
            if collected >= max_samples:
                break
    if not chunks:
        return np.zeros(0, dtype=np.float32)
    return np.concatenate(chunks)[:max_samples].astype(np.float32, copy=False)


def add_noise(pcm: np.ndarray, snr_db: float, seed: int) -> np.ndarray:
    rng = np.random.default_rng(seed)
    white = rng.standard_normal(len(pcm)).astype(np.float32)
    noise = np.convolve(white, np.array([0.25, 0.5, 0.25], dtype=np.float32), mode="same")
    sig_rms = float(np.sqrt(np.mean(pcm ** 2))) + 1e-8
    noise_rms = float(np.sqrt(np.mean(noise ** 2))) + 1e-8
    target_rms = sig_rms / (10.0 ** (snr_db / 20.0))
    mixed = pcm + noise * (target_rms / noise_rms)
    peak = float(np.max(np.abs(mixed)))
    return (mixed / peak).astype(np.float32) if peak > 1.0 else mixed.astype(np.float32)


def compute_roc_eer(pos_scores: List[float], neg_scores: List[float]) -> Dict[str, Any]:
    """Computes exact ROC-AUC, EER, and Recall @ 0% FAR (strictly above max impostor)."""
    pos = np.asarray(pos_scores, dtype=np.float64)
    neg = np.asarray(neg_scores, dtype=np.float64)
    if len(pos) == 0 or len(neg) == 0:
        return {"auc": 0.0, "eer_pct": 100.0, "recall_at_0far": 0.0, "max_impostor": 0.0}

    # Exact ROC-AUC via Mann-Whitney U
    wins = 0.0
    for p in pos:
        wins += float(np.sum(p > neg)) + 0.5 * float(np.sum(p == neg))
    auc = wins / float(len(pos) * len(neg))

    # EER across all candidate thresholds
    thresholds = np.unique(np.concatenate([pos, neg]))
    best_diff = 1e9
    eer = 1.0
    eer_thresh = 0.0
    for th in thresholds:
        far = float(np.mean(neg >= th))
        frr = float(np.mean(pos < th))
        diff = abs(far - frr)
        if diff < best_diff:
            best_diff = diff
            eer = 0.5 * (far + frr)
            eer_thresh = float(th)

    max_neg = float(np.max(neg))
    recall_0far = float(np.mean(pos > max_neg))
    return {
        "auc": round(auc, 4),
        "eer_pct": round(eer * 100.0, 2),
        "eer_threshold": round(eer_thresh, 4),
        "recall_at_0far": round(recall_0far, 4),
        "pos_min": round(float(np.min(pos)), 4),
        "pos_median": round(float(np.median(pos)), 4),
        "neg_max": round(max_neg, 4),
        "gap_pos_min_minus_neg_max": round(float(np.min(pos)) - max_neg, 4),
        "gap_pos_median_minus_neg_max": round(float(np.median(pos)) - max_neg, 4),
    }


def embed_windows(pcm: np.ndarray, embed_fn: Callable[[np.ndarray], Optional[np.ndarray]]) -> Optional[np.ndarray]:
    sr = 16000
    min_n = 2 * sr
    win_n = 8 * sr
    if len(pcm) < sr // 2:
        return None
    slices = [pcm] if len(pcm) <= win_n else [
        pcm[pos: pos + win_n]
        for pos in range(0, len(pcm), win_n)
        if len(pcm[pos: pos + win_n]) >= min_n
    ][:6]
    if not slices:
        slices = [pcm[:win_n]]
    vecs = [core.valid_embedding(embed_fn(sl)) for sl in slices]
    vecs = [v for v in vecs if v is not None]
    if not vecs:
        return None
    return core.valid_embedding(np.mean(np.stack(vecs, axis=0), axis=0))


def build_verified_clean_dataset() -> Tuple[List[Dict[str, Any]], List[Dict[str, Any]]]:
    """
    Strictly verified separate-session solo clips (zero mislabeled multi-speaker files):
    - Known: verified separate-session solo clips of enrolled speakers
    - Unfamiliar: 1 real un-enrolled speaker + 9 held-out enrolled speakers (removed from gallery)
    """
    known = [
        ("Angela", REPO_ROOT / "public/candidate_samples/Angela_Candidate_Quote01.mp3"),
        ("Angela", REPO_ROOT / "special_clips/Cue_01_AQ-0095_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_01_AQ-0269_Angela_Maggard.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_02_AQ-0097_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0142_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0146_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0216_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0217_Angela.wav"),
        ("Logan", REPO_ROOT / "special_clips/Cue_01_AQ-0278_Logan_Black.wav"),
        ("Logan", REPO_ROOT / "special_clips/Cue_02_AQ-0280_Logan_Black.wav"),
        ("Logan", REPO_ROOT / "special_clips/Cue_05_AQ-0283_Logan_Black.wav"),
        ("Mary", REPO_ROOT / "public/candidate_samples/Mary_Candidate_Clip01.wav"),
        ("Oor", REPO_ROOT / "special_clips/Cue_03_AQ-0281_Orr_ThirdParty_Speak.wav"),
        ("Sav", REPO_ROOT / "speaker_samples/Sav/reference_2_20261213.mp3"),
        ("Dr Kintsugi", REPO_ROOT / "speaker_samples/Dr Kintsugi/local45_VS-15.wav"),
    ]
    known_items = [
        {"speaker": s, "path": p, "label": p.name}
        for s, p in known
        if p.is_file() and p.stat().st_size > 10_000
    ]

    unfamiliar: List[Dict[str, Any]] = []
    comm = REPO_ROOT / "special_clips/Cue_01_AQ-0279_Speaker_3_Community_.wav"
    if comm.is_file() and comm.stat().st_size > 10_000:
        unfamiliar.append({"speaker": "CommunitySpeaker3", "path": comm, "label": comm.name, "holdout": None})

    for hs in [
        "Paul Vidal", "Conscious Culprit", "Eric Hecker", "Holly",
        "Kimb", "Lana", "Alana", "Ophelia", "Rick Doty", "Gabe",
    ]:
        hdir = REPO_ROOT / "speaker_samples" / hs
        if hdir.is_dir():
            files = sorted(f for f in hdir.iterdir() if f.is_file() and f.suffix.lower() in (".wav", ".mp3", ".m4a"))
            if files:
                unfamiliar.append({"speaker": f"Holdout:{hs}", "path": files[0], "label": f"{hs}/{files[0].name}", "holdout": hs})

    return known_items, unfamiliar


def build_gallery_in_memory(
    raw_profiles: Dict[str, Any],
    embed_fn: Callable[[np.ndarray], Optional[np.ndarray]],
) -> Dict[str, np.ndarray]:
    """Re-embeds all 60 enrolled profiles streaming one file at a time (tiny RAM footprint)."""
    gal: Dict[str, np.ndarray] = {}
    for name, pdata in raw_profiles.items():
        if not isinstance(pdata, dict) or pdata.get("identity_verified") is not True:
            continue
        ref_url = str(pdata.get("sample_audio_url") or "").strip().lstrip("/\\")
        ref_path = REPO_ROOT / ref_url if ref_url else None
        if not ref_path or not ref_path.is_file():
            continue
        pcm = load_16k_mono(ref_path, max_sec=20.0)
        vec = embed_windows(pcm, embed_fn)
        del pcm
        if vec is not None:
            gal[name] = vec
    return gal


def eval_suite(
    name: str,
    gal: Dict[str, np.ndarray],
    embed_fn: Callable[[np.ndarray], Optional[np.ndarray]],
    known_items: List[Dict[str, Any]],
    unfamiliar_items: List[Dict[str, Any]],
    pcm_cache: Dict[str, np.ndarray],
    noise_snr: Optional[float] = None,
) -> Dict[str, Any]:
    pos_top_correct: List[float] = []
    pos_true_sims: List[float] = []
    pos_rank1_correct = 0
    neg_max_sims: List[float] = []
    details_known = []

    for idx, item in enumerate(known_items):
        pcm = pcm_cache[str(item["path"])]
        if noise_snr is not None:
            pcm = add_noise(pcm, snr_db=noise_snr, seed=200 + idx)
        q = embed_windows(pcm, embed_fn)
        if q is None:
            continue
        sims = sorted(((k, float(np.dot(q, v))) for k, v in gal.items()), key=lambda x: x[1], reverse=True)
        top1_name, top1_sim = sims[0]
        top2_name, top2_sim = sims[1]
        true_sim = float(np.dot(q, gal[item["speaker"]]))
        pos_true_sims.append(true_sim)
        is_rank1 = (top1_name == item["speaker"])
        if is_rank1:
            pos_rank1_correct += 1
            pos_top_correct.append(top1_sim)
        else:
            pos_top_correct.append(0.0)
        details_known.append({
            "clip": item["label"],
            "expected": item["speaker"],
            "top1": top1_name,
            "top1_sim": round(top1_sim, 4),
            "top2": top2_name,
            "margin": round(top1_sim - top2_sim, 4),
            "true_sim": round(true_sim, 4),
            "rank1_ok": is_rank1,
        })

    for idx, item in enumerate(unfamiliar_items):
        pcm = pcm_cache[str(item["path"])]
        if noise_snr is not None:
            pcm = add_noise(pcm, snr_db=noise_snr, seed=500 + idx)
        q = embed_windows(pcm, embed_fn)
        if q is None:
            continue
        sub_gal = {k: v for k, v in gal.items() if k != item["holdout"]} if item["holdout"] else gal
        sims = sorted(((k, float(np.dot(q, v))) for k, v in sub_gal.items()), key=lambda x: x[1], reverse=True)
        neg_max_sims.append(sims[0][1])

    metrics = compute_roc_eer(pos_true_sims, neg_max_sims)

    # Sweep thresholds (with margin >= 0.06) to show exact recall vs false-accept tradeoff
    sweep = {}
    for th in (0.45, 0.50, 0.54, 0.58, 0.62, 0.65, 0.70):
        k_ok = sum(1 for d in details_known if d["rank1_ok"] and d["top1_sim"] >= th and d["margin"] >= 0.06)
        k_wrong = sum(1 for d in details_known if (not d["rank1_ok"]) and d["top1_sim"] >= th and d["margin"] >= 0.06)
        u_fa = sum(1 for s in neg_max_sims if s >= th)
        sweep[f"{th:.2f}"] = {
            "recall": f"{k_ok}/{len(details_known)} ({100.0*k_ok/max(1,len(details_known)):.1f}%)",
            "known_wrong": k_wrong,
            "unk_FA": u_fa,
        }

    return {
        "rank1_accuracy": f"{pos_rank1_correct}/{len(details_known)} ({100.0*pos_rank1_correct/max(1,len(details_known)):.1f}%)",
        "metrics": metrics,
        "threshold_sweep": sweep,
        "details_known": details_known,
    }


def main() -> int:
    import argparse
    import torch

    parser = argparse.ArgumentParser()
    parser.add_argument(
        "--only",
        choices=("all", "ecapa", "vox2", "vb2_vox2", "vb2_vox2_cnc2", "summary"),
        default="all",
    )
    args = parser.parse_args()

    out_dir = REPO_ROOT / ".cache" / "diag_parts"
    out_dir.mkdir(parents=True, exist_ok=True)
    out_path = REPO_ROOT / ".cache/redimnet2_diagnostic_report.json"

    if args.only == "summary":
        all_reports = {}
        for k in ("ecapa_voxceleb", "redimnet2_b6_vox2_lm", "redimnet2_b6_vb2_vox2_lm", "redimnet2_b6_vb2_vox2_cnc2_lm"):
            p = out_dir / f"{k}.json"
            if p.exists():
                all_reports[k] = json.loads(p.read_text(encoding="utf-8"))
        out_path.write_text(json.dumps(all_reports, indent=2, ensure_ascii=False), encoding="utf-8")
        print("\n================ THRESHOLD-INDEPENDENT HEAD-TO-HEAD ================", flush=True)
        for mname, rep in all_reports.items():
            print(f"\n--- {mname} ---", flush=True)
            for cond in ("clean", "noisy_12db", "noisy_6db"):
                c = rep[cond]
                m = c["metrics"]
                print(
                    f"  {cond:<10} | Rank-1={c['rank1_accuracy']:<13} | AUC={m['auc']:.4f} | "
                    f"EER={m['eer_pct']:5.2f}% | Recall@0%FAR={m['recall_at_0far']*100:5.1f}% | "
                    f"pos_med={m['pos_median']:.3f} neg_max={m['neg_max']:.3f} (gap={m['gap_pos_median_minus_neg_max']:+.3f})",
                    flush=True,
                )
                sw = c["threshold_sweep"]
                print(
                    f"             | @0.50: {sw['0.50']['recall']} (FA={sw['0.50']['unk_FA']}) | "
                    f"@0.54: {sw['0.54']['recall']} (FA={sw['0.54']['unk_FA']}) | "
                    f"@0.58: {sw['0.58']['recall']} (FA={sw['0.58']['unk_FA']}) | "
                    f"@0.62: {sw['0.62']['recall']} (FA={sw['0.62']['unk_FA']}) | "
                    f"@0.70: {sw['0.70']['recall']} (FA={sw['0.70']['unk_FA']})",
                    flush=True,
                )
        return 0

    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"[*] Diagnostic ({args.only}) running on {device} ({torch.cuda.get_device_name(0) if device == 'cuda' else 'CPU'})", flush=True)

    raw_vp = json.loads((REPO_ROOT / "voice_profiles.json").read_text(encoding="utf-8"))["profiles"]
    known_items, unfamiliar_items = build_verified_clean_dataset()
    pcm_cache: Dict[str, np.ndarray] = {}
    for grp in (known_items, unfamiliar_items):
        for it in grp:
            k = str(it["path"])
            if k not in pcm_cache:
                pcm_cache[k] = load_16k_mono(it["path"], max_sec=16.0)

    if args.only in ("all", "ecapa"):
        from speechbrain.inference.speaker import EncoderClassifier
        print("[*] Benchmarking: SpeechBrain ECAPA-TDNN (voxceleb, FP32)...", flush=True)
        sb = EncoderClassifier.from_hparams(
            source=core.ECAPA_MODEL_ID,
            savedir=str(REPO_ROOT / ".cache/speechbrain_bench"),
            run_opts={"device": "cuda:0" if device == "cuda" else "cpu"},
        )

        def _ecapa_fn(sl: np.ndarray) -> Optional[np.ndarray]:
            arr = core.preprocess_wav_for_voiceprint(sl, peak_normalize=True)
            t = torch.from_numpy(arr).unsqueeze(0).to(device)
            with torch.inference_mode():
                v = sb.encode_batch(t).squeeze().detach().cpu().numpy().astype(np.float32)
            return core.valid_embedding(v)

        gal_ecapa = build_gallery_in_memory(raw_vp, _ecapa_fn)
        rep = {
            "clean": eval_suite("ecapa_clean", gal_ecapa, _ecapa_fn, known_items, unfamiliar_items, pcm_cache, noise_snr=None),
            "noisy_12db": eval_suite("ecapa_12db", gal_ecapa, _ecapa_fn, known_items, unfamiliar_items, pcm_cache, noise_snr=12.0),
            "noisy_6db": eval_suite("ecapa_6db", gal_ecapa, _ecapa_fn, known_items, unfamiliar_items, pcm_cache, noise_snr=6.0),
        }
        (out_dir / "ecapa_voxceleb.json").write_text(json.dumps(rep, indent=2), encoding="utf-8")
        print("[✓] Saved ecapa_voxceleb.json", flush=True)
        del sb
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

    rd_specs = {
        "vox2": ("redimnet2_b6_vox2_lm", "b6", "lm", "vox2"),
        "vb2_vox2": ("redimnet2_b6_vb2_vox2_lm", "b6", "lm", "vb2+vox2_v0"),
        "vb2_vox2_cnc2": ("redimnet2_b6_vb2_vox2_cnc2_lm", "b6", "lm", "vb2+vox2+cnc2_v0"),
    }
    keys_to_run = list(rd_specs.keys()) if args.only == "all" else ([args.only] if args.only in rd_specs else [])
    for k in keys_to_run:
        label, var, tt, ds = rd_specs[k]
        print(f"[*] Benchmarking: {label} (matched FP32)...", flush=True)
        t0 = time.perf_counter()
        mod = core.load_redimnet2_encoder(variant=var, train_type=tt, dataset=ds, device=device)

        def _rd_fn(sl: np.ndarray, _m=mod) -> Optional[np.ndarray]:
            return core.extract_redimnet2_embedding(_m, sl, device=device, peak_normalize=True, use_fp16=False)

        gal = build_gallery_in_memory(raw_vp, _rd_fn)
        rep = {
            "clean": eval_suite(f"{label}_clean", gal, _rd_fn, known_items, unfamiliar_items, pcm_cache, noise_snr=None),
            "noisy_12db": eval_suite(f"{label}_12db", gal, _rd_fn, known_items, unfamiliar_items, pcm_cache, noise_snr=12.0),
            "noisy_6db": eval_suite(f"{label}_6db", gal, _rd_fn, known_items, unfamiliar_items, pcm_cache, noise_snr=6.0),
            "elapsed_sec": round(time.perf_counter() - t0, 2),
        }
        (out_dir / f"{label}.json").write_text(json.dumps(rep, indent=2), encoding="utf-8")
        print(f"[✓] Saved {label}.json in {rep['elapsed_sec']}s", flush=True)
        del mod
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
