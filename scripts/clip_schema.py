#!/usr/bin/env python3
"""
scripts/clip_schema.py

Single source of truth for SpacePipe Best Saved Clips normalization,
validation, transcript grounding, junk filtering, and deterministic sorting.
Shared across find_and_cut_best_clips.py, sync_clips_catalog.py,
sync_clips_to_r2.py, generate_rss.py, repair_placeholder_clip_metadata.py,
and batch_transcribe_queue.py.
"""

from __future__ import annotations

import hashlib
import math
import re
import statistics
import urllib.parse
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

CLIP_SCHEMA_VERSION = 2

DEFAULT_R2_CDN_BASE = "https://pub-b492226ab4ed45d692e9f14794366106.r2.dev"

EXCLUDED_RELEASE_TAGS = frozenset({
    "20260202_1770117309",  # 6.1s test recording ("xW_.")
    "20260904_1NGaroeWObQJj",  # 1 minute of Motivational Music played 60x
})

_MUSIC_LOOP_RE = re.compile(
    r"(?:^|[_\s/\-])24[_/\-\s]?7(?:$|[_\s/\-])"
    r"|music[_\s-]+till[_\s-]+next"
    r"|radio[_\s-]+loop"
    r"|nonstop[_\s-]+music"
    r"|motivational[_\s-]+music[_\s-]+played[_\s-]+60x",
    re.IGNORECASE,
)

_CLIP_MP3_PREFIX_RE = re.compile(r"^(?:(\d+)h)?(\d{1,3})m(\d{2})s_", re.IGNORECASE)
_EPISODE_DATE_PREFIX_RE = re.compile(r"^20\d{6}_")
_HEX_SUFFIX_RE = re.compile(r"_[0-9a-f]{6}$", re.IGNORECASE)
_GENERIC_SPEAKER_RE = re.compile(
    r"^(?:chunk\d+_)?(?:speaker(?:\s*[_-]?\s*(?:\d+|[a-z]))?|spk\s*[_-]?\s*(?:\d+|[a-z])?|unknown|guest|multiple speakers)$",
    re.IGNORECASE,
)
_BAD_HEURISTIC_TITLE_RE = re.compile(r"^speaker\b", re.IGNORECASE)

_STOP_WORDS = frozenset({
    "the", "and", "that", "this", "with", "from", "have", "were", "what", "when",
    "where", "there", "their", "about", "just", "like", "some", "than", "them",
    "then", "into", "only", "also", "will", "your", "know", "would", "could",
    "should", "been", "being", "they", "yeah", "okay", "right", "well", "going",
    "think", "really", "because", "actually", "something", "people", "thing",
    "things", "dont", "cant", "thats", "youre", "theyre", "weve", "ive",
})


def is_music_loop_title(title: str) -> bool:
    """Identifies 24/7 or looped music streams that should never produce highlight clips."""
    return bool(_MUSIC_LOOP_RE.search(str(title or "").strip()))


def is_excluded_clip_episode(
    release_tag: str = "",
    title: str = "",
    duration_sec: Optional[float] = None,
    segment_count: Optional[int] = None,
) -> bool:
    """Returns True for test stubs, music loops, or ultra-short recordings (<30s)."""
    tag = str(release_tag or "").strip()
    name = str(title or "").strip()
    name_low = name.lower()

    if tag in EXCLUDED_RELEASE_TAGS:
        return True
    if tag.startswith("test-placeholder") or "placeholder" in name_low:
        return True
    if name_low in {"xw_.", "xw.", "xw"}:
        return True
    if is_music_loop_title(name) or is_music_loop_title(tag):
        return True
    if duration_sec is not None and math.isfinite(duration_sec) and 0 < duration_sec < 30.0:
        return True
    if segment_count is not None and segment_count < 1:
        return True
    return False


def is_clip_mp3_asset_name(name: str) -> bool:
    """Returns True ONLY for highlight clip MP3 filenames, never full episode MP3s."""
    fname = Path(str(name or "")).name
    low = fname.lower()
    if not low.endswith(".mp3"):
        return False
    if _EPISODE_DATE_PREFIX_RE.match(fname):
        return False
    if low.startswith("clip_"):
        return True
    return bool(_CLIP_MP3_PREFIX_RE.match(fname))


def parse_timestamp_prefix_seconds(name: str) -> Optional[float]:
    """Parses leading HHhMMmSSs_ or MMmSSs_ timestamp prefix into seconds, or None."""
    fname = Path(str(name or "")).name
    m = _CLIP_MP3_PREFIX_RE.match(fname)
    if not m:
        return None
    h = int(m.group(1) or 0)
    mi = int(m.group(2) or 0)
    s = int(m.group(3) or 0)
    return float(h * 3600 + mi * 60 + s)


def clean_title_from_clip_filename(filename: str) -> str:
    """Extracts a human-readable title from a clip MP3 filename without mangling periods."""
    stem = Path(urllib.parse.unquote(str(filename or ""))).stem
    m = _CLIP_MP3_PREFIX_RE.match(stem)
    raw = m.group(4) if (m and len(m.groups()) >= 4) else stem[m.end():] if m else stem
    raw = _HEX_SUFFIX_RE.sub("", raw)
    # Replace underscores with spaces; keep real periods (e.g. A.I., Dr., Mr.) intact
    # Only fix legacy ".s" / "n.t" / ".re" / ".ll" / ".ve" / ".m" contractions from old sanitizers
    raw = re.sub(r"(?<=[A-Za-z])\.(?=(?:t|s|re|ll|ve|m|d)\b)", "'", raw)
    title = raw.replace("_", " ").strip(" ._-")
    title = re.sub(r"\s+", " ", title)
    return title or "Highlight Clip"


def normalize_category(cat: Any) -> str:
    c = str(cat or "").strip()
    low = c.lower()
    if "humor" in low or "banter" in low:
        return "Humor & Banter"
    if "story" in low or "stories" in low or "wild" in low:
        return "Wild Stories"
    if "rant" in low:
        return "Passionate Rants"
    if "quote" in low or "golden" in low:
        return "Golden Quotes"
    if "highlight" in low:
        return "Highlights"
    return c or "Highlights"


def normalize_viral_score(raw: Any, fallback: float = 8.0) -> float:
    """Normalizes viral score to the canonical 1..10 scale (fixing legacy 0..100 values)."""
    try:
        val = float(raw)
    except (TypeError, ValueError):
        return fallback
    if not math.isfinite(val):
        return fallback
    if abs(val) > 10.0:
        val = val / 10.0
    val = min(10.0, max(1.0, round(val, 1)))
    return int(val) if val.is_integer() else val


def canonicalize_speaker_name(speaker: Any) -> str:
    trimmed = str(speaker or "").strip()
    if not trimmed:
        return ""
    if re.match(r"^logan(?:\s+black)?$", trimmed, re.IGNORECASE) or re.match(r"^logan\b", trimmed, re.IGNORECASE):
        return "Logan"
    return trimmed


def is_generic_speaker(speaker: Any) -> bool:
    s = str(speaker or "").strip()
    if not s or len(s) == 1:
        return True
    return bool(_GENERIC_SPEAKER_RE.match(s))


def normalize_clip_speakers(raw: Any) -> List[str]:
    """Repairs letter-split speaker arrays, splits delimited strings, and deduplicates."""
    if isinstance(raw, list):
        items = [str(x or "") for x in raw]
    elif isinstance(raw, str):
        items = [raw]
    else:
        items = []

    if len(items) >= 3 and all(len(v) <= 1 for v in items):
        joined = re.sub(r"\s+", " ", "".join(items)).strip()
        items = [joined] if joined else []
    else:
        items = [v.strip() for v in items if v.strip()]

    out: List[str] = []
    seen_low = set()
    for entry in items:
        for tok in re.split(r"[,;&|/]+", entry):
            clean = canonicalize_speaker_name(tok)
            if not clean:
                continue
            key = clean.lower()
            if key not in seen_low:
                seen_low.add(key)
                out.append(clean)
    return out


def extract_episode_date_iso(
    release: Optional[Dict[str, Any]] = None,
    release_tag: str = "",
    title: str = "",
) -> Optional[str]:
    """
    Extracts the true recorded Space date as 'YYYY-MM-DD' (never datetime.now()).
    Priority matches utils/dates.ts and scripts/generate_rss.py:
      1. Explicit episode_date field
      2. METADATA::EPISODE_DATE:: or METADATA::DATE:: in release body
      3. **Recorded:** field in release body
      4. YYYYMMDD prefix in release_tag
      5. YYYY-MM-DD date in release name/title
      6. Fallback to release published_at / created_at date
    """
    rel = release or {}

    def _valid(y_s: str, m_s: str, d_s: str) -> Optional[str]:
        try:
            y, m, d = int(y_s), int(m_s), int(d_s)
            if 2000 <= y <= 2099 and 1 <= m <= 12 and 1 <= d <= 31:
                datetime(y, m, d, tzinfo=timezone.utc)
                return f"{y:04d}-{m:02d}-{d:02d}"
        except Exception:
            return None
        return None

    ep_date = str(rel.get("episode_date") or "").strip()
    if ep_date:
        m = re.match(r"^(\d{4})[-/]?(\d{2})[-/]?(\d{2})", ep_date)
        if m:
            hit = _valid(*m.groups())
            if hit:
                return hit

    body = str(rel.get("body") or "")
    if body:
        for pat in (
            r"METADATA::(?:EPISODE_DATE|DATE)::(\d{4})[-/]?(\d{2})[-/]?(\d{2})",
            r"\*\*Recorded:\*\*\s*(\d{4})[-/]?(\d{2})[-/]?(\d{2})",
        ):
            m = re.search(pat, body)
            if m:
                hit = _valid(*m.groups())
                if hit:
                    return hit

    tag = str(release_tag or rel.get("tag_name") or rel.get("release_tag") or "").strip()
    if tag:
        m = re.match(r"^(?:v)?(\d{4})[-_]?(\d{2})[-_]?(\d{2})", tag)
        if m:
            hit = _valid(*m.groups())
            if hit:
                return hit

    name = str(title or rel.get("name") or rel.get("title") or "").strip()
    if name:
        m = re.search(r"\b(\d{4})[-/](\d{2})[-/](\d{2})\b", name)
        if m:
            hit = _valid(*m.groups())
            if hit:
                return hit

    pub = str(rel.get("published_at") or rel.get("created_at") or "").strip()
    if pub:
        try:
            dt = datetime.fromisoformat(pub.replace("Z", "+00:00"))
            return dt.strftime("%Y-%m-%d")
        except Exception:
            pass

    return None


def make_clip_id(release_tag: str, start_seconds: float, filename_or_title: str) -> str:
    """Builds a deterministic, collision-safe unique clip ID."""
    tag = str(release_tag or "unknown").strip()
    ms = max(0, int(round(float(start_seconds or 0.0) * 1000)))
    fname = Path(urllib.parse.unquote(str(filename_or_title or ""))).name.lower()
    digest = hashlib.sha256(f"{tag}|{ms}|{fname}".encode("utf-8", "replace")).hexdigest()[:8]
    return f"{tag}::{ms}_{digest}"


def is_placeholder_metadata(clip: Dict[str, Any]) -> bool:
    reason = str(clip.get("reason") or "").strip()
    snippet = str(clip.get("transcript_snippet") or "").strip()
    if not reason or not snippet:
        return True
    if re.match(r"^AI selected highlight moment from\s+", reason, re.IGNORECASE):
        return True
    if re.match(r"^.+ is a \d+-second highlight beginning at \d+:\d+\.$", reason, re.IGNORECASE):
        return True
    if re.match(r"^Highlight moment from\s+", snippet, re.IGNORECASE):
        return True
    if re.match(r"^.+\((?:starting at )?\d+:\d+(?:[–-]\d+:\d+)?\)$", snippet, re.IGNORECASE):
        return True
    return False


def is_bad_heuristic_title(title: Any) -> bool:
    t = str(title or "").strip()
    if not t:
        return True
    if _BAD_HEURISTIC_TITLE_RE.match(t):
        return True
    if t.lower() in {"highlight clip", "untitled moment", "discussion highlight moment"}:
        return True
    return False


def normalize_segments_ms_to_s(segments: List[Dict[str, Any]]) -> Tuple[List[Dict[str, Any]], bool]:
    """Detects and converts legacy millisecond transcript segments into seconds."""
    if not segments:
        return segments, False
    ends = []
    durs = []
    int_count = 0
    for s in segments:
        try:
            st = float(s.get("start", 0.0))
            en = float(s.get("end", st))
        except (TypeError, ValueError):
            continue
        if not (math.isfinite(st) and math.isfinite(en)):
            continue
        ends.append(en)
        if en > st:
            durs.append(en - st)
        if st.is_integer() and en.is_integer():
            int_count += 1

    if not ends or len(durs) < 2:
        return segments, False

    max_end = max(ends)
    int_ratio = int_count / max(1, len(ends))
    med_dur = statistics.median(durs)
    if max_end > 500_000.0 and int_ratio >= 0.85 and med_dur > 400.0:
        scaled = []
        for s in segments:
            sc = dict(s)
            try:
                sc["start"] = round(float(sc.get("start", 0.0)) / 1000.0, 3)
                sc["end"] = round(float(sc.get("end", 0.0)) / 1000.0, 3)
            except (TypeError, ValueError):
                pass
            if isinstance(sc.get("words"), list):
                new_words = []
                for w in sc["words"]:
                    if isinstance(w, dict):
                        wc = dict(w)
                        if wc.get("start") is not None:
                            wc["start"] = round(float(wc["start"]) / 1000.0, 3)
                        if wc.get("end") is not None:
                            wc["end"] = round(float(wc["end"]) / 1000.0, 3)
                        new_words.append(wc)
                    else:
                        new_words.append(w)
                sc["words"] = new_words
            scaled.append(sc)
        return scaled, True
    return segments, False


def normalize_clip_timestamps(clip: Dict[str, Any], episode_duration_sec: Optional[float] = None) -> None:
    """Fixes millisecond-bug timestamps on a clip dictionary in-place and ensures sane duration."""
    try:
        st = float(clip.get("start_seconds") or 0.0)
    except (TypeError, ValueError):
        st = 0.0
    try:
        en = float(clip.get("end_seconds") or 0.0)
    except (TypeError, ValueError):
        en = 0.0
    try:
        dur = float(clip.get("duration") or 0.0)
    except (TypeError, ValueError):
        dur = 0.0

    # Detect legacy millisecond clip timestamps (e.g. start=5042593, end=5073453, dur=30860)
    is_ms = False
    if st > 200_000.0 or en > 200_000.0 or dur > 10_000.0:
        is_ms = True
    elif episode_duration_sec and episode_duration_sec > 0:
        if en > episode_duration_sec * 10.0 and (en / 1000.0) <= episode_duration_sec * 1.5:
            is_ms = True

    if is_ms:
        st = round(st / 1000.0, 2)
        en = round(en / 1000.0, 2)
        dur = round(dur / 1000.0, 2) if dur > 0 else round(max(0.0, en - st), 2)

    if en <= st:
        span = dur if (0 < dur <= 300.0) else 60.0
        en = round(st + span, 2)

    if episode_duration_sec and episode_duration_sec > 0:
        if st < episode_duration_sec and en > episode_duration_sec:
            en = round(episode_duration_sec, 2)

    if dur <= 0 or dur > 600.0 or abs(dur - (en - st)) > 15.0:
        # Preserve small pre/post roll differences (~2.3s), but fix wildly bogus durations
        dur = round(max(1.0, en - st), 2)

    clip["start_seconds"] = round(max(0.0, st), 2)
    clip["end_seconds"] = round(max(clip["start_seconds"] + 0.5, en), 2)
    clip["duration"] = round(dur, 2)


def _content_words(text: str) -> set[str]:
    return {w for w in re.findall(r"[a-z]{4,}", str(text or "").lower()) if w not in _STOP_WORDS}


def extract_transcript_window(
    segments: List[Dict[str, Any]],
    start_sec: float,
    end_sec: float,
    tolerance_sec: float = 5.0,
) -> List[Dict[str, Any]]:
    """Returns normalized transcript segments overlapping [start_sec, end_sec]."""
    if not segments:
        return []
    win = [
        s for s in segments
        if float(s.get("end", 0.0) or 0.0) >= (start_sec - tolerance_sec)
        and float(s.get("start", 0.0) or 0.0) <= (end_sec + tolerance_sec)
        and str(s.get("text") or "").strip()
    ]
    win.sort(key=lambda s: float(s.get("start", 0.0) or 0.0))
    return win


def build_quote_from_segments(segments: List[Dict[str, Any]], max_chars: int = 340) -> str:
    """Formats overlapping transcript turns into a readable grounded quote."""
    lines: List[str] = []
    cur_len = 0
    for s in segments:
        txt = re.sub(r"\s+", " ", str(s.get("text") or "")).strip()
        if not txt:
            continue
        spk = canonicalize_speaker_name(s.get("speaker") or "")
        prefix = f"{spk}: " if spk else ""
        remaining = max_chars - cur_len - (1 if lines else 0)
        if remaining <= len(prefix) + 12:
            break
        if len(txt) > remaining - len(prefix):
            txt = txt[: max(0, remaining - len(prefix) - 1)].rstrip() + "…"
        piece = f"{prefix}{txt}"
        lines.append(piece)
        cur_len += len(piece) + (1 if len(lines) > 1 else 0)
        if cur_len >= max_chars - 10:
            break
    return " ".join(lines)


def check_snippet_alignment(
    snippet: str,
    segments: List[Dict[str, Any]],
    start_sec: float,
    end_sec: float,
) -> Tuple[str, Optional[float], float]:
    """
    Verifies whether `snippet` actually occurs in `segments` at [start_sec, end_sec].
    Returns (status, best_start_sec, overlap_ratio):
      - "ok": matches within [start_sec - 15s, end_sec + 15s]
      - "drifted": matches elsewhere in the same episode (>30s away)
      - "mismatch": does not appear in this episode at all (cross-episode / hallucination)
      - "unchecked": snippet too short or no segments
    """
    if not segments:
        return "unchecked", None, 0.0
    snip_words = _content_words(snippet)
    if len(snip_words) < 4:
        return "unchecked", None, 0.0

    win = extract_transcript_window(segments, start_sec, end_sec, tolerance_sec=15.0)
    win_words = _content_words(" ".join(str(s.get("text") or "") for s in win))
    ov = len(snip_words & win_words) / len(snip_words)
    if ov >= 0.35:
        return "ok", start_sec, ov

    best_t: Optional[float] = None
    best_ov = 0.0
    for k in range(0, len(segments), 5):
        chunk = segments[k:k + 12]
        cw = _content_words(" ".join(str(s.get("text") or "") for s in chunk))
        cur_ov = len(snip_words & cw) / len(snip_words)
        if cur_ov > best_ov:
            best_ov = cur_ov
            best_t = float(chunk[0].get("start", 0.0) or 0.0)

    if best_ov >= 0.45 and best_t is not None and abs(best_t - start_sec) > 30.0:
        return "drifted", best_t, best_ov
    return "mismatch", None, ov


def refresh_clip_from_transcript(clip: Dict[str, Any], segments: List[Dict[str, Any]]) -> Dict[str, Any]:
    """
    Grounds a clip's speakers and placeholder metadata in the actual transcript
    turns overlapping [start_seconds, end_seconds].
    """
    if not segments:
        return clip

    st = float(clip.get("start_seconds") or 0.0)
    en = float(clip.get("end_seconds") or (st + float(clip.get("duration") or 60.0)))
    win = extract_transcript_window(segments, st, en, tolerance_sec=3.0)
    if not win:
        win = extract_transcript_window(segments, st, en, tolerance_sec=12.0)

    if win:
        # Refresh speakers whenever transcript has real names and clip speakers are empty or all-generic
        tx_speakers = normalize_clip_speakers([s.get("speaker") for s in win if s.get("speaker")])
        tx_named = [s for s in tx_speakers if not is_generic_speaker(s)]
        cur_speakers = normalize_clip_speakers(clip.get("speakers"))
        cur_named = [s for s in cur_speakers if not is_generic_speaker(s)]
        if tx_named and not cur_named:
            # Put named speakers first, keep any remaining transcript generic labels only if needed
            clip["speakers"] = tx_named + [s for s in tx_speakers if s not in tx_named][:2]
        elif not cur_speakers and tx_speakers:
            clip["speakers"] = tx_speakers[:6]

        # Replace placeholder reason/snippet with real overlapping dialogue
        if is_placeholder_metadata(clip):
            quote = build_quote_from_segments(win)
            if quote:
                title = str(clip.get("title") or "Highlight Clip").strip()
                dur = round(float(clip.get("duration") or max(1.0, en - st)))
                clip["transcript_snippet"] = quote
                clip["reason"] = f"{title} captures a {dur}-second exchange from this Space."

    return clip


def sort_clips_canonical(clips: List[Dict[str, Any]]) -> List[Dict[str, Any]]:
    """
    Deterministically sorts clips:
      1. episode_date descending (newest recorded Space first; undated last)
      2. release_tag descending (tie-breaker for same-day Spaces)
      3. start_seconds ascending (chronological within each Space)
      4. title ascending
    """
    def _sort_key(c: Dict[str, Any]) -> Tuple[int, str, float, str]:
        date_str = str(c.get("episode_date") or "").strip()
        date_ord = 0
        if date_str:
            m = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", date_str)
            if m:
                try:
                    date_ord = datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), tzinfo=timezone.utc).toordinal()
                except Exception:
                    date_ord = 0
        tag = str(c.get("release_tag") or "").strip()
        # Invert tag string lexicographically by negative ord tuple? Easier: sort two-pass stable!
        return (date_ord, tag, float(c.get("start_seconds") or 0.0), str(c.get("title") or "").lower())

    # Stable multi-pass sort:
    # 1) ascending by (start_seconds, title)
    # 2) descending by (episode_date_ordinal, release_tag)
    result = sorted(
        clips,
        key=lambda c: (float(c.get("start_seconds") or 0.0), str(c.get("title") or "").lower()),
    )

    def _ep_ord(c: Dict[str, Any]) -> Tuple[int, str]:
        date_str = str(c.get("episode_date") or "").strip()
        date_ord = 0
        if date_str:
            m = re.match(r"^(\d{4})-(\d{2})-(\d{2})$", date_str)
            if m:
                try:
                    date_ord = datetime(int(m.group(1)), int(m.group(2)), int(m.group(3)), tzinfo=timezone.utc).toordinal()
                except Exception:
                    date_ord = 0
        tag = str(c.get("release_tag") or c.get("episode") or "").strip().lower()
        return (date_ord, tag)

    result.sort(key=_ep_ord, reverse=True)
    return result
