#!/usr/bin/env python3
"""
scripts/sync_clips_to_r2.py

Synchronizes all highlight clips from public/clips/clips_catalog.json
directly into Cloudflare R2 bucket (documentary-audio-clips).

Key guarantees:
- Downloads missing clips from source_release_url (GitHub Release MP3), local disk,
  or live GitHub Releases lookup — NEVER tries to download a missing clip from R2 itself.
- Only promotes file_path / download_url to the R2 CDN URL after verifying the object
  actually exists in R2 (zero 404 R2 dead links).
- Preserves source_release_url and canonical catalog ordering.
"""

from __future__ import annotations

import argparse
import json
import os
import re
import subprocess
import sys
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Set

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
DEFAULT_CDN_BASE = os.environ.get(
    "R2_PUBLIC_BASE_URL",
    "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev",
).rstrip("/")

CATALOG_PATH = Path("public/clips/clips_catalog.json")


def get_r2_client(endpoint: str, access_key: str, secret_key: str):
    """Creates authenticated S3 client configured for Cloudflare R2."""
    if boto3 is None or Config is None:
        raise RuntimeError("boto3 is required. Install via: pip install boto3")
    return boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=access_key,
        aws_secret_access_key=secret_key,
        config=Config(signature_version="s3v4", retries={"max_attempts": 3, "mode": "standard"}),
    )


def list_existing_r2_keys(s3_client, bucket: str) -> Set[str]:
    """Retrieves all object keys currently stored in the R2 bucket."""
    print(f"[*] Querying existing keys from R2 bucket '{bucket}'...")
    existing: Set[str] = set()
    paginator = s3_client.get_paginator("list_objects_v2")
    for page in paginator.paginate(Bucket=bucket):
        for obj in page.get("Contents", []):
            existing.add(obj["Key"])
    print(f"[✓] Found {len(existing)} existing files in R2.")
    return existing


def _fetch_releases_live(repo: str, token: Optional[str] = None) -> List[Dict[str, Any]]:
    """Fetches GitHub releases when releases.json is absent (e.g., fresh CI runner)."""
    try:
        cmd = ["gh", "api", f"repos/{repo}/releases?per_page=100", "--paginate"]
        env = os.environ.copy()
        if token:
            env["GH_TOKEN"] = token
            env["GITHUB_TOKEN"] = token
        res = subprocess.run(cmd, capture_output=True, text=True, check=True, env=env, timeout=90)
        raw = res.stdout
        releases: List[Dict[str, Any]] = []
        dec = json.JSONDecoder()
        pos = 0
        while pos < len(raw.strip()):
            while pos < len(raw) and raw[pos].isspace():
                pos += 1
            if pos >= len(raw):
                break
            obj, idx = dec.raw_decode(raw[pos:])
            pos += idx
            if isinstance(obj, list):
                releases.extend(obj)
            elif isinstance(obj, dict):
                releases.append(obj)
        if releases:
            return releases
    except Exception:
        pass

    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-R2-Sync"}
    if token:
        headers["Authorization"] = f"token {token}"
    releases = []
    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        try:
            with urllib.request.urlopen(urllib.request.Request(url, headers=headers), timeout=25.0) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
                if not batch:
                    break
                releases.extend(batch)
                if len(batch) < 100:
                    break
                page += 1
        except Exception:
            break
    return releases


def load_release_assets_map(
    repo: str = "aiandbotsgalore/copy-spaces-to-youtube-pipeline",
    token: Optional[str] = None,
    allow_live_fetch: bool = True,
) -> Dict[str, str]:
    """Builds a lookup map from filename.lower() -> GitHub browser_download_url."""
    lookup: Dict[str, str] = {}
    releases: List[Dict[str, Any]] = []
    if Path("releases.json").exists():
        try:
            loaded = json.loads(Path("releases.json").read_text(encoding="utf-8"))
            if isinstance(loaded, list):
                releases = loaded
        except Exception as e:
            print(f"[!] Warning reading releases.json: {e}")
    if not releases and allow_live_fetch:
        releases = _fetch_releases_live(repo, token=token)

    for r in releases:
        tag = str(r.get("tag_name") or "").strip().lower()
        for a in r.get("assets", []):
            name = str(a.get("name") or "")
            url = str(a.get("browser_download_url") or "")
            if name.lower().endswith(".mp3") and url:
                lookup[name.lower()] = url
                lookup[urllib.parse.unquote(name).lower()] = url
                if tag:
                    lookup[f"{tag}::{name.lower()}"] = url
                    lookup[f"{tag}::{urllib.parse.unquote(name).lower()}"] = url
    return lookup


def extract_filename(clip: Dict[str, Any]) -> str:
    """Extracts a clean, decoded MP3 object key for R2."""
    for field in ("source_release_url", "download_url", "file_path"):
        fp = str(clip.get(field) or "")
        clean_path = fp.replace("\\", "/")
        fname = clean_path.split("/")[-1].split("?")[0]
        if fname and fname.lower().endswith(".mp3"):
            return urllib.parse.unquote(fname)

    start_sec = int(float(clip.get("start_seconds") or 0))
    h = start_sec // 3600
    m = (start_sec % 3600) // 60
    s = start_sec % 60
    prefix = f"{h:02d}h{m:02d}m{s:02d}s_" if h > 0 else f"{m:02d}m{s:02d}s_"
    safe_title = re.sub(r"[^a-zA-Z0-9_\-\.]", "_", str(clip.get("title") or "clip")).strip("_")
    return f"{prefix}{safe_title}.mp3"


def find_local_file(filename: str) -> Optional[Path]:
    """Searches common local directories for the clip MP3 (never touches public/clips/angela/)."""
    candidates = [
        Path("public/clips") / filename,
        Path("best_saved_clips") / filename,
        Path("work") / filename,
        Path("scratch") / filename,
    ]
    for c in candidates:
        if c.exists() and c.stat().st_size > 0:
            return c
    if Path("best_saved_clips").exists():
        for match in Path("best_saved_clips").rglob(filename):
            if match.is_file() and match.stat().st_size > 0:
                return match
    return None


def download_clip_bytes(source_url: str, token: Optional[str] = None) -> Optional[bytes]:
    """Downloads clip audio bytes from a non-R2 HTTP source URL."""
    headers = {"User-Agent": "Mozilla/5.0 SpacePipe-R2-Sync"}
    if token and "github.com" in source_url:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(source_url, headers=headers)
    try:
        with urllib.request.urlopen(req, timeout=45.0) as resp:
            data = resp.read()
            return data if data and len(data) > 512 else None
    except Exception:
        return None


def resolve_upload_source_urls(
    key: str,
    clip: Dict[str, Any],
    cdn_base: str,
    release_map: Dict[str, str],
) -> List[str]:
    """Returns ordered candidate HTTP download URLs for uploading a missing R2 clip (skipping R2 itself)."""
    urls: List[str] = []
    r2_prefix = cdn_base.rstrip("/") + "/"
    for field in ("source_release_url", "download_url", "file_path"):
        val = str(clip.get(field) or "").strip()
        if val.startswith("http") and not val.startswith(r2_prefix) and ".r2.dev/" not in val:
            if val not in urls:
                urls.append(val)

    tag = str(clip.get("release_tag") or "").strip().lower()
    if release_map:
        for lookup_key in (
            f"{tag}::{key.lower()}" if tag else "",
            f"{tag}::{urllib.parse.quote(key).lower()}" if tag else "",
            key.lower(),
            urllib.parse.quote(key).lower(),
        ):
            if not lookup_key:
                continue
            alt = release_map.get(lookup_key)
            if alt and alt not in urls:
                urls.append(alt)
    return urls


def upload_single_clip(
    s3_client,
    bucket: str,
    key: str,
    clip: Dict[str, Any],
    cdn_base: str,
    release_map: Dict[str, str],
    dry_run: bool = False,
    token: Optional[str] = None,
) -> Dict[str, Any]:
    """Uploads a single missing clip to R2 from local disk or GitHub Release source URL."""
    cdn_url = f"{cdn_base.rstrip('/')}/{urllib.parse.quote(key)}"
    if dry_run:
        return {"key": key, "status": "dry-run", "cdn_url": cdn_url}

    body: Optional[bytes] = None
    local_path = find_local_file(key)
    if local_path:
        body = local_path.read_bytes()

    if not body:
        for src_url in resolve_upload_source_urls(key, clip, cdn_base, release_map):
            body = download_clip_bytes(src_url, token=token)
            if body:
                break

    if not body:
        return {"key": key, "status": "skipped", "reason": "No live audio source found"}

    try:
        s3_client.put_object(
            Bucket=bucket,
            Key=key,
            Body=body,
            ContentType="audio/mpeg",
            CacheControl="public, max-age=31536000, immutable",
        )
        return {"key": key, "status": "uploaded", "cdn_url": cdn_url}
    except Exception as e:
        return {"key": key, "status": "error", "reason": str(e)}


def promote_verified_r2_urls(
    catalog: List[Dict[str, Any]],
    verified_key_to_cdn: Dict[str, str],
    release_map: Optional[Dict[str, str]] = None,
) -> int:
    """
    Updates clip file_path/download_url ONLY for keys verified present in R2.
    For any clip NOT present in R2, falls back to source_release_url instead of leaving a 404 R2 link.
    """
    updated = 0
    rmap = release_map or {}
    for c in catalog:
        key = extract_filename(c)
        # Backfill source_release_url if missing and known from release_map
        if not c.get("source_release_url"):
            tag = str(c.get("release_tag") or "").strip().lower()
            src = (rmap.get(f"{tag}::{key.lower()}") if tag else None) or rmap.get(key.lower())
            if src:
                c["source_release_url"] = src

        if key in verified_key_to_cdn:
            cdn_url = verified_key_to_cdn[key]
            if c.get("file_path") != cdn_url or c.get("download_url") != cdn_url:
                c["file_path"] = cdn_url
                c["download_url"] = cdn_url
                updated += 1
        elif c.get("source_release_url"):
            # Never leave a broken unuploaded R2 URL in the catalog
            src_url = str(c["source_release_url"])
            if ".r2.dev/" in str(c.get("file_path") or "") or ".r2.dev/" in str(c.get("download_url") or ""):
                c["file_path"] = src_url
                c["download_url"] = src_url
                updated += 1
    return updated


def main() -> None:
    parser = argparse.ArgumentParser(description="Sync highlight clips catalog to Cloudflare R2 CDN")
    parser.add_argument("--endpoint", default=DEFAULT_ENDPOINT)
    parser.add_argument("--bucket", default=DEFAULT_BUCKET)
    parser.add_argument("--access-key", default=DEFAULT_ACCESS_KEY)
    parser.add_argument("--secret-key", default=DEFAULT_SECRET_KEY)
    parser.add_argument("--cdn-base", default=DEFAULT_CDN_BASE)
    parser.add_argument("--repo", default=os.environ.get("REPO", os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")))
    parser.add_argument("--token", default=os.environ.get("GH_TOKEN", os.environ.get("GITHUB_TOKEN", "")))
    parser.add_argument("--catalog-path", default=str(CATALOG_PATH))
    parser.add_argument("--limit", type=int, default=0, help="Maximum new clips to upload (0 for all)")
    parser.add_argument("--workers", type=int, default=8, help="Parallel upload threads")
    parser.add_argument("--dry-run", action="store_true", help="Preview sync actions without uploading")
    parser.add_argument("--skip-catalog-update", action="store_true", help="Do not modify local clips_catalog.json")
    args = parser.parse_args()

    missing = []
    if not args.endpoint:
        missing.append("R2_ENDPOINT_URL (or R2_ACCOUNT_ID)")
    if not args.access_key:
        missing.append("R2_ACCESS_KEY_ID")
    if not args.secret_key:
        missing.append("R2_SECRET_ACCESS_KEY")
    if missing:
        print(f"[!] Missing required Cloudflare R2 configuration: {', '.join(missing)}.", file=sys.stderr)
        sys.exit(1)

    catalog_path = Path(args.catalog_path)
    if not catalog_path.exists():
        print(f"[!] Catalog file {catalog_path} not found.")
        sys.exit(1)

    print("=" * 70)
    print("🚀 SpacePipe Cloudflare R2 Clip Sync Engine")
    print(f"Bucket:   {args.bucket}")
    print(f"Endpoint: {args.endpoint}")
    print(f"CDN Base: {args.cdn_base}")
    print("=" * 70)

    catalog: List[Dict[str, Any]] = json.loads(catalog_path.read_text(encoding="utf-8"))
    print(f"[*] Loaded {len(catalog)} clips from {catalog_path}.")

    s3 = get_r2_client(args.endpoint, args.access_key, args.secret_key)
    existing_keys = list_existing_r2_keys(s3, args.bucket)

    to_upload = []
    seen_upload_keys: Set[str] = set()
    for c in catalog:
        key = extract_filename(c)
        if key not in existing_keys and key not in seen_upload_keys:
            to_upload.append((key, c))
            seen_upload_keys.add(key)

    # Only fetch full release map if any clip needs uploading without a direct source_release_url
    needs_release_map = any(not c.get("source_release_url") for _, c in to_upload) or any(
        not c.get("source_release_url") for c in catalog
    )
    release_map = load_release_assets_map(repo=args.repo, token=args.token or None) if needs_release_map else {}
    if release_map:
        print(f"[*] Indexed {len(release_map)} release MP3 asset lookup keys.")

    print(f"[*] {len(catalog) - len(to_upload)} clips already exist on R2.")
    print(f"[*] {len(to_upload)} unique clips need uploading.")

    if args.limit > 0 and len(to_upload) > args.limit:
        print(f"[*] Limiting sync to {args.limit} clips as requested.")
        to_upload = to_upload[: args.limit]

    key_to_cdn: Dict[str, str] = {
        k: f"{args.cdn_base.rstrip('/')}/{urllib.parse.quote(k)}"
        for k in existing_keys
    }

    uploaded_count = 0
    skipped_count = 0
    failed_count = 0

    if to_upload:
        print(f"[*] Starting upload of {len(to_upload)} clips using {args.workers} worker threads...")
        with ThreadPoolExecutor(max_workers=args.workers) as executor:
            future_to_key = {
                executor.submit(
                    upload_single_clip,
                    s3,
                    args.bucket,
                    key,
                    clip,
                    args.cdn_base,
                    release_map,
                    args.dry_run,
                    args.token or None,
                ): key
                for key, clip in to_upload
            }
            for idx, future in enumerate(as_completed(future_to_key), 1):
                key = future_to_key[future]
                try:
                    res = future.result()
                    status = res.get("status")
                    if status in ("uploaded", "dry-run"):
                        uploaded_count += 1
                        key_to_cdn[key] = res["cdn_url"]
                        print(f"  [{idx}/{len(to_upload)}] [✓] {key} -> R2 ({status})")
                    elif status == "skipped":
                        skipped_count += 1
                        print(f"  [{idx}/{len(to_upload)}] [-] {key} skipped ({res.get('reason')})")
                    else:
                        failed_count += 1
                        print(f"  [{idx}/{len(to_upload)}] [!] {key} FAILED: {res.get('reason')}")
                except Exception as exc:
                    failed_count += 1
                    print(f"  [{idx}/{len(to_upload)}] [!] {key} crashed: {exc}")

    if not args.dry_run and not args.skip_catalog_update:
        import time

        updated_catalog_count = promote_verified_r2_urls(catalog, key_to_cdn, release_map=release_map)
        out_text = json.dumps(catalog, indent=2, ensure_ascii=False) + "\n"
        tmp = catalog_path.parent / f".{catalog_path.name}.{os.getpid()}.tmp"
        tmp.write_text(out_text, encoding="utf-8", newline="\n")
        try:
            for attempt in range(5):
                try:
                    os.replace(tmp, catalog_path)
                    break
                except PermissionError:
                    if attempt == 4:
                        catalog_path.write_text(out_text, encoding="utf-8", newline="\n")
                    else:
                        time.sleep(0.1 * (attempt + 1))
        finally:
            try:
                if tmp.exists():
                    tmp.unlink()
            except Exception:
                pass
        print(f"\n[✓] Updated {catalog_path}: {updated_catalog_count} clip URL(s) updated with verified R2/source links.")

    print("\n" + "=" * 70)
    print("🎉 R2 Sync Complete!")
    print(f"   Uploaded: {uploaded_count}")
    print(f"   Skipped:  {skipped_count}")
    print(f"   Failed:   {failed_count}")
    print(f"   Total on R2 CDN: {len(key_to_cdn)}")
    print("=" * 70)


if __name__ == "__main__":
    main()
