#!/usr/bin/env python3
"""
scripts/migrate_voiceprints_redimnet2.py

Re-enrolls SpacePipe's saved speaker reference clips using pinned ReDimNet2 weights.

SAFETY DEFAULT:
  Writes to a PRIVATE candidate gallery (`.cache/candidate_voice_profiles_redimnet2_<variant>.json`)
  and NEVER touches production `voice_profiles.json` or `public/voice_profiles.json` unless
  `--promote` is explicitly passed after benchmark approval.

When `--promote` IS passed:
  - Saves a timestamped backup of production `voice_profiles.json` under `.cache/voice_profile_backups/`
  - Preserves previous ECAPA embeddings under each profile's `embeddings_by_model` for clean rollback
  - Tags top-level and per-profile entries with `model_version="redimnet2-<variant>"` and exact
    pinned preprocessing/weight metadata.

Usage:
    # Build private candidate gallery (default, non-destructive):
    .cache/cuda-diar-venv/Scripts/python.exe scripts/migrate_voiceprints_redimnet2.py --variant b6

    # Dry-run without writing files:
    .cache/cuda-diar-venv/Scripts/python.exe scripts/migrate_voiceprints_redimnet2.py --variant b6 --dry-run
"""

from __future__ import annotations

import argparse
import copy
import datetime
import json
import os
import shutil
import sys
import tempfile
from pathlib import Path
from typing import Any, Dict, List, Optional

import numpy as np

REPO_ROOT = Path(__file__).resolve().parents[1]
for p in (str(REPO_ROOT), str(REPO_ROOT / "spaces" / "zerogpu-transcriber"), str(REPO_ROOT / "scripts")):
    if p not in sys.path:
        sys.path.insert(0, p)

import spacepipe_transcribe_core as core


def _resolve_local_sample_paths(profile_name: str, profile: Dict[str, Any]) -> List[Path]:
    """Resolves all existing local reference audio files for a profile without re-downloading."""
    candidates: List[Path] = []
    seen = set()

    def _add(raw_path: Optional[str]) -> None:
        if not raw_path or not isinstance(raw_path, str):
            return
        cleaned = raw_path.strip().lstrip("/\\")
        for base in (REPO_ROOT, REPO_ROOT / "public"):
            p = (base / cleaned).resolve()
            if p.is_file() and str(p) not in seen:
                seen.add(str(p))
                candidates.append(p)
                return

    _add(profile.get("sample_audio_url"))
    _add(profile.get("sample_audio_path"))
    for s in (profile.get("samples") or []):
        if isinstance(s, dict):
            _add(s.get("audio_url"))
            _add(s.get("audio_path"))

    # Fallback: look inside speaker_samples/<profile_name>/
    spk_dir = REPO_ROOT / "speaker_samples" / profile_name
    if not candidates and spk_dir.is_dir():
        for ext in ("*.wav", "*.mp3", "*.m4a", "*.flac"):
            for p in sorted(spk_dir.glob(ext)):
                rp = str(p.resolve())
                if rp not in seen:
                    seen.add(rp)
                    candidates.append(p.resolve())

    return candidates


def _load_16k_mono_pcm(audio_path: Path) -> np.ndarray:
    """Decodes any audio container cleanly to 16kHz mono float32 via FFmpeg + soundfile."""
    import soundfile as sf

    if audio_path.suffix.lower() == ".wav":
        try:
            data, sr = sf.read(str(audio_path), dtype="float32")
            if sr == 16000:
                if data.ndim > 1:
                    data = data.mean(axis=1)
                return np.asarray(data, dtype=np.float32)
        except Exception:
            pass

    with tempfile.TemporaryDirectory(prefix="sp_mig_") as tmp_dir:
        wav_out = Path(tmp_dir) / "norm_16k.wav"
        core.condition_audio_to_16k_mono(str(audio_path), str(wav_out))
        data, _sr = sf.read(str(wav_out), dtype="float32")
        if data.ndim > 1:
            data = data.mean(axis=1)
        return np.asarray(data, dtype=np.float32)


def _embed_reference_pcm(
    model: Any,
    pcm: np.ndarray,
    device: str,
    window_sec: float = 12.0,
    min_sec: float = 2.0,
    max_windows: int = 8,
    use_fp16: bool = False,
) -> Optional[np.ndarray]:
    """
    Extracts a unit-normalized ReDimNet2 centroid from a reference clip using the EXACT
    same pinned preprocessing and windowing used at inference time.
    """
    sr = 16000
    if len(pcm) < int(0.5 * sr):
        return None

    win_samples = int(round(window_sec * sr))
    min_samples = int(round(min_sec * sr))
    if len(pcm) <= win_samples:
        slices = [pcm]
    else:
        # Evenly sample up to max_windows clean windows across long reference clips
        total_wins = max(1, len(pcm) // win_samples)
        step = max(1, total_wins // max_windows)
        slices = []
        for idx in range(0, len(pcm), win_samples * step):
            sl = pcm[idx: idx + win_samples]
            if len(sl) >= min_samples:
                slices.append(sl)
            if len(slices) >= max_windows:
                break
        if not slices:
            slices = [pcm[:win_samples]]

    embs = []
    for sl in slices:
        v = core.extract_redimnet2_embedding(
            model, sl, device=device, peak_normalize=True, min_samples=min(4000, len(sl)), use_fp16=use_fp16
        )
        if v is not None:
            embs.append(v)

    if not embs:
        return None
    mean_v = np.mean(np.stack(embs, axis=0), axis=0)
    return core.valid_embedding(mean_v)


def main() -> int:
    parser = argparse.ArgumentParser(description="Build private ReDimNet2 candidate voiceprint gallery")
    parser.add_argument("--source", default=str(REPO_ROOT / "voice_profiles.json"), help="Source voice_profiles.json")
    parser.add_argument("--variant", default="b6", help="ReDimNet2 variant (b6, b2, b3, b0)")
    parser.add_argument("--train-type", default=core.REDIMNET2_PINNED_TRAIN_TYPE)
    parser.add_argument("--dataset", default=None, help="Pinned PalabraAI dataset (default: vb2+vox2_v0 for b6)")
    parser.add_argument("--onnx-path", default="", help="Optional ONNX model path fallback")
    parser.add_argument("--out", default="", help="Output candidate gallery JSON path")
    parser.add_argument("--device", default="cuda", choices=("cuda", "cpu"))
    parser.add_argument("--fp16", action="store_true", help="Run ReDimNet2 inference in FP16 autocast on CUDA")
    parser.add_argument("--dry-run", action="store_true", help="Report plan without writing output files")
    parser.add_argument(
        "--promote",
        action="store_true",
        help="Explicitly promote ReDimNet2 embeddings into production voice_profiles.json (creates backup first)",
    )
    args = parser.parse_args()

    source_path = Path(args.source)
    if not source_path.exists():
        raise FileNotFoundError(f"Source gallery not found: {source_path}")

    resolved_dataset = args.dataset or core.REDIMNET2_DATASETS_BY_VARIANT.get(args.variant.lower(), "vox2")
    model_ver = core.redimnet2_model_version(args.variant)
    out_path = Path(args.out) if args.out else (
        REPO_ROOT / ".cache" / f"candidate_voice_profiles_{model_ver.replace('-', '_')}.json"
    )

    raw = json.loads(source_path.read_text(encoding="utf-8"))
    profiles = raw.get("profiles", {})
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    print(f"[*] Source gallery: {source_path} ({len(profiles)} profiles)", flush=True)
    print(f"[*] Target model:   {model_ver} (PalabraAI/redimnet2, train_type={args.train_type}, dataset={resolved_dataset})", flush=True)
    print(f"[*] Output mode:    {'PROMOTE TO PRODUCTION' if args.promote else f'PRIVATE CANDIDATE GALLERY ({out_path})'}", flush=True)

    import torch
    device = args.device if (args.device == "cuda" and torch.cuda.is_available()) else "cpu"
    model = core.load_redimnet2_encoder(
        variant=args.variant,
        train_type=args.train_type,
        dataset=resolved_dataset,
        device=device,
        onnx_path=args.onnx_path or None,
    )

    rebuilt = copy.deepcopy(raw)
    rebuilt["version"] = "3.0-redimnet2"
    rebuilt["updated_at"] = now_iso
    rebuilt["embedding_model"] = model_ver
    rebuilt["model_version"] = model_ver
    rebuilt["model_spec"] = {
        "repo": "PalabraAI/redimnet2",
        "variant": args.variant.lower(),
        "train_type": args.train_type,
        "dataset": resolved_dataset,
        "onnx_path": args.onnx_path or None,
        "fp16": bool(args.fp16 and device == "cuda"),
        "preprocessing": dict(core.REDIMNET2_PREPROCESSING_SPEC),
    }

    ok_count = 0
    missing_audio: List[str] = []
    failed_embed: List[str] = []
    emb_dim: Optional[int] = None

    for name, pdata in sorted(rebuilt.get("profiles", {}).items()):
        if not isinstance(pdata, dict):
            continue
        # Preserve prior embedding inside embeddings_by_model for clean rollback / auditing
        prev_model = pdata.get("model_version") or pdata.get("embedding_model")
        prev_emb = pdata.get("embedding")
        by_model = dict(pdata.get("embeddings_by_model") or {})
        if prev_model and isinstance(prev_emb, list) and len(prev_emb) > 0:
            by_model[prev_model] = {
                "embedding": prev_emb,
                "embedding_dim": len(prev_emb),
                "model_version": prev_model,
            }

        sample_paths = _resolve_local_sample_paths(name, pdata)
        if not sample_paths:
            missing_audio.append(name)
            continue

        file_vecs: List[np.ndarray] = []
        used_files: List[str] = []
        for sp in sample_paths:
            try:
                pcm = _load_16k_mono_pcm(sp)
                v = _embed_reference_pcm(model, pcm, device=device, use_fp16=args.fp16)
                if v is not None:
                    file_vecs.append(v)
                    used_files.append(str(sp.relative_to(REPO_ROOT)).replace("\\", "/"))
            except Exception as exc:
                print(f"  [!] Failed embedding {name} ({sp.name}): {exc}", flush=True)

        if not file_vecs:
            failed_embed.append(name)
            continue

        centroid = core.valid_embedding(np.mean(np.stack(file_vecs, axis=0), axis=0))
        if centroid is None:
            failed_embed.append(name)
            continue

        emb_list = [float(x) for x in centroid.tolist()]
        emb_dim = len(emb_list)
        by_model[model_ver] = {
            "embedding": emb_list,
            "embedding_dim": emb_dim,
            "model_version": model_ver,
            "reference_files": used_files,
            "updated_at": now_iso,
        }

        pdata["embedding"] = emb_list
        pdata["embedding_model"] = model_ver
        pdata["model_version"] = model_ver
        pdata["embedding_dim"] = emb_dim
        pdata["embeddings_by_model"] = by_model
        pdata["last_updated"] = now_iso
        ok_count += 1

    if emb_dim is not None:
        rebuilt["embedding_dim"] = emb_dim

    print(
        f"[✓] Embedded {ok_count}/{len(profiles)} speakers (dim={emb_dim}, "
        f"missing_audio={len(missing_audio)}, failed={len(failed_embed)})",
        flush=True,
    )
    if missing_audio:
        print(f"    Missing local audio: {missing_audio}", flush=True)
    if failed_embed:
        print(f"    Failed embedding:    {failed_embed}", flush=True)

    if args.dry_run:
        print("[*] --dry-run set; no files written.", flush=True)
        return 0

    out_path.parent.mkdir(parents=True, exist_ok=True)
    out_path.write_text(json.dumps(rebuilt, indent=2, ensure_ascii=False), encoding="utf-8")
    print(f"[✓] Candidate gallery saved to {out_path}", flush=True)

    if args.promote:
        backup_dir = REPO_ROOT / ".cache" / "voice_profile_backups"
        backup_dir.mkdir(parents=True, exist_ok=True)
        stamp = datetime.datetime.now(datetime.timezone.utc).strftime("%Y%m%dT%H%M%SZ")
        backup_file = backup_dir / f"voice_profiles_pre_{model_ver}_{stamp}.json"
        shutil.copy2(source_path, backup_file)
        print(f"[*] Production backup saved to {backup_file}", flush=True)
        for prod_target in (REPO_ROOT / "voice_profiles.json", REPO_ROOT / "public" / "voice_profiles.json"):
            prod_target.write_text(json.dumps(rebuilt, indent=2, ensure_ascii=False), encoding="utf-8")
        print("[✓] Promoted candidate gallery to voice_profiles.json and public/voice_profiles.json", flush=True)

    return 0


if __name__ == "__main__":
    raise SystemExit(main())
