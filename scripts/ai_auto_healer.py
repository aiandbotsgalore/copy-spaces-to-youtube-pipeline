#!/usr/bin/env python3
"""
Gated AI Auto-Healer for SpacePipe Public Cloud.

Enforces 5 hard safety guardrails in code:
  1. Circuit breaker: at most 2 auto-heal attempts per normalized error signature per 24h.
  2. Strict path allowlist & hard denylist (never touches auth, billing, quotas, schemas,
     migrations, leak scanner, or GitHub workflows).
  3. Targeted function-level context extraction + surgical JSON patch edits via Groq
     (`openai/gpt-oss-120b`) with automatic Gemini API fallback.
  4. Full automated verification gate (Python compile/tests, TS checks, Vitest,
     build:public, verify_public_build_clean.mjs) before any PR/merge.
  5. Safe promotion + `--replay-only` post-fix replay of the affected failed user Space.
"""

from __future__ import annotations

import hashlib
import hmac
import json
import os
import re
import subprocess
import sys
import time
import urllib.error
import urllib.request
import uuid
from datetime import datetime, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]

SAFE_AUTO_FIX_FILES = {
    "scripts/modal_public_ingest.py",
    "functions/_shared/cloudUrlPolicy.ts",
    "functions/_shared/cloudTranscribe.ts",
    "functions/_shared/cloudWatcherCore.ts",
    "functions/_shared/cloudRetry.ts",
    "components/LibraryPanel.tsx",
    "components/TranscriptPanel.tsx",
    "components/DashboardOverview.tsx",
}

DENIED_SUBSTRINGS = (
    "public-schema.sql",
    "migrations/",
    "cloudAuth.ts",
    "cloudQuota.ts",
    "cloudCrypto.ts",
    "api/auth/",
    "api/billing/",
    "verify_public_build_clean.mjs",
    ".github/workflows/",
)

MAX_ATTEMPTS_PER_SIG_24H = 2


def normalize_signature(job_type: str, error_message: str) -> str:
    cleaned = re.sub(r"\b[0-9a-f]{8}-[0-9a-f-]{27}\b", "<uuid>", error_message.lower())
    cleaned = re.sub(r"/tmp/sp_[a-z0-9_]+", "/tmp/<tmp>", cleaned)
    cleaned = re.sub(r"\b\d{4,}\b", "<num>", cleaned)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()[:240]
    digest = hashlib.sha256(f"{job_type}:{cleaned}".encode("utf-8")).hexdigest()[:12]
    return f"{job_type}-{digest}"


def is_safe_path(rel_path: str) -> bool:
    norm = rel_path.replace("\\", "/").lstrip("./")
    if ".." in norm or norm.startswith("/"):
        return False
    if any(bad in norm for bad in DENIED_SUBSTRINGS):
        return False
    return norm in SAFE_AUTO_FIX_FILES


def extract_relevant_excerpt(rel_path: str, job_type: str, error_message: str, max_chars: int = 24000) -> str:
    """
    Extracts the most relevant function sections from a source file so large workers
    (like `modal_public_ingest.py`) never have their transcription/ingest handlers truncated.
    """
    fp = ROOT / rel_path
    if not fp.is_file():
        return ""
    text = fp.read_text(encoding="utf-8")
    if len(text) <= max_chars:
        return text

    anchors: list[str] = []
    if rel_path == "scripts/modal_public_ingest.py":
        if job_type == "transcribe":
            anchors = [
                "def _decode_audio_to_float32_mono_16k",
                "def transcribe_chunk_gpu",
                "def _slice_audio_to_16k_chunks",
                "def transcribe_space",
            ]
        else:
            anchors = [
                "def _validate_url",
                "def _transcode_to_faststart_m4a",
                "def ingest_space",
            ]

    chunks: list[str] = []
    used_ranges: list[tuple[int, int]] = []
    for anchor in anchors:
        idx = text.find(anchor)
        if idx == -1:
            continue
        start = max(0, idx - 300)
        end = min(len(text), idx + 6500)
        if any(s <= start <= e for s, e in used_ranges):
            continue
        used_ranges.append((start, end))
        chunks.append(text[start:end])

    # Also include a window around any token from the error message if found
    err_tokens = [t for t in re.findall(r"[A-Za-z_][A-Za-z0-9_]{4,}", error_message) if t.lower() not in ("error", "failed", "exception", "transcription", "download")]
    for tok in err_tokens[:3]:
        idx = text.find(tok)
        if idx != -1 and not any(s <= idx <= e for s, e in used_ranges):
            start = max(0, idx - 1000)
            end = min(len(text), idx + 2500)
            used_ranges.append((start, end))
            chunks.append(text[start:end])

    if not chunks:
        return text[:max_chars]
    combined = "\n\n# --- SECTION ---\n\n".join(chunks)
    return combined[:max_chars]


def _d1_query(sql: str, params: list[Any] | None = None) -> list[dict[str, Any]]:
    tok = os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
    acc = os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
    db_id = os.environ.get("PUBLIC_D1_DATABASE_ID", "").strip()
    if not (tok and acc and db_id):
        return []
    req = urllib.request.Request(
        f"https://api.cloudflare.com/client/v4/accounts/{acc}/d1/database/{db_id}/query",
        data=json.dumps({"sql": sql, "params": params or []}).encode("utf-8"),
        method="POST",
        headers={"Authorization": f"Bearer {tok}", "Content-Type": "application/json"},
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
        return data.get("result", [{}])[0].get("results", [])


def check_circuit_breaker(sig: str) -> bool:
    try:
        rows = _d1_query(
            "SELECT COUNT(*) AS cnt FROM auto_heal_events WHERE error_signature = ? AND created_at >= datetime('now', '-24 hours')",
            [sig],
        )
        return int((rows[0] if rows else {}).get("cnt") or 0) < MAX_ATTEMPTS_PER_SIG_24H
    except Exception:
        return True


def record_event(sig: str, category: str, action: str, status: str, details: str) -> None:
    try:
        _d1_query(
            "INSERT INTO auto_heal_events (id, error_signature, category, action_taken, status, details, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
                str(uuid.uuid4()),
                sig,
                category,
                action,
                status,
                details[:500],
                datetime.now(timezone.utc).isoformat(),
            ],
        )
    except Exception:
        pass


def call_ai_diagnosis(job_type: str, error_message: str, candidate_snippets: dict[str, str]) -> dict[str, Any]:
    system = (
        "You are SpacePipe's conservative auto-healing engineer. "
        "Propose the smallest surgical fix ONLY inside the provided files. "
        "Respond strictly with JSON: "
        '{"diagnosis": "...", "safe_to_auto_deploy": true/false, "edits": [{"path": "...", "find": "...", "replace": "..."}]}. '
        "If the error is an external outage (e.g. X.com down) or requires schema/auth/billing changes, "
        'return {"diagnosis": "...", "safe_to_auto_deploy": false, "edits": []}.'
    )
    user = json.dumps(
        {
            "job_type": job_type,
            "error_message": error_message[:1200],
            "allowed_files": sorted(SAFE_AUTO_FIX_FILES),
            "excerpts": candidate_snippets,
        },
        ensure_ascii=False,
    )

    last_err: Exception | None = None
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    if groq_key:
        try:
            req = urllib.request.Request(
                "https://api.groq.com/openai/v1/chat/completions",
                data=json.dumps(
                    {
                        "model": "openai/gpt-oss-120b",
                        "messages": [{"role": "system", "content": system}, {"role": "user", "content": user}],
                        "response_format": {"type": "json_object"},
                        "temperature": 0.1,
                    }
                ).encode("utf-8"),
                method="POST",
                headers={"Authorization": f"Bearer {groq_key}", "Content-Type": "application/json"},
            )
            with urllib.request.urlopen(req, timeout=60) as resp:
                data = json.loads(resp.read().decode("utf-8"))
                return json.loads(data["choices"][0]["message"]["content"])
        except Exception as exc:
            last_err = exc
            print(f"[auto-healer] Groq call failed ({exc}); trying Gemini fallback...", flush=True)

    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if gemini_key:
        req = urllib.request.Request(
            f"https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent?key={gemini_key}",
            data=json.dumps(
                {
                    "systemInstruction": {"parts": [{"text": system}]},
                    "contents": [{"role": "user", "parts": [{"text": user}]}],
                    "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1},
                }
            ).encode("utf-8"),
            method="POST",
            headers={"Content-Type": "application/json"},
        )
        with urllib.request.urlopen(req, timeout=60) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            txt = data["candidates"][0]["content"]["parts"][0]["text"]
            return json.loads(txt)

    raise RuntimeError(f"No AI provider succeeded (last_err={last_err}).")


def replay_failed_space(space_id: str, job_type: str) -> bool:
    """Re-dispatches an affected failed Space after a verified auto-heal deploy."""
    worker_url = os.environ.get("INGEST_WORKER_URL", "").strip().rstrip("/")
    worker_secret = os.environ.get("INGEST_WORKER_SECRET", "").strip()
    if not (space_id and worker_url and worker_secret):
        return False

    now_iso = datetime.now(timezone.utc).isoformat()
    callback_url = "https://spacepipe.app/api/cloud/internal/job-callback"

    if job_type == "transcribe":
        spaces = _d1_query(
            "SELECT id, user_id, duration_sec FROM spaces WHERE id = ? AND status = 'ready' AND transcript_r2_key IS NULL LIMIT 1",
            [space_id],
        )
        if not spaces:
            return False
        sp = spaces[0]
        parts = _d1_query(
            "SELECT part_number, r2_key, start_sec, duration_sec FROM space_parts WHERE space_id = ? ORDER BY part_number ASC",
            [space_id],
        )
        if not parts:
            return False
        job_id = str(uuid.uuid4())
        _d1_query(
            "INSERT INTO ingest_jobs (id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, audio_duration_sec, attempts, max_attempts, created_at) "
            "VALUES (?, ?, ?, 'transcribe', 'queued', 'Auto-healed — retrying transcription…', 5, 0, ?, 1, 3, ?)",
            [job_id, sp["user_id"], space_id, max(60, int(sp.get("duration_sec") or 0)), now_iso],
        )
        body = json.dumps(
            {
                "job_id": job_id,
                "space_id": space_id,
                "user_id": sp["user_id"],
                "callback_url": callback_url,
                "parts": [
                    {
                        "part_number": int(p.get("part_number") or 1),
                        "r2_key": str(p["r2_key"]),
                        "start_sec": int(p.get("start_sec") or 0),
                        "duration_sec": int(p.get("duration_sec") or 0),
                    }
                    for p in parts
                ],
            }
        ).encode("utf-8")
        endpoint = f"{worker_url}/transcribe"
    else:
        spaces = _d1_query(
            "SELECT id, user_id, source_url FROM spaces WHERE id = ? AND status = 'failed' AND source_url IS NOT NULL LIMIT 1",
            [space_id],
        )
        if not spaces:
            return False
        sp = spaces[0]
        job_id = str(uuid.uuid4())
        _d1_query("UPDATE spaces SET status = 'queued', error_message = NULL, updated_at = ? WHERE id = ?", [now_iso, space_id])
        _d1_query(
            "INSERT INTO ingest_jobs (id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, attempts, max_attempts, created_at) "
            "VALUES (?, ?, ?, 'url_ingest', 'queued', 'Auto-healed — retrying download…', 8, 0, 1, 3, ?)",
            [job_id, sp["user_id"], space_id, now_iso],
        )
        body = json.dumps(
            {
                "job_id": job_id,
                "space_id": space_id,
                "user_id": sp["user_id"],
                "source_url": sp["source_url"],
                "max_allowed_bytes": 524288000 * 4,
                "callback_url": callback_url,
            }
        ).encode("utf-8")
        endpoint = worker_url

    ts = str(int(time.time()))
    sig = hmac.new(worker_secret.encode("utf-8"), f"{ts}.".encode("utf-8") + body, hashlib.sha256).hexdigest()
    req = urllib.request.Request(
        endpoint,
        data=body,
        method="POST",
        headers={
            "Content-Type": "application/json",
            "X-SpacePipe-Timestamp": ts,
            "X-SpacePipe-Signature": f"sha256={sig}",
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        return resp.status in (200, 202)


def run_verification_suite() -> tuple[bool, str]:
    cmds = [
        ["python", "-m", "py_compile", "scripts/modal_public_ingest.py"],
        ["python", "tests/test_modal_public_ingest_resilience.py"],
        ["npm", "run", "typecheck"],
        ["npx", "tsc", "-p", "functions/tsconfig.json", "--noEmit"],
        ["npx", "vitest", "run", "utils/__tests__/cloudRetry.test.ts", "utils/__tests__/cloudAlerts.test.ts", "utils/__tests__/cloudAccount.test.ts"],
        ["npm", "run", "build:public"],
        ["node", "scripts/verify_public_build_clean.mjs"],
    ]
    for cmd in cmds:
        res = subprocess.run(cmd, cwd=ROOT, capture_output=True, text=True, shell=(os.name == "nt"))
        if res.returncode != 0:
            return False, f"Gate failed: {' '.join(cmd)}\n{(res.stdout + res.stderr)[:600]}"
    return True, "All verification gates passed."


def main() -> int:
    if "--replay-only" in sys.argv:
        space_id = os.environ.get("HEAL_SPACE_ID", "").strip()
        job_type = os.environ.get("HEAL_JOB_TYPE", "transcribe").strip()
        ok = replay_failed_space(space_id, job_type)
        print(f"[auto-healer] Post-fix replay for space={space_id} ({job_type}): ok={ok}")
        return 0

    job_type = os.environ.get("HEAL_JOB_TYPE", "transcribe").strip()
    error_message = os.environ.get("HEAL_ERROR_MESSAGE", "").strip()
    dry_run = os.environ.get("HEAL_DRY_RUN", "false").lower() == "true"

    if not error_message:
        print("[auto-healer] No error message supplied; exiting.")
        return 0

    sig = normalize_signature(job_type, error_message)
    print(f"[auto-healer] Signature: {sig}")

    if not check_circuit_breaker(sig):
        print(f"[auto-healer] Circuit breaker open for {sig} (>= {MAX_ATTEMPTS_PER_SIG_24H} attempts in 24h).")
        return 0

    snippets: dict[str, str] = {}
    primary_files = (
        ["scripts/modal_public_ingest.py", "functions/_shared/cloudRetry.ts"]
        if job_type in ("transcribe", "url_ingest")
        else ["functions/_shared/cloudRetry.ts"]
    )
    for rel in primary_files:
        ex = extract_relevant_excerpt(rel, job_type, error_message)
        if ex:
            snippets[rel] = ex

    try:
        plan = call_ai_diagnosis(job_type, error_message, snippets)
    except Exception as exc:
        record_event(sig, "auto_heal", "diagnose", "failed", str(exc))
        print(f"[auto-healer] Diagnosis failed: {exc}")
        return 1

    diagnosis = str(plan.get("diagnosis") or "").strip()
    edits = list(plan.get("edits") or [])
    safe_flag = bool(plan.get("safe_to_auto_deploy"))
    print(f"[auto-healer] Diagnosis: {diagnosis}")
    print(f"[auto-healer] Proposed edits: {len(edits)}, safe_to_auto_deploy={safe_flag}")

    if not edits:
        record_event(sig, "auto_heal", "no_patch", "skipped", diagnosis)
        return 0

    touched_modal = False
    for edit in edits:
        rel = str(edit.get("path") or "")
        if not is_safe_path(rel):
            msg = f"Rejected edit outside safe allowlist: {rel}"
            record_event(sig, "auto_heal", "policy_reject", "blocked", msg)
            print(f"[auto-healer] {msg}")
            return 0
        if rel.replace("\\", "/") == "scripts/modal_public_ingest.py":
            touched_modal = True

    if dry_run:
        record_event(sig, "auto_heal", "dry_run", "ok", diagnosis)
        print("[auto-healer] Dry run complete — no files written.")
        return 0

    applied: list[tuple[Path, str]] = []
    try:
        for edit in edits:
            fp = ROOT / str(edit["path"])
            old_text = fp.read_text(encoding="utf-8")
            find_s = str(edit.get("find") or "")
            rep_s = str(edit.get("replace") or "")
            if not find_s or find_s not in old_text:
                raise ValueError(f"Exact find block not found in {edit['path']}")
            applied.append((fp, old_text))
            fp.write_text(old_text.replace(find_s, rep_s, 1), encoding="utf-8")

        ok, gate_msg = run_verification_suite()
        if not ok:
            for fp, orig in applied:
                fp.write_text(orig, encoding="utf-8")
            record_event(sig, "auto_heal", "verify_failed", "rolled_back", gate_msg)
            print(f"[auto-healer] Verification failed; reverted changes.\n{gate_msg}")
            return 1

        record_event(sig, "auto_heal", "patch_verified", "ok", diagnosis)
        gh_out = os.environ.get("GITHUB_OUTPUT")
        if gh_out:
            with open(gh_out, "a", encoding="utf-8") as f:
                f.write(f"sig={sig}\n")
                f.write(f"safe_to_auto_deploy={'true' if safe_flag else 'false'}\n")
                f.write(f"touched_modal={'true' if touched_modal else 'false'}\n")
                f.write("has_patch=true\n")
        print("[auto-healer] Patch verified cleanly!")
        return 0
    except Exception as exc:
        for fp, orig in applied:
            fp.write_text(orig, encoding="utf-8")
        record_event(sig, "auto_heal", "apply_failed", "rolled_back", str(exc))
        print(f"[auto-healer] Failed applying patch: {exc}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
