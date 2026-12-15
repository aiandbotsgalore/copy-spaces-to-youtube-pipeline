#!/usr/bin/env python3
"""
scripts/sync_transcripts_to_d1.py

Incrementally synchronizes all episode transcripts (public/transcripts/episodes/*.json)
into one or more Cloudflare D1 shards (SQLite + FTS5) using block-indexed storage
so 2.27M+ spoken turns fit cleanly inside Cloudflare D1's 500 MB/DB Free Tier.

- Reads CF_D1_DATABASE_IDS (comma-separated shard UUIDs; falls back to CF_D1_DATABASE_ID).
- Initializes schema automatically on any empty shard when --init-schema is passed.
- Queries all shards for existing release_tag -> content_hash so unchanged episodes
  (such as all episodes already stored in DB1) are skipped immediately.
- Picks the first shard under 450 MB as the active write shard and omits the legacy
  text_blob column automatically on compact shards.
"""

from __future__ import annotations

import argparse
import hashlib
import json
import os
import re
import sys
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

import requests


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

EPISODES_DIR = Path("public/transcripts/episodes")
SUMMARY_INDEX_PATH = Path("public/transcripts/transcripts_summary_index.json")
SCHEMA_PATH = Path("cloudflare/search-worker/schema.sql")
SHARD_SOFT_CAP_BYTES = 450_000_000  # 450 MB safety threshold under 500 MB D1 Free Tier cap


def normalize_host_handle(raw: Optional[str]) -> str:
    if not raw:
        return ""
    s = str(raw).strip()
    if not s or s.lower() in ("null", "undefined", "unknown") or s.lower().startswith("unknown"):
        return ""
    m_paren = re.search(r"\(@([A-Za-z0-9_.\-]+)\)", s)
    if m_paren:
        return m_paren.group(1).strip()
    m_at = re.search(r"@([A-Za-z0-9_.\-]+)", s)
    if m_at:
        return m_at.group(1).strip()
    return s.lstrip("@").strip()


def load_summary_map() -> Dict[str, Dict[str, Any]]:
    if not SUMMARY_INDEX_PATH.exists():
        return {}
    try:
        raw = json.loads(SUMMARY_INDEX_PATH.read_text(encoding="utf-8"))
        eps = raw if isinstance(raw, list) else raw.get("episodes", [])
        return {
            str(ep.get("release_tag")): ep
            for ep in eps
            if isinstance(ep, dict) and ep.get("release_tag")
        }
    except Exception:
        return {}


def parse_episode_turns(ep_path: Path) -> List[Tuple[str, float, Optional[float], str]]:
    raw = json.loads(ep_path.read_text(encoding="utf-8"))
    segs = raw if isinstance(raw, list) else (raw.get("segments") or raw.get("utterances") or [])
    turns: List[Tuple[str, float, Optional[float], str]] = []
    for seg in segs:
        if not isinstance(seg, dict):
            continue
        text = str(seg.get("text") or "").strip()
        if not text:
            continue
        speaker = str(seg.get("speaker") or "Speaker").strip() or "Speaker"
        start_raw = seg.get("start", seg.get("startSec", 0))
        end_raw = seg.get("end", seg.get("endSec"))
        try:
            start_sec = round(float(start_raw or 0), 2)
        except Exception:
            start_sec = 0.0
        end_sec: Optional[float] = None
        if end_raw is not None:
            try:
                val = round(float(end_raw), 2)
                if val >= start_sec:
                    end_sec = val
            except Exception:
                end_sec = None
        turns.append((speaker, start_sec, end_sec, text))
    return turns


def compute_episode_hash(
    title: str,
    host_handle: str,
    audio_url: str,
    turns: List[Tuple[str, float, Optional[float], str]],
) -> str:
    h = hashlib.sha256()
    h.update(f"{title}\n{host_handle}\n{audio_url}\n{len(turns)}\n".encode("utf-8"))
    for spk, st, en, txt in turns:
        h.update(f"{spk}|{st}|{en}|{txt}\n".encode("utf-8"))
    return h.hexdigest()[:24]


def build_blocks(
    release_tag: str,
    turns: List[Tuple[str, float, Optional[float], str]],
    block_size: int = 120,
) -> List[Tuple[str, int, float, Optional[float], str, str, str]]:
    blocks: List[Tuple[str, int, float, Optional[float], str, str, str]] = []
    for block_idx, i in enumerate(range(0, len(turns), max(1, block_size))):
        chunk = turns[i : i + block_size]
        start_sec = chunk[0][1]
        end_sec = chunk[-1][2] if chunk[-1][2] is not None else chunk[-1][1]
        speakers = sorted({t[0].strip().lower() for t in chunk if t[0].strip()})
        speakers_csv = f"|{'|'.join(speakers)}|" if speakers else "|"
        text_blob = "\n".join(f"{t[0]}: {t[3]}" for t in chunk)
        turns_json = json.dumps(
            [[t[0], t[1], t[2], t[3]] for t in chunk],
            ensure_ascii=False,
            separators=(",", ":"),
        )
        blocks.append((release_tag, block_idx, start_sec, end_sec, speakers_csv, text_blob, turns_json))
    return blocks


def d1_query(
    session: requests.Session,
    account_id: str,
    db_id: str,
    token: str,
    sql: str,
    params: Optional[List[Any]] = None,
) -> Tuple[List[Dict[str, Any]], int]:
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{db_id}/query"
    payload: Dict[str, Any] = {"sql": sql}
    if params is not None:
        payload["params"] = params
    resp = session.post(
        url,
        headers={
            "Authorization": f"Bearer {token}",
            "Content-Type": "application/json",
        },
        json=payload,
        timeout=60,
    )
    if not resp.ok:
        raise RuntimeError(f"D1 HTTP {resp.status_code}: {resp.text[:400]}")
    data = resp.json()
    if not data.get("success"):
        raise RuntimeError(f"D1 API error: {data.get('errors')}")
    results = data.get("result") or []
    rows_written = sum(int((r.get("meta") or {}).get("rows_written") or 0) for r in results)
    return results, rows_written


def get_db_file_size(session: requests.Session, account_id: str, db_id: str, token: str) -> int:
    url = f"https://api.cloudflare.com/client/v4/accounts/{account_id}/d1/database/{db_id}"
    resp = session.get(url, headers={"Authorization": f"Bearer {token}"}, timeout=20)
    if not resp.ok:
        return 0
    data = resp.json()
    return int((data.get("result") or {}).get("file_size") or 0)


def split_sql_statements(schema_sql: str) -> List[str]:
    """Splits SQL script cleanly without breaking BEGIN...END trigger blocks."""
    statements: List[str] = []
    buf: List[str] = []
    in_trigger = False
    for raw_line in schema_sql.splitlines():
        stripped = raw_line.strip()
        if not stripped or stripped.startswith("--"):
            continue
        buf.append(raw_line)
        upper = stripped.upper()
        if upper.startswith("CREATE TRIGGER"):
            in_trigger = True
        if in_trigger:
            if upper.endswith("END;"):
                statements.append("\n".join(buf))
                buf = []
                in_trigger = False
        elif stripped.endswith(";"):
            statements.append("\n".join(buf))
            buf = []
    if buf:
        statements.append("\n".join(buf))
    return statements


def ensure_shard_schema(session: requests.Session, account_id: str, db_id: str, token: str, init_if_missing: bool) -> None:
    res, _ = d1_query(
        session,
        account_id,
        db_id,
        token,
        "SELECT name FROM sqlite_master WHERE type='table' AND name='episodes'",
    )
    rows = res[0].get("results", []) if res else []
    if rows:
        return
    if not init_if_missing:
        raise RuntimeError(f"Shard {db_id} has no 'episodes' table (run with --init-schema).")
    if not SCHEMA_PATH.exists():
        raise FileNotFoundError(f"Missing schema file: {SCHEMA_PATH}")
    schema_sql = SCHEMA_PATH.read_text(encoding="utf-8")
    stmts = split_sql_statements(schema_sql)
    print(f"[*] Applying {len(stmts)} DDL statements to empty D1 shard {db_id}...")
    for stmt in stmts:
        d1_query(session, account_id, db_id, token, stmt)
    print(f"[✓] Shard {db_id} schema initialized cleanly.")


def shard_has_text_blob(session: requests.Session, account_id: str, db_id: str, token: str) -> bool:
    res, _ = d1_query(session, account_id, db_id, token, "PRAGMA table_info(transcript_blocks)")
    cols = {str(r.get("name") or "").lower() for r in (res[0].get("results", []) if res else [])}
    return "text_blob" in cols


def main() -> int:
    parser = argparse.ArgumentParser(description="Sync episode transcripts to Cloudflare D1 shards (block-indexed FTS5)")
    parser.add_argument("--init-schema", action="store_true", help="Initialize schema on any empty shard first")
    parser.add_argument("--dry-run", action="store_true", help="Inspect local episodes and print sync summary without writing to D1")
    parser.add_argument("--limit", type=int, default=0, help="Max episodes to process (0 = all)")
    parser.add_argument("--block-size", type=int, default=120, help="Turns per D1 block row (default: 120)")
    parser.add_argument("--workers", type=int, default=6, help="Concurrent episode upload workers (default: 6)")
    parser.add_argument("--force", action="store_true", help="Re-upload all episodes even if content_hash matches")
    args = parser.parse_args()

    if not EPISODES_DIR.exists():
        print(f"[!] Episodes directory not found: {EPISODES_DIR}")
        return 0

    ep_files = sorted(
        fp for fp in EPISODES_DIR.glob("*.json") if not fp.name.endswith(".words.json")
    )
    if args.limit > 0:
        ep_files = ep_files[: args.limit]

    summary_map = load_summary_map()

    token = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    account_id = (os.environ.get("CLOUDFLARE_ACCOUNT_ID") or os.environ.get("R2_ACCOUNT_ID") or "").strip()
    raw_ids = os.environ.get("CF_D1_DATABASE_IDS", "").strip() or os.environ.get("CF_D1_DATABASE_ID", "").strip()
    shard_ids = [s.strip() for s in raw_ids.split(",") if s.strip()]

    if args.dry_run:
        total_turns = 0
        total_blocks = 0
        for fp in ep_files:
            tag = fp.stem
            turns = parse_episode_turns(fp)
            blocks = build_blocks(tag, turns, args.block_size)
            total_turns += len(turns)
            total_blocks += len(blocks)
        print(
            f"[✓] Dry-run summary: {len(ep_files)} episode(s), {total_turns:,} turn(s), "
            f"{total_blocks:,} D1 block row(s) (block_size={args.block_size}), {len(shard_ids)} shard(s)."
        )
        return 0

    if not token or not account_id or not shard_ids:
        print("[!] Missing CLOUDFLARE_API_TOKEN, CLOUDFLARE_ACCOUNT_ID/R2_ACCOUNT_ID, or CF_D1_DATABASE_ID(S). Skipping D1 sync.")
        return 0

    session = requests.Session()

    # 1. Ensure schema exists on shards and collect existing release_tag -> (shard_id, content_hash)
    existing_location: Dict[str, Tuple[str, str]] = {}
    shard_sizes: Dict[str, int] = {}
    shard_legacy_col: Dict[str, bool] = {}

    for sid in shard_ids:
        ensure_shard_schema(session, account_id, sid, token, args.init_schema)
        sz = get_db_file_size(session, account_id, sid, token)
        shard_sizes[sid] = sz
        shard_legacy_col[sid] = shard_has_text_blob(session, account_id, sid, token)
        res, _ = d1_query(session, account_id, sid, token, "SELECT release_tag, content_hash FROM episodes")
        rows = res[0].get("results", []) if res else []
        for r in rows:
            t = r.get("release_tag")
            if t:
                existing_location[str(t)] = (sid, str(r.get("content_hash") or ""))
        print(f"[✓] Shard {sid}: {len(rows)} episodes, {sz / (1024*1024):.1f} MB (legacy_text_blob={shard_legacy_col[sid]})")

    # 2. Pick active write shard (first shard under 450 MB)
    active_write_shard: Optional[str] = None
    for sid in shard_ids:
        if shard_sizes[sid] < SHARD_SOFT_CAP_BYTES:
            active_write_shard = sid
            break
    if not active_write_shard:
        print("[!] All configured D1 shards are >= 450 MB. Create an additional D1 shard and append its UUID to CF_D1_DATABASE_IDS.")
        return 1

    print(f"[*] Active write shard: {active_write_shard} ({shard_sizes[active_write_shard] / (1024*1024):.1f} MB used)")

    synced = 0
    skipped = 0
    failed = 0
    total_blocks_written = 0
    total_rows_written = 0

    def _sync_one_episode(fp: Path) -> Tuple[str, int, int]:
        tag = fp.stem
        turns = parse_episode_turns(fp)
        if not turns:
            return ("skipped", 0, 0)

        meta = summary_map.get(tag, {})
        release_id = int(meta.get("release_id") or 0)
        title = str(meta.get("title") or tag)
        host_handle = normalize_host_handle(meta.get("host_handle"))
        host_lower = host_handle.lower()
        published_at = str(meta.get("published_at") or "")
        audio_url = str(meta.get("audio_url") or "")

        c_hash = compute_episode_hash(title, host_handle, audio_url, turns)
        prev = existing_location.get(tag)
        if not args.force and prev and prev[1] == c_hash:
            return ("skipped", 0, 0)

        blocks = build_blocks(tag, turns, args.block_size)
        local_session = requests.Session()
        ep_rows_written = 0

        # Target shard: reuse existing shard if it still has headroom; otherwise migrate to active_write_shard
        target_shard = active_write_shard
        if prev and shard_sizes.get(prev[0], SHARD_SOFT_CAP_BYTES) < SHARD_SOFT_CAP_BYTES:
            target_shard = prev[0]
        elif prev and prev[0] != target_shard:
            _, rw_del1 = d1_query(local_session, account_id, prev[0], token, "DELETE FROM transcript_blocks WHERE release_tag = ?", [tag])
            _, rw_del2 = d1_query(local_session, account_id, prev[0], token, "DELETE FROM episodes WHERE release_tag = ?", [tag])
            ep_rows_written += rw_del1 + rw_del2

        _, rw1 = d1_query(local_session, account_id, target_shard, token, "DELETE FROM transcript_blocks WHERE release_tag = ?", [tag])
        ep_rows_written += rw1
        _, rw2 = d1_query(
            local_session,
            account_id,
            target_shard,
            token,
            """
            INSERT OR REPLACE INTO episodes
              (release_tag, release_id, title, host_handle, host_handle_lower, published_at, audio_url, segment_count, content_hash)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            [tag, release_id, title, host_handle, host_lower, published_at, audio_url, len(turns), c_hash],
        )
        ep_rows_written += rw2

        use_legacy_blob = shard_legacy_col.get(target_shard, False)
        BATCH_ROWS = 10
        blocks_written = 0
        for b_start in range(0, len(blocks), BATCH_ROWS):
            batch = blocks[b_start : b_start + BATCH_ROWS]
            flat_params: List[Any] = []
            if use_legacy_blob:
                placeholders = ", ".join(["(?, ?, ?, ?, ?, ?, ?)"] * len(batch))
                for row in batch:
                    flat_params.extend(row)
                insert_sql = f"INSERT INTO transcript_blocks (release_tag, block_index, start_sec, end_sec, speakers_csv, text_blob, turns_json) VALUES {placeholders}"
            else:
                placeholders = ", ".join(["(?, ?, ?, ?, ?, ?)"] * len(batch))
                for row in batch:
                    # Omit text_blob (index 5) on compact shards
                    flat_params.extend([row[0], row[1], row[2], row[3], row[4], row[6]])
                insert_sql = f"INSERT INTO transcript_blocks (release_tag, block_index, start_sec, end_sec, speakers_csv, turns_json) VALUES {placeholders}"

            _, rw_b = d1_query(local_session, account_id, target_shard, token, insert_sql, flat_params)
            ep_rows_written += rw_b
            blocks_written += len(batch)

        return ("synced", blocks_written, ep_rows_written)

    with ThreadPoolExecutor(max_workers=max(1, args.workers)) as pool:
        futures = {pool.submit(_sync_one_episode, fp): fp.stem for fp in ep_files}
        for idx, fut in enumerate(as_completed(futures), 1):
            tag = futures[fut]
            try:
                status, b_cnt, r_cnt = fut.result()
                if status == "synced":
                    synced += 1
                    total_blocks_written += b_cnt
                    total_rows_written += r_cnt
                else:
                    skipped += 1
            except Exception as exc:
                failed += 1
                print(f"[!] Failed {tag}: {exc}", flush=True)

            if idx % 50 == 0 or idx == len(ep_files):
                print(
                    f"    Progress: {idx}/{len(ep_files)} "
                    f"(synced={synced}, skipped={skipped}, blocks={total_blocks_written}, rows_written={total_rows_written:,}, failed={failed})",
                    flush=True,
                )

    print(
        f"[✓] D1 transcript sync complete: synced {synced} episode(s) ({total_blocks_written} blocks, "
        f"{total_rows_written:,} D1 rows_written), skipped {skipped} unchanged, failed {failed}.",
        flush=True,
    )
    return 1 if failed > 0 else 0


if __name__ == "__main__":
    sys.exit(main())
