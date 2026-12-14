#!/usr/bin/env python3
"""
scripts/fast_rescan_speaker.py

High-speed 2-stage sharded archive speaker scanner for SpacePipe Studio.
Designed to run across parallel GitHub Actions shards (or local GPU) to scan
the entire historical Space archive for an enrolled speaker in minutes.

Speed optimizations:
1. Resolves GitHub release 302 redirects and parses ID3v2 + MPEG frame + Xing/Info
   headers ONCE per episode.
2. CBR episodes use exact direct HTTP Range byte-slicing (~0.2s/clip); VBR (Xing)
   episodes use FFmpeg `-usetoc 1` with turns ranked closest after Xing 1% TOC anchors.
3. Stage 1 (Fast Screen): Parallel workers fetch 1 clean 6-12s clip per unlabeled
   generic speaker cluster and compute 192-dim ECAPA-TDNN embeddings in batches.
4. Stage 2 (Strict Verification): Only clusters passing Stage 1 (>=0.34 CBR / >=0.30 VBR)
   fetch up to 5 frame-accurate clips and must win strict 1-to-1 `match_biometrics_1to1`
   against ALL verified profiles (min_sim=0.54, min_margin=0.06).
5. Supports sharded artifact output (`--out-matches`) + atomic merge (`--apply-matches-dir`)
   using `update_episode_speaker` (preserving all human-verified labels and audit logs).
"""

import os
import sys
import glob
import json
import time
import shutil
import argparse
import warnings
import subprocess
import urllib.request
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
from typing import Any, Dict, List, Optional, Tuple

warnings.filterwarnings("ignore")

REPO_ROOT = Path(__file__).resolve().parents[1]
if str(REPO_ROOT) not in sys.path:
    sys.path.insert(0, str(REPO_ROOT))
sys.path.insert(0, str(REPO_ROOT / "spaces" / "zerogpu-transcriber"))

import numpy as np
from spacepipe_transcribe_core import match_biometrics_1to1
from scripts.rescan_archive_speakers import (
    load_profile_embedding,
    update_episode_speaker,
)

PROFILES_PATH = Path("voice_profiles.json")
SUMMARY_PATH = Path("public/transcripts/transcripts_summary_index.json")
EPISODES_DIR = Path("public/transcripts/episodes")

BITRATE_V1_L3 = [0, 32, 40, 48, 56, 64, 80, 96, 112, 128, 160, 192, 224, 256, 320, 0]
BITRATE_V2_L3 = [0, 8, 16, 24, 32, 40, 48, 56, 64, 80, 96, 112, 128, 144, 160, 0]
SR_V1 = [44100, 48000, 32000, 0]
SR_V2 = [22050, 24000, 16000, 0]
SR_V25 = [11025, 12000, 8000, 0]

FFMPEG = shutil.which("ffmpeg") or "ffmpeg"
UA = {"User-Agent": "SpacePipe-FastArchiveScan/2.0"}


def resolve_mp3_meta(audio_url: str) -> Optional[Dict[str, Any]]:
    """Resolves 302 redirect once and parses ID3v2 + first MP3 frame + Xing/Info header."""
    try:
        req = urllib.request.Request(audio_url, method="HEAD", headers=UA)
        with urllib.request.urlopen(req, timeout=15) as r:
            direct = r.geturl()
            cl = int(r.headers.get("Content-Length", 0))
        if cl < 10000:
            return None

        req0 = urllib.request.Request(direct, headers={**UA, "Range": "bytes=0-11"})
        with urllib.request.urlopen(req0, timeout=15) as r0:
            hdr = r0.read()
        is_m4a = audio_url.lower().split("?")[0].endswith(".m4a") or direct.lower().split("?")[0].endswith(".m4a") or (len(hdr) >= 8 and hdr[4:8] == b"ftyp")
        if is_m4a:
            return {
                "direct_url": direct,
                "content_length": cl,
                "is_cbr": False,
                "is_m4a": True,
                "total_dur": None,
                "audio_start": 0,
                "avg_bps": 16000.0,
            }
        audio_start = 0
        if len(hdr) >= 10 and hdr[:3] == b"ID3":
            sz = ((hdr[6] & 0x7F) << 21) | ((hdr[7] & 0x7F) << 14) | ((hdr[8] & 0x7F) << 7) | (hdr[9] & 0x7F)
            audio_start = 10 + sz

        end_hdr = min(cl - 1, audio_start + 4095)
        req1 = urllib.request.Request(direct, headers={**UA, "Range": f"bytes={audio_start}-{end_hdr}"})
        with urllib.request.urlopen(req1, timeout=15) as r1:
            buf = r1.read()

        pos = -1
        for i in range(len(buf) - 4):
            if buf[i] == 0xFF and (buf[i + 1] & 0xE0) == 0xE0:
                ver = (buf[i + 1] >> 3) & 0x3
                layer = (buf[i + 1] >> 1) & 0x3
                br_idx = (buf[i + 2] >> 4) & 0xF
                sr_idx = (buf[i + 2] >> 2) & 0x3
                if ver != 1 and layer == 1 and 0 < br_idx < 15 and sr_idx < 3:
                    pos = i
                    break
        if pos < 0:
            return {
                "direct_url": direct,
                "content_length": cl,
                "is_cbr": False,
                "total_dur": None,
                "audio_start": audio_start,
                "avg_bps": 16000.0,
            }

        b1, b2, b3 = buf[pos + 1], buf[pos + 2], buf[pos + 3]
        ver = (b1 >> 3) & 0x3
        br_idx = (b2 >> 4) & 0xF
        sr_idx = (b2 >> 2) & 0x3
        mode = (b3 >> 6) & 0x3
        kbps = BITRATE_V1_L3[br_idx] if ver == 3 else BITRATE_V2_L3[br_idx]
        sr = SR_V1[sr_idx] if ver == 3 else (SR_V2[sr_idx] if ver == 2 else SR_V25[sr_idx])
        spf = 1152 if ver == 3 else 576
        xing_off = pos + 4 + (32 if (ver == 3 and mode != 3) else (17 if (ver == 3 or mode != 3) else 9))
        tag = buf[xing_off:xing_off + 4]
        total_dur = None
        if tag in (b"Xing", b"Info"):
            flags = int.from_bytes(buf[xing_off + 4:xing_off + 8], "big")
            if flags & 1:
                frames = int.from_bytes(buf[xing_off + 8:xing_off + 12], "big")
                if frames and sr:
                    total_dur = (frames * spf) / sr

        a_start = audio_start + pos
        a_bytes = cl - a_start
        if total_dur is None and kbps > 0:
            total_dur = a_bytes / (kbps * 125.0)
        avg_bps = a_bytes / total_dur if (total_dur and total_dur > 0) else (kbps * 125.0)
        is_cbr = (tag != b"Xing")
        return {
            "direct_url": direct,
            "content_length": cl,
            "is_cbr": is_cbr,
            "tag": tag.decode("ascii", "ignore") if tag in (b"Xing", b"Info") else "CBR",
            "total_dur": total_dur,
            "audio_start": a_start,
            "avg_bps": avg_bps,
        }
    except Exception:
        return None


def fetch_clip_pcm(meta: Dict[str, Any], start_sec: float, dur_sec: float, force_ffmpeg_seek: bool = False) -> Optional[np.ndarray]:
    """Fetches a single 16kHz mono float32 clip directly into memory."""
    try:
        total_dur = meta.get("total_dur")
        if total_dur and start_sec >= total_dur - 2.0:
            return None
        dur_sec = max(2.0, min(dur_sec, 12.0))
        if total_dur and start_sec + dur_sec > total_dur - 0.5:
            dur_sec = max(2.0, total_dur - 0.5 - start_sec)

        if meta.get("is_cbr") and not force_ffmpeg_seek:
            bps = meta["avg_bps"]
            a_start = meta["audio_start"]
            cl = meta["content_length"]
            b0 = max(a_start, int(a_start + start_sec * bps) - 2048)
            b1 = min(cl - 1, int(a_start + (start_sec + dur_sec) * bps) + 4096)
            if b1 <= b0 + 4000:
                return None
            req = urllib.request.Request(meta["direct_url"], headers={**UA, "Range": f"bytes={b0}-{b1}"})
            with urllib.request.urlopen(req, timeout=15) as r:
                mp3_bytes = r.read()
            proc = subprocess.run(
                [FFMPEG, "-nostdin", "-loglevel", "error", "-f", "mp3", "-i", "pipe:0",
                 "-vn", "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1"],
                input=mp3_bytes, capture_output=True, timeout=15
            )
        else:
            ffmpeg_cmd = [FFMPEG, "-nostdin", "-loglevel", "error"]
            if not meta.get("is_m4a"):
                ffmpeg_cmd.extend(["-usetoc", "1"])
            ffmpeg_cmd.extend([
                "-ss", f"{max(0.0, start_sec):.2f}", "-i", meta["direct_url"],
                "-t", f"{dur_sec:.2f}", "-vn", "-ar", "16000", "-ac", "1", "-f", "f32le", "pipe:1",
            ])
            proc = subprocess.run(ffmpeg_cmd, capture_output=True, timeout=25)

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


def pick_best_turns(turns: List[Dict[str, Any]], max_dur_limit: Optional[float], is_vbr: bool = False) -> List[Dict[str, Any]]:
    valid = []
    for t in turns:
        st = float(t.get("start", 0) or 0)
        en = float(t.get("end", 0) or 0)
        dur = en - st
        if dur < 4.0 or dur > 20.0:
            continue
        if max_dur_limit and st + 4.0 >= max_dur_limit:
            continue
        valid.append((t, dur, st))
    if is_vbr and max_dur_limit and max_dur_limit > 600:
        def vbr_score(x):
            _t, dur, st = x
            toc_gap = ((st / max_dur_limit) * 100.0) % 1.0
            dur_pen = abs(dur - 8.5) * 0.08
            early_pen = 0.5 if st < 15.0 else 0.0
            return toc_gap + dur_pen + early_pen
        valid.sort(key=vbr_score)
    else:
        valid.sort(key=lambda x: (abs(x[1] - 8.5) + (3.0 if x[2] < 15.0 else 0.0)))
    return [x[0] for x in valid]


def encode_pcm_list(pcms: List[np.ndarray], classifier, device: str, torch_mod) -> List[np.ndarray]:
    if not pcms:
        return []
    lens = [len(p) for p in pcms]
    max_len = max(lens)
    batch = np.zeros((len(pcms), max_len), dtype=np.float32)
    for i, p in enumerate(pcms):
        batch[i, :len(p)] = p
    wav_lens = torch_mod.tensor([l / max_len for l in lens], dtype=torch_mod.float32, device=device)
    t = torch_mod.from_numpy(batch).to(device)
    with torch_mod.no_grad():
        embs = classifier.encode_batch(t, wav_lens=wav_lens).squeeze(1).detach().cpu().numpy()
    if embs.ndim == 1:
        embs = embs[None, :]
    out = []
    for e in embs:
        n = float(np.linalg.norm(e))
        out.append(e / n if n > 1e-6 else np.zeros(192, dtype=np.float32))
    return out


def apply_matches_from_dir(matches_dir: str, speaker: str, dry_run: bool = False) -> None:
    """Merges all shard match JSON files and applies labels atomically via update_episode_speaker."""
    summary_list = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))
    summary_map = {ep.get("release_tag"): ep for ep in summary_list if ep.get("release_tag")}

    files = sorted(glob.glob(os.path.join(matches_dir, "**", "*.json"), recursive=True))
    print(f"[*] Merging {len(files)} shard match file(s) from {matches_dir}...", flush=True)

    # Deduplicate by episode tag (pick highest similarity if duplicates ever occur)
    best_by_tag: Dict[str, Dict[str, Any]] = {}
    total_screened = 0
    total_eps = 0
    for fp in files:
        try:
            payload = json.loads(Path(fp).read_text(encoding="utf-8"))
        except Exception as e:
            print(f"[!] Skipping unreadable {fp}: {e}", flush=True)
            continue
        total_screened += int(payload.get("clusters_screened", 0))
        total_eps += int(payload.get("episodes_scanned", 0))
        for m in payload.get("matches", []):
            tag = m.get("tag")
            if not tag:
                continue
            prev = best_by_tag.get(tag)
            if prev is None or float(m.get("similarity", 0)) > float(prev.get("similarity", 0)):
                best_by_tag[tag] = m

    print(f"[*] Combined stats: {total_eps} episodes scanned, {total_screened} clusters screened, {len(best_by_tag)} verified match(es).", flush=True)

    applied_eps = 0
    applied_turns = 0
    for tag, m in sorted(best_by_tag.items()):
        ep_file = EPISODES_DIR / f"{tag}.json"
        if not ep_file.exists():
            continue
        old_spk = m["old_speaker"]
        target_spk = m.get("speaker") or speaker
        turns = update_episode_speaker(ep_file, summary_map, old_spk, target_spk, dry_run=dry_run)
        if turns > 0:
            applied_eps += 1
            applied_turns += turns
            print(
                f"[APPLIED ✓] {tag} | {old_spk} -> {target_spk} ({turns} turns, sim={m.get('similarity')}, clips={m.get('clips')}) | {m.get('title', tag)}",
                flush=True,
            )

    if applied_eps > 0 and not dry_run:
        SUMMARY_PATH.write_text(json.dumps(list(summary_map.values()), ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[✓] Synced {SUMMARY_PATH} ({applied_eps} episodes, {applied_turns} turns updated).", flush=True)
    else:
        print(f"[*] Merge complete ({applied_eps} episodes updated, {applied_turns} turns).", flush=True)


def run_scan(args) -> None:
    import torch
    from speechbrain.inference.speaker import EncoderClassifier

    speaker = args.speaker.strip()
    t_start = time.time()

    profiles_raw = json.loads(PROFILES_PATH.read_text(encoding="utf-8")).get("profiles", {})
    verified_profiles = {n: p for n, p in profiles_raw.items() if load_profile_embedding(n) is not None}
    if speaker not in verified_profiles:
        raise RuntimeError(f"Speaker '{speaker}' not found as verified profile in voice_profiles.json")

    target_emb = np.array(verified_profiles[speaker]["embedding"], dtype=np.float32)
    target_emb /= np.linalg.norm(target_emb)

    device = "cuda:0" if torch.cuda.is_available() else "cpu"
    cache_dir = os.path.join(os.path.expanduser("~"), ".cache", "speechbrain", "spkrec-ecapa-voxceleb")
    print(f"[*] Shard {args.shard_index}/{args.shard_total} | Target: '{speaker}' | Device: {device} | Verified profiles: {len(verified_profiles)}", flush=True)
    classifier = EncoderClassifier.from_hparams(
        source="speechbrain/spkrec-ecapa-voxceleb",
        savedir=cache_dir,
        run_opts={"device": device},
    )

    summary_list = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))
    summary_map = {ep.get("release_tag"): ep for ep in summary_list if ep.get("release_tag")}

    eligible = []
    for ep in summary_list:
        tag = ep.get("release_tag")
        if not tag:
            continue
        if any(str(s).lower() == speaker.lower() for s in ep.get("speakers", [])):
            continue
        audio_url = ep.get("audio_url", "")
        if not audio_url.startswith("http"):
            continue
        ep_file = EPISODES_DIR / f"{tag}.json"
        if not ep_file.exists():
            continue
        spks = ep.get("speakers", [])
        if not any(str(s).lower().startswith("speaker") for s in spks):
            continue
        if len(spks) == 1:
            continue
        eligible.append((tag, ep, ep_file))

    # Deterministic strided sharding so CBR & VBR episodes are evenly balanced across all shards!
    if args.shard_total > 1:
        eligible = [item for idx, item in enumerate(eligible) if idx % args.shard_total == args.shard_index]

    if args.limit > 0:
        eligible = eligible[:args.limit]

    print(f"[*] Shard assigned {len(eligible)} eligible episodes (workers={args.workers}).", flush=True)

    cbr_count = 0
    vbr_count = 0
    total_clusters_screened = 0
    total_stage2_checked = 0
    matches_out: List[Dict[str, Any]] = []
    batch_size_enc = 24 if device.startswith("cuda") else 8
    BATCH_EPS = 8
    done_eps = 0

    for b_idx in range(0, len(eligible), BATCH_EPS):
        ep_batch = eligible[b_idx:b_idx + BATCH_EPS]

        def prep_one(item):
            tag, ep, ep_file = item
            try:
                ep_data = json.loads(ep_file.read_text(encoding="utf-8"))
            except Exception:
                return None
            segs = ep_data.get("segments", [])
            if not segs or any(s.get("diarization_status") == "not_performed" for s in segs):
                return None
            if len(segs) > 15 and len({s.get("speaker") for s in segs}) == 1:
                return None
            by_spk: Dict[str, List[Dict[str, Any]]] = {}
            for s in segs:
                sp = s.get("speaker", "")
                if not sp.lower().startswith("speaker"):
                    continue
                if s.get("speaker_verified") or (s.get("attribution") or {}).get("method") == "human_verified":
                    continue
                dur = (s.get("end", 0) or 0) - (s.get("start", 0) or 0)
                if 4.0 <= dur <= 20.0:
                    by_spk.setdefault(sp, []).append(s)
            cands = {sp: ts for sp, ts in by_spk.items() if len(ts) >= 2 or any((t["end"] - t["start"]) >= 8.0 for t in ts)}
            if not cands:
                return None
            meta = resolve_mp3_meta(ep.get("audio_url") or ep_data.get("audio_url", ""))
            if not meta:
                return None
            return (tag, ep, ep_file, meta, cands)

        ep_prep = []
        with ThreadPoolExecutor(max_workers=min(8, args.workers)) as ex:
            for r in ex.map(prep_one, ep_batch):
                if r is not None:
                    ep_prep.append(r)

        s1_jobs = []
        for ep_idx, (tag, ep, ep_file, meta, cands) in enumerate(ep_prep):
            if meta["is_cbr"]:
                cbr_count += 1
            else:
                vbr_count += 1
            for spk, turns in cands.items():
                ranked = pick_best_turns(turns, meta.get("total_dur"), is_vbr=(not meta["is_cbr"]))
                if not ranked:
                    continue
                s1_jobs.append((ep_idx, tag, spk, meta, ranked))

        def fetch_s1(job):
            ep_idx, tag, spk, meta, ranked = job
            t0 = ranked[0]
            st = float(t0["start"])
            dur = min(9.0, float(t0["end"] - st))
            pcm = fetch_clip_pcm(meta, st, dur, force_ffmpeg_seek=False)
            if pcm is None and len(ranked) > 1:
                t1 = ranked[1]
                pcm = fetch_clip_pcm(meta, float(t1["start"]), min(9.0, float(t1["end"] - t1["start"])), force_ffmpeg_seek=False)
            return (job, pcm)

        s1_results = []
        if s1_jobs:
            with ThreadPoolExecutor(max_workers=args.workers) as ex:
                for res in ex.map(fetch_s1, s1_jobs):
                    if res[1] is not None:
                        s1_results.append(res)

        total_clusters_screened += len(s1_results)

        s2_candidates = []
        if s1_results:
            for i in range(0, len(s1_results), batch_size_enc):
                chunk = s1_results[i:i + batch_size_enc]
                embs = encode_pcm_list([c[1] for c in chunk], classifier, device, torch)
                for (job, _pcm), emb in zip(chunk, embs):
                    sim = float(np.dot(emb, target_emb))
                    ep_idx, tag, spk, meta, ranked = job
                    thresh = args.screen_thresh if meta["is_cbr"] else min(args.screen_thresh, 0.30)
                    if sim >= thresh:
                        s2_candidates.append((ep_idx, tag, spk, meta, ranked, sim))

        if s2_candidates:
            total_stage2_checked += len(s2_candidates)
            by_ep: Dict[int, List[Tuple]] = {}
            for item in s2_candidates:
                by_ep.setdefault(item[0], []).append(item)

            for ep_idx, cand_list in by_ep.items():
                tag, ep, ep_file, meta, _cands = ep_prep[ep_idx]
                best_match = None
                for (_eidx, _tag, spk, _meta, ranked, s1_sim) in cand_list:
                    clips_to_get = ranked[:5]
                    def fetch_s2(turn):
                        st = float(turn["start"])
                        dur = min(10.0, float(turn["end"] - st))
                        return fetch_clip_pcm(meta, st, dur, force_ffmpeg_seek=(not meta["is_cbr"]))
                    with ThreadPoolExecutor(max_workers=min(5, len(clips_to_get))) as ex:
                        pcms = [p for p in ex.map(fetch_s2, clips_to_get) if p is not None]
                    if len(pcms) < 2 and len(ranked) >= 2:
                        continue
                    if not pcms:
                        continue
                    embs = encode_pcm_list(pcms, classifier, device, torch)
                    centroid = np.mean(embs, axis=0)
                    c_norm = float(np.linalg.norm(centroid))
                    if c_norm < 1e-6:
                        continue
                    centroid = (centroid / c_norm).tolist()
                    matches = match_biometrics_1to1(
                        {spk: centroid},
                        verified_profiles,
                        min_similarity=args.min_sim,
                        min_margin=args.min_margin,
                    )
                    sim_final = float(np.dot(np.array(centroid, dtype=np.float32), target_emb))
                    req_sim = 0.60 if len(pcms) == 1 else args.min_sim
                    if matches.get(spk) == speaker and sim_final >= req_sim:
                        if best_match is None or sim_final > best_match[0]:
                            best_match = (sim_final, spk, len(pcms), s1_sim)

                if best_match is not None:
                    sim_final, spk, n_clips, s1_sim = best_match
                    title = ep.get("title", tag)
                    match_rec = {
                        "tag": tag,
                        "title": title,
                        "old_speaker": spk,
                        "speaker": speaker,
                        "similarity": round(sim_final, 4),
                        "clips": n_clips,
                        "stage1_sim": round(s1_sim, 4),
                    }
                    matches_out.append(match_rec)
                    if not args.out_matches and not args.dry_run:
                        turns_u = update_episode_speaker(ep_file, summary_map, spk, speaker, dry_run=False)
                        match_rec["turns"] = turns_u
                    print(f"[MATCH ✓] {tag} | {spk} -> {speaker} (sim={sim_final:.3f}, clips={n_clips}, s1={s1_sim:.3f}) | {title}", flush=True)

        done_eps += len(ep_batch)
        elapsed = time.time() - t_start
        rate = done_eps / max(elapsed, 0.1)
        rem_min = ((len(eligible) - done_eps) / max(rate, 1e-6)) / 60.0
        print(
            f"[SHARD {args.shard_index}] {done_eps}/{len(eligible)} eps ({elapsed/60:.1f}m, ~{rem_min:.1f}m left) | "
            f"CBR={cbr_count} VBR={vbr_count} | screened={total_clusters_screened} | stage2={total_stage2_checked} | matches={len(matches_out)}",
            flush=True,
        )

    if args.out_matches:
        out_p = Path(args.out_matches)
        out_p.parent.mkdir(parents=True, exist_ok=True)
        out_p.write_text(json.dumps({
            "speaker": speaker,
            "shard_index": args.shard_index,
            "shard_total": args.shard_total,
            "episodes_scanned": done_eps,
            "cbr_count": cbr_count,
            "vbr_count": vbr_count,
            "clusters_screened": total_clusters_screened,
            "stage2_checked": total_stage2_checked,
            "elapsed_sec": round(time.time() - t_start, 2),
            "matches": matches_out,
        }, indent=2, ensure_ascii=False), encoding="utf-8")
        print(f"[✓] Wrote shard matches to {out_p}", flush=True)
    elif matches_out and not args.dry_run:
        SUMMARY_PATH.write_text(json.dumps(list(summary_map.values()), ensure_ascii=False, indent=2), encoding="utf-8")
        print(f"[✓] Synced {SUMMARY_PATH}", flush=True)


def main():
    parser = argparse.ArgumentParser(description="High-speed sharded 2-stage speaker archive scanner")
    parser.add_argument("--speaker", required=True, help="Enrolled speaker name in voice_profiles.json")
    parser.add_argument("--shard-index", type=int, default=0)
    parser.add_argument("--shard-total", type=int, default=1)
    parser.add_argument("--workers", type=int, default=16)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--screen-thresh", type=float, default=0.34)
    parser.add_argument("--min-sim", type=float, default=0.54)
    parser.add_argument("--min-margin", type=float, default=0.06)
    parser.add_argument("--out-matches", type=str, default="", help="Write shard matches JSON instead of mutating episode files directly")
    parser.add_argument("--apply-matches-dir", type=str, default="", help="Merge & apply all shard match JSONs in this directory")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    if args.apply_matches_dir:
        apply_matches_from_dir(args.apply_matches_dir, args.speaker.strip(), dry_run=args.dry_run)
    else:
        run_scan(args)


if __name__ == "__main__":
    main()
