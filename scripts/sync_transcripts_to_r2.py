#!/usr/bin/env python3
"""
scripts/sync_transcripts_to_r2.py

Synchronizes full episode transcripts (public/transcripts/episodes/*.json)
and transcript index manifests directly into Cloudflare R2 with deterministic
gzip compression (mtime=0) so unchanged files are skipped via ETag comparison.

Why:
- Serves transcripts from Cloudflare's global edge CDN (zero egress fees,
  ~5-6x smaller over the wire via gzip, zero GitHub raw rate limits, and
  eliminates wasted 404 probes on GitHub Pages where episodes/ is not copied).
- Enables scaling to thousands of episodes without bloating GitHub Pages.
"""

from __future__ import annotations

import argparse
import gzip
import hashlib
import os
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Dict, List, Tuple

try:
    import boto3
    from botocore.config import Config
except ImportError:
    boto3 = None  # type: ignore[assignment]
    Config = None  # type: ignore[assignment]


def load_env() -> None:
    """Load secrets from .env.local and .env if present."""
    for fn in [".env.local", ".env"]:
        p = Path(fn)
        if p.exists():
            with open(p, "r", encoding="utf-8") as f:
                for line in f:
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        k = k.strip()
                        v = v.strip().strip("'").strip('"')
                        if k not in os.environ and v:
                            os.environ[k] = v


load_env()

DEFAULT_ACCOUNT_ID = os.environ.get("R2_ACCOUNT_ID", "")
DEFAULT_ENDPOINT = os.environ.get(
    "R2_ENDPOINT_URL",
    f"https://{DEFAULT_ACCOUNT_ID}.r2.cloudflarestorage.com" if DEFAULT_ACCOUNT_ID else "",
)
DEFAULT_ACCESS_KEY = os.environ.get("R2_ACCESS_KEY_ID", "")
DEFAULT_SECRET_KEY = os.environ.get("R2_SECRET_ACCESS_KEY", "")
DEFAULT_BUCKET = os.environ.get("R2_BUCKET_NAME", "documentary-audio-clips")

TRANSCRIPTS_DIR = Path("public/transcripts")
EPISODES_DIR = TRANSCRIPTS_DIR / "episodes"
MANIFEST_FILES = [
    TRANSCRIPTS_DIR / "transcripts_summary_index.json",
    TRANSCRIPTS_DIR / "transcription_status.json",
]


def get_r2_client(endpoint: str, access_key: str, secret_key: str):
    if boto3 is None or Config is None:
        raise RuntimeError("boto3 is required. Install via: pip install boto3")
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        config=Config(signature_version="s3v4", retries={"max_attempts": 4, "mode": "standard"}),
    )


def list_existing_r2_transcripts(s3_client, bucket: str, prefix: str = "transcripts/") -> Dict[str, str]:
    """Returns map of R2 key -> cleaned ETag (MD5 hex for single-part uploads)."""
    existing: Dict[str, str] = {}
    paginator = s3_client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket, Prefix=prefix):
        for obj in page.get("Contents", []):
            key = obj.get("Key")
            etag = str(obj.get("ETag") or "").strip('"')
            if key:
                existing[key] = etag
    return existing


def collect_local_files(include_words: bool = True) -> List[Tuple[Path, str, str]]:
    """Returns list of (local_path, r2_key, cache_control)."""
    items: List[Tuple[Path, str, str]] = []
    for mf in MANIFEST_FILES:
        if mf.exists() and mf.is_file():
            items.append((mf, f"transcripts/{mf.name}", "public, max-age=60, stale-while-revalidate=300"))
    if EPISODES_DIR.exists():
        for fp in sorted(EPISODES_DIR.glob("*.json")):
            if not include_words and fp.name.endswith("_words.json"):
                continue
            items.append((fp, f"transcripts/episodes/{fp.name}", "public, max-age=3600, stale-while-revalidate=86400"))
    return items


def upload_one(
    s3_client,
    bucket: str,
    local_path: Path,
    r2_key: str,
    cache_control: str,
    existing_etags: Dict[str, str],
    dry_run: bool = False,
) -> Tuple[str, int, int]:
    """
    Compresses local JSON deterministically (mtime=0), checks existing R2 ETag,
    and uploads only if new or changed.
    Returns (status, raw_bytes_len, gz_bytes_len).
    """
    raw = local_path.read_bytes()
    gz = gzip.compress(raw, compresslevel=6, mtime=0)
    md5_hex = hashlib.md5(gz).hexdigest()

    if existing_etags.get(r2_key) == md5_hex:
        return ("skipped", len(raw), len(gz))

    if dry_run:
        return ("would_upload", len(raw), len(gz))

    s3_client.put_object(
        Bucket=bucket,
        Key=r2_key,
        Body=gz,
        ContentType="application/json; charset=utf-8",
        ContentEncoding="gzip",
        CacheControl=cache_control,
    )
    return ("uploaded", len(raw), len(gz))


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync full episode transcripts & indexes to Cloudflare R2 (gzipped)")
    parser.add_argument("--dry-run", action="store_true", help="Report what would be uploaded without modifying R2")
    parser.add_argument("--limit", type=int, default=0, help="Optional cap on number of files to process (0 = all)")
    parser.add_argument("--workers", type=int, default=16, help="Concurrent upload workers (default: 16)")
    parser.add_argument("--skip-words", action="store_true", help="Skip *_words.json sidecar files")
    args = parser.parse_args()

    endpoint = DEFAULT_ENDPOINT
    access_key = DEFAULT_ACCESS_KEY
    secret_key = DEFAULT_SECRET_KEY
    bucket = DEFAULT_BUCKET

    if not endpoint or not access_key or not secret_key:
        print("[!] Missing R2 credentials (R2_ACCOUNT_ID/R2_ENDPOINT_URL, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY). Skipping R2 transcript sync.")
        return 0

    files = collect_local_files(include_words=not args.skip_words)
    if args.limit > 0:
        files = files[: args.limit]
    if not files:
        print("[!] No local transcript files found under public/transcripts/.")
        return 0

    print(f"[*] Connecting to Cloudflare R2 bucket '{bucket}' ({len(files)} local transcript files)...")
    s3 = get_r2_client(endpoint, access_key, secret_key)
    existing_etags = list_existing_r2_transcripts(s3, bucket, prefix="transcripts/")
    print(f"[✓] Found {len(existing_etags)} existing transcript objects in R2.")

    uploaded = 0
    skipped = 0
    failed = 0
    total_raw = 0
    total_gz = 0

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = {
            pool.submit(upload_one, s3, bucket, lp, key, cc, existing_etags, args.dry_run): key
            for (lp, key, cc) in files
        }
        for idx, fut in enumerate(as_completed(futures), 1):
            key = futures[fut]
            try:
                status, raw_len, gz_len = fut.result()
                if status in ("uploaded", "would_upload"):
                    uploaded += 1
                    total_raw += raw_len
                    total_gz += gz_len
                else:
                    skipped += 1
            except Exception as exc:
                failed += 1
                print(f"[!] Failed {key}: {exc}")
            if idx % 200 == 0 or idx == len(files):
                print(f"    Progress: {idx}/{len(files)} (uploaded={uploaded}, skipped={skipped}, failed={failed})")

    raw_mb = total_raw / (1024 * 1024)
    gz_mb = total_gz / (1024 * 1024)
    ratio = (total_raw / total_gz) if total_gz > 0 else 0.0
    action_label = "Would upload" if args.dry_run else "Uploaded"
    print(f"[✓] R2 transcript sync complete: {action_label} {uploaded} file(s) ({raw_mb:.1f} MB raw -> {gz_mb:.1f} MB gzip, {ratio:.1f}x smaller), skipped {skipped} unchanged, failed {failed}.")
    return 1 if failed > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
