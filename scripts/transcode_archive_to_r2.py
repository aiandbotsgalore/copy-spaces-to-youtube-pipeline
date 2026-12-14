#!/usr/bin/env python3
"""
scripts/transcode_archive_to_r2.py

Converts SpacePipe archive MP3s into 48 kbps mono fast-start AAC (.m4a) streaming
files hosted on Cloudflare R2 (`streams/<tag>/<stem>.m4a`), enabling instant
(<0.3s) exact-timestamp seeking natively in every browser (desktop, mobile, web).

Features:
- 100% resumable / idempotent: skips any `.m4a` already present in R2.
- Priority ordering: Consciousness + Logan Timeline "Not in Room" episodes first,
  then newest 2026 episodes, then the rest of the archive.
- Sharded parallel execution (`--shard-index` / `--shard-total`) for 16-way GitHub Actions.
- `--build-manifest`: scans R2 `streams/` prefix, writes `public/r2_audio_streams.json`,
  uploads `streams/manifest.json` to R2, and prints remaining episode count.
- `--single-file`: encodes and uploads a newly ingested local MP3 during `ingest.yml`.
"""

import os
import re
import sys
import json
import time
import shutil
import tempfile
import argparse
import subprocess
import urllib.parse
import urllib.request
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

try:
    import boto3
    from botocore.config import Config
except ImportError:
    print("[!] boto3 is required: pip install boto3", file=sys.stderr)
    sys.exit(1)

SUMMARY_PATH = Path("public/transcripts/transcripts_summary_index.json")
LOGAN_MANIFEST_PATH = Path("public/logan_mentions/manifest.json")
LOCAL_STREAMS_MANIFEST = Path("public/r2_audio_streams.json")
R2_DEFAULT_CDN = "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev"
UA = {"User-Agent": "SpacePipe-R2-Transcoder/1.0"}


def load_env() -> None:
    for fn in [".env.local", ".env"]:
        p = Path(fn)
        if p.exists():
            for line in p.read_text(encoding="utf-8", errors="ignore").splitlines():
                line = line.strip()
                if line and not line.startswith("#") and "=" in line:
                    k, v = line.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip("'").strip('"')
                    if k and k not in os.environ:
                        os.environ[k] = v


def get_r2_client():
    load_env()
    acct = os.environ.get("R2_ACCOUNT_ID", "").strip()
    endpoint = (
        os.environ.get("R2_ENDPOINT_URL")
        or os.environ.get("R2_ENDPOINT")
        or (f"https://{acct}.r2.cloudflarestorage.com" if acct else "")
    ).strip()
    ak = os.environ.get("R2_ACCESS_KEY_ID", "").strip()
    sk = os.environ.get("R2_SECRET_ACCESS_KEY", "").strip()
    bucket = (os.environ.get("R2_BUCKET_NAME") or "documentary-audio-clips").strip()
    cdn = (os.environ.get("R2_PUBLIC_BASE_URL") or R2_DEFAULT_CDN).strip().rstrip("/")
    if not endpoint or not ak or not sk:
        raise RuntimeError("Missing R2 credentials (R2_ACCOUNT_ID/R2_ENDPOINT, R2_ACCESS_KEY_ID, R2_SECRET_ACCESS_KEY)")
    s3 = boto3.client(
        "s3",
        endpoint_url=endpoint,
        aws_access_key_id=ak,
        aws_secret_access_key=sk,
        config=Config(signature_version="s3v4", retries={"max_attempts": 4, "mode": "standard"}),
    )
    return s3, bucket, cdn


def find_ffmpeg() -> str:
    return shutil.which("ffmpeg") or r"C:\Program Files\ShareX\ffmpeg.exe"


def find_ffprobe() -> str:
    return shutil.which("ffprobe") or "ffprobe"


def normalize_asset_key_from_url(audio_url: str) -> Optional[Tuple[str, str]]:
    """Returns (tag_lower, clean_stem_lower) matching utils/r2AudioStreams.ts normalizeAudioAssetKey."""
    try:
        parsed = urllib.parse.urlparse(audio_url)
        decoded = urllib.parse.unquote(parsed.path)
        m = re.search(r"/releases/download/([^/]+)/([^/]+)$", decoded, re.I)
        if not m:
            return None
        tag = m.group(1).strip().lower()
        stem = re.sub(r"\.(?:mp3|m4a|wav|ogg|opus)$", "", m.group(2), flags=re.I)
        stem = re.sub(r"[^a-z0-9._-]+", "_", stem, flags=re.I)
        stem = re.sub(r"_+", "_", stem).strip("_").lower()
        if not tag or not stem:
            return None
        return tag, stem
    except Exception:
        return None


def r2_key_for_url(audio_url: str) -> Optional[str]:
    norm = normalize_asset_key_from_url(audio_url)
    if not norm:
        return None
    tag, stem = norm
    return f"streams/{tag}/{stem}.m4a"


def collect_archive_targets() -> List[Dict[str, Any]]:
    """
    Collects all unique GitHub Release audio URLs in priority order:
    0: Consciousness (20260211_1MnGnPlMgBMxO)
    1: Logan Timeline 'Not in Room / Unidentified' episodes
    2: Recent 2026 episodes (newest first)
    3: Rest of archive
    """
    logan_priority_tags: Set[str] = set()
    if LOGAN_MANIFEST_PATH.exists():
        try:
            lm = json.loads(LOGAN_MANIFEST_PATH.read_text(encoding="utf-8"))
            for tag, meta in (lm.get("episodes") or {}).items():
                if meta.get("r") in ("absent_named_roster", "unidentified_roster"):
                    logan_priority_tags.add(tag)
        except Exception:
            pass

    items_by_r2_key: Dict[str, Dict[str, Any]] = {}

    def register(tag: str, url: str, dur_sec: float, title: str):
        if not url or not url.startswith("http"):
            return
        if ".r2.dev/" in url:
            return
        key = r2_key_for_url(url)
        if not key or key in items_by_r2_key:
            return
        if tag == "20260211_1MnGnPlMgBMxO":
            prio = 0
        elif tag in logan_priority_tags:
            prio = 1
        elif tag >= "20260901_":
            prio = 2
        else:
            prio = 3
        items_by_r2_key[key] = {
            "tag": tag,
            "url": url,
            "r2_key": key,
            "duration_sec": float(dur_sec or 0),
            "title": title or tag,
            "priority": prio,
        }

    if SUMMARY_PATH.exists():
        summary = json.loads(SUMMARY_PATH.read_text(encoding="utf-8"))
        for ep in summary:
            tag = ep.get("release_tag") or ""
            url = ep.get("audio_url") or ""
            dur = float(ep.get("duration_sec") or 0)
            title = ep.get("title") or tag
            register(tag, url, dur, title)
            # Marathon multi-part chunks (_Part1.m4a/_Part1.mp3 -> _Part2, _Part3, ...)
            if dur > 36000 and re.search(r"_Part1\.(?:m4a|mp3)$", url, re.I):
                num_parts = int(dur // 36000) + 1
                for part_n in range(2, min(num_parts + 1, 8)):
                    part_url = re.sub(r"_Part1(\.(?:m4a|mp3))$", f"_Part{part_n}\\1", url, flags=re.I)
                    register(tag, part_url, 36000.0, f"{title} (Part {part_n})")

    # Also include any URLs referenced in Logan Mentions manifest
    if LOGAN_MANIFEST_PATH.exists():
        try:
            lm = json.loads(LOGAN_MANIFEST_PATH.read_text(encoding="utf-8"))
            for tag, meta in (lm.get("episodes") or {}).items():
                register(tag, meta.get("a") or "", 0.0, meta.get("t") or tag)
        except Exception:
            pass

    ordered = list(items_by_r2_key.values())
    ordered.sort(key=lambda x: (x["priority"], x["tag"] != "20260211_1MnGnPlMgBMxO", x["tag"]), reverse=False)
    # Within each priority bucket, sort newest tag first
    ordered.sort(key=lambda x: (x["priority"], "".join(chr(255 - ord(c)) if ord(c) < 255 else c for c in x["tag"][:16])))
    return ordered


def list_existing_r2_streams(s3, bucket: str) -> Set[str]:
    existing: Set[str] = set()
    for page in s3.get_paginator("list_objects_v2").paginate(Bucket=bucket, Prefix="streams/"):
        for obj in page.get("Contents", []):
            k = obj["Key"]
            if k.endswith(".m4a") and obj.get("Size", 0) > 4096:
                existing.add(k)
    return existing


def download_file(url: str, dst: Path) -> bool:
    candidates = [url]
    # GitHub rewrites apostrophes in asset names to dots
    alt = re.sub(r"%27|'", ".", url, flags=re.I)
    if alt != url:
        candidates.append(alt)
    for cand in candidates:
        try:
            req = urllib.request.Request(cand, headers=UA)
            with urllib.request.urlopen(req, timeout=180) as r, open(dst, "wb") as out_f:
                shutil.copyfileobj(r, out_f, length=1024 * 1024)
            if dst.exists() and dst.stat().st_size > 4096:
                return True
        except Exception:
            continue
    return False


def transcode_to_faststart_m4a(src_path: Path, out_path: Path, bitrate: str = "48k") -> Tuple[bool, float]:
    ffmpeg = find_ffmpeg()
    ffprobe = find_ffprobe()
    cmd = [
        ffmpeg, "-nostdin", "-hide_banner", "-loglevel", "error",
        "-i", str(src_path),
        "-vn", "-sn", "-dn",
        "-ac", "1",
        "-ar", "24000",
        "-c:a", "aac",
        "-b:a", bitrate,
        "-movflags", "+faststart",
        "-y", str(out_path),
    ]
    r = subprocess.run(cmd, capture_output=True, timeout=1800)
    if r.returncode != 0 or not out_path.exists() or out_path.stat().st_size < 4096:
        return False, 0.0
    # Sanity probe output duration
    dur = 0.0
    try:
        out = subprocess.check_output(
            [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=noprint_wrappers=1:nokey=1", str(out_path)],
            text=True, timeout=30
        ).strip()
        dur = float(out)
    except Exception:
        pass
    return True, dur


def upload_m4a(s3, bucket: str, local_path: Path, r2_key: str) -> None:
    s3.upload_file(
        str(local_path),
        bucket,
        r2_key,
        ExtraArgs={
            "ContentType": "audio/mp4",
            "CacheControl": "public, max-age=31536000, immutable",
        },
    )


def build_and_publish_manifest(s3, bucket: str, cdn: str, write_local: bool = True) -> Dict[str, Any]:
    targets = collect_archive_targets()
    existing = list_existing_r2_streams(s3, bucket)

    by_url: Dict[str, str] = {}
    by_key: Dict[str, str] = {}
    for t in targets:
        if t["r2_key"] in existing:
            by_url[t["url"]] = t["r2_key"]
            norm = normalize_asset_key_from_url(t["url"])
            if norm:
                by_key[f"{norm[0]}/{norm[1]}"] = t["r2_key"]

    # Also index any extra streams/*/*.m4a already in R2 (e.g. brand-new ingested Spaces not yet in summary index)
    for k in sorted(existing):
        m = re.match(r"^streams/([^/]+)/([^/]+)\.m4a$", k, re.I)
        if m:
            norm_k = f"{m.group(1).lower()}/{m.group(2).lower()}"
            by_key.setdefault(norm_k, k)

    manifest = {
        "version": 1,
        "updated_at": time.strftime("%Y-%m-%dT%H:%M:%SZ", time.gmtime()),
        "cdn_base": cdn,
        "total_streams": len(existing),
        "by_url": dict(sorted(by_url.items())),
        "by_key": dict(sorted(by_key.items())),
    }

    payload = json.dumps(manifest, indent=2, ensure_ascii=False).encode("utf-8")
    if write_local:
        LOCAL_STREAMS_MANIFEST.parent.mkdir(parents=True, exist_ok=True)
        LOCAL_STREAMS_MANIFEST.write_bytes(payload)
        print(f"[✓] Wrote {LOCAL_STREAMS_MANIFEST} ({len(by_url)} URL mappings, {len(by_key)} key mappings)", flush=True)

    s3.put_object(
        Bucket=bucket,
        Key="streams/manifest.json",
        Body=payload,
        ContentType="application/json",
        CacheControl="public, max-age=60",
    )
    remaining = sum(1 for t in targets if t["r2_key"] not in existing)
    print(f"[✓] Uploaded streams/manifest.json to R2 ({len(existing)} ready, {remaining} remaining of {len(targets)} archive targets).", flush=True)
    return {"ready": len(existing), "remaining": remaining, "total_targets": len(targets)}


def run_batch(args) -> None:
    s3, bucket, cdn = get_r2_client()
    t0 = time.time()

    targets = collect_archive_targets()
    if args.only_tag:
        want = {x.strip() for x in args.only_tag.split(",") if x.strip()}
        targets = [t for t in targets if t["tag"] in want]

    existing = list_existing_r2_streams(s3, bucket)
    missing = [t for t in targets if t["r2_key"] not in existing]
    print(f"[*] Total archive audio targets: {len(targets)} | Already in R2: {len(existing)} | Missing: {len(missing)}", flush=True)

    if args.shard_total > 1:
        missing = [t for idx, t in enumerate(missing) if idx % args.shard_total == args.shard_index]

    if args.limit > 0:
        missing = missing[:args.limit]

    print(f"[*] Shard {args.shard_index}/{args.shard_total} assigned {len(missing)} file(s) (bitrate={args.bitrate}, max_minutes={args.max_minutes}).", flush=True)

    tmp_dir = Path(tempfile.mkdtemp(prefix=f"r2_m4a_s{args.shard_index}_"))
    ok_count = 0
    fail_count = 0
    try:
        for idx, item in enumerate(missing, 1):
            elapsed_min = (time.time() - t0) / 60.0
            if args.max_minutes > 0 and elapsed_min >= args.max_minutes:
                print(f"[*] Reached soft time limit ({elapsed_min:.1f}m >= {args.max_minutes}m). Exiting cleanly so manifest job can publish progress.", flush=True)
                break

            tag = item["tag"]
            r2_key = item["r2_key"]
            src_ext = ".m4a" if str(item.get("url", "")).lower().endswith(".m4a") else ".mp3"
            in_file = tmp_dir / f"src{src_ext}"
            out_file = tmp_dir / "out.m4a"
            try:
                t_ep = time.time()
                if not download_file(item["url"], in_file):
                    print(f"[!] ({idx}/{len(missing)}) Download failed: {tag} ({item['url']})", flush=True)
                    fail_count += 1
                    continue
                in_mb = in_file.stat().st_size / 1e6
                dl_dt = time.time() - t_ep

                t_enc = time.time()
                ok, out_dur = transcode_to_faststart_m4a(in_file, out_file, bitrate=args.bitrate)
                enc_dt = time.time() - t_enc
                if not ok:
                    print(f"[!] ({idx}/{len(missing)}) FFmpeg transcode failed: {tag}", flush=True)
                    fail_count += 1
                    continue
                out_mb = out_file.stat().st_size / 1e6

                t_up = time.time()
                upload_m4a(s3, bucket, out_file, r2_key)
                up_dt = time.time() - t_up

                ok_count += 1
                print(
                    f"[✓] ({idx}/{len(missing)}) {tag} | {in_mb:.1f}MB -> {out_mb:.1f}MB ({out_dur/60:.1f}m) | "
                    f"dl={dl_dt:.1f}s enc={enc_dt:.1f}s up={up_dt:.1f}s -> {r2_key}",
                    flush=True,
                )
            except Exception as e:
                print(f"[!] ({idx}/{len(missing)}) Error on {tag}: {e}", flush=True)
                fail_count += 1
            finally:
                in_file.unlink(missing_ok=True)
                out_file.unlink(missing_ok=True)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    print(f"\n=== Shard {args.shard_index} finished: {ok_count} uploaded, {fail_count} failed in {(time.time()-t0)/60:.1f}m ===", flush=True)
    if args.update_manifest:
        build_and_publish_manifest(s3, bucket, cdn, write_local=True)


def run_single_file(args) -> None:
    s3, bucket, cdn = get_r2_client()
    src = Path(args.single_file)
    if not src.is_file():
        raise FileNotFoundError(f"Input audio not found: {src}")
    tag = args.release_tag.strip().lower()
    stem = re.sub(r"\.(?:mp3|m4a|wav|ogg|opus)$", "", src.name, flags=re.I)
    stem = re.sub(r"[^a-z0-9._-]+", "_", stem, flags=re.I)
    stem = re.sub(r"_+", "_", stem).strip("_").lower()
    r2_key = f"streams/{tag}/{stem}.m4a"

    tmp_dir = Path(tempfile.mkdtemp(prefix="r2_single_"))
    try:
        out_file = tmp_dir / "out.m4a"
        ok, dur = transcode_to_faststart_m4a(src, out_file, bitrate=args.bitrate)
        if not ok:
            raise RuntimeError(f"FFmpeg transcode failed for {src}")
        upload_m4a(s3, bucket, out_file, r2_key)
        print(f"[✓] Uploaded {r2_key} ({out_file.stat().st_size/1e6:.2f} MB, {dur/60:.1f}m)", flush=True)
    finally:
        shutil.rmtree(tmp_dir, ignore_errors=True)

    if args.update_manifest:
        build_and_publish_manifest(s3, bucket, cdn, write_local=True)


def main():
    parser = argparse.ArgumentParser(description="Transcode SpacePipe MP3 archive to 48 kbps fast-start .m4a on Cloudflare R2")
    parser.add_argument("--bitrate", default="48k", help="AAC bitrate (default: 48k)")
    parser.add_argument("--shard-index", type=int, default=0)
    parser.add_argument("--shard-total", type=int, default=1)
    parser.add_argument("--limit", type=int, default=0)
    parser.add_argument("--max-minutes", type=float, default=0, help="Soft time limit in minutes (0 = unlimited)")
    parser.add_argument("--only-tag", type=str, default="", help="Comma-separated release_tag(s) to transcode immediately")
    parser.add_argument("--build-manifest", action="store_true", help="Rebuild public/r2_audio_streams.json and upload streams/manifest.json")
    parser.add_argument("--update-manifest", action="store_true", help="Also rebuild & upload manifest after transcoding")
    parser.add_argument("--write-remaining-file", type=str, default="", help="Optional path to write remaining count integer")
    parser.add_argument("--single-file", type=str, default="", help="Transcode and upload a single local MP3/M4A file")
    parser.add_argument("--release-tag", type=str, default="", help="Release tag for --single-file mode")
    args = parser.parse_args()

    if args.build_manifest:
        s3, bucket, cdn = get_r2_client()
        stats = build_and_publish_manifest(s3, bucket, cdn, write_local=True)
        if args.write_remaining_file:
            Path(args.write_remaining_file).write_text(str(stats["remaining"]), encoding="utf-8")
    elif args.single_file:
        if not args.release_tag:
            parser.error("--release-tag is required with --single-file")
        run_single_file(args)
    else:
        run_batch(args)


if __name__ == "__main__":
    main()
