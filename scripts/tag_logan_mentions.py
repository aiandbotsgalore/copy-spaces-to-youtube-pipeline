#!/usr/bin/env python3
"""
scripts/tag_logan_mentions.py

Resumable $0 background AI tagger for the Logan Mentions timeline (`public/logan_mentions/`).
Uses ONLY free Inception Labs Mercury-3 (or $0 gemini-decision-1 fallback) in batches to tag
substantive conversation threads with:
  - r   (relation):   "about_logan" | "to_logan" | "passing_greeting" | "self_reference"
  - t   (tone):       "accusation" | "support" | "gossip" | "claim_or_story" | "casual_neutral"
  - ref (reference):  "direct_logan" | "another_logan" | "quote_readback" | "ambiguous" | "possible_asr_error"
  - c   (categories): multi-label list from investigative taxonomy:
                      allegation_accusation | criticism_attack | defense_support |
                      past_events | relationships_people | contradiction_shift | neutral_incidental
  - s   (summary):    1-line neutral factual plain-English summary naming who spoke (<=160 chars)
  - hk  (hit keys):   list of member hit keys ("{tag}:{start_ms}") for regroup-safe lookup
  - v   (schema ver): 2

Strict invariants:
- NEVER switches to a paid model. Pauses cleanly and saves progress if free quota is exhausted.
- ALWAYS extracts centered windows around every "Logan" hit (never blind [:260] truncation)
  and dynamically pulls surrounding episode turns (read-only) when context is brief/ambiguous.
- Hard-rejects hallucinated "No mention of Logan" summaries.
- Supports selective regeneration (`--retag-truncated`) of all v1 tags generated from clipped input.
- Writes atomically ONLY to public/logan_mentions/ai_tags.json (and updates manifest counter).
"""

from __future__ import annotations

import argparse
import json
import os
import re
import sys
import time
import urllib.error
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Set, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = Path(__file__).resolve().parent
for _p in (str(ROOT_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from build_logan_mentions import (
    DEFAULT_EPISODES_DIR,
    DEFAULT_LOGAN_PATTERN,
    DEFAULT_OUT_DIR,
    atomic_write_json,
    extract_centered_excerpt,
)
from gemini_decisions_client import (
    _load_dotenv_value,
    build_input_blocks,
    call_gemini_decisions,
    get_choice,
    load_gemini_api_key,
)
from resolve_archive_speakers import is_generic_speaker

TAG_SCHEMA_VERSION = 2
ALLOWED_FREE_MODELS = {"mercury-3", "gemini-decision-1"}

VALID_RELATIONS = {"about_logan", "to_logan", "passing_greeting", "self_reference"}
VALID_TONES = {"accusation", "support", "gossip", "claim_or_story", "casual_neutral"}
VALID_REF_TYPES = {
    "direct_logan",
    "another_logan",
    "quote_readback",
    "ambiguous",
    "possible_asr_error",
}
VALID_CATEGORIES = {
    "allegation_accusation",
    "criticism_attack",
    "defense_support",
    "past_events",
    "relationships_people",
    "contradiction_shift",
    "neutral_incidental",
}

INVALID_SUMMARY_PATTERNS = (
    "no mention of logan",
    "does not mention logan",
    "doesn't mention logan",
    "logan is not mentioned",
    "not mentioned in this excerpt",
    "not mentioned in the excerpt",
    "does not refer to logan",
    "no reference to logan",
)

QUOTA_EXHAUSTED_TOKENS = (
    "insufficient_quota",
    "quota exceeded",
    "out of credits",
    "credit balance",
    "billing",
    "payment required",
    "limit exceeded",
)

LOGAN_RE = re.compile(DEFAULT_LOGAN_PATTERN, re.IGNORECASE)


class FreeQuotaExhaustedError(RuntimeError):
    """Raised when free provider credits/quota are exhausted so tagging pauses instead of paying."""


def load_inception_key() -> str:
    val = _load_dotenv_value(("INCEPTION_API_KEY", "DIRECTOR_API_KEY"), repo_root=ROOT_DIR)
    if val:
        return val
    return (os.environ.get("INCEPTION_API_KEY") or os.environ.get("DIRECTOR_API_KEY") or "").strip()


def load_ai_tags_store(out_dir: Path = DEFAULT_OUT_DIR) -> Dict[str, Any]:
    path = out_dir / "ai_tags.json"
    if path.exists():
        try:
            raw = json.loads(path.read_text(encoding="utf-8"))
            if isinstance(raw, dict) and isinstance(raw.get("tags"), dict):
                return raw
            if isinstance(raw, dict):
                return {"version": TAG_SCHEMA_VERSION, "updated_at": "", "tags": raw}
        except Exception:
            pass
    return {"version": TAG_SCHEMA_VERSION, "updated_at": "", "tags": {}}


def is_invalid_summary(summary: str) -> bool:
    low = (summary or "").strip().lower()
    if not low:
        return False
    return any(pat in low for pat in INVALID_SUMMARY_PATTERNS)


def build_hit_key_index(tags_map: Dict[str, Dict[str, Any]]) -> Dict[str, str]:
    """Maps member hit keys ('{tag}:{start_ms}') -> thread_id for regroup-safe lookup."""
    idx: Dict[str, str] = {}
    for tid, entry in tags_map.items():
        if not isinstance(entry, dict):
            continue
        for hk in entry.get("hk") or []:
            idx[str(hk)] = tid
    return idx


def is_thread_already_tagged(
    thread: Dict[str, Any],
    tags_map: Dict[str, Dict[str, Any]],
    hit_key_idx: Dict[str, str],
) -> bool:
    tid = str(thread.get("id") or "")
    if tid in tags_map:
        return True
    for h in thread.get("h") or []:
        if str(h.get("k") or "") in hit_key_idx:
            return True
    return False


def _load_all_threads_from_shards(out_dir: Path) -> Tuple[Dict[str, Any], List[Dict[str, Any]]]:
    manifest_path = out_dir / "manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"Missing {manifest_path}. Run build_logan_mentions.py first.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    all_threads: List[Dict[str, Any]] = []
    seen_files: Set[str] = set()
    for m_info in manifest.get("months") or []:
        files = m_info.get("files") or ([m_info["file"]] if m_info.get("file") else [])
        for fname in files:
            if fname in seen_files:
                continue
            seen_files.add(fname)
            shard_path = out_dir / fname
            if not shard_path.exists():
                continue
            rows = json.loads(shard_path.read_text(encoding="utf-8"))
            if isinstance(rows, list):
                all_threads.extend(rows)
    return manifest, all_threads


def _load_episode_segments_cached(
    ep_tag: str,
    episodes_dir: Path,
    cache: Dict[str, List[Dict[str, Any]]],
) -> List[Dict[str, Any]]:
    if ep_tag in cache:
        return cache[ep_tag]
    ep_path = episodes_dir / f"{ep_tag}.json"
    segs: List[Dict[str, Any]] = []
    if ep_path.is_file():
        try:
            data = json.loads(ep_path.read_text(encoding="utf-8"))
            if isinstance(data, dict) and isinstance(data.get("segments"), list):
                segs = data["segments"]
        except Exception:
            segs = []
    # Keep bounded memory (~24 episodes cached at a time)
    if len(cache) >= 24:
        cache.clear()
    cache[ep_tag] = segs
    return segs


def find_truncated_or_broken_threads(
    out_dir: Path,
    tags_map: Dict[str, Dict[str, Any]],
    *,
    episodes_dir: Path = DEFAULT_EPISODES_DIR,
) -> List[Dict[str, Any]]:
    """
    Identifies every already-tagged thread whose cached v1 summary was either:
      1) Explicitly broken ("No mention of Logan" etc.), OR
      2) Generated by v1 (missing v >= 2) from truncated input:
         - any hit's original episode text was >260 chars (v1 blindly sliced [:260]),
         - or the word "Logan" occurred past char 255 in the original segment,
         - or the thread had >8 hits (v1 sliced [:8]).
    Unaffected v1 entries are left untouched.
    """
    _, all_threads = _load_all_threads_from_shards(out_dir)
    hit_key_idx = build_hit_key_index(tags_map)
    ep_cache: Dict[str, List[Dict[str, Any]]] = {}
    affected: List[Dict[str, Any]] = []

    for th in all_threads:
        if th.get("sf") or th.get("gr"):
            continue
        tid = str(th.get("id") or "")
        matched_tid = tid if tid in tags_map else None
        if not matched_tid:
            for h in th.get("h") or []:
                cand = hit_key_idx.get(str(h.get("k") or ""))
                if cand and cand in tags_map:
                    matched_tid = cand
                    break
        if not matched_tid:
            continue

        tag = tags_map[matched_tid]
        if not isinstance(tag, dict):
            continue

        # Already upgraded to v2 and summary is valid -> keep
        if int(tag.get("v") or 1) >= TAG_SCHEMA_VERSION and not is_invalid_summary(str(tag.get("s") or "")):
            continue

        if is_invalid_summary(str(tag.get("s") or "")):
            affected.append(th)
            continue

        hits = th.get("h") or []
        if len(hits) > 8:
            affected.append(th)
            continue

        needs_retag = False
        for h in hits[:8]:
            # If builder recorded full length > 260, or excerpt itself > 260, or match offset >= 255
            if int(h.get("fl") or 0) > 260 or len(str(h.get("tx") or "")) > 260 or int(h.get("co") or 0) >= 255:
                needs_retag = True
                break
            # Cross-check raw episode segment length if available (handles rebuilt v2 threads accurately)
            segs = _load_episode_segments_cached(str(th.get("ep") or ""), episodes_dir, ep_cache)
            seg_i = int(h.get("i") or -1)
            if 0 <= seg_i < len(segs) and isinstance(segs[seg_i], dict):
                raw_txt = str(segs[seg_i].get("text") or "").strip()
                if len(raw_txt) > 260:
                    needs_retag = True
                    break
                m = LOGAN_RE.search(raw_txt)
                if m and m.start() >= 255:
                    needs_retag = True
                    break

        if needs_retag:
            affected.append(th)

    return affected


def select_priority_threads(
    out_dir: Path,
    *,
    wave: str = "all",
    tags_map: Dict[str, Dict[str, Any]],
    limit: int = 0,
    retag_truncated: bool = False,
    episodes_dir: Path = DEFAULT_EPISODES_DIR,
) -> List[Dict[str, Any]]:
    if retag_truncated:
        affected = find_truncated_or_broken_threads(out_dir, tags_map, episodes_dir=episodes_dir)
        # Prioritize Not in Speaker List first, then named speakers, then rest
        def _prio(th: Dict[str, Any]) -> Tuple[int, str, float]:
            r = th.get("r")
            rank = 0 if r == "absent_named_roster" else (1 if r == "unidentified_roster" else 2)
            return (rank, str(th.get("p") or ""), float(th.get("s") or 0.0))

        affected.sort(key=_prio)
        return affected[:limit] if (limit and limit > 0) else affected

    _, all_threads = _load_all_threads_from_shards(out_dir)
    hit_key_idx = build_hit_key_index(tags_map)

    wave1: List[Dict[str, Any]] = []
    wave2: List[Dict[str, Any]] = []
    wave3: List[Dict[str, Any]] = []

    for th in all_threads:
        if th.get("sf") or th.get("gr"):
            continue
        if is_thread_already_tagged(th, tags_map, hit_key_idx):
            continue
        r = th.get("r")
        spks = th.get("sp") or []
        has_named_non_logan = any(
            not is_generic_speaker(sp) and "logan" not in str(sp).lower() for sp in spks
        )
        if r == "absent_named_roster":
            wave1.append(th)
        elif has_named_non_logan:
            wave2.append(th)
        else:
            wave3.append(th)

    if wave == "wave1":
        selected = wave1
    elif wave == "wave2":
        selected = wave2
    elif wave == "wave3":
        selected = wave3
    elif wave == "priority":
        selected = wave1 + wave2
    else:
        selected = wave1 + wave2 + wave3

    if limit and limit > 0:
        selected = selected[:limit]
    return selected


def _format_thread_snippet(
    thread: Dict[str, Any],
    ep_meta: Dict[str, Any],
    *,
    episodes_dir: Optional[Path] = DEFAULT_EPISODES_DIR,
    ep_cache: Optional[Dict[str, List[Dict[str, Any]]]] = None,
) -> str:
    """
    Formats a rich, centered conversational excerpt for AI classification:
    - Always centers around the actual 'Logan' match (700-char AI window; never blind [:260]).
    - Includes surrounding before/after turns (`px`/`nx`).
    - Dynamically expands to ±4 surrounding episode segments (read-only) when the thread
      is brief (<240 chars) so the AI understands what is being discussed.
    """
    title = str(ep_meta.get("t") or thread.get("ep") or "")[:90]
    room = thread.get("r") or "logan_present"
    hits = thread.get("h") or []

    # Prepare centered hit lines
    hit_lines: List[str] = []
    total_hit_chars = 0
    for h in hits[:10]:
        spk = str(h.get("sp") or "Unknown")
        raw_txt = str(h.get("tx") or "").strip()

        # If hit was trimmed in shard and raw episode is available, give AI a generous 700-char centered window
        if h.get("fl") and episodes_dir is not None and ep_cache is not None:
            segs = _load_episode_segments_cached(str(thread.get("ep") or ""), episodes_dir, ep_cache)
            seg_i = int(h.get("i") or -1)
            if 0 <= seg_i < len(segs) and isinstance(segs[seg_i], dict):
                full_seg_txt = str(segs[seg_i].get("text") or "").strip()
                co = int(h.get("co") or 0)
                m = LOGAN_RE.search(full_seg_txt, max(0, co - 10)) or LOGAN_RE.search(full_seg_txt)
                if m:
                    raw_txt, _ = extract_centered_excerpt(full_seg_txt, m.start(), m.end(), target_chars=700)

        # Guarantee the Logan match is present inside our window even for legacy shards
        m_local = LOGAN_RE.search(raw_txt)
        if m_local and len(raw_txt) > 760:
            raw_txt, _ = extract_centered_excerpt(raw_txt, m_local.start(), m_local.end(), target_chars=700)

        total_hit_chars += len(raw_txt)
        hit_lines.append(f"[MATCH] {spk}: {raw_txt}")

    prev_lines: List[str] = [
        f"[BEFORE] {ln.get('sp', 'Unknown')}: {str(ln.get('tx') or '').strip()[:260]}"
        for ln in (thread.get("px") or [])
    ]
    next_lines: List[str] = [
        f"[AFTER] {ln.get('sp', 'Unknown')}: {str(ln.get('tx') or '').strip()[:260]}"
        for ln in (thread.get("nx") or [])
    ]

    # Dynamic expansion: if the snippet is very short or lacks surrounding context, pull ±4 lines read-only
    if (total_hit_chars < 240 or (not prev_lines and not next_lines)) and hits and episodes_dir is not None and ep_cache is not None:
        segs = _load_episode_segments_cached(str(thread.get("ep") or ""), episodes_dir, ep_cache)
        if segs:
            first_i = min(int(h.get("i") or 0) for h in hits)
            last_i = max(int(h.get("i") or 0) for h in hits)
            exp_prev: List[str] = []
            for idx in range(max(0, first_i - 4), first_i):
                seg = segs[idx]
                if isinstance(seg, dict) and str(seg.get("text") or "").strip():
                    exp_prev.append(
                        f"[BEFORE] {seg.get('speaker', 'Unknown')}: {str(seg.get('text') or '').strip()[:240]}"
                    )
            exp_next: List[str] = []
            for idx in range(last_i + 1, min(len(segs), last_i + 5)):
                seg = segs[idx]
                if isinstance(seg, dict) and str(seg.get("text") or "").strip():
                    exp_next.append(
                        f"[AFTER] {seg.get('speaker', 'Unknown')}: {str(seg.get('text') or '').strip()[:240]}"
                    )
            if len(exp_prev) > len(prev_lines):
                prev_lines = exp_prev
            if len(exp_next) > len(next_lines):
                next_lines = exp_next

    combined = " | ".join(prev_lines + hit_lines + next_lines)
    return f"ID={thread['id']} | ROOM={room} | EP={title} | EXCERPT={combined}"


def _extract_json_array(raw_text: str) -> List[Dict[str, Any]]:
    text = (raw_text or "").strip()
    if text.startswith("```"):
        text = re.sub(r"^```(?:json)?\s*", "", text)
        text = re.sub(r"\s*```$", "", text)
    try:
        parsed = json.loads(text)
        if isinstance(parsed, list):
            return [x for x in parsed if isinstance(x, dict)]
        if isinstance(parsed, dict):
            for key in ("items", "results", "threads", "tags"):
                if isinstance(parsed.get(key), list):
                    return [x for x in parsed[key] if isinstance(x, dict)]
    except Exception:
        pass
    m = re.search(r"\[.*\]", text, re.DOTALL)
    if m:
        try:
            parsed = json.loads(m.group(0))
            if isinstance(parsed, list):
                return [x for x in parsed if isinstance(x, dict)]
        except Exception:
            pass
    # Salvage individual valid JSON objects even if outer array was truncated
    salvaged: List[Dict[str, Any]] = []
    for obj_m in re.finditer(r"\{[^{}]*\"id\"\s*:\s*\"[^\"]+\"[^{}]*\}", text):
        try:
            obj = json.loads(obj_m.group(0))
            if isinstance(obj, dict) and obj.get("id"):
                salvaged.append(obj)
        except Exception:
            continue
    return salvaged


def _normalize_categories(raw_cats: Any, tone: str) -> List[str]:
    cats: List[str] = []
    if isinstance(raw_cats, list):
        for item in raw_cats:
            val = str(item or "").strip().lower()
            if val in VALID_CATEGORIES and val not in cats:
                cats.append(val)
    elif isinstance(raw_cats, str):
        for part in re.split(r"[,;|]+", raw_cats):
            val = part.strip().lower()
            if val in VALID_CATEGORIES and val not in cats:
                cats.append(val)
    if not cats:
        # Sensible deterministic fallback from tone
        tone_map = {
            "accusation": ["allegation_accusation"],
            "support": ["defense_support"],
            "gossip": ["relationships_people"],
            "claim_or_story": ["past_events"],
            "casual_neutral": ["neutral_incidental"],
        }
        cats = tone_map.get(tone, ["neutral_incidental"])
    return cats[:4]


def _derive_tone_from_categories(raw_tone: str, cats: List[str]) -> str:
    if raw_tone in VALID_TONES:
        return raw_tone
    if "allegation_accusation" in cats or "criticism_attack" in cats:
        return "accusation"
    if "defense_support" in cats:
        return "support"
    if "contradiction_shift" in cats or "past_events" in cats:
        return "claim_or_story"
    if "relationships_people" in cats:
        return "gossip"
    return "casual_neutral"


def _check_quota_error(http_code: int, body_text: str) -> None:
    low = (body_text or "").lower()
    if http_code in (402, 403) or any(tok in low for tok in QUOTA_EXHAUSTED_TOKENS):
        raise FreeQuotaExhaustedError(
            f"Free provider capacity/quota appears exhausted (HTTP {http_code}): {body_text[:220]}"
        )


def tag_batch_mercury(
    batch: List[Dict[str, Any]],
    episodes_meta: Dict[str, Dict[str, Any]],
    api_key: str,
    *,
    episodes_dir: Optional[Path] = DEFAULT_EPISODES_DIR,
    ep_cache: Optional[Dict[str, List[Dict[str, Any]]]] = None,
) -> Tuple[Dict[str, Dict[str, Any]], Dict[str, str]]:
    """
    Calls free Mercury-3 (`mercury-3`, strict $0 free-credit tier) to classify a batch of threads.
    Returns (tagged_dict, rate_limit_headers).
    """
    model_name = "mercury-3"
    assert model_name in ALLOWED_FREE_MODELS, f"Refusing non-free model: {model_name}"

    base_url = os.environ.get("INCEPTION_BASE_URL", "https://api.inceptionlabs.ai/v1").rstrip("/")
    url = f"{base_url}/chat/completions"

    snippets = "\n".join(
        _format_thread_snippet(
            th,
            episodes_meta.get(th["ep"], {}),
            episodes_dir=episodes_dir,
            ep_cache=ep_cache,
        )
        for th in batch
    )
    prompt = (
        "Analyze each Twitter Space conversation excerpt containing a [MATCH] mentioning 'Logan'. "
        "Return ONLY a valid JSON object with a single key \"items\" containing one object per input ID:\n"
        '{\n'
        '  "items": [{\n'
        '    "id": "exact input ID verbatim",\n'
        '    "relation": "about_logan|to_logan|passing_greeting|self_reference",\n'
        '    "tone": "accusation|support|gossip|claim_or_story|casual_neutral",\n'
        '    "ref_type": "direct_logan|another_logan|quote_readback|ambiguous|possible_asr_error",\n'
        '    "categories": ["one or more of: allegation_accusation, criticism_attack, defense_support, past_events, relationships_people, contradiction_shift, neutral_incidental"],\n'
        '    "summary": "1 concise neutral plain-English sentence (<=155 chars) naming WHO spoke and what was actually said about Logan (empty string only if pure passing greeting)"\n'
        '  }]\n'
        '}\n'
        "Strict investigative rules:\n"
        "- Every excerpt contains [MATCH] with 'Logan' — NEVER say 'No mention of Logan' or 'Logan is not mentioned'.\n"
        "- Always attribute statements to the speaker (e.g. 'Angela claims...', 'Speaker 2 defends...').\n"
        "- Never present allegations as proven facts; use neutral wording ('alleges', 'claims', 'says', 'recounts').\n"
        "- Preserve uncertainty if context is unclear or could refer to a different Logan (e.g. Logan Paul, another user) or a transcription error.\n"
        "- Allow multiple investigative categories when warranted (e.g. ['allegation_accusation', 'past_events']).\n\n"
        f"EXCERPTS:\n{snippets}"
    )

    payload = {
        "model": model_name,
        "temperature": 0.5,
        "max_completion_tokens": 8192,
        "reasoning_effort": "low",
        "response_format": {"type": "json_object"},
        "messages": [
            {"role": "system", "content": 'Return strictly valid JSON matching {"items": [...]}.'},
            {"role": "user", "content": prompt},
        ],
    }
    req = urllib.request.Request(
        url,
        data=json.dumps(payload).encode("utf-8"),
        headers={
            "Content-Type": "application/json",
            "Authorization": f"Bearer {api_key}",
            "User-Agent": "SpacePipe-LoganTagger/2.0",
        },
        method="POST",
    )

    last_err: Optional[Exception] = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                hdrs = {
                    k.lower(): v
                    for k, v in resp.headers.items()
                    if "rate" in k.lower() or "limit" in k.lower() or "remain" in k.lower() or "retry" in k.lower()
                }
                body = json.loads(resp.read().decode("utf-8"))
            content = (((body.get("choices") or [{}])[0].get("message") or {}).get("content") or "")
            rows = _extract_json_array(content)
            out: Dict[str, Dict[str, Any]] = {}
            by_id = {th["id"]: th for th in batch}
            now_iso = datetime.now(timezone.utc).isoformat()
            for row in rows:
                tid = str(row.get("id") or "").strip()
                if tid not in by_id:
                    continue
                rel = str(row.get("relation") or "about_logan").strip().lower()
                if rel not in VALID_RELATIONS:
                    rel = "about_logan"
                raw_tone = str(row.get("tone") or "").strip().lower()
                cats = _normalize_categories(row.get("categories"), raw_tone)
                tone = _derive_tone_from_categories(raw_tone, cats)
                ref_type = str(row.get("ref_type") or "direct_logan").strip().lower()
                if ref_type not in VALID_REF_TYPES:
                    ref_type = "direct_logan"
                summary = str(row.get("summary") or "").strip()[:160]
                if rel == "passing_greeting":
                    summary = ""
                if is_invalid_summary(summary):
                    # Hard-reject hallucinated "No mention of Logan" responses instead of caching garbage
                    continue
                out[tid] = {
                    "v": TAG_SCHEMA_VERSION,
                    "r": rel,
                    "t": tone,
                    "ref": ref_type,
                    "c": cats,
                    "s": summary,
                    "hk": [h["k"] for h in (by_id[tid].get("h") or [])],
                    "m": model_name,
                    "at": now_iso,
                }
            return out, hdrs
        except urllib.error.HTTPError as exc:
            last_err = exc
            body_text = ""
            try:
                body_text = exc.read().decode("utf-8", errors="ignore")
            except Exception:
                pass
            _check_quota_error(exc.code, body_text)
            if exc.code in (429, 500, 502, 503, 504) and attempt < 2:
                retry_after = (exc.headers or {}).get("Retry-After") if getattr(exc, "headers", None) else None
                delay = 3.0 * (attempt + 1)
                if retry_after:
                    try:
                        delay = max(1.0, min(30.0, float(retry_after)))
                    except ValueError:
                        pass
                time.sleep(delay)
                continue
            raise
        except FreeQuotaExhaustedError:
            raise
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise
    if last_err:
        raise last_err
    return {}, {}


def tag_thread_gemini_decision(
    thread: Dict[str, Any],
    ep_meta: Dict[str, Any],
    gemini_key: str,
    *,
    episodes_dir: Optional[Path] = DEFAULT_EPISODES_DIR,
    ep_cache: Optional[Dict[str, List[Dict[str, Any]]]] = None,
) -> Optional[Dict[str, Any]]:
    """
    $0 gemini-decision-1 fallback classifier using the verified lowercase
    `choice` + `instructions` + `criteria` schema from gemini_decisions_client.py.
    """
    snippet = _format_thread_snippet(thread, ep_meta, episodes_dir=episodes_dir, ep_cache=ep_cache)
    blocks = build_input_blocks(
        f"Classify this Twitter Space conversation excerpt mentioning 'Logan'.\n{snippet}"
    )
    answers = call_gemini_decisions(
        input_blocks=blocks,
        questions={
            "relation": {
                "type": "choice",
                "instructions": "How does the speaker relate to Logan in the [MATCH] lines?",
                "criteria": {
                    "about_logan": "Speaker talks ABOUT Logan in third person (claims, stories, opinions, accusations, defense, gossip).",
                    "to_logan": "Speaker addresses Logan directly as a participant in the conversation.",
                    "passing_greeting": "Purely a brief greeting, shout-out, thanks, or mic check with no substantive content.",
                    "self_reference": "Logan is referring to himself.",
                },
            },
            "category": {
                "type": "choice",
                "instructions": "What is the primary investigative nature of what is being said?",
                "criteria": {
                    "allegation_accusation": "Speaker makes an accusation or alleges misconduct/wrongdoing involving Logan.",
                    "criticism_attack": "Speaker criticizes, insults, or personally attacks Logan.",
                    "defense_support": "Speaker defends, praises, or supports Logan.",
                    "past_events": "Speaker recounts or discusses past events, history, or earlier Spaces involving Logan.",
                    "relationships_people": "Speaker discusses Logan's relationships, friendships, or connections to other people.",
                    "contradiction_shift": "Speaker highlights a contradiction, inconsistency, or changing story.",
                    "neutral_incidental": "Casual, administrative, or incidental mention with no investigative significance.",
                },
            },
            "ref_type": {
                "type": "choice",
                "instructions": "Who or what does the word 'Logan' appear to refer to?",
                "criteria": {
                    "direct_logan": "Directly refers to Logan Black (the host/archivist).",
                    "another_logan": "Clearly refers to a different person named Logan (e.g. Logan Paul, another guest).",
                    "quote_readback": "Speaker is reading a message, tweet, or quoting someone else.",
                    "ambiguous": "Unclear from context which Logan or what is meant.",
                    "possible_asr_error": "Likely a speech-to-text mishearing rather than the name Logan.",
                },
            },
        },
        api_key=gemini_key,
    )
    if not isinstance(answers, dict):
        return None
    rel, _ = get_choice(answers, "relation", "about_logan")
    cat, _ = get_choice(answers, "category", "neutral_incidental")
    ref_type, _ = get_choice(answers, "ref_type", "direct_logan")

    if rel not in VALID_RELATIONS:
        rel = "about_logan"
    cats = _normalize_categories([cat], "casual_neutral")
    tone = _derive_tone_from_categories("", cats)
    if ref_type not in VALID_REF_TYPES:
        ref_type = "direct_logan"

    return {
        "v": TAG_SCHEMA_VERSION,
        "r": rel,
        "t": tone,
        "ref": ref_type,
        "c": cats,
        "s": "",
        "hk": [h["k"] for h in (thread.get("h") or [])],
        "m": "gemini-decision-1",
        "at": datetime.now(timezone.utc).isoformat(),
    }


def save_progress(out_dir: Path, store: Dict[str, Any]) -> None:
    store["version"] = TAG_SCHEMA_VERSION
    store["updated_at"] = datetime.now(timezone.utc).isoformat()
    atomic_write_json(out_dir / "ai_tags.json", store, compact=True)
    manifest_path = out_dir / "manifest.json"
    if manifest_path.exists():
        try:
            manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
            manifest["ai_tagged_threads"] = len(store.get("tags") or {})
            atomic_write_json(manifest_path, manifest, compact=True)
        except Exception:
            pass


def run_smoke_test(
    *,
    out_dir: Path = DEFAULT_OUT_DIR,
    episodes_dir: Path = DEFAULT_EPISODES_DIR,
) -> Dict[str, Any]:
    """Live-verifies both free providers ($0 Mercury-3 and $0 gemini-decision-1) on 1 real thread."""
    manifest, all_threads = _load_all_threads_from_shards(out_dir)
    episodes_meta = manifest.get("episodes") or {}
    sample = next((t for t in all_threads if not t.get("sf") and not t.get("gr") and t.get("r") == "absent_named_roster"), all_threads[0])
    ep_cache: Dict[str, List[Dict[str, Any]]] = {}

    report: Dict[str, Any] = {"sample_id": sample["id"], "mercury_3": None, "gemini_decision_1": None}

    mercury_key = load_inception_key()
    if mercury_key:
        t0 = time.monotonic()
        try:
            res, hdrs = tag_batch_mercury(
                [sample], episodes_meta, mercury_key, episodes_dir=episodes_dir, ep_cache=ep_cache
            )
            report["mercury_3"] = {
                "ok": sample["id"] in res,
                "elapsed_sec": round(time.monotonic() - t0, 2),
                "rate_headers": hdrs,
                "result": res.get(sample["id"]),
            }
        except Exception as exc:
            report["mercury_3"] = {"ok": False, "error": str(exc)}
    else:
        report["mercury_3"] = {"ok": False, "error": "INCEPTION_API_KEY not found"}

    gemini_key = load_gemini_api_key(repo_root=ROOT_DIR)
    if gemini_key:
        t0 = time.monotonic()
        try:
            res_g = tag_thread_gemini_decision(
                sample, episodes_meta.get(sample["ep"], {}), gemini_key, episodes_dir=episodes_dir, ep_cache=ep_cache
            )
            report["gemini_decision_1"] = {
                "ok": res_g is not None,
                "elapsed_sec": round(time.monotonic() - t0, 2),
                "result": res_g,
            }
        except Exception as exc:
            report["gemini_decision_1"] = {"ok": False, "error": str(exc)}
    else:
        report["gemini_decision_1"] = {"ok": False, "error": "GEMINI_API_KEY not found"}

    print(json.dumps(report, indent=2, ensure_ascii=False))
    return report


def run_tagger(
    *,
    out_dir: Path = DEFAULT_OUT_DIR,
    episodes_dir: Path = DEFAULT_EPISODES_DIR,
    wave: str = "priority",
    batch_size: int = 8,
    limit: int = 0,
    dry_run: bool = False,
    retag_truncated: bool = False,
    provider: str = "auto",
) -> Dict[str, Any]:
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    episodes_meta = manifest.get("episodes") or {}
    store = load_ai_tags_store(out_dir)
    tags_map: Dict[str, Dict[str, Any]] = store.setdefault("tags", {})

    pending = select_priority_threads(
        out_dir,
        wave=wave,
        tags_map=tags_map,
        limit=limit,
        retag_truncated=retag_truncated,
        episodes_dir=episodes_dir,
    )
    mode_label = "RETAG-TRUNCATED" if retag_truncated else f"wave={wave}"
    print(
        f"[*] Logan AI Tagger ({mode_label}): {len(pending):,} threads queued "
        f"({len(tags_map):,} currently cached)."
    )
    if dry_run or not pending:
        return {"queued": len(pending), "tagged_now": 0, "total_cached": len(tags_map), "paused_quota": False}

    mercury_key = load_inception_key() if provider in ("auto", "mercury") else ""
    gemini_key = load_gemini_api_key(repo_root=ROOT_DIR) if provider in ("auto", "gemini") else ""
    if not mercury_key and not gemini_key:
        raise RuntimeError("No free provider key found (INCEPTION_API_KEY or GEMINI_API_KEY). Refusing paid fallback.")

    tagged_now = 0
    errors = 0
    paused_quota = False
    t0 = time.monotonic()
    ep_cache: Dict[str, List[Dict[str, Any]]] = {}

    if mercury_key:
        total_batches = (len(pending) + batch_size - 1) // batch_size
        for b_idx, start_i in enumerate(range(0, len(pending), batch_size), 1):
            batch = pending[start_i : start_i + batch_size]
            try:
                batch_out, _hdrs = tag_batch_mercury(
                    batch,
                    episodes_meta,
                    mercury_key,
                    episodes_dir=episodes_dir,
                    ep_cache=ep_cache,
                )
                tags_map.update(batch_out)
                tagged_now += len(batch_out)
                errors = 0
            except FreeQuotaExhaustedError as qexc:
                paused_quota = True
                print(f"[!] PAUSED (Free quota exhausted — will NOT switch to paid model): {qexc}", flush=True)
                save_progress(out_dir, store)
                break
            except Exception as exc:
                # If a multi-item batch hits HTTP 400 (often 1 raw line triggering Mercury's input filter),
                # isolate and retry each item individually, falling back to $0 gemini-decision-1 if needed.
                if "400" in str(exc) and len(batch) > 1:
                    print(f"[!] Batch {b_idx}/{total_batches} hit HTTP 400 — retrying {len(batch)} items individually...", flush=True)
                    for single in batch:
                        try:
                            one_out, _ = tag_batch_mercury(
                                [single], episodes_meta, mercury_key, episodes_dir=episodes_dir, ep_cache=ep_cache
                            )
                            if one_out:
                                tags_map.update(one_out)
                                tagged_now += len(one_out)
                                continue
                        except FreeQuotaExhaustedError as qexc:
                            paused_quota = True
                            print(f"[!] PAUSED (Free quota exhausted): {qexc}", flush=True)
                            save_progress(out_dir, store)
                            break
                        except Exception:
                            pass
                        # Fallback to $0 gemini-decision-1 for any single item rejected by Mercury
                        if gemini_key:
                            res_g = tag_thread_gemini_decision(
                                single, episodes_meta.get(single["ep"], {}), gemini_key, episodes_dir=episodes_dir, ep_cache=ep_cache
                            )
                            if res_g:
                                tags_map[single["id"]] = res_g
                                tagged_now += 1
                    if paused_quota:
                        break
                    errors = 0
                else:
                    errors += 1
                    print(f"[!] Batch {b_idx}/{total_batches} error: {exc}", flush=True)
                    if errors >= 6:
                        print("[!] Stopping cleanly after 6 consecutive errors; progress saved.", flush=True)
                        break
            if b_idx % 2 == 0 or b_idx == total_batches:
                save_progress(out_dir, store)
                elapsed = time.monotonic() - t0
                print(
                    f"  [Batch {b_idx}/{total_batches}] +{tagged_now:,} tagged "
                    f"(total cached: {len(tags_map):,}, elapsed: {elapsed:.1f}s)",
                    flush=True,
                )
            # Gentle pacing to stay comfortably under free rate limits
            if b_idx < total_batches:
                time.sleep(0.35)
    else:
        for idx, th in enumerate(pending, 1):
            res = tag_thread_gemini_decision(
                th,
                episodes_meta.get(th["ep"], {}),
                gemini_key,
                episodes_dir=episodes_dir,
                ep_cache=ep_cache,
            )
            if res:
                tags_map[th["id"]] = res
                tagged_now += 1
            if idx % 15 == 0 or idx == len(pending):
                save_progress(out_dir, store)
                print(f"  [Gemini Decisions {idx}/{len(pending)}] +{tagged_now:,} tagged", flush=True)

    save_progress(out_dir, store)
    print(
        f"[✓] Logan AI tagging finished: +{tagged_now:,} updated, {len(tags_map):,} total cached"
        f"{' (paused on free quota limit)' if paused_quota else ''}."
    )
    return {
        "queued": len(pending),
        "tagged_now": tagged_now,
        "total_cached": len(tags_map),
        "paused_quota": paused_quota,
    }


def main() -> None:
    parser = argparse.ArgumentParser(description="Free $0 resumable investigative AI tagger for Logan Mentions.")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--episodes-dir", type=Path, default=DEFAULT_EPISODES_DIR)
    parser.add_argument("--wave", choices=["wave1", "wave2", "wave3", "priority", "all"], default="priority")
    parser.add_argument("--batch-size", type=int, default=8)
    parser.add_argument("--limit", type=int, default=0, help="Max threads to tag in this run (0 = no limit).")
    parser.add_argument("--dry-run", action="store_true")
    parser.add_argument("--retag-truncated", action="store_true", help="Regenerate only v1 tags affected by truncation or broken summaries.")
    parser.add_argument("--smoke-test", action="store_true", help="Live-test 1 item against Mercury-3 and gemini-decision-1.")
    parser.add_argument("--provider", choices=["auto", "mercury", "gemini"], default="auto")
    args = parser.parse_args()

    if args.smoke_test:
        run_smoke_test(out_dir=args.out_dir, episodes_dir=args.episodes_dir)
        return

    run_tagger(
        out_dir=args.out_dir,
        episodes_dir=args.episodes_dir,
        wave=args.wave,
        batch_size=args.batch_size,
        limit=args.limit,
        dry_run=args.dry_run,
        retag_truncated=args.retag_truncated,
        provider=args.provider,
    )


if __name__ == "__main__":
    main()
