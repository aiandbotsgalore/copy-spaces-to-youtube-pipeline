#!/usr/bin/env python3
"""
scripts/tag_logan_mentions.py

Resumable $0 background AI tagger for the Logan Mentions timeline (`public/logan_mentions/`).
Uses free Inception Labs Mercury-3 (or $0 gemini-decision-1 fallback) in batches to tag
substantive Mention Threads with:
  - r (relation): "about_logan" | "to_logan" | "passing_greeting" | "self_reference"
  - t (tone):     "accusation" | "support" | "gossip" | "claim_or_story" | "casual_neutral"
  - s (summary):  1-line plain-English summary of what was said about Logan (<=140 chars)
  - hk:           list of member hit keys ("{tag}:{start_ms}") for regroup-safe lookup

Writes atomically ONLY to public/logan_mentions/ai_tags.json (and updates manifest counter).
Never modifies raw transcripts or THE PAPER TRAIL files.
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
from typing import Any, Dict, List, Optional, Tuple

ROOT_DIR = Path(__file__).resolve().parent.parent
SCRIPTS_DIR = Path(__file__).resolve().parent
for _p in (str(ROOT_DIR), str(SCRIPTS_DIR)):
    if _p not in sys.path:
        sys.path.insert(0, _p)

from build_logan_mentions import DEFAULT_OUT_DIR, atomic_write_json
from gemini_decisions_client import (
    _load_dotenv_value,
    build_input_blocks,
    call_gemini_decisions,
    get_choice,
    load_gemini_api_key,
)
from resolve_archive_speakers import is_generic_speaker

VALID_RELATIONS = {"about_logan", "to_logan", "passing_greeting", "self_reference"}
VALID_TONES = {"accusation", "support", "gossip", "claim_or_story", "casual_neutral"}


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
                return {"version": 1, "updated_at": "", "tags": raw}
        except Exception:
            pass
    return {"version": 1, "updated_at": "", "tags": {}}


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


def select_priority_threads(
    out_dir: Path,
    *,
    wave: str = "all",
    tags_map: Dict[str, Dict[str, Any]],
    limit: int = 0,
) -> List[Dict[str, Any]]:
    manifest_path = out_dir / "manifest.json"
    if not manifest_path.exists():
        raise FileNotFoundError(f"Missing {manifest_path}. Run build_logan_mentions.py first.")
    manifest = json.loads(manifest_path.read_text(encoding="utf-8"))
    hit_key_idx = build_hit_key_index(tags_map)

    wave1: List[Dict[str, Any]] = []
    wave2: List[Dict[str, Any]] = []
    wave3: List[Dict[str, Any]] = []

    seen_files: set[str] = set()
    for m_info in manifest.get("months") or []:
        files = m_info.get("files") or ([m_info["file"]] if m_info.get("file") else [])
        for fname in files:
            if fname in seen_files:
                continue
            seen_files.add(fname)
            shard_path = out_dir / fname
            if not shard_path.exists():
                continue
            threads = json.loads(shard_path.read_text(encoding="utf-8"))
            for th in threads:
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


def _format_thread_snippet(thread: Dict[str, Any], ep_meta: Dict[str, Any]) -> str:
    title = str(ep_meta.get("t") or thread.get("ep") or "")[:90]
    room = thread.get("r") or "logan_present"
    lines = []
    for h in (thread.get("h") or [])[:8]:
        spk = str(h.get("sp") or "Unknown")
        txt = str(h.get("tx") or "").strip()[:260]
        lines.append(f"{spk}: {txt}")
    joined = " | ".join(lines)
    return f"ID={thread['id']} | ROOM={room} | EP={title} | LINES={joined}"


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
    # Salvage individual valid JSON objects even if the array was truncated or wrapped
    salvaged: List[Dict[str, Any]] = []
    for obj_m in re.finditer(r"\{[^{}]*\"id\"\s*:\s*\"[^\"]+\"[^{}]*\}", text):
        try:
            obj = json.loads(obj_m.group(0))
            if isinstance(obj, dict) and obj.get("id"):
                salvaged.append(obj)
        except Exception:
            continue
    return salvaged


def tag_batch_mercury(
    batch: List[Dict[str, Any]],
    episodes_meta: Dict[str, Dict[str, Any]],
    api_key: str,
) -> Dict[str, Dict[str, Any]]:
    base_url = os.environ.get("INCEPTION_BASE_URL", "https://api.inceptionlabs.ai/v1").rstrip("/")
    url = f"{base_url}/chat/completions"

    snippets = "\n".join(
        _format_thread_snippet(th, episodes_meta.get(th["ep"], {})) for th in batch
    )
    prompt = (
        "Classify each Twitter Space excerpt mentioning 'Logan'. Return ONLY a valid JSON object "
        'with a single key "items" containing an array with one object per input ID, using exact keys:\n'
        '  {"items": [{"id": "...", "relation": "about_logan|to_logan|passing_greeting|self_reference", '
        '"tone": "accusation|support|gossip|claim_or_story|casual_neutral", '
        '"summary": "one short factual plain-English sentence (<=130 chars) of what was said about Logan, or empty string if passing greeting"}]}\n'
        "Rules:\n"
        "- Copy the exact ID string verbatim.\n"
        "- 'about_logan': speaker talks ABOUT Logan in third person (stories, claims, opinions, accusations, defense, gossip).\n"
        "- 'to_logan': speaker addresses Logan directly in conversation.\n"
        "- 'passing_greeting': purely 'hey Logan', 'thanks Logan', mic check, or filler.\n"
        "- Stay strictly factual to the quoted words; never invent motives.\n\n"
        f"EXCERPTS:\n{snippets}"
    )

    payload = {
        "model": "mercury-3",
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
            "User-Agent": "SpacePipe-LoganTagger/1.0",
        },
        method="POST",
    )

    last_err: Optional[Exception] = None
    for attempt in range(3):
        try:
            with urllib.request.urlopen(req, timeout=90) as resp:
                body = json.loads(resp.read().decode("utf-8"))
            content = (
                ((body.get("choices") or [{}])[0].get("message") or {}).get("content") or ""
            )
            rows = _extract_json_array(content)
            out: Dict[str, Dict[str, Any]] = {}
            by_id = {th["id"]: th for th in batch}
            now_iso = datetime.now(timezone.utc).isoformat()
            for row in rows:
                tid = str(row.get("id") or "").strip()
                if tid not in by_id:
                    continue
                rel = str(row.get("relation") or "about_logan").strip().lower()
                tone = str(row.get("tone") or "casual_neutral").strip().lower()
                if rel not in VALID_RELATIONS:
                    rel = "about_logan"
                if tone not in VALID_TONES:
                    tone = "casual_neutral"
                summary = str(row.get("summary") or "").strip()[:140]
                if rel == "passing_greeting":
                    summary = ""
                out[tid] = {
                    "r": rel,
                    "t": tone,
                    "s": summary,
                    "hk": [h["k"] for h in (by_id[tid].get("h") or [])],
                    "m": "mercury-3",
                    "at": now_iso,
                }
            return out
        except urllib.error.HTTPError as exc:
            last_err = exc
            if exc.code in (429, 500, 502, 503, 504) and attempt < 2:
                time.sleep(2.5 * (attempt + 1))
                continue
            raise
        except Exception as exc:
            last_err = exc
            if attempt < 2:
                time.sleep(2.0 * (attempt + 1))
                continue
            raise
    if last_err:
        raise last_err
    return {}


def tag_thread_gemini_decision(
    thread: Dict[str, Any],
    ep_meta: Dict[str, Any],
    gemini_key: str,
) -> Optional[Dict[str, Any]]:
    """$0 gemini-decision-1 fallback classifier when Mercury-3 is unavailable."""
    snippet = _format_thread_snippet(thread, ep_meta)
    blocks = build_input_blocks(
        f"Classify this Twitter Space excerpt mentioning 'Logan'.\n{snippet}"
    )
    answers = call_gemini_decisions(
        input_blocks=blocks,
        questions={
            "relation": {
                "type": "CHOICE",
                "prompt": "Is the speaker talking ABOUT Logan in third person, addressing Logan directly, or giving a passing greeting?",
                "options": ["about_logan", "to_logan", "passing_greeting", "self_reference"],
            },
            "tone": {
                "type": "CHOICE",
                "prompt": "Primary tone/topic of what is said about Logan.",
                "options": ["accusation", "support", "gossip", "claim_or_story", "casual_neutral"],
            },
        },
        api_key=gemini_key,
    )
    if not isinstance(answers, dict):
        return None
    rel, _ = get_choice(answers, "relation", "about_logan")
    tone, _ = get_choice(answers, "tone", "casual_neutral")
    if rel not in VALID_RELATIONS:
        rel = "about_logan"
    if tone not in VALID_TONES:
        tone = "casual_neutral"
    return {
        "r": rel,
        "t": tone,
        "s": "",
        "hk": [h["k"] for h in (thread.get("h") or [])],
        "m": "gemini-decision-1",
        "at": datetime.now(timezone.utc).isoformat(),
    }


def save_progress(out_dir: Path, store: Dict[str, Any]) -> None:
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


def run_tagger(
    *,
    out_dir: Path = DEFAULT_OUT_DIR,
    wave: str = "priority",
    batch_size: int = 15,
    limit: int = 0,
    dry_run: bool = False,
) -> Dict[str, Any]:
    manifest = json.loads((out_dir / "manifest.json").read_text(encoding="utf-8"))
    episodes_meta = manifest.get("episodes") or {}
    store = load_ai_tags_store(out_dir)
    tags_map: Dict[str, Dict[str, Any]] = store.setdefault("tags", {})

    pending = select_priority_threads(out_dir, wave=wave, tags_map=tags_map, limit=limit)
    print(f"[*] Logan AI Tagger (wave={wave}): {len(pending):,} untagged threads queued ({len(tags_map):,} already cached).")
    if dry_run or not pending:
        return {"queued": len(pending), "tagged_now": 0, "total_cached": len(tags_map)}

    mercury_key = load_inception_key()
    gemini_key = load_gemini_api_key(repo_root=ROOT_DIR)
    if not mercury_key and not gemini_key:
        raise RuntimeError("Neither INCEPTION_API_KEY nor GEMINI_API_KEY found in environment/.env.")

    tagged_now = 0
    errors = 0
    t0 = time.monotonic()

    if mercury_key:
        total_batches = (len(pending) + batch_size - 1) // batch_size
        for b_idx, start_i in enumerate(range(0, len(pending), batch_size), 1):
            batch = pending[start_i : start_i + batch_size]
            try:
                batch_out = tag_batch_mercury(batch, episodes_meta, mercury_key)
                tags_map.update(batch_out)
                tagged_now += len(batch_out)
            except Exception as exc:
                errors += 1
                print(f"[!] Batch {b_idx}/{total_batches} error: {exc}")
                if errors >= 8:
                    print("[!] Stopping early after 8 consecutive/repeated errors; progress saved.")
                    break
            if b_idx % 2 == 0 or b_idx == total_batches:
                save_progress(out_dir, store)
                elapsed = time.monotonic() - t0
                print(
                    f"  [Batch {b_idx}/{total_batches}] +{tagged_now:,} tagged "
                    f"(total cached: {len(tags_map):,}, elapsed: {elapsed:.1f}s)",
                    flush=True,
                )
    else:
        for idx, th in enumerate(pending, 1):
            res = tag_thread_gemini_decision(th, episodes_meta.get(th["ep"], {}), gemini_key)
            if res:
                tags_map[th["id"]] = res
                tagged_now += 1
            if idx % 20 == 0 or idx == len(pending):
                save_progress(out_dir, store)
                print(f"  [Gemini Decisions {idx}/{len(pending)}] +{tagged_now:,} tagged", flush=True)

    save_progress(out_dir, store)
    print(f"[✓] Logan AI tagging finished: +{tagged_now:,} newly tagged, {len(tags_map):,} total cached.")
    return {"queued": len(pending), "tagged_now": tagged_now, "total_cached": len(tags_map)}


def main() -> None:
    parser = argparse.ArgumentParser(description="Free $0 resumable AI tagger for Logan Mentions.")
    parser.add_argument("--out-dir", type=Path, default=DEFAULT_OUT_DIR)
    parser.add_argument("--wave", choices=["wave1", "wave2", "wave3", "priority", "all"], default="priority")
    parser.add_argument("--batch-size", type=int, default=15)
    parser.add_argument("--limit", type=int, default=0, help="Max threads to tag in this run (0 = no limit).")
    parser.add_argument("--dry-run", action="store_true")
    args = parser.parse_args()

    run_tagger(
        out_dir=args.out_dir,
        wave=args.wave,
        batch_size=args.batch_size,
        limit=args.limit,
        dry_run=args.dry_run,
    )


if __name__ == "__main__":
    main()
