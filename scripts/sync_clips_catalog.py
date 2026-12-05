#!/usr/bin/env python3
"""
scripts/sync_clips_catalog.py

Aggregates all highlight clips from all GitHub Releases and local catalog,
and updates public/clips/clips_catalog.json so that the React web app displays
all live clips from the cloud releases with playable audio URLs.
"""

import os
import sys
import re
import json
import argparse
import subprocess
import urllib.request
import urllib.parse
from pathlib import Path
from typing import List, Dict, Any, Optional

PUBLIC_CATALOG = Path("public/clips/clips_catalog.json")

# Always serve audio via Cloudflare R2 CDN — GitHub release download URLs lack
# the CORS headers required by Cross-Origin-Embedder-Policy: require-corp.
_R2_CDN_BASE = "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev"


def _is_placeholder_metadata(clip: Dict[str, Any]) -> bool:
    reason = str(clip.get("reason") or "").strip()
    snippet = str(clip.get("transcript_snippet") or "").strip()
    return (
        reason.lower().startswith("ai selected highlight moment from")
        or snippet.lower().startswith("highlight moment from")
        or bool(re.match(r"^.+ is a \d+-second highlight beginning at \d+:\d+\.$", reason, re.IGNORECASE))
    )


def _title_specific_fallback(clip: Dict[str, Any]) -> None:
    title = str(clip.get("title") or "Untitled moment").strip() or "Untitled moment"
    start = float(clip.get("start_seconds") or 0)
    duration = float(clip.get("duration") or 60)
    total = max(0, round(start))
    end = max(0, round(start + duration))
    clip["reason"] = f"{title} is a {round(duration)}-second highlight beginning at {total // 60}:{total % 60:02d}."
    clip["transcript_snippet"] = f"{title} ({total // 60}:{total % 60:02d}–{end // 60}:{end % 60:02d})"


def _to_r2_url(gh_url: str) -> str:
    """Convert any GitHub release URL (or other URL) to its R2 CDN equivalent.

    Extracts the MP3 filename and rebuilds as:
      https://pub-b492226ab4ed45d692e9f14794366106.r2.dev/<encoded-filename>

    If the URL doesn't end with .mp3 it is returned unchanged so non-audio
    assets (JSON metadata files, etc.) are not accidentally mangled.
    """
    fn = gh_url.split("/")[-1].split("?")[0]
    if fn.lower().endswith(".mp3"):
        return f"{_R2_CDN_BASE}/{urllib.parse.quote(fn)}"
    return gh_url


def parse_clip_info(filename: str, release_title: str, download_url: str) -> Dict[str, Any]:
    stem = Path(filename).stem
    # Match patterns like 07m19s_Title or 01h33m45s_Title
    m = re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s_(.*)$", stem)
    start_sec = 0.0
    if m:
        hours = int(m.group(1)) if m.group(1) else 0
        minutes = int(m.group(2))
        seconds = int(m.group(3))
        start_sec = hours * 3600 + minutes * 60 + seconds
        title_raw = re.sub(r"_[0-9a-f]{6}$", "", m.group(4), flags=re.IGNORECASE)
    else:
        title_raw = re.sub(r"_[0-9a-f]{6}$", "", stem, flags=re.IGNORECASE)

    title = title_raw.replace("_", " ").replace(".", "'").strip()

    return {
        "title": title,
        "category": "Highlights",
        "start_seconds": start_sec,
        "end_seconds": start_sec + 60.0,
        "duration": 60.0,
        "speakers": ["Speaker"],
        "viral_score": 8,
        # This is a metadata fallback for an MP3 with no companion JSON. Keep it
        # specific to the clip asset so the catalog never presents the same
        # release-title placeholder for every clip in an episode.
        "reason": f"{title} is a 60-second highlight beginning at {int(start_sec // 60)}:{int(start_sec % 60):02d}.",
        "transcript_snippet": f"{title} (starting at {int(start_sec // 60)}:{int(start_sec % 60):02d})",
        "episode": release_title,
        "file_path": download_url,
        "download_url": download_url
    }


def fetch_all_releases(repo: str, token: Optional[str] = None) -> List[Dict[str, Any]]:
    """Fetches releases with pagination using HTTP or gh cli fallback."""
    releases = []

    # First attempt: gh cli if available (handles auth automatically)
    try:
        cmd = ["gh", "api", f"repos/{repo}/releases?per_page=100", "--paginate"]
        env = os.environ.copy()
        if token:
            env["GH_TOKEN"] = token
            env["GITHUB_TOKEN"] = token
        res = subprocess.run(cmd, capture_output=True, text=True, check=True, env=env)
        raw = res.stdout
        decoder = json.JSONDecoder()
        pos = 0
        while pos < len(raw.strip()):
            while pos < len(raw) and raw[pos].isspace():
                pos += 1
            if pos >= len(raw):
                break
            obj, idx = decoder.raw_decode(raw[pos:])
            pos += idx
            if isinstance(obj, list):
                releases.extend(obj)
            elif isinstance(obj, dict):
                releases.append(obj)
        if releases:
            return releases
    except Exception:
        pass

    # Fallback: direct HTTP request via urllib
    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-ClipsSync"}
    if token:
        headers["Authorization"] = f"token {token}"

    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        req = urllib.request.Request(url, headers=headers)
        try:
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
                if not batch:
                    break
                releases.extend(batch)
                if len(batch) < 100:
                    break
                page += 1
        except Exception as e:
            print(f"[!] Notice: page {page} fetch stopped: {e}")
            break

    return releases


def main():
    parser = argparse.ArgumentParser(description="Synchronize highlight clips catalog from repository releases")
    parser.add_argument("--repo", default=os.environ.get("REPO", os.environ.get("GITHUB_REPOSITORY", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")))
    parser.add_argument("--token", default=os.environ.get("GH_TOKEN", os.environ.get("GITHUB_TOKEN", "")))
    parser.add_argument("--commit", action="store_true", help="Auto-commit updated catalog if changes occurred")
    args = parser.parse_args()

    print(f"[*] Fetching releases to scan for highlight clips from {args.repo}...")
    releases = fetch_all_releases(args.repo, args.token)
    print(f"[✓] Retrieved {len(releases)} total releases.")

    # Load existing local catalog if present
    existing_clips = []
    if PUBLIC_CATALOG.exists():
        try:
            with open(PUBLIC_CATALOG, "r", encoding="utf-8") as f:
                existing_clips = json.load(f)
        except Exception:
            existing_clips = []

    # Repair old releases/catalogs as they are read so a future sync cannot
    # reintroduce the release-title placeholder.
    for clip in existing_clips:
        if _is_placeholder_metadata(clip):
            _title_specific_fallback(clip)

    initial_count = len(existing_clips)
    print(f"[*] Found {initial_count} existing catalog entries.")

    seen_files = {Path(c.get("file_path", "")).name.lower() for c in existing_clips if c.get("file_path")}

    new_clips_added = 0

    headers = {"User-Agent": "SpacePipe-ClipsSync"}
    if args.token:
        headers["Authorization"] = f"token {args.token}"

    for r in releases:
        rel_name = r.get("name") or r.get("tag_name")
        assets = r.get("assets", [])

        # Check if release has rich clips metadata JSON
        clips_json_asset = next(
            (a for a in assets if a.get("name", "").endswith("_clips.json") or a.get("name") == "clips_catalog.json"),
            None
        )

        if clips_json_asset:
            try:
                dl_url = clips_json_asset.get("browser_download_url")
                req = urllib.request.Request(dl_url, headers=headers)
                with urllib.request.urlopen(req, timeout=15.0) as resp:
                    remote_meta = json.loads(resp.read().decode("utf-8"))

                if isinstance(remote_meta, list):
                    for rc in remote_meta:
                        if _is_placeholder_metadata(rc):
                            _title_specific_fallback(rc)
                        rc_start = round(rc.get("start_seconds", 0))
                        # Prefer the exact file name; only fall back to a start-time match so two
                        # different clips that start within 5s never claim the same MP3.
                        matched_asset = next(
                            (a for a in assets if a.get("name", "").endswith(".mp3") and
                                a.get("name", "").lower() == Path(rc.get("file_path", "")).name.lower()),
                            None
                        ) or next(
                            (a for a in assets if a.get("name", "").endswith(".mp3") and
                                abs(parse_clip_info(a.get("name", ""), rel_name, "")["start_seconds"] - rc_start) <= 5),
                            None
                        )
                        if matched_asset:
                            rc["file_path"] = _to_r2_url(matched_asset.get("browser_download_url", ""))
                            rc["download_url"] = _to_r2_url(matched_asset.get("browser_download_url", ""))
                            seen_files.add(matched_asset.get("name", "").lower())
                        rc["episode"] = rc.get("episode") or rel_name

                        ex_idx = next(
                            (idx for idx, c in enumerate(existing_clips) if (
                                c.get("episode") == rc["episode"] and (
                                    c.get("title", "").lower() == rc.get("title", "").lower() or
                                    abs(c.get("start_seconds", 0) - rc["start_seconds"]) <= 5
                                )
                            )),
                            None
                        )
                        if ex_idx is None and matched_asset:
                            # Two metadata rows can point at the same MP3. Match on the file so the
                            # catalog reaches a fixed point instead of adding/dropping a row each run.
                            matched_name = matched_asset.get("name", "").lower()
                            ex_idx = next(
                                (idx for idx, c in enumerate(existing_clips)
                                 if Path(c.get("file_path") or "").name.lower() == matched_name),
                                None,
                            )
                        if ex_idx is not None:
                            if _is_placeholder_metadata(rc) and not _is_placeholder_metadata(existing_clips[ex_idx]):
                                rc["reason"] = existing_clips[ex_idx].get("reason", rc.get("reason"))
                                rc["transcript_snippet"] = existing_clips[ex_idx].get("transcript_snippet", rc.get("transcript_snippet"))
                            existing_clips[ex_idx] = rc
                        else:
                            existing_clips.append(rc)
                            new_clips_added += 1
            except Exception as e:
                pass

        for a in assets:
            fname = a.get("name", "")
            dl_url = _to_r2_url(a.get("browser_download_url", ""))

            # Check if this asset is a clip (e.g. starts with timestamp like 07m19s or 03h05m20s)
            if fname.endswith(".mp3") and not re.match(r"^20\d{6}_", fname) and re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s", fname):
                if fname.lower() not in seen_files:
                    clip_data = parse_clip_info(fname, rel_name, dl_url)
                    existing_clips.append(clip_data)
                    seen_files.add(fname.lower())
                    new_clips_added += 1

    # Deduplicate and prioritize rich metadata over generic fallback entries
    entries_by_file = {}
    other_entries = []
    for c in existing_clips:
        fp = c.get("file_path") or ""
        if fp and "\\" in fp:
            c["file_path"] = fp.replace("\\", "/")
            fp = c["file_path"]
        dl = c.get("download_url") or ""
        if dl and "\\" in dl:
            c["download_url"] = dl.replace("\\", "/")
        fname = Path(fp).name.lower()
        is_placeholder = _is_placeholder_metadata(c)
        if fname and fname.endswith(".mp3"):
            if fname not in entries_by_file:
                entries_by_file[fname] = c
            else:
                curr = entries_by_file[fname]
                curr_is_placeholder = _is_placeholder_metadata(curr)
                if curr_is_placeholder and not is_placeholder:
                    entries_by_file[fname] = c
                elif not curr_is_placeholder and not is_placeholder:
                    if len(c.get("reason", "")) > len(curr.get("reason", "")):
                        entries_by_file[fname] = c
        else:
            other_entries.append(c)

    final_clips = list(entries_by_file.values()) + other_entries

    # Save merged catalog (only when the content really changed, so identical runs make no commit)
    PUBLIC_CATALOG.parent.mkdir(parents=True, exist_ok=True)
    new_text = json.dumps(final_clips, indent=2, ensure_ascii=False)
    try:
        old_text = PUBLIC_CATALOG.read_text(encoding="utf-8")
    except Exception:
        old_text = None
    catalog_changed = old_text is None or old_text.strip() != new_text.strip()
    if catalog_changed:
        with open(PUBLIC_CATALOG, "w", encoding="utf-8") as f:
            f.write(new_text)

    print(f"\n[✓] Successfully updated {PUBLIC_CATALOG}: {len(final_clips)} total clips ({new_clips_added} new cloud clips added).")

    # If --commit requested and changes occurred
    if args.commit and catalog_changed:
        try:
            subprocess.run(["git", "config", "user.name", "github-actions[bot]"], check=True)
            subprocess.run(["git", "config", "user.email", "github-actions[bot]@users.noreply.github.com"], check=True)
            subprocess.run(["git", "add", str(PUBLIC_CATALOG)], check=True)
            subprocess.run(["git", "commit", "-m", f"chore(clips): sync highlight clips catalog ({len(final_clips)} clips) [skip ci]"], check=True)
            subprocess.run(["bash", "scripts/git_push_retry.sh"], check=True)
            print("[✓] Committed and pushed updated clips catalog to git repository.")
        except Exception as git_err:
            print(f"[!] Notice: Git commit/push skipped: {git_err}")


if __name__ == "__main__":
    main()

