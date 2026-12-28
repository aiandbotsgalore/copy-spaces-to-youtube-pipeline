#!/usr/bin/env python3
"""
scripts/benchmark_voiceprints_ecapa_vs_redimnet2.py

Head-to-head voiceprint accuracy benchmark on REAL separate-session Twitter Space clips:
  SpeechBrain ECAPA-TDNN  vs  ReDimNet2-B6 (and optional ReDimNet2-B2)

Evaluates BOTH models on the EXACT same labeled clips across 4 test suites:
  1. Known separate-session solo clips (Angela, Logan, Shane, Mary, Oor, Sine, Sav, Dr Kintsugi)
  2. Unfamiliar / out-of-gallery voices (2 real un-enrolled community speakers + 8 held-out
     enrolled speakers removed from the test gallery during unfamiliar scoring)
  3. Noisy Space audio (real separate-session clips mixed with additive noise at ~12 dB SNR)
  4. Multi-speaker crosstalk stress test (2 real enrolled voices overlapped mid-clip, comparing
     raw mixed-clip embedding vs regular-timeline crosstalk-subtracted >= 2.0s clean segments)

PRE-DECLARED PASS CRITERIA (locked BEFORE tuning thresholds):
  A candidate model (ReDimNet2-B6) PASSES promotion gate ONLY IF ALL hold:
    1. zero_false_ids_known:      0 wrong-speaker assignments on known clips
    2. zero_false_accepts_unknown: 0 false accepts on unfamiliar/out-of-gallery voices
    3. known_recall_gte_ecapa:    known-speaker recall >= ECAPA baseline (at operating threshold)
    4. noisy_recall_gte_ecapa:    noisy-clip recall >= ECAPA baseline (with 0 false IDs)
    5. separation_positive:       (known_median_sim - unknown_max_sim) >= 0.08

Usage:
    .cache/cuda-diar-venv/Scripts/python.exe scripts/benchmark_voiceprints_ecapa_vs_redimnet2.py \\
        --candidate-b6 .cache/candidate_voice_profiles_redimnet2_b6.json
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
from typing import Any, Callable, Dict, List, Optional, Tuple

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
for p in (str(REPO_ROOT), str(REPO_ROOT / "spaces" / "zerogpu-transcriber"), str(REPO_ROOT / "scripts")):
    if p not in sys.path:
        sys.path.insert(0, p)

import spacepipe_transcribe_core as core


# ==============================================================================
# PRE-DECLARED PASS CRITERIA (LOCKED BEFORE BENCHMARK EXECUTION)
# ==============================================================================
PASS_CRITERIA = {
    "max_false_ids_known": 0,
    "max_false_accepts_unknown": 0,
    "min_separation_median_minus_unk_max": 0.08,
    "require_known_recall_gte_ecapa": True,
    "require_noisy_recall_gte_ecapa": True,
}

# Fixed operating points (NOT tuned post-hoc)
OPERATING_THRESHOLDS = {
    core.ECAPA_MODEL_ID: {"min_similarity": 0.54, "review_min_similarity": 0.45, "min_margin": 0.06},
    "redimnet2-b6": {"min_similarity": 0.70, "review_min_similarity": 0.55, "min_margin": 0.06},
    "redimnet2-b2": {"min_similarity": 0.70, "review_min_similarity": 0.55, "min_margin": 0.06},
}


def load_16k_mono(path: Path, max_sec: float = 20.0) -> np.ndarray:
    import soundfile as sf

    if path.suffix.lower() == ".wav":
        try:
            data, sr = sf.read(str(path), dtype="float32")
            if sr == 16000:
                if data.ndim > 1:
                    data = data.mean(axis=1)
                return np.asarray(data[: int(max_sec * 16000)], dtype=np.float32)
        except Exception:
            pass
    with tempfile.TemporaryDirectory(prefix="sp_bench_") as tmp:
        wav_p = Path(tmp) / "clip_16k.wav"
        core.condition_audio_to_16k_mono(str(path), str(wav_p))
        data, _sr = sf.read(str(wav_p), dtype="float32")
        if data.ndim > 1:
            data = data.mean(axis=1)
        return np.asarray(data[: int(max_sec * 16000)], dtype=np.float32)


def add_pinkish_noise(pcm: np.ndarray, snr_db: float = 12.0, seed: int = 42) -> np.ndarray:
    """Adds reproducible room/mic broadband noise at a fixed SNR (dB)."""
    rng = np.random.default_rng(seed)
    white = rng.standard_normal(len(pcm)).astype(np.float32)
    # Simple 1-pole lowpass to approximate realistic Spaces mic hiss/rumble
    noise = np.convolve(white, np.array([0.25, 0.5, 0.25], dtype=np.float32), mode="same")
    sig_rms = float(np.sqrt(np.mean(pcm ** 2))) + 1e-8
    noise_rms = float(np.sqrt(np.mean(noise ** 2))) + 1e-8
    target_noise_rms = sig_rms / (10.0 ** (snr_db / 20.0))
    mixed = pcm + noise * (target_noise_rms / noise_rms)
    peak = float(np.max(np.abs(mixed)))
    return (mixed / peak).astype(np.float32) if peak > 1.0 else mixed.astype(np.float32)


def build_labeled_eval_sets() -> Dict[str, List[Dict[str, Any]]]:
    """
    Constructs reproducible separate-session labeled datasets strictly disjoint from
    each speaker's primary enrollment reference file.
    """
    known_candidates = [
        ("Angela", REPO_ROOT / "public/candidate_samples/Angela_Candidate_Quote01.mp3"),
        ("Angela", REPO_ROOT / "special_clips/Cue_01_AQ-0095_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_01_AQ-0269_Angela_Maggard.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_02_AQ-0097_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_04_AQ-0118_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_05_AQ-0119_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0142_Angela.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0241_Angela_Maggard.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0244_Angela_Maggard.wav"),
        ("Angela", REPO_ROOT / "special_clips/Cue_AQ-0248_Angela_Maggard.wav"),
        ("Logan", REPO_ROOT / "special_clips/Cue_01_AQ-0278_Logan_Black.wav"),
        ("Logan", REPO_ROOT / "special_clips/Cue_02_AQ-0280_Logan_Black.wav"),
        ("Logan", REPO_ROOT / "special_clips/Cue_05_AQ-0283_Logan_Black.wav"),
        ("Shane", REPO_ROOT / "public/candidate_samples/Shane_Candidate_Quote07.mp3"),
        ("Shane", REPO_ROOT / "public/candidate_samples/Shane_Live_Solo_Segment.mp3"),
        ("Mary", REPO_ROOT / "public/candidate_samples/Mary_Candidate_Clip01.wav"),
        ("Oor", REPO_ROOT / "special_clips/Cue_03_AQ-0281_Orr_ThirdParty_Speak.wav"),
        ("Sine", REPO_ROOT / "special_clips/Cue_06_AQ-0239_Sian_Speaker_1.wav"),
        ("Sav", REPO_ROOT / "speaker_samples/Sav/reference_2_20261213.mp3"),
        ("Dr Kintsugi", REPO_ROOT / "speaker_samples/Dr Kintsugi/local45_VS-15.wav"),
    ]
    known_clips = [
        {"speaker": spk, "path": p, "label": p.name}
        for spk, p in known_candidates
        if p.is_file() and p.stat().st_size > 10_000
    ]

    # Real un-enrolled community voices
    unfamiliar_clips: List[Dict[str, Any]] = []
    for label, rel in [
        ("CommunitySpeaker3", "special_clips/Cue_01_AQ-0279_Speaker_3_Community_.wav"),
        ("EyewitnessSpeaker8", "special_clips/Cue_04_AQ-0282_Speaker_8_Eyewitness.wav"),
    ]:
        p = REPO_ROOT / rel
        if p.is_file() and p.stat().st_size > 10_000:
            unfamiliar_clips.append({"speaker": label, "path": p, "label": p.name, "holdout_name": None})

    # Holdout out-of-gallery voices: temporarily removed from gallery during unknown evaluation
    holdout_speakers = [
        "Paul Vidal", "Conscious Culprit", "Eric Hecker", "Holly",
        "Kimb", "Lana", "Alana", "Ophelia",
    ]
    for hs in holdout_speakers:
        hdir = REPO_ROOT / "speaker_samples" / hs
        if hdir.is_dir():
            files = sorted([f for f in hdir.iterdir() if f.is_file() and f.suffix.lower() in (".wav", ".mp3", ".m4a")])
            if files:
                unfamiliar_clips.append({
                    "speaker": f"Holdout:{hs}",
                    "path": files[0],
                    "label": f"{hs}/{files[0].name}",
                    "holdout_name": hs,
                })

    return {"known": known_clips, "unfamiliar": unfamiliar_clips}


def _embed_clean_windows(
    pcm: np.ndarray,
    embed_fn: Callable[[np.ndarray], Optional[np.ndarray]],
    min_sec: float = 2.0,
    window_sec: float = 8.0,
    max_windows: int = 6,
) -> Optional[np.ndarray]:
    """Slices a solo clip into >= 2.0s windows (up to 6), embeds each, and averages L2 unit vectors."""
    sr = 16000
    min_n = int(min_sec * sr)
    win_n = int(window_sec * sr)
    if len(pcm) < min_n:
        return None
    slices = []
    if len(pcm) <= win_n:
        slices = [pcm]
    else:
        for pos in range(0, len(pcm), win_n):
            sl = pcm[pos: pos + win_n]
            if len(sl) >= min_n:
                slices.append(sl)
            if len(slices) >= max_windows:
                break
    vecs = []
    for sl in slices:
        v = core.valid_embedding(embed_fn(sl))
        if v is not None:
            vecs.append(v)
    if not vecs:
        return None
    return core.valid_embedding(np.mean(np.stack(vecs, axis=0), axis=0))


def evaluate_model(
    model_id: str,
    gallery_profiles: Dict[str, Any],
    embed_fn: Callable[[np.ndarray], Optional[np.ndarray]],
    eval_sets: Dict[str, List[Dict[str, Any]]],
    pcm_cache: Dict[str, np.ndarray],
) -> Dict[str, Any]:
    thresholds = OPERATING_THRESHOLDS[model_id]
    min_sim = thresholds["min_similarity"]
    rev_sim = thresholds["review_min_similarity"]
    min_margin = thresholds["min_margin"]

    def _score_one(centroid: np.ndarray, profiles: Dict[str, Any]) -> Dict[str, Any]:
        res = core.match_biometrics_detailed(
            {"c0": centroid},
            profiles,
            min_similarity=min_sim,
            review_min_similarity=rev_sim,
            min_margin=min_margin,
            require_verified=True,
            expected_embedding_model=model_id,
        )
        if "c0" in res["matches"]:
            info = res["match_scores"]["c0"]
            return {"status": "assigned", "predicted": info["speaker"], "score": info["score"], "margin": info["margin"]}
        if "c0" in res["borderline"]:
            info = res["borderline"]["c0"]
            return {"status": "borderline", "predicted": None, "candidate": info["candidate_speaker"], "score": info["candidate_score"], "margin": info["margin"]}
        info = res["rejected"].get("c0") or {}
        return {"status": "unknown", "predicted": None, "candidate": info.get("top_candidate"), "score": info.get("top_score", 0.0), "margin": info.get("margin", 0.0)}

    # 1. Known separate-session clips (clean)
    known_results = []
    known_correct = 0
    known_wrong = 0
    known_borderline_right = 0
    known_scores = []

    for item in eval_sets["known"]:
        pcm = pcm_cache[str(item["path"])]
        # Exclude the exact same speaker's reference ONLY if clip is in speaker_samples (Sav/Dr Kintsugi use 2nd file)
        c_vec = _embed_clean_windows(pcm, embed_fn)
        if c_vec is None:
            continue
        r = _score_one(c_vec, gallery_profiles)
        r["expected"] = item["speaker"]
        r["clip"] = item["label"]
        # Direct cosine to expected speaker profile
        exp_vec = core.extract_profile_embedding(gallery_profiles.get(item["speaker"]), expected_embedding_model=model_id)
        if exp_vec is not None:
            r["true_speaker_sim"] = round(core.compute_cosine_similarity(c_vec, exp_vec), 4)
            known_scores.append(r["true_speaker_sim"])
        if r["status"] == "assigned":
            if r["predicted"] == item["speaker"]:
                known_correct += 1
            else:
                known_wrong += 1
        elif r["status"] == "borderline" and r.get("candidate") == item["speaker"]:
            known_borderline_right += 1
        known_results.append(r)

    # 2. Unfamiliar / out-of-gallery voices
    unk_results = []
    unk_false_accepts = 0
    unk_borderline = 0
    unk_max_scores = []
    for item in eval_sets["unfamiliar"]:
        pcm = pcm_cache[str(item["path"])]
        c_vec = _embed_clean_windows(pcm, embed_fn)
        if c_vec is None:
            continue
        # Remove held-out speaker from gallery to simulate genuine unfamiliar speaker
        if item["holdout_name"]:
            test_gallery = {k: v for k, v in gallery_profiles.items() if k != item["holdout_name"]}
        else:
            test_gallery = gallery_profiles
        r = _score_one(c_vec, test_gallery)
        r["expected"] = "UNKNOWN"
        r["clip"] = item["label"]
        unk_max_scores.append(float(r.get("score") or 0.0))
        if r["status"] == "assigned":
            unk_false_accepts += 1
        elif r["status"] == "borderline":
            unk_borderline += 1
        unk_results.append(r)

    # 3. Noisy clips (12 dB SNR on all known separate-session clips)
    noisy_correct = 0
    noisy_wrong = 0
    noisy_total = 0
    for idx, item in enumerate(eval_sets["known"]):
        pcm_noisy = add_pinkish_noise(pcm_cache[str(item["path"])], snr_db=12.0, seed=100 + idx)
        c_vec = _embed_clean_windows(pcm_noisy, embed_fn)
        if c_vec is None:
            continue
        noisy_total += 1
        r = _score_one(c_vec, gallery_profiles)
        if r["status"] == "assigned":
            if r["predicted"] == item["speaker"]:
                noisy_correct += 1
            else:
                noisy_wrong += 1

    # 4. Crosstalk stress test: 12s clip = [0-4s Speaker A solo] + [4-8s A+B overlap] + [8-12s Speaker B solo]
    # Compare raw full-turn embedding (contaminated by 4s overlap) vs regular-timeline subtracted (>= 2.0s clean)
    crosstalk_summary: Dict[str, Any] = {"tested": False}
    angela_item = next((x for x in eval_sets["known"] if x["speaker"] == "Angela"), None)
    logan_item = next((x for x in eval_sets["known"] if x["speaker"] == "Logan"), None)
    if angela_item and logan_item:
        a_pcm = pcm_cache[str(angela_item["path"])][: 8 * 16000]
        b_pcm = pcm_cache[str(logan_item["path"])][: 8 * 16000]
        if len(a_pcm) >= 8 * 16000 and len(b_pcm) >= 8 * 16000:
            sr = 16000
            mix = np.zeros(12 * sr, dtype=np.float32)
            mix[: 8 * sr] += a_pcm
            mix[4 * sr: 12 * sr] += b_pcm
            peak = float(np.max(np.abs(mix)))
            if peak > 1e-6:
                mix = mix / peak
            reg_turns = [
                {"start": 0.0, "end": 8.0, "speaker": "SPEAKER_00"},
                {"start": 4.0, "end": 12.0, "speaker": "SPEAKER_01"},
            ]
            # Contaminated (raw full 8s turns including 4s overlap)
            raw_c0 = core.valid_embedding(embed_fn(mix[: 8 * sr]))
            raw_c1 = core.valid_embedding(embed_fn(mix[4 * sr: 12 * sr]))
            # Clean (regular-timeline crosstalk subtracted >= 2.0s -> [0-4s] and [8-12s])
            clean_centroids, _ = core.extract_cluster_embeddings_from_diarization(
                audio_16k=mix, regular_turns=reg_turns, embed_fn=embed_fn, sample_rate=sr, min_duration_sec=2.0
            )
            raw_res = core.match_biometrics_detailed(
                {k: v for k, v in [("SPEAKER_00", raw_c0), ("SPEAKER_01", raw_c1)] if v is not None},
                gallery_profiles,
                min_similarity=min_sim,
                review_min_similarity=rev_sim,
                min_margin=min_margin,
                expected_embedding_model=model_id,
            )
            clean_res = core.match_biometrics_detailed(
                clean_centroids,
                gallery_profiles,
                min_similarity=min_sim,
                review_min_similarity=rev_sim,
                min_margin=min_margin,
                expected_embedding_model=model_id,
            )
            crosstalk_summary = {
                "tested": True,
                "raw_overlapped_matches": raw_res["matches"],
                "clean_subtracted_matches": clean_res["matches"],
                "clean_subtracted_scores": {
                    k: (clean_res["match_scores"].get(k) or clean_res["borderline"].get(k) or clean_res["rejected"].get(k))
                    for k in ("SPEAKER_00", "SPEAKER_01")
                },
            }

    total_known = len(known_results)
    total_unk = len(unk_results)
    known_median_sim = round(float(np.median(known_scores)), 4) if known_scores else 0.0
    known_min_sim = round(float(np.min(known_scores)), 4) if known_scores else 0.0
    unk_max_sim = round(float(np.max(unk_max_scores)), 4) if unk_max_scores else 0.0
    separation = round(known_median_sim - unk_max_sim, 4)

    return {
        "model_id": model_id,
        "thresholds": thresholds,
        "known": {
            "total": total_known,
            "correct": known_correct,
            "recall": round(known_correct / float(max(1, total_known)), 4),
            "false_ids": known_wrong,
            "borderline_right_candidate": known_borderline_right,
            "true_sim_median": known_median_sim,
            "true_sim_min": known_min_sim,
            "details": known_results,
        },
        "unfamiliar": {
            "total": total_unk,
            "false_accepts": unk_false_accepts,
            "rejection_rate": round((total_unk - unk_false_accepts) / float(max(1, total_unk)), 4),
            "borderline_flagged": unk_borderline,
            "max_impostor_sim": unk_max_sim,
            "details": unk_results,
        },
        "noisy_12db": {
            "total": noisy_total,
            "correct": noisy_correct,
            "recall": round(noisy_correct / float(max(1, noisy_total)), 4),
            "false_ids": noisy_wrong,
        },
        "crosstalk_stress": crosstalk_summary,
        "separation_known_median_minus_unk_max": separation,
    }


def evaluate_gate(candidate: Dict[str, Any], baseline: Dict[str, Any]) -> Dict[str, Any]:
    checks = {
        "zero_false_ids_known": candidate["known"]["false_ids"] <= PASS_CRITERIA["max_false_ids_known"],
        "zero_false_accepts_unknown": candidate["unfamiliar"]["false_accepts"] <= PASS_CRITERIA["max_false_accepts_unknown"],
        "known_recall_gte_ecapa": candidate["known"]["recall"] >= baseline["known"]["recall"],
        "noisy_recall_gte_ecapa": (
            candidate["noisy_12db"]["recall"] >= baseline["noisy_12db"]["recall"]
            and candidate["noisy_12db"]["false_ids"] <= PASS_CRITERIA["max_false_ids_known"]
        ),
        "separation_gte_floor": candidate["separation_known_median_minus_unk_max"] >= PASS_CRITERIA["min_separation_median_minus_unk_max"],
    }
    return {
        "passed": all(checks.values()),
        "checks": checks,
    }


def main() -> int:
    parser = argparse.ArgumentParser(description="Head-to-head voiceprint benchmark: ECAPA vs ReDimNet2")
    parser.add_argument("--ecapa-gallery", default=str(REPO_ROOT / "voice_profiles.json"))
    parser.add_argument("--candidate-b6", default=str(REPO_ROOT / ".cache/candidate_voice_profiles_redimnet2_b6.json"))
    parser.add_argument("--candidate-b2", default="", help="Optional ReDimNet2-B2 candidate gallery JSON")
    parser.add_argument("--out", default=str(REPO_ROOT / ".cache/voiceprint_benchmark_report.json"))
    args = parser.parse_args()

    import torch
    from speechbrain.inference.speaker import EncoderClassifier

    device = "cuda" if torch.cuda.is_available() else "cpu"
    print(f"[*] Benchmark device: {device} ({torch.cuda.get_device_name(0) if device == 'cuda' else 'CPU'})", flush=True)
    print(f"[*] Pre-declared pass criteria: {json.dumps(PASS_CRITERIA)}", flush=True)

    eval_sets = build_labeled_eval_sets()
    print(f"[*] Dataset: {len(eval_sets['known'])} known separate-session clips, {len(eval_sets['unfamiliar'])} unfamiliar/holdout voices", flush=True)

    # Pre-decode all clips once to identical 16kHz mono float32 arrays
    pcm_cache: Dict[str, np.ndarray] = {}
    for group in (eval_sets["known"], eval_sets["unfamiliar"]):
        for item in group:
            key = str(item["path"])
            if key not in pcm_cache:
                pcm_cache[key] = load_16k_mono(item["path"], max_sec=20.0)

    results: Dict[str, Any] = {}

    # 1. Baseline: SpeechBrain ECAPA-TDNN
    print("\n[*] Evaluating Baseline: SpeechBrain ECAPA-TDNN...", flush=True)
    ecapa_gallery = json.loads(Path(args.ecapa_gallery).read_text(encoding="utf-8")).get("profiles", {})
    sb_cache = str(REPO_ROOT / ".cache/speechbrain_bench")
    sb_clf = EncoderClassifier.from_hparams(
        source=core.ECAPA_MODEL_ID,
        savedir=sb_cache,
        run_opts={"device": device},
    )

    def _ecapa_embed(sl: np.ndarray) -> Optional[np.ndarray]:
        arr = core.preprocess_wav_for_voiceprint(sl, peak_normalize=True)
        t = torch.from_numpy(arr).unsqueeze(0).to(device)
        with torch.inference_mode():
            v = sb_clf.encode_batch(t).squeeze().detach().cpu().numpy().astype(np.float32)
        return core.valid_embedding(v)

    t0 = time.perf_counter()
    results[core.ECAPA_MODEL_ID] = evaluate_model(core.ECAPA_MODEL_ID, ecapa_gallery, _ecapa_embed, eval_sets, pcm_cache)
    results[core.ECAPA_MODEL_ID]["eval_sec"] = round(time.perf_counter() - t0, 2)
    del sb_clf
    gc.collect()
    if device == "cuda":
        torch.cuda.empty_cache()

    # 2. Candidate: ReDimNet2-B6 (and optional B2)
    candidates = [("b6", args.candidate_b6)]
    if args.candidate_b2:
        candidates.append(("b2", args.candidate_b2))

    gates: Dict[str, Any] = {}
    for var, gal_path_str in candidates:
        gal_path = Path(gal_path_str)
        if not gal_path.exists():
            print(f"[!] Skipping ReDimNet2-{var}: candidate gallery not found at {gal_path}", flush=True)
            continue
        model_ver = core.redimnet2_model_version(var)
        print(f"\n[*] Evaluating Candidate: {model_ver}...", flush=True)
        gal = json.loads(gal_path.read_text(encoding="utf-8")).get("profiles", {})
        rd_model = core.load_redimnet2_encoder(variant=var, device=device)

        def _rd_embed(sl: np.ndarray, _m=rd_model) -> Optional[np.ndarray]:
            return core.extract_redimnet2_embedding(_m, sl, device=device, peak_normalize=True, use_fp16=(device == "cuda"))

        t1 = time.perf_counter()
        results[model_ver] = evaluate_model(model_ver, gal, _rd_embed, eval_sets, pcm_cache)
        results[model_ver]["eval_sec"] = round(time.perf_counter() - t1, 2)
        gates[model_ver] = evaluate_gate(results[model_ver], results[core.ECAPA_MODEL_ID])

        del rd_model
        gc.collect()
        if device == "cuda":
            torch.cuda.empty_cache()

    report = {
        "pass_criteria": PASS_CRITERIA,
        "operating_thresholds": OPERATING_THRESHOLDS,
        "dataset_counts": {
            "known_separate_session": len(eval_sets["known"]),
            "unfamiliar_out_of_gallery": len(eval_sets["unfamiliar"]),
        },
        "results": results,
        "promotion_gates": gates,
    }

    out_path = Path(args.out)
    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(report, indent=2, ensure_ascii=False), encoding="utf-8")

    # Print crisp executive summary table
    print("\n================ VOICEPRINT BENCHMARK SUMMARY ================", flush=True)
    for mid, r in results.items():
        print(
            f"  {mid:<36} | known={r['known']['correct']}/{r['known']['total']} ({r['known']['recall']*100:.1f}%) "
            f"false_ids={r['known']['false_ids']} | unk_reject={r['unfamiliar']['rejection_rate']*100:.1f}% "
            f"(FA={r['unfamiliar']['false_accepts']}, max_sim={r['unfamiliar']['max_impostor_sim']:.3f}) | "
            f"noisy={r['noisy_12db']['correct']}/{r['noisy_12db']['total']} ({r['noisy_12db']['recall']*100:.1f}%, FA={r['noisy_12db']['false_ids']}) | "
            f"sep={r['separation_known_median_minus_unk_max']:+.3f}",
            flush=True,
        )
    for mid, g in gates.items():
        print(f"  GATE [{mid}]: {'PASS' if g['passed'] else 'HOLD (FAILED)'} -> {g['checks']}", flush=True)
    print(f"[✓] Full benchmark report saved to {out_path}", flush=True)
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
