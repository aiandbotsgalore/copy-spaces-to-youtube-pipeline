#!/usr/bin/env python3
"""
scripts/generate_rss.py
Unified RSS 2.0 Feed Generator for SpacePipe

Generates:
1. podcast.xml: YouTube Podcasts compatible feed (strictly <= 11h 58m and approved).
2. podcast_archive.xml: Full unconstrained podcast archive (including marathon spaces).
3. clips.xml: Dedicated feed for viral highlight clips and editorial moments.

Usage:
  python scripts/generate_rss.py --all       # Generates podcast.xml, podcast_archive.xml, and clips.xml
  python scripts/generate_rss.py --podcast   # Generates only podcast.xml and podcast_archive.xml
  python scripts/generate_rss.py --clips     # Generates only clips.xml
"""

import os
import sys
import json
import re
import hashlib
import argparse
import urllib.request
import urllib.parse
import subprocess
from pathlib import Path
from datetime import datetime, timezone
import xml.etree.ElementTree as ET
from xml.sax.saxutils import escape

# XML 1.0 disallowed control characters
XML_INVALID_CTRL_RE = re.compile(r'[\x00-\x08\x0b\x0c\x0e-\x1f\ufffe\uffff]')

def xml_text(v) -> str:
    cleaned = XML_INVALID_CTRL_RE.sub('', str(v or ''))
    return escape(cleaned)

def xml_attr(v) -> str:
    cleaned = XML_INVALID_CTRL_RE.sub('', str(v or ''))
    return escape(cleaned, {'"': '&quot;', "'": '&apos;'})

# Maximum YouTube length buffer (11h 58m)
MAX_YOUTUBE_DURATION_SECONDS = 11 * 3600 + 58 * 60


def parse_duration_seconds(dur_str: str) -> int:
    """Parse 'HH:MM:SS' or 'MM:SS' into total seconds."""
    if not dur_str:
        return 0
    parts = dur_str.strip().split(":")
    try:
        if len(parts) == 3:
            return int(parts[0]) * 3600 + int(parts[1]) * 60 + int(parts[2])
        elif len(parts) == 2:
            return int(parts[0]) * 60 + int(parts[1])
    except Exception:
        pass
    return 0


def norm_name(s: str) -> str:
    if not s:
        return ""
    return re.sub(r'[^a-z0-9]', '', s.lower())


def extract_recorded_datetime(rel: dict) -> datetime:
    body = rel.get("body", "") or ""
    tag = rel.get("tag_name", "") or ""
    name = rel.get("name", "") or ""
    pub = rel.get("published_at", "") or ""

    m = re.search(r"METADATA::EPISODE_DATE::(\d{4})[-/]?(\d{2})[-/]?(\d{2})", body)
    if m:
        try:
            return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), 12, 0, 0, tzinfo=timezone.utc)
        except Exception:
            pass

    rec = re.search(r"\*\*Recorded:\*\*\s*(\d{4})[-/]?(\d{2})[-/]?(\d{2})", body)
    if rec:
        try:
            return datetime(int(rec.group(1)), int(rec.group(2)), int(rec.group(3)), 12, 0, 0, tzinfo=timezone.utc)
        except Exception:
            pass

    for source in [tag, name]:
        m = re.match(r"^(\d{4})(\d{2})(\d{2})", source)
        if m:
            try:
                return datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), 12, 0, 0, tzinfo=timezone.utc)
            except Exception:
                pass

    if pub:
        try:
            return datetime.strptime(pub, "%Y-%m-%dT%H:%M:%SZ").replace(tzinfo=timezone.utc)
        except Exception:
            pass

    return datetime.now(timezone.utc)


def build_channel_xml(
    title: str,
    link: str,
    feed_url: str,
    description: str,
    author: str,
    email: str,
    image_url: str,
    items: list,
) -> str:
    items_xml = "\n".join(items)
    return f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0"
  xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd"
  xmlns:atom="http://www.w3.org/2005/Atom"
  xmlns:content="http://purl.org/rss/1.0/modules/content/">
  <channel>
    <title>{xml_text(title)}</title>
    <link>{xml_attr(link)}</link>
    <atom:link href="{xml_attr(feed_url)}" rel="self" type="application/rss+xml"/>
    <description>{xml_text(description)}</description>
    <language>en-us</language>
    <itunes:author>{xml_text(author)}</itunes:author>
    <itunes:owner>
      <itunes:name>{xml_text(author)}</itunes:name>
      <itunes:email>{xml_text(email)}</itunes:email>
    </itunes:owner>
    <itunes:image href="{xml_attr(image_url)}"/>
    <image>
      <url>{xml_attr(image_url)}</url>
      <title>{xml_text(title)}</title>
      <link>{xml_attr(link)}</link>
    </image>
    <itunes:category text="Technology"/>
    <itunes:explicit>no</itunes:explicit>
{items_xml}
  </channel>
</rss>"""


def get_repo_details():
    repo = os.environ.get("REPO", "aiandbotsgalore/copy-spaces-to-youtube-pipeline")
    parts = repo.split("/")
    owner = parts[0]
    reponame = parts[1] if len(parts) > 1 else ""
    pages_url = f"https://{owner}.github.io/{reponame}/"

    token = os.environ.get("GH_TOKEN")
    if not token:
        try:
            token = subprocess.run(["gh", "auth", "token"], capture_output=True, text=True).stdout.strip()
        except Exception:
            token = None

    meta = {}
    if os.path.exists("metadata.json"):
        try:
            with open("metadata.json", "r", encoding="utf-8") as mf:
                meta = json.load(mf)
        except Exception:
            pass

    author = os.environ.get("PODCAST_AUTHOR") or meta.get("authorName") or "Logan Black"
    email = os.environ.get("PODCAST_EMAIL") or meta.get("email") or "loganblack0@gmail.com"
    podcast_title = os.environ.get("PODCAST_TITLE") or meta.get("podcastTitle") or "Logan Black's X-Space"
    podcast_desc = os.environ.get("PODCAST_DESC") or meta.get("podcastDescription") or "Archive of X-Spaces hosted by Logan Black."

    if os.path.exists("artwork.png"):
        image_url = f"{pages_url}artwork.png"
    elif os.path.exists("artwork.jpg"):
        image_url = f"{pages_url}artwork.jpg"
    else:
        image_url = os.environ.get("PODCAST_IMAGE") or meta.get("imageUrl") or f"{pages_url}artwork.png"

    return {
        "repo": repo,
        "token": token,
        "owner": owner,
        "reponame": reponame,
        "pages_url": pages_url,
        "meta": meta,
        "author": author,
        "email": email,
        "podcast_title": podcast_title,
        "podcast_desc": podcast_desc,
        "image_url": image_url,
    }


def fetch_all_releases(repo: str, token: str) -> list:
    if os.path.exists("releases.json"):
        try:
            with open("releases.json", "r", encoding="utf-8") as f:
                rel = json.load(f)
            if rel:
                print(f"[*] Loaded {len(rel)} releases from releases.json cache.")
                return rel
        except Exception:
            pass

    releases = []
    page = 1
    while True:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        req = urllib.request.Request(url)
        req.add_header("User-Agent", "SpacePipe-RSS")
        if token:
            req.add_header("Authorization", f"token {token}")
        try:
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                data = json.loads(resp.read().decode())
                if not data:
                    break
                releases.extend(data)
                page += 1
                if len(data) < 100:
                    break
        except Exception as e:
            print(f"Warning: Failed fetching releases page {page}: {e}")
            break

    if releases:
        with open("releases.json", "w", encoding="utf-8") as f:
            json.dump(releases, f, ensure_ascii=False)
    return releases


def generate_podcast_rss():
    print("\n[🎙️] GENERATING PODCAST EPISODE RSS FEEDS...")
    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    from youtube_content_filter import match_explicit_youtube_text

    d = get_repo_details()
    releases = fetch_all_releases(d["repo"], d["token"])

    sorted_releases = sorted(releases, key=extract_recorded_datetime, reverse=True)

    yt_items = []
    archive_items = []
    unlisted_episodes = []
    over_limit_episodes = []
    explicit_filtered_episodes = []

    for rel in sorted_releases:
        recorded_dt = extract_recorded_datetime(rel)
        rfc822 = recorded_dt.strftime("%a, %d %b %Y %H:%M:%S +0000")

        body = rel.get("body", "") or ""
        dur_match = re.search(r"METADATA::DURATION::(\S+)", body)
        duration = dur_match.group(1) if dur_match else "00:00:00"
        dur_seconds = parse_duration_seconds(duration)

        yt_match = re.search(r"METADATA::YOUTUBE_STATUS::(\S+)", body)
        yt_status = yt_match.group(1).upper() if yt_match else "APPROVED"
        is_yt_approved = yt_status not in ["UNLISTED", "REJECTED", "EXCLUDED"]

        # Genuine episode audio assets (exclude highlight clips and short preview reels)
        mp3_assets = [
            a for a in rel.get("assets", [])
            if a["name"].lower().endswith((".mp3", ".m4a"))
            and not a["name"].endswith("_clips.json")
            and not a["name"].endswith("_short.mp4")
            and not a["name"].startswith("clip_")
            and not re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s_", a["name"])
        ]

        if not mp3_assets:
            continue

        part_re = re.compile(r"[-_]Part(\d+)\.(?:mp3|m4a)$", re.IGNORECASE)
        part_assets = [a for a in mp3_assets if part_re.search(a["name"])]
        monolith_assets = [a for a in mp3_assets if not part_re.search(a["name"])]

        part_assets.sort(key=lambda a: (int(part_re.search(a["name"]).group(1)), a["name"]))
        monolith_assets.sort(key=lambda a: a["name"])

        has_split_parts = len(part_assets) > 0
        # When split _PartN assets exist, never emit a coexisting uncut monolith into podcast.xml
        # (only emit split parts for YouTube; keep any coexisting monolith strictly archive-only).
        CHUNK_SECS = 36000
        part1_bytes_per_sec = None
        if has_split_parts and dur_seconds > 0 and part_assets[0].get("size", 0) > 0:
            part1_dur = min(CHUNK_SECS, dur_seconds)
            if part1_dur > 0:
                part1_bytes_per_sec = part_assets[0]["size"] / part1_dur

        ordered_entries = (
            [(a, True, False) for a in part_assets] + [(a, False, True) for a in monolith_assets]
            if has_split_parts
            else [(a, len(monolith_assets) > 1, False) for a in monolith_assets]
        )

        for part_idx, (asset, is_part_entry, archive_only_monolith) in enumerate(ordered_entries, start=1):
            m_part = part_re.search(asset["name"])
            if archive_only_monolith:
                item_title = rel["name"]
                item_guid = f"{rel['id']}_full"
                part_dur_str = duration
                part_dur_sec = dur_seconds
                is_multi = False
            else:
                is_multi = is_part_entry or len(ordered_entries) > 1
                part_num = int(m_part.group(1)) if m_part else part_idx
                item_title = f"{rel['name']} (Part {part_num})" if is_multi else rel["name"]
                item_guid = f"{rel['id']}_part{part_num}" if is_multi else str(rel["id"])

                if is_multi and dur_seconds > 0:
                    part_start = (part_num - 1) * CHUNK_SECS
                    remaining = dur_seconds - part_start
                    if remaining > 0:
                        part_dur_sec = min(CHUNK_SECS, remaining)
                    elif asset.get("size", 0) > 0:
                        # Defensive fallback for legacy releases whose METADATA::DURATION only probed Part 1
                        bps = part1_bytes_per_sec or (160_000 / 8)
                        part_dur_sec = min(CHUNK_SECS, max(1, int(round(asset["size"] / bps))))
                    else:
                        part_dur_sec = 0
                    part_dur_str = f"{part_dur_sec // 3600:02d}:{(part_dur_sec % 3600) // 60:02d}:{part_dur_sec % 60:02d}"
                else:
                    part_dur_str = duration
                    part_dur_sec = dur_seconds

            full_desc = xml_text(body[:800])
            item_desc = full_desc.replace(f"Duration: {duration}", f"Duration: {part_dur_str} (Total: {duration})") if is_multi else full_desc

            enclosure_mime = "audio/mp4" if asset["name"].lower().endswith(".m4a") else "audio/mpeg"
            item_xml = f"""    <item>
      <title>{xml_text(item_title)}</title>
      <description>{item_desc}</description>
      <pubDate>{rfc822}</pubDate>
      <enclosure url="{xml_attr(asset['browser_download_url'])}" length="{asset['size']}" type="{enclosure_mime}"/>
      <guid isPermaLink="false">{xml_text(item_guid)}</guid>
      <itunes:author>{xml_text(d['author'])}</itunes:author>
      <itunes:summary>{item_desc}</itunes:summary>
      <itunes:duration>{xml_text(part_dur_str)}</itunes:duration>
      <itunes:explicit>no</itunes:explicit>
      <itunes:episodeType>full</itunes:episodeType>
    </item>"""

            archive_items.append(item_xml)

            # Check if this item qualifies for YouTube Podcasts:
            # Must be approved, must NOT contain sexually explicit / adult content
            # in any text sent to YouTube (title or description/summary),
            # must NOT be an uncut monolith alongside split parts,
            # and must NOT exceed YouTube's maximum duration (11h 58m buffer).
            explicit_hits = match_explicit_youtube_text(
                rel.get("name") or "",
                item_title,
                body[:800],
            )
            if archive_only_monolith:
                over_limit_episodes.append((f"{rel['name']} (uncut monolith excluded — split parts present)", duration))
            elif explicit_hits:
                explicit_filtered_episodes.append((item_title, ", ".join(explicit_hits)))
            elif not is_yt_approved:
                unlisted_episodes.append((rel["name"], yt_status))
            elif not is_multi and dur_seconds > MAX_YOUTUBE_DURATION_SECONDS:
                over_limit_episodes.append((rel["name"], duration))
            elif is_multi and part_dur_sec > MAX_YOUTUBE_DURATION_SECONDS:
                over_limit_episodes.append((item_title, part_dur_str))
            else:
                yt_items.append(item_xml)

    yt_rss = build_channel_xml(
        title=d["podcast_title"],
        link=d["pages_url"],
        feed_url=f"{d['pages_url']}podcast.xml",
        description=d["podcast_desc"],
        author=d["author"],
        email=d["email"],
        image_url=d["image_url"],
        items=yt_items,
    )
    with open("podcast.xml", "w", encoding="utf-8") as f:
        f.write(yt_rss)

    archive_rss = build_channel_xml(
        title=f"{d['podcast_title']} (Complete Archive)",
        link=d["pages_url"],
        feed_url=f"{d['pages_url']}podcast_archive.xml",
        description=f"{d['podcast_desc']} - Complete unconstrained archive.",
        author=d["author"],
        email=d["email"],
        image_url=d["image_url"],
        items=archive_items,
    )
    with open("podcast_archive.xml", "w", encoding="utf-8") as f:
        f.write(archive_rss)

    print(f"[✓] Generated podcast.xml: {len(yt_items)} YouTube-approved episodes")
    print(f"[✓] Generated podcast_archive.xml: {len(archive_items)} total episodes")
    print(f"    Held back (Unlisted / Pending): {len(unlisted_episodes)}")
    print(f"    Excluded (> 11h 58m marathon):  {len(over_limit_episodes)}")
    print(f"    Blocked (Explicit YT text):     {len(explicit_filtered_episodes)}")
    for blocked_title, blocked_reason in explicit_filtered_episodes:
        print(f"      - [FILTERED] {blocked_title} ({blocked_reason})")


def generate_clips_rss():
    print("\n[🎬] GENERATING CLIPS RSS FEED...")
    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    from clip_schema import (
        is_excluded_clip_episode,
        normalize_clip_timestamps,
        sort_clips_canonical,
    )
    from youtube_content_filter import (
        is_explicit_youtube_text,
        match_explicit_youtube_text,
    )

    d = get_repo_details()
    feed_url = f"{d['pages_url']}clips.xml"
    clips_title = f"{d['podcast_title']} Best Clips & Highlights"

    catalog_path = Path("public/clips/clips_catalog.json")
    if not catalog_path.exists():
        catalog_path = Path("best_saved_clips/clips_catalog.json")

    if not catalog_path.exists():
        print(f"[!] No clips catalog found at {catalog_path}")
        return

    with open(catalog_path, "r", encoding="utf-8") as f:
        clips = json.load(f)

    releases = fetch_all_releases(d["repo"], d["token"])

    asset_map = {}
    norm_asset_map = {}
    release_date_map = {}

    for rel in releases:
        dt = extract_recorded_datetime(rel)
        rel_name = rel.get("name", "") or rel.get("tag_name", "")
        release_date_map[rel_name.lower()] = dt
        if rel.get("tag_name"):
            release_date_map[rel["tag_name"].lower()] = dt

        for a in rel.get("assets", []):
            url = a.get("browser_download_url", "")
            fname = a.get("name", "")
            asset_info = {"size": a.get("size", 0), "id": a.get("id"), "url": url, "date": dt}
            if url:
                asset_map[url] = asset_info
                asset_map[urllib.parse.unquote(url)] = asset_info
            if fname:
                asset_map[fname.lower()] = asset_info
                asset_map[urllib.parse.unquote(fname.lower())] = asset_info
                norm_asset_map[norm_name(fname)] = asset_info

    ordered_clips = sort_clips_canonical([dict(c) for c in clips if isinstance(c, dict)])
    items = []
    skipped_invalid = 0
    skipped_explicit = 0
    for c in ordered_clips:
        if is_excluded_clip_episode(str(c.get("release_tag") or ""), str(c.get("episode") or "")):
            skipped_invalid += 1
            continue

        url = c.get("download_url") or c.get("file_path") or c.get("source_release_url")
        if not url or not str(url).startswith("http"):
            skipped_invalid += 1
            continue

        normalize_clip_timestamps(c)
        duration_sec = float(c.get("duration") or 0.0)
        # Hard guard: highlight clips must be > 0s and <= 10 minutes (never leak >12h ms-bug durations)
        if duration_sec <= 0.0 or duration_sec > 600.0:
            skipped_invalid += 1
            continue

        raw_title = str(c.get("title") or "Highlight Clip").strip()
        category = str(c.get("category") or "Highlights").strip()
        minutes = int(duration_sec // 60)
        seconds = int(duration_sec % 60)
        duration_str = f"{minutes:02d}:{seconds:02d}"

        src_url = str(c.get("source_release_url") or url)
        asset = asset_map.get(src_url) or asset_map.get(urllib.parse.unquote(src_url)) or asset_map.get(url) or asset_map.get(urllib.parse.unquote(url))
        if not asset:
            raw_fname = str(url).split("/")[-1].split("?")[0]
            asset = asset_map.get(raw_fname.lower()) or asset_map.get(urllib.parse.unquote(raw_fname).lower())
        if not asset:
            asset = norm_asset_map.get(norm_name(str(url).split("/")[-1].split("?")[0]))

        size = asset["size"] if asset and asset.get("size") else int(duration_sec * 16000)

        # Prefer canonical recorded episode_date over release lookup or fallback
        pub_dt = None
        ep_date_str = str(c.get("episode_date") or "").strip()
        if ep_date_str:
            m_d = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", ep_date_str)
            if m_d:
                try:
                    pub_dt = datetime(int(m_d.group(1)), int(m_d.group(2)), int(m_d.group(3)), 12, 0, 0, tzinfo=timezone.utc)
                except Exception:
                    pub_dt = None
        if not pub_dt:
            rtag = str(c.get("release_tag") or "").lower()
            ep_name = str(c.get("episode") or "").lower()
            pub_dt = (
                release_date_map.get(rtag)
                or (asset["date"] if asset and asset.get("date") else None)
                or release_date_map.get(ep_name)
                or datetime(2026, 1, 1, 12, 0, 0, tzinfo=timezone.utc)
            )

        pub_date_str = pub_dt.strftime("%a, %d %b %Y %H:%M:%S +0000")
        speakers = ", ".join(c.get("speakers", [])) if c.get("speakers") else d["author"]
        reason = c.get("reason", "")
        snippet = c.get("transcript_snippet", "")
        ep_title = c.get("episode", "")

        desc_parts = [
            f"Clip: {raw_title}",
            f"Category: {category}",
            f"Duration: {duration_str}",
            f"Speakers: {speakers}"
        ]
        if reason:
            desc_parts.append(f"\nHighlight Note:\n{reason}")
        if snippet:
            desc_parts.append(f"\nTranscript Quote:\n\"{snippet}\"")
        if ep_title and not is_explicit_youtube_text(ep_title):
            desc_parts.append(f"\nOriginal Space: {ep_title}")
        desc_parts.append(f"\nDirect Audio: {url}")

        raw_desc = "\n".join(desc_parts)
        raw_tags = f"Twitter Space,X Space,Highlights,{category},{speakers},{d['author']},viral clip"
        # Moderate ALL text sent to YouTube (title, category, speakers, highlight note,
        # transcript quote, description, and keywords) for adult / sexually explicit content.
        if match_explicit_youtube_text(raw_title, category, speakers, reason, snippet, raw_desc, raw_tags):
            skipped_explicit += 1
            continue

        full_desc = xml_text(raw_desc)
        clean_title = xml_text(f"[{category}] {raw_title}")

        title_slug = re.sub(r'[^a-z0-9]', '', raw_title.lower())[:12]
        stable_digest = hashlib.sha256(f"{c.get('id') or url}|{raw_title}".encode("utf-8")).hexdigest()[:16]
        guid = f"clip_{asset['id']}_{title_slug}" if asset and asset.get("id") else f"clip_{stable_digest}"
        tags = xml_text(raw_tags)

        item_xml = f"""    <item>
      <title>{clean_title}</title>
      <description>{full_desc}</description>
      <pubDate>{pub_date_str}</pubDate>
      <enclosure url="{xml_attr(url)}" length="{size}" type="audio/mpeg"/>
      <guid isPermaLink="false">{xml_text(guid)}</guid>
      <itunes:author>{xml_text(d['author'])}</itunes:author>
      <itunes:summary>{full_desc}</itunes:summary>
      <itunes:duration>{xml_text(duration_str)}</itunes:duration>
      <itunes:keywords>{tags}</itunes:keywords>
      <itunes:explicit>yes</itunes:explicit>
    </item>"""
        items.append(item_xml)

    rss_content = f"""<?xml version="1.0" encoding="UTF-8"?>
<rss version="2.0" xmlns:itunes="http://www.itunes.com/dtds/podcast-1.0.dtd" xmlns:atom="http://www.w3.org/2005/Atom">
  <channel>
    <title>{xml_text(clips_title)}</title>
    <link>{xml_attr(d['pages_url'])}</link>
    <atom:link href="{xml_attr(feed_url)}" rel="self" type="application/rss+xml"/>
    <description>The best curated highlights, viral moments, debates, and comedy clips from {xml_text(d['podcast_title'])}.</description>
    <language>en-us</language>
    <itunes:author>{xml_text(d['author'])}</itunes:author>
    <itunes:owner>
      <itunes:name>{xml_text(d['author'])}</itunes:name>
      <itunes:email>{xml_text(d['email'])}</itunes:email>
    </itunes:owner>
    <itunes:image href="{xml_attr(d['image_url'])}"/>
    <image>
      <url>{xml_attr(d['image_url'])}</url>
      <title>{xml_text(clips_title)}</title>
      <link>{xml_attr(d['pages_url'])}</link>
    </image>
    <itunes:category text="Technology"/>
    <itunes:category text="Comedy"/>
    <itunes:explicit>yes</itunes:explicit>
{chr(10).join(items)}
  </channel>
</rss>"""

    for dest in ["clips.xml", "public/clips.xml"]:
        Path(dest).parent.mkdir(parents=True, exist_ok=True)
        with open(dest, "w", encoding="utf-8") as f:
            f.write(rss_content)
    print(
        f"[✓] Generated clips.xml: {len(items)} curated highlight items "
        f"(skipped {skipped_invalid} invalid/excluded, {skipped_explicit} explicit/adult text)"
    )

    if os.path.exists("site"):
        with open("site/clips.xml", "w", encoding="utf-8") as f:
            f.write(rss_content)


def main():
    parser = argparse.ArgumentParser(description="Unified RSS 2.0 Feed Generator for SpacePipe")
    parser.add_argument("--all", action="store_true", help="Generate podcast and clips RSS feeds (default)")
    parser.add_argument("--podcast", action="store_true", help="Generate podcast.xml and podcast_archive.xml")
    parser.add_argument("--clips", action="store_true", help="Generate clips.xml")

    args = parser.parse_args()

    # Default to all if neither specific flag was passed
    run_all = args.all or (not args.podcast and not args.clips)

    if run_all or args.podcast:
        generate_podcast_rss()
    if run_all or args.clips:
        generate_clips_rss()


if __name__ == "__main__":
    main()
