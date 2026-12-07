#!/usr/bin/env python3
"""
calibrate_clips_with_decisions.py - One-time / resumable $0 calibration pass
using Google's Gemini Decisions API (gemini-decision-1, audio+text via R2 URI).

Evaluates every uncalibrated clip in public/clips/clips_catalog.json using the
exact same shared rubric as find_and_cut_best_clips.py so legacy and new clips
share a single honest, calibrated 1.0..10.0 rating scale and accurate categories.

Usage:
  python -u scripts/calibrate_clips_with_decisions.py
  python -u scripts/calibrate_clips_with_decisions.py --force --limit 25
"""

import argparse
import json
import os
import sys
import time
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

_SCRIPTS_DIR = str(Path(__file__).resolve().parent)
if _SCRIPTS_DIR not in sys.path:
    sys.path.insert(0, _SCRIPTS_DIR)

from clip_schema import sort_clips_canonical
from find_and_cut_best_clips import (
    GEMINI_DECISION_MODEL,
    atomic_write_json,
    get_env_secret,
    score_clip_with_gemini_decisions,
)

CATALOG_PATH = Path("public/clips/clips_catalog.json")


def _calibrate_one(
    idx: int,
    clip: Dict[str, Any],
    api_key: str,
    use_audio: bool,
) -> Tuple[int, Optional[Dict[str, Any]]]:
    audio_uri = None
    if use_audio:
        fp = str(clip.get("file_path") or clip.get("download_url") or "").strip()
        if fp.startswith(("https://", "http://")):
            audio_uri = fp
    res = score_clip_with_gemini_decisions(clip, audio_uri=audio_uri, api_key=api_key)
    if res is None and audio_uri:
        # Retry text-only if external audio fetch failed for a single edge clip
        res = score_clip_with_gemini_decisions(clip, audio_uri=None, api_key=api_key)
    return idx, res


def main() -> None:
    parser = argparse.ArgumentParser(description="Calibrate Best Saved Clips ratings & categories with gemini-decision-1 ($0 free tier)")
    parser.add_argument("--catalog", type=str, default=str(CATALOG_PATH), help="Path to clips_catalog.json")
    parser.add_argument("--force", action="store_true", help="Re-calibrate clips that already have decision_judge")
    parser.add_argument("--limit", type=int, default=0, help="Max clips to calibrate (0 = all)")
    parser.add_argument("--workers", type=int, default=2, help="Concurrent workers (default 2 to stay smoothly under 50k TPM audio quota)")
    parser.add_argument("--text-only", action="store_true", help="Skip audio URI attachment (text-only calibration)")
    parser.add_argument("--checkpoint-every", type=int, default=40, help="Save progress checkpoint every N clips")
    args = parser.parse_args()

    api_key = (get_env_secret("GEMINI_API_KEY") or get_env_secret("GOOGLE_API_KEY") or "").strip()
    if not api_key:
        print("[!] GEMINI_API_KEY not found in environment or .env.")
        sys.exit(1)

    cat_path = Path(args.catalog)
    if not cat_path.is_file():
        print(f"[!] Catalog not found: {cat_path}")
        sys.exit(1)

    catalog: List[Dict[str, Any]] = json.loads(cat_path.read_text(encoding="utf-8"))
    targets = [
        i for i, c in enumerate(catalog)
        if args.force or not c.get("decision_judge")
    ]
    if args.limit > 0:
        targets = targets[: args.limit]

    print(
        f"[*] Calibrating {len(targets)} clip(s) (out of {len(catalog)} total) with {GEMINI_DECISION_MODEL} "
        f"({'text-only' if args.text_only else 'audio+text via R2 URI'}, workers={args.workers})...",
        flush=True,
    )
    if not targets:
        print("[✓] All clips are already calibrated.")
        return

    updated = 0
    failed = 0
    audio_used = 0
    t0 = time.time()

    # Process in paced micro-batches so free-tier 50,000 TPM (audio tokens) never trips
    batch_size = max(1, args.workers * 4)
    for start in range(0, len(targets), batch_size):
        batch = targets[start : start + batch_size]
        with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
            futures = {
                pool.submit(_calibrate_one, idx, catalog[idx], api_key, not args.text_only): idx
                for idx in batch
            }
            for fut in as_completed(futures):
                idx, res = fut.result()
                if not res:
                    failed += 1
                    continue
                clip = catalog[idx]
                clip["viral_score"] = res["viral_score"]
                if res.get("category"):
                    clip["category"] = res["category"]
                clip["decision_judge"] = GEMINI_DECISION_MODEL
                clip["decision_audio_judged"] = bool(res["audio_judged"])
                clip["decision_breakdown"] = res["breakdown"]
                updated += 1
                if res["audio_judged"]:
                    audio_used += 1

        done = min(start + len(batch), len(targets))
        elapsed = time.time() - t0
        rate = done / max(0.1, elapsed)
        print(
            f"  [{done}/{len(targets)}] updated={updated} audio={audio_used} failed={failed} "
            f"({rate:.2f} clips/s, elapsed={elapsed:.0f}s)",
            flush=True,
        )
        if args.checkpoint_every > 0 and updated > 0 and (done % args.checkpoint_every < batch_size or done == len(targets)):
            atomic_write_json(cat_path, sort_clips_canonical(catalog))
        # Gentle pacing between micro-batches to stay comfortably under 50k TPM
        if done < len(targets) and not args.text_only:
            time.sleep(2.5)

    catalog = sort_clips_canonical(catalog)
    atomic_write_json(cat_path, catalog)

    scores = [float(c.get("viral_score", 0.0) or 0.0) for c in catalog]
    avg = sum(scores) / max(1, len(scores))
    ge8 = sum(1 for s in scores if s >= 8.0)
    ge7 = sum(1 for s in scores if s >= 7.0)
    lt5 = sum(1 for s in scores if s < 5.0)
    print("\n=== CALIBRATION SUMMARY ===")
    print(f"  Calibrated: {updated}/{len(targets)} (audio+text: {audio_used}, failed: {failed}) in {time.time()-t0:.1f}s")
    print(f"  Catalog avg score: {avg:.2f}/10 | >=8.0: {ge8} | >=7.0: {ge7} | <5.0: {lt5}")


if __name__ == "__main__":
    main()
