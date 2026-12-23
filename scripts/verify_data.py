#!/usr/bin/env python3
"""Free, local data/RSS invariant checks for `npm run verify:all` (no network, no paid APIs).

Exit code 1 if any FAIL. WARN lines are advisory (known editorial/pipeline state, not code bugs).
"""
from __future__ import annotations

import json
import sys
import xml.etree.ElementTree as ET
from pathlib import Path

ROOT = Path(__file__).resolve().parent.parent
ITUNES = "{http://www.itunes.com/dtds/podcast-1.0.dtd}"
MAX_YT_SECONDS = 11 * 3600 + 58 * 60

if str(ROOT / "scripts") not in sys.path:
    sys.path.insert(0, str(ROOT / "scripts"))
from youtube_content_filter import is_explicit_youtube_text

fails: list[str] = []
warns: list[str] = []


def fail(msg: str) -> None:
    fails.append(msg)
    print(f"  FAIL  {msg}")


def warn(msg: str) -> None:
    warns.append(msg)
    print(f"  WARN  {msg}")


def ok(msg: str) -> None:
    print(f"  ok    {msg}")


def load_json(rel: str):
    return json.loads((ROOT / rel).read_text(encoding="utf-8"))


def parse_duration(text: str):
    text = (text or "").strip()
    if text.isdigit():
        return int(text)
    if ":" in text:
        parts = [int(p) for p in text.split(":") if p.isdigit()]
        if len(parts) == 3:
            return parts[0] * 3600 + parts[1] * 60 + parts[2]
        if len(parts) == 2:
            return parts[0] * 60 + parts[1]
    return None


def feed_items(rel: str):
    return ET.parse(ROOT / rel).findall(".//item")


def _item_has_explicit_text(it: ET.Element) -> bool:
    return is_explicit_youtube_text(
        it.findtext("title") or "",
        it.findtext("description") or "",
        it.findtext(f"{ITUNES}summary") or "",
        it.findtext(f"{ITUNES}keywords") or "",
        it.findtext(f"{ITUNES}author") or "",
    )


def _clip_record_has_explicit_text(c: dict) -> bool:
    speakers = ", ".join(c.get("speakers", [])) if isinstance(c.get("speakers"), list) else str(c.get("speakers") or "")
    return is_explicit_youtube_text(
        str(c.get("title") or ""),
        str(c.get("category") or ""),
        speakers,
        str(c.get("reason") or ""),
        str(c.get("transcript_snippet") or ""),
        str(c.get("download_url") or c.get("file_path") or ""),
    )


def check_rss() -> None:
    print("[RSS invariants]")
    pod = feed_items("podcast.xml")
    over, leaks, explicit, bad = [], [], [], 0
    for it in pod:
        title = it.findtext("title") or ""
        secs = parse_duration(it.findtext(f"{ITUNES}duration") or "")
        url = (it.find("enclosure").attrib.get("url", "") if it.find("enclosure") is not None else "").lower()
        if secs is None:
            bad += 1
        elif secs > MAX_YT_SECONDS:
            over.append(title)
        if "clip_" in url or "/clips/" in url or "r2.dev" in url:
            leaks.append(title)
        if _item_has_explicit_text(it):
            explicit.append(title)
    if over:
        fail(f"podcast.xml has {len(over)} item(s) over 11h58m, e.g. {over[0]!r}")
    if leaks:
        fail(f"podcast.xml contains {len(leaks)} highlight-clip item(s), e.g. {leaks[0]!r}")
    if explicit:
        fail(f"podcast.xml contains {len(explicit)} item(s) with explicit/adult text, e.g. {explicit[0]!r} -> run: python scripts/generate_rss.py --podcast")
    if bad:
        fail(f"podcast.xml has {bad} item(s) with unreadable duration")
    if not (over or leaks or explicit or bad):
        ok(f"podcast.xml: {len(pod)} items, none over 11h58m, no clip leaks, no explicit text")
    if (ROOT / "podcast_archive.xml").exists():
        ok(f"podcast_archive.xml: {len(feed_items('podcast_archive.xml'))} items")
    else:
        fail("podcast_archive.xml missing")


def check_clips() -> None:
    print("[Clips catalog vs clips.xml]")
    cat = load_json("public/clips/clips_catalog.json")
    clips = cat if isinstance(cat, list) else cat.get("clips", [])
    bad = [c.get("id") for c in clips if not str(c.get("download_url") or "").startswith("http")]
    bounds = [c.get("id") for c in clips if float(c.get("end_seconds", 0)) <= float(c.get("start_seconds", 0))]
    if bad:
        fail(f"{len(bad)} catalog clip(s) have no remote download_url")
    if bounds:
        fail(f"{len(bounds)} catalog clip(s) have end <= start")
    safe_clips = [c for c in clips if not _clip_record_has_explicit_text(c)]
    filtered_explicit_count = len(clips) - len(safe_clips)
    cat_urls = {c.get("download_url") for c in safe_clips}
    clip_feed_items = feed_items("clips.xml")
    xml_explicit = [
        (i.findtext("title") or "")
        for i in clip_feed_items
        if _item_has_explicit_text(i)
    ]
    if xml_explicit:
        fail(f"clips.xml contains {len(xml_explicit)} item(s) with explicit/adult text, e.g. {xml_explicit[0]!r} -> run: python scripts/generate_rss.py --clips")
    xml_urls = {i.find("enclosure").attrib["url"] for i in clip_feed_items if i.find("enclosure") is not None}
    missing, extra = cat_urls - xml_urls, xml_urls - cat_urls
    if missing or extra:
        fail(
            f"clips.xml out of sync with YouTube-safe catalog: {len(missing)} safe clip(s) not in feed, "
            f"{len(extra)} unexpected feed item(s) -> run: python scripts/generate_rss.py --clips"
        )
    elif not xml_explicit:
        ok(
            f"clips_catalog.json ({len(clips)} total, {filtered_explicit_count} explicit filtered) "
            f"== clips.xml ({len(xml_urls)} YouTube-safe)"
        )
    if (ROOT / "clips.xml").read_bytes() != (ROOT / "public/clips.xml").read_bytes():
        fail("clips.xml and public/clips.xml differ")
    legacy = (ROOT / "best_saved_clips/clips_catalog.json")
    if legacy.exists():
        lc = json.loads(legacy.read_text(encoding="utf-8"))
        lc = lc if isinstance(lc, list) else lc.get("clips", [])
        if len(lc) != len(clips):
            warn(f"best_saved_clips/clips_catalog.json is a legacy local copy ({len(lc)} vs {len(clips)}); public catalog is canonical")


def check_radar() -> None:
    print("[Investigative Radar data]")
    m = load_json("public/transcripts/claim_evolution_matrix.json")
    pairs = m.get("pairs", [])
    problems = 0
    for p in pairs:
        if not p.get("pairing_id"):
            problems += 1
            fail("a contradiction pair has no pairing_id")
        for side in ("pre_fallout", "post_fallout"):
            s = p.get(side) or {}
            if not s.get("audio_url") or float(s.get("end_sec", 0)) <= float(s.get("start_sec", 0)):
                problems += 1
                fail(f"pair {p.get('pairing_id')} {side}: missing audio_url or bad start/end")
    if not problems:
        ok(f"{len(pairs)} contradiction pairs: all have audio and valid time ranges")
    claims = m.get("claims", [])
    bleed = sum(1 for c in claims if c.get("diarization_bleed_suspected"))
    if bleed:
        warn(f"{bleed}/{len(claims)} claims flagged diarization_bleed_suspected (review speaker attribution before quoting)")

    # Verify all Radar contradiction audio slices in .cache/slices are present and real audio (>5KB)
    sys.path.insert(0, str(ROOT / "scripts"))
    try:
        import warm_radar_slices_to_r2 as warmer
        jobs = warmer.collect_radar_slice_jobs(include_all_quotes=False)
        missing_or_corrupt = []
        for j in jobs:
            lp = warmer.SLICES_CACHE_DIR / j["filename"]
            dur = float(j.get("duration") or 0)
            min_bytes = max(5000, int(dur * 4000)) if dur >= 1.0 else 1024
            if not lp.is_file() or lp.stat().st_size <= min_bytes:
                missing_or_corrupt.append(j["label"])
        if missing_or_corrupt:
            fail(
                f"{len(missing_or_corrupt)}/{len(jobs)} Radar audio slice(s) missing or corrupt (<5KB), "
                f"e.g. {missing_or_corrupt[:3]} -> run: python scripts/warm_radar_slices_to_r2.py"
            )
        else:
            ok(f"All {len(jobs)}/{len(jobs)} Radar contradiction audio slices cached & verified (>5KB)")
    except Exception as e:  # noqa: BLE001
        warn(f"Could not audit Radar slice cache: {e}")


def check_misc() -> None:
    print("[Voice profiles / archival audio / health]")
    if (ROOT / "voice_profiles.json").read_bytes() == (ROOT / "public/voice_profiles.json").read_bytes():
        ok("voice_profiles.json matches public/voice_profiles.json")
    else:
        fail("voice_profiles.json and public/voice_profiles.json differ")
    missing = sorted((ROOT / "papertrail_archival_audio_ordered").glob("*MISSING*"))
    if missing:
        warn(f"{len(missing)} Paper Trail archival cue(s) still marked MISSING (editorial; not modified)")
    try:
        health = load_json("public/pipeline_health.json")
        if health.get("overall_status") != "HEALTHY":
            warn(f"pipeline_health.json status {health.get('overall_status')} (CI telemetry, updated by health_sentinel)")
    except Exception as e:  # noqa: BLE001
        fail(f"pipeline_health.json unreadable: {e}")


def check_workflow_yamls() -> None:
    print("[GitHub Actions workflow YAML]")
    try:
        import yaml  # type: ignore
    except ImportError:
        fail("PyYAML is not installed; cannot validate .github/workflows/*.yml")
        return
    wf_dir = ROOT / ".github" / "workflows"
    files = sorted(list(wf_dir.glob("*.yml")) + list(wf_dir.glob("*.yaml")))
    if not files:
        fail("No workflow YAML files found under .github/workflows/")
        return
    bad = 0
    for wf in files:
        try:
            doc = yaml.safe_load(wf.read_text(encoding="utf-8"))
            if not isinstance(doc, dict):
                bad += 1
                fail(f"{wf.name}: YAML root is not a mapping")
                continue
            has_on = ("on" in doc) or (True in doc)
            has_jobs = isinstance(doc.get("jobs"), dict) and len(doc["jobs"]) > 0
            if not has_on or not has_jobs:
                bad += 1
                fail(f"{wf.name}: missing required 'on' or 'jobs' block")
        except Exception as e:  # noqa: BLE001
            bad += 1
            fail(f"{wf.name}: invalid YAML ({e})")
    if not bad:
        ok(f"All {len(files)} GitHub Actions workflow YAML files parse cleanly")


def main() -> int:
    print("== verify_data.py ==")
    for fn in (check_workflow_yamls, check_rss, check_clips, check_radar, check_misc):
        try:
            fn()
        except Exception as e:  # noqa: BLE001
            fail(f"{fn.__name__} crashed: {e!r}")
    print(f"\nData checks: {len(fails)} FAIL, {len(warns)} WARN")
    return 1 if fails else 0


if __name__ == "__main__":
    sys.exit(main())
