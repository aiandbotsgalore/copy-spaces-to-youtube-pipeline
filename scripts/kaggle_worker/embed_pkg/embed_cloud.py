#!/usr/bin/env python3
"""
scripts/kaggle_worker/embed_pkg/embed_cloud.py

Cloud-only Kaggle T4 semantic search archive embedder for SpacePipe.
Reads model settings from config/pipeline_models.json (Snowflake Arctic Embed M v2.0
with CLS pooling + L2 normalization + attribution-safe context formatting),
generates atomic .embeddings.bin + .embeddings.json pairs, and validates byte counts.
"""

from __future__ import annotations

import hashlib
import json
import os
import sys
import time
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List

import numpy as np


def build_attribution_safe_embedding_text(
    segments: List[Dict[str, Any]],
    index: int,
    preceding_turns: int = 1,
    max_context_chars: int = 280,
) -> str:
    """Matches buildAttributionSafeEmbeddingText() in server/transcriptSearchService.ts."""
    target = segments[index]
    spk = (target.get("speaker") or "Unknown").strip()
    txt = (target.get("text") or "").strip()
    target_block = f"[Target Speaker: {spk}] {txt}"
    if preceding_turns <= 0 or index <= 0:
        return target_block
    ctx_parts = []
    for i in range(max(0, index - preceding_turns), index):
        prev = segments[i]
        p_txt = (prev.get("text") or "").strip()
        if p_txt:
            p_spk = (prev.get("speaker") or "Unknown").strip()
            ctx_parts.append(f"{p_spk}: {p_txt}")
    if not ctx_parts:
        return target_block
    ctx_joined = " / ".join(ctx_parts)[:max_context_chars]
    return f"[Context Only: {ctx_joined}] | {target_block}"


def compute_transcript_hash(segments: List[Dict[str, Any]]) -> str:
    norm = [
        {"s": round(float(x.get("start", 0.0)), 3), "e": round(float(x.get("end", 0.0)), 3),
         "k": str(x.get("speaker") or ""), "t": str(x.get("text") or "").strip()}
        for x in segments
    ]
    return hashlib.sha256(json.dumps(norm, separators=(",", ":"), ensure_ascii=False).encode("utf-8")).hexdigest()[:24]


def load_cloud_embedding_model(model_id: str, device: str = "cuda"):
    """Loads Hugging Face embedding model safely on cloud GPUs without requiring xformers."""
    import torch
    from transformers import AutoConfig, AutoModel, AutoTokenizer

    tok = AutoTokenizer.from_pretrained(model_id, trust_remote_code=True)
    cfg = AutoConfig.from_pretrained(model_id, trust_remote_code=True)
    if hasattr(cfg, "use_memory_efficient_attention"):
        cfg.use_memory_efficient_attention = False
    if hasattr(cfg, "unpad_inputs"):
        cfg.unpad_inputs = False
    dev = device if (device == "cuda" and torch.cuda.is_available()) else "cpu"
    mod = AutoModel.from_pretrained(model_id, config=cfg, trust_remote_code=True, add_pooling_layer=False).to(dev).eval()
    return tok, mod


def embed_episode_cloud(
    tag: str,
    raw_segments: List[Dict[str, Any]],
    out_dir: Path,
    tokenizer: Any,
    model: Any,
    *,
    model_id: str,
    dims: int,
    pooling: str = "cls",
    max_length: int = 512,
    preceding_turns: int = 1,
    max_context_chars: int = 280,
    batch_size: int = 128,
    title: str = "",
) -> bool:
    import torch

    valid_segments = []
    for s in raw_segments:
        text = (s.get("text") or "").strip()
        if not text:
            continue
        valid_segments.append({
            "index": len(valid_segments),
            "start": float(s.get("start") or 0.0),
            "end": float(s.get("end") or s.get("start") or 0.0),
            "speaker": (s.get("speaker") or "Unknown").strip(),
            "text": text,
        })
    if not valid_segments:
        return False

    input_texts = [
        build_attribution_safe_embedding_text(valid_segments, idx, preceding_turns=preceding_turns, max_context_chars=max_context_chars)
        for idx in range(len(valid_segments))
    ]
    device = next(model.parameters()).device
    vecs = np.zeros((len(input_texts), dims), dtype=np.float32)

    for b in range(0, len(input_texts), batch_size):
        chunk = input_texts[b: b + batch_size]
        enc = tokenizer(chunk, padding=True, truncation=True, max_length=max_length, return_tensors="pt").to(device)
        with torch.no_grad():
            out = model(**enc).last_hidden_state
            if pooling == "cls":
                v = out[:, 0]
            else:
                mask = enc["attention_mask"].unsqueeze(-1).float()
                v = (out * mask).sum(dim=1) / mask.sum(dim=1).clamp(min=1e-9)
            v = torch.nn.functional.normalize(v, p=2, dim=1)
        vecs[b: b + len(chunk)] = v.cpu().numpy().astype(np.float32)

    manifest = {
        "version": 2,
        "episodeTag": tag,
        "title": title or tag,
        "modelId": model_id,
        "dims": dims,
        "segmentCount": len(valid_segments),
        "generatedAt": datetime.now(timezone.utc).isoformat(),
        "transcriptHash": compute_transcript_hash(valid_segments),
        "contextWindow": {
            "enabled": preceding_turns > 0,
            "precedingTurns": preceding_turns,
            "followingTurns": 0,
            "strictTargetAttribution": True,
        },
        "segments": valid_segments,
    }

    out_dir.mkdir(parents=True, exist_ok=True)
    nonce = str(int(time.time() * 1000))
    tmp_bin = out_dir / f"{tag}.embeddings.bin.tmp.{nonce}"
    tmp_json = out_dir / f"{tag}.embeddings.json.tmp.{nonce}"
    final_bin = out_dir / f"{tag}.embeddings.bin"
    final_json = out_dir / f"{tag}.embeddings.json"

    raw_bytes = vecs.tobytes()
    expected = len(valid_segments) * dims * 4
    tmp_bin.write_bytes(raw_bytes)
    if tmp_bin.stat().st_size != expected:
        tmp_bin.unlink(missing_ok=True)
        raise ValueError(f"Byte mismatch for {tag}: {tmp_bin.stat().st_size} != {expected}")
    tmp_json.write_text(json.dumps(manifest, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_bin, final_bin)
    os.replace(tmp_json, final_json)
    return True


def main() -> None:
    """
    Kaggle T4 cloud archive re-index entrypoint.
    Rebuilds all public/transcripts/episodes/*.json embeddings using Snowflake Arctic Embed M v2.0
    (CLS pooling, L2 normalized, 768 dims) and writes /kaggle/working/snowflake_arctic_embeddings.tar.gz.
    """
    import subprocess
    import tarfile

    import torch
    print(f"[*] Kaggle Cloud Re-Index starting | CUDA={torch.cuda.is_available()} | device={torch.cuda.get_device_name(0) if torch.cuda.is_available() else 'CPU'}", flush=True)

    # Install compatible transformers without touching Kaggle CUDA torch
    subprocess.run([sys.executable, "-m", "pip", "install", "--quiet", "transformers>=4.45,<5.0"], check=True)

    repo = os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    work_dir = Path("/tmp/spacepipe_embed")
    repo_dir = work_dir / "repo"
    if repo_dir.exists():
        subprocess.run(["git", "-C", str(repo_dir), "pull", "--ff-only"], check=False)
    else:
        work_dir.mkdir(parents=True, exist_ok=True)
        subprocess.run(["git", "clone", "--depth", "1", f"https://github.com/{repo}.git", str(repo_dir)], check=True)

    cfg_path = repo_dir / "config" / "pipeline_models.json"
    cfg = json.loads(cfg_path.read_text(encoding="utf-8")) if cfg_path.is_file() else {}
    ss = cfg.get("semantic_search") or {}
    model_id = os.environ.get("EMBED_MODEL_ID") or ss.get("validated_upgrade_model") or "Snowflake/snowflake-arctic-embed-m-v2.0"
    m_meta = (ss.get("models") or {}).get(model_id) or {}
    dims = int(m_meta.get("dims") or 768)
    pooling = str(m_meta.get("pooling") or "cls")
    max_len = min(int(m_meta.get("max_length") or 512), 512)
    ctx_cfg = ss.get("context_window") or {}
    preceding = int(ctx_cfg.get("preceding_turns") or 0) if ctx_cfg.get("enabled") else 0

    print(f"[*] Loading {model_id} (dims={dims}, pooling={pooling}, preceding_turns={preceding})...", flush=True)
    tok, mod = load_cloud_embedding_model(model_id, device="cuda" if torch.cuda.is_available() else "cpu")

    summary_map: Dict[str, str] = {}
    sum_path = repo_dir / "public" / "transcripts" / "transcripts_summary_index.json"
    if sum_path.is_file():
        s_data = json.loads(sum_path.read_text(encoding="utf-8"))
        for item in (s_data if isinstance(s_data, list) else s_data.get("episodes", [])):
            t = item.get("release_tag") or item.get("id")
            if t:
                summary_map[t] = str(item.get("title") or t)

    ep_dir = repo_dir / "public" / "transcripts" / "episodes"
    ep_files = sorted(
        f for f in ep_dir.glob("*.json")
        if not f.name.endswith(".words.json") and not f.name.endswith(".embeddings.json")
    )
    out_dir = work_dir / "embeddings"
    out_dir.mkdir(parents=True, exist_ok=True)

    t0 = time.monotonic()
    embedded_eps = 0
    total_turns = 0
    skipped = 0
    for idx, ep_file in enumerate(ep_files, start=1):
        tag = ep_file.stem
        try:
            raw = json.loads(ep_file.read_text(encoding="utf-8"))
            segs = raw.get("segments", []) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
            if not segs:
                skipped += 1
                continue
            ok = embed_episode_cloud(
                tag=tag,
                raw_segments=segs,
                out_dir=out_dir,
                tokenizer=tok,
                model=mod,
                model_id=model_id,
                dims=dims,
                pooling=pooling,
                max_length=max_len,
                preceding_turns=preceding,
                batch_size=128,
                title=summary_map.get(tag, tag),
            )
            if ok:
                embedded_eps += 1
                total_turns += len(segs)
            else:
                skipped += 1
        except Exception as exc:
            skipped += 1
            print(f"[!] Skip {tag}: {exc}", flush=True)
        if idx % 50 == 0 or idx == len(ep_files):
            dt = max(0.1, time.monotonic() - t0)
            print(f"  [{idx}/{len(ep_files)}] embedded={embedded_eps}, turns={total_turns:,}, rate={total_turns/dt:.0f} t/s", flush=True)

    kaggle_out = Path("/kaggle/working") if Path("/kaggle/working").is_dir() else work_dir
    archive_path = kaggle_out / "snowflake_arctic_embeddings.tar.gz"
    print(f"[*] Packaging {embedded_eps} episode embeddings into {archive_path}...", flush=True)
    with tarfile.open(archive_path, "w:gz") as tf:
        for f in sorted(out_dir.iterdir()):
            tf.add(f, arcname=f.name)

    summary = {
        "status": "success",
        "model_id": model_id,
        "dims": dims,
        "pooling": pooling,
        "preceding_turns": preceding,
        "episodes_total": len(ep_files),
        "episodes_embedded": embedded_eps,
        "episodes_skipped": skipped,
        "total_turns": total_turns,
        "elapsed_sec": round(time.monotonic() - t0, 2),
        "archive_mb": round(archive_path.stat().st_size / (1024 * 1024), 2),
    }
    (kaggle_out / "embed_summary.json").write_text(json.dumps(summary, indent=2), encoding="utf-8")
    print("[✓] CLOUD RE-INDEX COMPLETE:", json.dumps(summary, indent=2), flush=True)


if __name__ == "__main__":
    main()
