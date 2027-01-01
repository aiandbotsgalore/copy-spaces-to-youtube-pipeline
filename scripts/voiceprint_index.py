#!/usr/bin/env python3
"""
scripts/voiceprint_index.py

Persistent voiceprint index for SpacePipe Studio's historical Space archive.
Stores 192-dim L2-normalized ECAPA-TDNN speaker centroids (float16) for every
unlabeled generic speaker cluster across all episodes in a single compact file:

  voice_index/speaker_voiceprints.npz
  voice_index/speaker_voiceprints_meta.json

Modes:
  1. --build [--incremental] [--shard-index I --shard-total K --out-shard FILE]
     Extracts up to 2 clean clips per unlabeled generic speaker cluster across
     episodes (using CBR byte-slicing or frame-accurate R2 fast-start .m4a
     streams), computes ECAPA-TDNN centroids, and saves a compact float16 index.

  2. --merge-dir DIR [--base-index FILE] [--out FILE]
     Merges sharded .npz files (and optional existing index) atomically into
     voice_index/speaker_voiceprints.npz + speaker_voiceprints_meta.json.

  3. --scan-speaker NAME [--apply | --dry-run] [--min-sim 0.54] [--refresh-logan-mentions]
     Screens ALL 12,000+ indexed speaker clusters against NAME in <0.1 seconds
     (vectorized cosine similarity), scans any brand-new episodes not yet in
     the index on the fly, then runs strict Stage-2 5-clip verification ONLY on
     the shortlisted candidates (~15-30 seconds total!). Preserves all
     human-verified speaker overrides and writes speaker_label_audit.jsonl.
"""

from __future__ import annotations

import argparse
import glob
import json
import os
import shutil
import subprocess
import sys
import time
import urllib.parse
import warnings
from concurrent.futures import ThreadPoolExecutor
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Sequence, Set, Tuple

warnings.filterwarnings("ignore")

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
sys.path.insert(0, str(REPO_ROOT / "spaces" / "zerogpu-transcriber"))

import numpy as np

PROFILES_PATH = Path("voice_profiles.json")
SUMMARY_PATH = Path("public/transcripts/transcripts_summary_index.json")
EPISODES_DIR = Path("public/transcripts/episodes")
R2_MANIFEST_PATH = Path("public/r2_audio_streams.json")
DEFAULT_INDEX_PATH = Path("voice_index/speaker_voiceprints.npz")
DEFAULT_META_PATH = Path("voice_index/speaker_voiceprints_meta.json")
EMBEDDING_MODEL = "speechbrain/spkrec-ecapa-voxceleb"
EMBEDDING_DIM = 192
INDEX_VERSION = 1
FFMPEG = shutil.which("ffmpeg") or "ffmpeg"


def load_r2_stream_lookup(manifest_path: Path = R2_MANIFEST_PATH) -> Dict[str, str]:
    """Loads public/r2_audio_streams.json into a lowercase audio_url -> R2 .m4a URL map."""
    if not manifest_path.exists():
        return {}
    try:
        raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    except Exception:
        return {}
    cdn_base = str(raw.get("cdn_base") or "").rstrip("/")
    lookup: Dict[str, str] = {}
    by_url = raw.get("by_url")
    if isinstance(by_url, dict):
        for orig_url, rel_or_abs in by_url.items():
            if not isinstance(orig_url, str) or not isinstance(rel_or_abs, str) or not rel_or_abs:
                continue
            if rel_or_abs.lower().startswith(("http://", "https://")):
                resolved = rel_or_abs
            elif cdn_base:
                quoted = "/".join(urllib.parse.quote(seg, safe="") for seg in rel_or_abs.lstrip("/").split("/"))
                resolved = f"{cdn_base}/{quoted}"
            else:
                continue
            lookup[orig_url.strip().lower()] = resolved
    return lookup


def fetch_r2_m4a_pcm(r2_url: str, start_sec: float, dur_sec: float) -> Optional[np.ndarray]:
    """Fetches a frame-accurate 16kHz mono float32 clip from a fast-start R2 .m4a stream."""
    try:
        dur_sec = max(2.0, min(float(dur_sec), 12.0))
        start_sec = max(0.0, float(start_sec))
        proc = subprocess.run(
            [
                FFMPEG,
                "-nostdin",
                "-loglevel",
                "error",
                "-ss",
                f"{start_sec:.2f}",
                "-i",
                r2_url,
                "-t",
                f"{dur_sec:.2f}",
                "-vn",
                "-ar",
                "16000",
                "-ac",
                "1",
                "-f",
                "f32le",
                "pipe:1",
            ],
            capture_output=True,
            timeout=25,
        )
        if proc.returncode != 0 or len(proc.stdout) < 16000 * 4 * 2:
            return None
        pcm = np.frombuffer(proc.stdout, dtype=np.float32).copy()
        max_v = float(np.max(np.abs(pcm)))
        if max_v < 1e-4:
            return None
        pcm /= max_v
        return pcm
    except Exception:
        return None


def resolve_audio_meta(audio_url: str, r2_lookup: Dict[str, str]) -> Optional[Dict[str, Any]]:
    """
    Resolves the fastest accurate clip-fetching strategy for an episode:
    - CBR MP3: uses ultra-fast direct HTTP Range byte-slicing (~0.2s/clip)
    - VBR MP3 with R2 fast-start .m4a: uses frame-accurate R2 .m4a seeking
    - VBR MP3 without R2: falls back to FFmpeg `-usetoc 1` MP3 seeking
    - Direct R2 .m4a fallback if MP3 HEAD fails
    """
    from scripts.fast_rescan_speaker import resolve_mp3_meta

    r2_url = r2_lookup.get(audio_url.strip().lower()) if audio_url else None
    mp3_meta = resolve_mp3_meta(audio_url) if audio_url else None
    if mp3_meta is not None:
        mp3_meta["r2_url"] = r2_url
        # If VBR MP3 has an R2 fast-start .m4a, prefer R2 for frame-accurate seeking
        mp3_meta["prefer_r2"] = bool(r2_url and not mp3_meta.get("is_cbr"))
        return mp3_meta
    if r2_url:
        return {
            "direct_url": r2_url,
            "r2_url": r2_url,
            "content_length": 0,
            "is_cbr": False,
            "prefer_r2": True,
            "tag": "R2_M4A",
            "total_dur": None,
            "audio_start": 0,
            "avg_bps": 16000.0,
        }
    return None


def fetch_best_clip_pcm(
    meta: Dict[str, Any],
    start_sec: float,
    dur_sec: float,
    prefer_frame_accurate: bool = False,
) -> Optional[np.ndarray]:
    """Fetches PCM audio via CBR Range slice, R2 fast-start M4A, or FFmpeg MP3 fallback."""
    from scripts.fast_rescan_speaker import fetch_clip_pcm

    r2_url = meta.get("r2_url")
    if meta.get("is_cbr"):
        pcm = fetch_clip_pcm(meta, start_sec, dur_sec, force_ffmpeg_seek=False)
        if pcm is not None:
            return pcm
        if r2_url:
            return fetch_r2_m4a_pcm(r2_url, start_sec, dur_sec)
        return None

    if r2_url and (meta.get("prefer_r2") or prefer_frame_accurate):
        pcm = fetch_r2_m4a_pcm(r2_url, start_sec, dur_sec)
        if pcm is not None:
            return pcm

    return fetch_clip_pcm(meta, start_sec, dur_sec, force_ffmpeg_seek=prefer_frame_accurate)


def extract_unlabeled_candidates(ep_data: Dict[str, Any]) -> Dict[str, List[Dict[str, Any]]]:
    """Returns generic unlabeled speaker clusters with clean turns eligible for voiceprinting."""
    segs = ep_data.get("segments", [])
    if not segs or any(s.get("diarization_status") == "not_performed" for s in segs):
        return {}
    if len(segs) > 15 and len({s.get("speaker") for s in segs}) == 1:
        return {}

    by_spk: Dict[str, List[Dict[str, Any]]] = {}
    for s in segs:
        sp = str(s.get("speaker") or "")
        if not sp.lower().startswith("speaker"):
            continue
        if s.get("speaker_verified") or (s.get("attribution") or {}).get("method") == "human_verified":
            continue
        dur = float(s.get("end", 0) or 0) - float(s.get("start", 0) or 0)
        if 4.0 <= dur <= 20.0:
            by_spk.setdefault(sp, []).append(s)

    return {
        sp: ts
        for sp, ts in by_spk.items()
        if len(ts) >= 2 or any((float(t.get("end", 0) or 0) - float(t.get("start", 0) or 0)) >= 8.0 for t in ts)
    }


def pick_spaced_turns(ranked: List[Dict[str, Any]], count: int) -> List[Dict[str, Any]]:
    """Selects up to `count` clean turns spaced apart in time when possible for a stronger centroid."""
    if count <= 1 or len(ranked) <= count:
        return ranked[:count]
    chosen = [ranked[0]]
    for cand in ranked[1:]:
        if len(chosen) >= count:
            break
        st = float(cand.get("start", 0) or 0)
        if all(abs(st - float(c.get("start", 0) or 0)) >= 20.0 for c in chosen):
            chosen.append(cand)
    if len(chosen) < count:
        seen_ids = {id(c) for c in chosen}
        for cand in ranked:
            if len(chosen) >= count:
                break
            if id(cand) not in seen_ids:
                chosen.append(cand)
                seen_ids.add(id(cand))
    return chosen


def save_voiceprint_index(
    out_path: Path,
    embeddings: np.ndarray,
    tags: Sequence[str],
    speakers: Sequence[str],
    n_clips: Sequence[int],
    is_cbr: Sequence[bool],
    scanned_tags: Sequence[str],
    meta_path: Optional[Path] = None,
) -> Dict[str, Any]:
    """Atomically writes a compressed float16 voiceprint index (.npz) and optional metadata JSON."""
    out_path.parent.mkdir(parents=True, exist_ok=True)
    n = len(tags)
    if n == 0:
        emb_arr = np.zeros((0, EMBEDDING_DIM), dtype=np.float16)
        tags_arr = np.array([], dtype="U1")
        spks_arr = np.array([], dtype="U1")
        clips_arr = np.zeros((0,), dtype=np.uint8)
        cbr_arr = np.zeros((0,), dtype=np.bool_)
    else:
        emb_f32 = np.asarray(embeddings, dtype=np.float32)
        norms = np.linalg.norm(emb_f32, axis=1, keepdims=True)
        norms = np.where(norms > 1e-6, norms, 1.0)
        emb_arr = (emb_f32 / norms).astype(np.float16)
        tags_arr = np.asarray(list(tags), dtype=str)
        spks_arr = np.asarray(list(speakers), dtype=str)
        clips_arr = np.asarray(list(n_clips), dtype=np.uint8)
        cbr_arr = np.asarray(list(is_cbr), dtype=np.bool_)

    scanned_sorted = sorted(set(str(t) for t in scanned_tags if t))
    scanned_arr = np.asarray(scanned_sorted, dtype=str) if scanned_sorted else np.array([], dtype="U1")

    meta = {
        "version": INDEX_VERSION,
        "model": EMBEDDING_MODEL,
        "embedding_dim": EMBEDDING_DIM,
        "total_clusters": int(n),
        "total_episodes_with_clusters": int(len(set(tags))),
        "total_episodes_scanned": int(len(scanned_sorted)),
        "updated_at": datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ"),
    }

    # Write atomically via temp file in same directory (note: np.savez_compressed appends .npz if missing)
    tmp_path = out_path.with_name(out_path.stem + ".tmp.npz")
    np.savez_compressed(
        tmp_path,
        embeddings=emb_arr,
        tags=tags_arr,
        speakers=spks_arr,
        n_clips=clips_arr,
        is_cbr=cbr_arr,
        scanned_tags=scanned_arr,
        meta_json=np.array(json.dumps(meta)),
    )
    os.replace(tmp_path, out_path)

    if meta_path is not None:
        meta_path.parent.mkdir(parents=True, exist_ok=True)
        meta_out = {**meta, "index_path": str(out_path).replace("\\", "/"), "index_bytes": out_path.stat().st_size}
        tmp_meta = meta_path.with_suffix(".tmp.json")
        tmp_meta.write_text(json.dumps(meta_out, indent=2) + "\n", encoding="utf-8")
        os.replace(tmp_meta, meta_path)
        return meta_out

    return meta


def load_voiceprint_index(index_path: Path = DEFAULT_INDEX_PATH) -> Dict[str, Any]:
    """Loads a saved speaker_voiceprints.npz index into memory."""
    if not index_path.exists():
        raise FileNotFoundError(f"Voiceprint index not found: {index_path}")
    with np.load(index_path, allow_pickle=False) as data:
        embeddings = np.asarray(data["embeddings"], dtype=np.float32)
        tags = [str(x) for x in data["tags"].tolist()]
        speakers = [str(x) for x in data["speakers"].tolist()]
        n_clips = [int(x) for x in data["n_clips"].tolist()]
        is_cbr = [bool(x) for x in data["is_cbr"].tolist()]
        scanned_tags = [str(x) for x in data["scanned_tags"].tolist()] if "scanned_tags" in data else sorted(set(tags))
        meta_raw = str(data["meta_json"].item()) if "meta_json" in data else "{}"
        meta = json.loads(meta_raw) if meta_raw else {}
    return {
        "embeddings": embeddings,
        "tags": tags,
        "speakers": speakers,
        "n_clips": n_clips,
        "is_cbr": is_cbr,
        "scanned_tags": set(scanned_tags),
        "meta": meta,
    }


def merge_index_files(
    shard_paths: Sequence[Path],
    out_path: Path,
    base_index_path: Optional[Path] = None,
    meta_path: Optional[Path] = DEFAULT_META_PATH,
) -> Dict[str, Any]:
    """Merges multiple shard .npz files (and optional base index) with deduplication."""
    records: Dict[Tuple[str, str], Tuple[np.ndarray, int, bool]] = {}
    all_scanned: Set[str] = set()

    ordered_inputs: List[Path] = []
    if base_index_path and base_index_path.exists():
        ordered_inputs.append(base_index_path)
    ordered_inputs.extend(sorted(shard_paths))

    for fp in ordered_inputs:
        try:
            loaded = load_voiceprint_index(fp)
        except Exception as e:
            print(f"[!] Skipping unreadable index shard {fp}: {e}", flush=True)
            continue
        all_scanned.update(loaded["scanned_tags"])
        embs = loaded["embeddings"]
        for i, (tag, spk) in enumerate(zip(loaded["tags"], loaded["speakers"])):
            key = (tag, spk)
            nc = loaded["n_clips"][i]
            cbr = loaded["is_cbr"][i]
            prev = records.get(key)
            if prev is None or nc >= prev[1]:
                records[key] = (embs[i], nc, cbr)

    sorted_keys = sorted(records.keys())
    if sorted_keys:
        merged_embs = np.stack([records[k][0] for k in sorted_keys], axis=0)
        merged_tags = [k[0] for k in sorted_keys]
        merged_spks = [k[1] for k in sorted_keys]
        merged_clips = [records[k][1] for k in sorted_keys]
        merged_cbr = [records[k][2] for k in sorted_keys]
    else:
        merged_embs = np.zeros((0, EMBEDDING_DIM), dtype=np.float32)
        merged_tags, merged_spks, merged_clips, merged_cbr = [], [], [], []

    meta = save_voiceprint_index(
        out_path=out_path,
        embeddings=merged_embs,
        tags=merged_tags,
        speakers=merged_spks,
        n_clips=merged_clips,
        is_cbr=merged_cbr,
        scanned_tags=sorted(all_scanned),
        meta_path=meta_path,
    )
    print(
        f"[✓] Merged {len(ordered_inputs)} index file(s) -> {out_path} "
        f"({meta['total_clusters']} clusters across {meta['total_episodes_scanned']} scanned episodes, "
        f"{out_path.stat().st_size / (1024 * 1024):.2f} MB)",
        flush=True,
    )
    return meta


def load_ecapa_classifier():
    """Loads SpeechBrain ECAPA-TDNN on CUDA if available else CPU."""
    import torch
    from speechbrain.inference.speaker import EncoderClassifier

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "speechbrain", "spkrec-ecapa-voxceleb")
    classifier = EncoderClassifier.from_hparams(
        source=EMBEDDING_MODEL,
        savedir=cache_dir,
        run_opts={"device": device},
    )
    return classifier, device, torch


def extract_episode_cluster_embeddings(
    eligible_items: List[Tuple[str, Dict[str, Any], Path]],
    r2_lookup: Dict[str, str],
    classifier,
    device: str,
    torch_mod,
    clips_per_cluster: int = 2,
    workers: int = 12,
    shard_label: str = "INDEX",
) -> Tuple[List[np.ndarray], List[str], List[str], List[int], List[bool], List[str]]:
    """Extracts L2-normalized multi-clip ECAPA centroids for all unlabeled clusters in `eligible_items`."""
    from scripts.fast_rescan_speaker import encode_pcm_list, pick_best_turns

    t_start = time.time()
    out_embs: List[np.ndarray] = []
    out_tags: List[str] = []
    out_spks: List[str] = []
    out_nclips: List[int] = []
    out_cbr: List[bool] = []
    scanned_tags: List[str] = []

    batch_size_enc = 24 if device.startswith("cuda") else 8
    BATCH_EPS = 8
    done_eps = 0

    for b_idx in range(0, len(eligible_items), BATCH_EPS):
        ep_batch = eligible_items[b_idx : b_idx + BATCH_EPS]

        def prep_one(item):
            tag, ep, ep_file = item
            try:
                ep_data = json.loads(ep_file.read_text(encoding="utf-8"))
            except Exception:
                return (tag, None, None)
            cands = extract_unlabeled_candidates(ep_data)
            if not cands:
                return (tag, None, {})
            audio_url = ep.get("audio_url") or ep_data.get("audio_url") or ""
            meta = resolve_audio_meta(audio_url, r2_lookup)
            if not meta:
                return (tag, None, None)
            return (tag, meta, cands)

        ep_prep = []
        with ThreadPoolExecutor(max_workers=min(8, workers)) as ex:
            for tag, meta, cands in ex.map(prep_one, ep_batch):
                if cands == {}:
                    scanned_tags.append(tag)
                elif meta is not None and cands:
                    ep_prep.append((tag, meta, cands))
                    scanned_tags.append(tag)

        # Build clip fetch jobs: up to `clips_per_cluster` spaced clean turns per cluster
        clip_jobs: List[Tuple[str, str, Dict[str, Any], Dict[str, Any]]] = []
        cluster_cbr_flag: Dict[Tuple[str, str], bool] = {}
        for tag, meta, cands in ep_prep:
            is_accurate = bool(meta.get("is_cbr") or meta.get("prefer_r2"))
            for spk, turns in cands.items():
                ranked = pick_best_turns(turns, meta.get("total_dur"), is_vbr=(not is_accurate))
                if not ranked:
                    continue
                chosen = pick_spaced_turns(ranked, clips_per_cluster)
                cluster_cbr_flag[(tag, spk)] = is_accurate
                for turn in chosen:
                    clip_jobs.append((tag, spk, meta, turn))

        def fetch_one(job):
            tag, spk, meta, turn = job
            st = float(turn.get("start", 0) or 0)
            en = float(turn.get("end", 0) or 0)
            dur = min(9.5, max(2.0, en - st))
            pcm = fetch_best_clip_pcm(meta, st, dur, prefer_frame_accurate=bool(meta.get("prefer_r2")))
            return (tag, spk, pcm)

        fetched: List[Tuple[str, str, np.ndarray]] = []
        if clip_jobs:
            with ThreadPoolExecutor(max_workers=workers) as ex:
                for tag, spk, pcm in ex.map(fetch_one, clip_jobs):
                    if pcm is not None:
                        fetched.append((tag, spk, pcm))

        if fetched:
            grouped: Dict[Tuple[str, str], List[np.ndarray]] = {}
            for i in range(0, len(fetched), batch_size_enc):
                chunk = fetched[i : i + batch_size_enc]
                embs = encode_pcm_list([c[2] for c in chunk], classifier, device, torch_mod)
                for (tag, spk, _pcm), emb in zip(chunk, embs):
                    if float(np.linalg.norm(emb)) > 1e-6:
                        grouped.setdefault((tag, spk), []).append(emb)

            for (tag, spk), emb_list in grouped.items():
                centroid = np.mean(emb_list, axis=0).astype(np.float32)
                norm = float(np.linalg.norm(centroid))
                if norm < 1e-6:
                    continue
                out_embs.append(centroid / norm)
                out_tags.append(tag)
                out_spks.append(spk)
                out_nclips.append(min(255, len(emb_list)))
                out_cbr.append(cluster_cbr_flag.get((tag, spk), False))

        done_eps += len(ep_batch)
        elapsed = time.time() - t_start
        rate = done_eps / max(elapsed, 0.1)
        rem_min = ((len(eligible_items) - done_eps) / max(rate, 1e-6)) / 60.0
        print(
            f"[{shard_label}] {done_eps}/{len(eligible_items)} eps ({elapsed/60:.1f}m, ~{rem_min:.1f}m left) | "
            f"clusters={len(out_embs)}",
            flush=True,
        )

    return out_embs, out_tags, out_spks, out_nclips, out_cbr, scanned_tags


def collect_eligible_episodes(
    summary_list: List[Dict[str, Any]],
    episodes_dir: Path = EPISODES_DIR,
    skip_tags: Optional[Set[str]] = None,
) -> List[Tuple[str, Dict[str, Any], Path]]:
    eligible: List[Tuple[str, Dict[str, Any], Path]] = []
    for ep in summary_list:
        tag = ep.get("release_tag")
        if not tag:
            continue
        if skip_tags and tag in skip_tags:
            continue
        audio_url = ep.get("audio_url", "")
        if not isinstance(audio_url, str) or not audio_url.startswith("http"):
            continue
        ep_file = episodes_dir / f"{tag}.json"
        if not ep_file.exists():
            continue
        eligible.append((tag, ep, ep_file))
    return eligible


def run_build(args) -> None:
    index_path = Path(args.out)
    meta_path = Path(args.meta_out) if args.meta_out else None
    summary_list = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))

    existing_scanned: Set[str] = set()
    if args.incremental and index_path.exists():
        loaded = load_voiceprint_index(index_path)
        existing_scanned = loaded["scanned_tags"]
        print(f"[*] Incremental build: {len(existing_scanned)} episode(s) already indexed.", flush=True)

    eligible = collect_eligible_episodes(summary_list, EPISODES_DIR, skip_tags=existing_scanned)
    if args.shard_total > 1:
        eligible = [item for idx, item in enumerate(eligible) if idx % args.shard_total == args.shard_index]
    if args.limit > 0:
        eligible = eligible[: args.limit]

    print(
        f"[*] Voiceprint index build | shard {args.shard_index}/{args.shard_total} | "
        f"episodes={len(eligible)} | clips_per_cluster={args.clips_per_cluster} | workers={args.workers}",
        flush=True,
    )

    if not eligible:
        if args.out_shard:
            save_voiceprint_index(Path(args.out_shard), np.zeros((0, EMBEDDING_DIM)), [], [], [], [], [])
            print(f"[✓] Wrote empty shard to {args.out_shard}", flush=True)
        else:
            print("[✓] Index already up to date (0 new episodes).", flush=True)
        return

    r2_lookup = load_r2_stream_lookup(R2_MANIFEST_PATH)
    classifier, device, torch_mod = load_ecapa_classifier()
    shard_label = f"INDEX {args.shard_index}/{args.shard_total}" if args.shard_total > 1 else "INDEX"
    embs, tags, spks, nclips, cbrs, scanned = extract_episode_cluster_embeddings(
        eligible_items=eligible,
        r2_lookup=r2_lookup,
        classifier=classifier,
        device=device,
        torch_mod=torch_mod,
        clips_per_cluster=args.clips_per_cluster,
        workers=args.workers,
        shard_label=shard_label,
    )

    emb_mat = np.stack(embs, axis=0) if embs else np.zeros((0, EMBEDDING_DIM), dtype=np.float32)
    if args.out_shard:
        shard_out = Path(args.out_shard)
        save_voiceprint_index(shard_out, emb_mat, tags, spks, nclips, cbrs, scanned, meta_path=None)
        print(f"[✓] Wrote shard index to {shard_out} ({len(tags)} clusters, {len(scanned)} eps).", flush=True)
    elif args.incremental and index_path.exists():
        tmp_shard = index_path.with_name("incremental_delta.tmp.npz")
        try:
            save_voiceprint_index(tmp_shard, emb_mat, tags, spks, nclips, cbrs, scanned, meta_path=None)
            merge_index_files([tmp_shard], index_path, base_index_path=index_path, meta_path=meta_path)
        finally:
            if tmp_shard.exists():
                tmp_shard.unlink()
    else:
        save_voiceprint_index(index_path, emb_mat, tags, spks, nclips, cbrs, scanned, meta_path=meta_path)
        print(f"[✓] Built voiceprint index at {index_path} ({len(tags)} clusters).", flush=True)


def resolve_verified_speaker_name(requested: str, verified_profiles: Dict[str, Any]) -> str:
    req = requested.strip()
    if req in verified_profiles:
        return req
    low = req.lower()
    for name in verified_profiles:
        if name.lower() == low:
            return name
    raise RuntimeError(f"Speaker '{requested}' not found as verified profile in {PROFILES_PATH}")


def shortlist_candidates_from_index(
    index_data: Dict[str, Any],
    target_emb: np.ndarray,
    speaker: str,
    summary_map: Dict[str, Dict[str, Any]],
    episodes_dir: Path = EPISODES_DIR,
    screen_thresh_multi: float = 0.40,
    screen_thresh_single: float = 0.34,
) -> Tuple[List[Tuple[str, str, float, int]], int]:
    """
    Screens all indexed clusters via vectorized dot product in milliseconds.
    Returns (shortlist [(tag, spk, sim, n_clips), ...] sorted by sim desc, total_screened_count).
    """
    embs: np.ndarray = index_data["embeddings"]
    if embs.shape[0] == 0:
        return [], 0

    sims = embs @ target_emb.astype(np.float32)
    tags = index_data["tags"]
    speakers = index_data["speakers"]
    n_clips = index_data["n_clips"]
    is_cbr = index_data["is_cbr"]

    spk_low = speaker.lower()
    shortlist: List[Tuple[str, str, float, int]] = []
    screened_count = 0

    for idx in range(len(tags)):
        tag = tags[idx]
        ep = summary_map.get(tag)
        if not ep:
            continue
        ep_speakers = ep.get("speakers", [])
        if any(str(s).lower() == spk_low for s in ep_speakers):
            continue
        raw_spk = speakers[idx]
        if raw_spk not in ep_speakers:
            continue
        if not (episodes_dir / f"{tag}.json").exists():
            continue

        screened_count += 1
        sim = float(sims[idx])
        nc = n_clips[idx]
        accurate = is_cbr[idx]
        thresh = screen_thresh_multi if (nc >= 2 and accurate) else (screen_thresh_single if accurate else min(screen_thresh_single, 0.30))
        if sim >= thresh:
            shortlist.append((tag, raw_spk, sim, nc))

    shortlist.sort(key=lambda x: x[2], reverse=True)
    return shortlist, screened_count


def run_scan_speaker(args) -> Dict[str, Any]:
    from spacepipe_transcribe_core import (
        extract_profile_embedding,
        is_generic_speaker_label,
        match_biometrics_1to1,
    )
    from scripts.fast_rescan_speaker import encode_pcm_list, pick_best_turns
    from scripts.rescan_archive_speakers import update_episode_speaker

    t_start = time.time()
    index_path = Path(args.index)
    if not index_path.exists():
        raise FileNotFoundError(
            f"Voiceprint index not found at {index_path}. Run build_voiceprint_index.yml first."
        )

    meta_path = index_path.with_name(index_path.stem + "_meta.json")
    index_model = EMBEDDING_MODEL
    if meta_path.exists():
        try:
            index_model = str(json.loads(meta_path.read_text(encoding="utf-8")).get("model") or EMBEDDING_MODEL)
        except Exception:
            index_model = EMBEDDING_MODEL

    profiles_raw = json.loads(PROFILES_PATH.read_text(encoding="utf-8")).get("profiles", {})
    verified_profiles = {
        n: p
        for n, p in profiles_raw.items()
        if extract_profile_embedding(p, expected_embedding_model=index_model, require_verified=True) is not None
    }
    speaker = resolve_verified_speaker_name(args.scan_speaker, verified_profiles)

    target_emb = extract_profile_embedding(
        verified_profiles[speaker],
        expected_embedding_model=index_model,
        require_verified=True,
    )
    if target_emb is None:
        raise RuntimeError(
            f"Speaker '{speaker}' has no verified '{index_model}' embedding matching index {index_path}."
        )

    summary_list = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))
    summary_map = {ep.get("release_tag"): ep for ep in summary_list if ep.get("release_tag")}

    index_data = load_voiceprint_index(index_path)
    t_screen0 = time.time()
    shortlist, screened_count = shortlist_candidates_from_index(
        index_data=index_data,
        target_emb=target_emb,
        speaker=speaker,
        summary_map=summary_map,
        episodes_dir=EPISODES_DIR,
        screen_thresh_multi=args.screen_thresh,
        screen_thresh_single=min(args.screen_thresh, 0.34),
    )
    screen_ms = round((time.time() - t_screen0) * 1000.0, 1)

    # Check if any brand-new episodes were transcribed after the last index build
    unindexed_eps = collect_eligible_episodes(summary_list, EPISODES_DIR, skip_tags=index_data["scanned_tags"])
    # Keep only unindexed episodes that still have unlabeled generic speakers and don't already have target speaker
    spk_low = speaker.lower()
    unindexed_eps = [
        (tag, ep, ep_file)
        for tag, ep, ep_file in unindexed_eps
        if not any(str(s).lower() == spk_low for s in ep.get("speakers", []))
        and any(is_generic_speaker_label(s) for s in ep.get("speakers", []))
        and len(ep.get("speakers", [])) > 1
    ]
    if args.max_unindexed_inline <= 0:
        unindexed_eps = []
    elif len(unindexed_eps) > args.max_unindexed_inline:
        print(
            f"[!] Note: {len(unindexed_eps)} unindexed episode(s) found; scanning latest {args.max_unindexed_inline} inline.",
            flush=True,
        )
        unindexed_eps = unindexed_eps[-args.max_unindexed_inline :]

    print(
        f"[*] Instant screen for '{speaker}': {screened_count} indexed clusters screened in {screen_ms}ms | "
        f"{len(shortlist)} shortlist candidate(s) | {len(unindexed_eps)} new unindexed episode(s)",
        flush=True,
    )

    matches_out: List[Dict[str, Any]] = []
    stage2_checked = 0

    if shortlist or unindexed_eps:
        r2_lookup = load_r2_stream_lookup(R2_MANIFEST_PATH)
        classifier, device, torch_mod = load_ecapa_classifier()

        # Scan any brand-new unindexed episodes inline so they are never missed
        if unindexed_eps:
            new_embs, new_tags, new_spks, new_nc, new_cbr, new_scanned = extract_episode_cluster_embeddings(
                eligible_items=unindexed_eps,
                r2_lookup=r2_lookup,
                classifier=classifier,
                device=device,
                torch_mod=torch_mod,
                clips_per_cluster=2,
                workers=args.workers,
                shard_label="NEW-EPS",
            )
            screened_count += len(new_embs)
            for emb, tag, raw_spk, nc, cbr in zip(new_embs, new_tags, new_spks, new_nc, new_cbr):
                sim = float(np.dot(emb, target_emb))
                thresh = args.screen_thresh if (nc >= 2 and cbr) else 0.34
                if sim >= thresh:
                    shortlist.append((tag, raw_spk, sim, nc))
            shortlist.sort(key=lambda x: x[2], reverse=True)
            # Persist newly extracted episode voiceprints into the index so future scans skip them
            if new_scanned and not args.dry_run:
                tmp_delta = index_path.with_name("inline_delta.tmp.npz")
                try:
                    new_mat = np.stack(new_embs, axis=0) if new_embs else np.zeros((0, EMBEDDING_DIM), dtype=np.float32)
                    save_voiceprint_index(tmp_delta, new_mat, new_tags, new_spks, new_nc, new_cbr, new_scanned, meta_path=None)
                    merge_index_files([tmp_delta], index_path, base_index_path=index_path, meta_path=DEFAULT_META_PATH)
                finally:
                    if tmp_delta.exists():
                        tmp_delta.unlink()

        # Group shortlist candidates by episode so each episode resolves audio meta once and picks best speaker
        by_ep: Dict[str, List[Tuple[str, float, int]]] = {}
        for tag, raw_spk, s1_sim, nc in shortlist:
            by_ep.setdefault(tag, []).append((raw_spk, s1_sim, nc))

        # Resolve audio metadata in parallel for shortlisted episodes
        ep_items = [(tag, summary_map[tag], EPISODES_DIR / f"{tag}.json") for tag in by_ep if tag in summary_map]

        def prep_ep(item):
            tag, ep, ep_file = item
            try:
                ep_data = json.loads(ep_file.read_text(encoding="utf-8"))
            except Exception:
                return None
            cands = extract_unlabeled_candidates(ep_data)
            if not cands:
                return None
            audio_url = ep.get("audio_url") or ep_data.get("audio_url") or ""
            meta = resolve_audio_meta(audio_url, r2_lookup)
            if not meta:
                return None
            return (tag, ep, ep_file, meta, cands)

        prepped = []
        with ThreadPoolExecutor(max_workers=min(8, args.workers)) as ex:
            for res in ex.map(prep_ep, ep_items):
                if res is not None:
                    prepped.append(res)

        # Stage-2 strict verification (up to 5 clips per shortlisted cluster, parallel fetch)
        for tag, ep, ep_file, meta, cands in prepped:
            is_accurate = bool(meta.get("is_cbr") or meta.get("prefer_r2"))
            best_match = None
            for raw_spk, s1_sim, _nc in by_ep[tag]:
                turns = cands.get(raw_spk)
                if not turns:
                    continue
                ranked = pick_best_turns(turns, meta.get("total_dur"), is_vbr=(not is_accurate))
                if not ranked:
                    continue
                stage2_checked += 1
                clips_to_get = pick_spaced_turns(ranked, 5)

                def fetch_s2(turn):
                    st = float(turn.get("start", 0) or 0)
                    en = float(turn.get("end", 0) or 0)
                    dur = min(10.0, max(2.0, en - st))
                    return fetch_best_clip_pcm(meta, st, dur, prefer_frame_accurate=True)

                with ThreadPoolExecutor(max_workers=min(5, len(clips_to_get))) as ex:
                    pcms = [p for p in ex.map(fetch_s2, clips_to_get) if p is not None]

                if len(pcms) < 2 and len(ranked) >= 2:
                    continue
                if not pcms:
                    continue

                embs = encode_pcm_list(pcms, classifier, device, torch_mod)
                centroid = np.mean(embs, axis=0)
                c_norm = float(np.linalg.norm(centroid))
                if c_norm < 1e-6:
                    continue
                centroid_list = (centroid / c_norm).tolist()

                matches = match_biometrics_1to1(
                    {raw_spk: centroid_list},
                    verified_profiles,
                    min_similarity=args.min_sim,
                    min_margin=args.min_margin,
                )
                sim_final = float(np.dot(np.array(centroid_list, dtype=np.float32), target_emb))
                req_sim = 0.60 if len(pcms) == 1 else args.min_sim
                if matches.get(raw_spk) == speaker and sim_final >= req_sim:
                    if best_match is None or sim_final > best_match[0]:
                        best_match = (sim_final, raw_spk, len(pcms), s1_sim)

            if best_match is not None:
                sim_final, raw_spk, n_clips_used, s1_sim = best_match
                title = ep.get("title", tag)
                match_rec = {
                    "tag": tag,
                    "title": title,
                    "old_speaker": raw_spk,
                    "speaker": speaker,
                    "similarity": round(sim_final, 4),
                    "clips": n_clips_used,
                    "stage1_sim": round(s1_sim, 4),
                }
                matches_out.append(match_rec)
                print(
                    f"[MATCH ✓] {tag} | {raw_spk} -> {speaker} "
                    f"(sim={sim_final:.3f}, clips={n_clips_used}, idx={s1_sim:.3f}) | {title}",
                    flush=True,
                )

    applied_eps = 0
    applied_turns = 0
    out_matches_path = Path(args.out_matches) if getattr(args, "out_matches", "") else None
    if out_matches_path is not None:
        out_matches_path.parent.mkdir(parents=True, exist_ok=True)
        out_matches_path.write_text(
            json.dumps(
                {
                    "speaker": speaker,
                    "mode": "instant_index",
                    "episodes_scanned": len(index_data["scanned_tags"]),
                    "clusters_screened": screened_count,
                    "stage2_checked": stage2_checked,
                    "elapsed_sec": round(time.time() - t_start, 2),
                    "matches": matches_out,
                },
                indent=2,
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        print(f"[✓] Wrote instant scan matches to {out_matches_path}", flush=True)
    elif matches_out and not args.dry_run:
        for m in matches_out:
            ep_file = EPISODES_DIR / f"{m['tag']}.json"
            if not ep_file.exists():
                continue
            turns_u = update_episode_speaker(ep_file, summary_map, m["old_speaker"], speaker, dry_run=False)
            m["turns"] = turns_u
            if turns_u > 0:
                applied_eps += 1
                applied_turns += turns_u
        if applied_eps > 0:
            SUMMARY_PATH.write_text(json.dumps(list(summary_map.values()), ensure_ascii=False, indent=2), encoding="utf-8")
            print(f"[✓] Synced {SUMMARY_PATH} ({applied_eps} episodes, {applied_turns} turns updated).", flush=True)
            if args.refresh_logan_mentions:
                logan_script = REPO_ROOT / "scripts" / "build_logan_mentions.py"
                if logan_script.exists():
                    subprocess.run([sys.executable, str(logan_script)], check=False)

    elapsed_sec = round(time.time() - t_start, 2)
    result = {
        "ok": True,
        "mode": "instant_index",
        "speaker": speaker,
        "elapsed_sec": elapsed_sec,
        "screen_ms": screen_ms,
        "episodes_indexed": len(index_data["scanned_tags"]),
        "clusters_screened": screened_count,
        "shortlist_count": len(shortlist),
        "stage2_checked": stage2_checked,
        "matched_episodes": len(matches_out),
        "applied_episodes": applied_eps,
        "applied_turns": applied_turns,
        "dry_run": bool(args.dry_run),
        "matches": matches_out,
    }
    print(f"VOICEPRINT_SCAN_RESULT_JSON: {json.dumps(result, ensure_ascii=False)}", flush=True)
    return result


def main() -> None:
    parser = argparse.ArgumentParser(description="Persistent voiceprint index builder and instant archive scanner")
    mode = parser.add_mutually_exclusive_group(required=True)
    mode.add_argument("--build", action="store_true", help="Build (or incrementally update) voiceprint index")
    mode.add_argument("--merge-dir", type=str, help="Merge shard .npz files from a directory into a single index")
    mode.add_argument("--scan-speaker", type=str, help="Instantly scan the entire indexed archive for an enrolled speaker")

    # Build / merge args
    parser.add_argument("--incremental", action="store_true", help="Only scan episodes not yet present in the index")
    parser.add_argument("--shard-index", type=int, default=0)
    parser.add_argument("--shard-total", type=int, default=1)
    parser.add_argument("--clips-per-cluster", type=int, default=2, help="Clean clips averaged per cluster (default: 2)")
    parser.add_argument("--workers", type=int, default=12)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--out-shard", type=str, default="", help="Write shard output .npz path")
    parser.add_argument("--base-index", type=str, default="", help="Existing index to merge into when using --merge-dir")
    parser.add_argument("--out", type=str, default=str(DEFAULT_INDEX_PATH), help="Output .npz path")
    parser.add_argument("--meta-out", type=str, default=str(DEFAULT_META_PATH), help="Output metadata JSON path")

    # Scan args
    parser.add_argument("--index", type=str, default=str(DEFAULT_INDEX_PATH), help="Path to voiceprint index .npz")
    parser.add_argument("--screen-thresh", type=float, default=0.40, help="Stage-1 index similarity shortlist threshold")
    parser.add_argument("--min-sim", type=float, default=0.54, help="Stage-2 minimum cosine similarity")
    parser.add_argument("--min-margin", type=float, default=0.06, help="Stage-2 minimum 1-to-1 margin over runner-up")
    parser.add_argument("--max-unindexed-inline", type=int, default=25, help="Max new unindexed episodes to scan inline")
    parser.add_argument("--dry-run", action="store_true", help="Report verified matches without modifying transcript files")
    parser.add_argument("--out-matches", type=str, default="", help="Write verified matches JSON instead of mutating episode files directly")
    parser.add_argument("--refresh-logan-mentions", action="store_true", help="Rebuild Logan Mentions shards if labels changed")

    args = parser.parse_args()

    if args.build:
        run_build(args)
    elif args.merge_dir:
        shards = [Path(p) for p in sorted(glob.glob(os.path.join(args.merge_dir, "**", "*.npz"), recursive=True))]
        base = Path(args.base_index) if args.base_index else None
        meta_out = Path(args.meta_out) if args.meta_out else None
        merge_index_files(shards, Path(args.out), base_index_path=base, meta_path=meta_out)
    elif args.scan_speaker:
        run_scan_speaker(args)


if __name__ == "__main__":
    main()
