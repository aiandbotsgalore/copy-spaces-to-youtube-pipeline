#!/usr/bin/env python3
"""
Gated AI Auto-Healer for SpacePipe Public Cloud.

Enforces 5 hard safety guardrails in code:
  1. Circuit breaker: at most 2 auto-heal attempts per normalized error signature per 24h
     (plus open-PR deduplication and fail-closed D1 checks).
  2. Strict path allowlist & hard denylist (never touches auth, billing, quotas, schemas,
     migrations, leak scanner, or GitHub workflows; traversal-proof path resolution).
  3. Targeted function-level context extraction + surgical JSON patch edits via Groq
     (`openai/gpt-oss-120b`) with automatic Gemini API header-authenticated fallback.
  4. Full automated verification gate (Python compile/tests, TS checks, Vitest,
     build:public, verify_public_build_clean.mjs) before any PR/merge.
  5. Safe promotion + `--replay-only` post-fix quota-checked replay of the affected Space.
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
import urllib.parse
import urllib.request
import uuid
from datetime import datetime, timedelta, timezone
from pathlib import Path
from typing import Any

ROOT = Path(__file__).resolve().parents[1]
USER_AGENT = "SpacePipe-AutoHealer/1.0"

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
MAX_EDITS_PER_PATCH = 6
MAX_FILES_PER_PATCH = 3
MAX_EDIT_CHARS = 4000
MAX_EDIT_LINES = 80

DEFAULT_USER_QUOTA_BYTES = 1_099_511_627_776
DEFAULT_GLOBAL_QUOTA_BYTES = 109_951_162_777_600
DEFAULT_INGEST_RESERVATION_BYTES = 52_428_800

_SECRET_PATTERNS: tuple[tuple[re.Pattern[str], str], ...] = (
    (re.compile(r"Bearer\s+[A-Za-z0-9._~+/=-]{8,}", re.IGNORECASE), "[REDACTED]"),
    (re.compile(r"\bgithub_pat_[A-Za-z0-9_]{12,}\b"), "[REDACTED]"),
    (re.compile(r"\bAIza[0-9A-Za-z_-]{20,}\b"), "[REDACTED]"),
    (re.compile(r"\bhf_[A-Za-z0-9]{16,}\b"), "[REDACTED]"),
    (re.compile(r"\bAKIA[0-9A-Z]{16}\b"), "[REDACTED]"),
    (re.compile(r"\b(?:gsk|sk|rk|pk|whsec|re|ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9_-]{8,}\b"), "[REDACTED]"),
    (re.compile(r"\b(?:ak|as)-[A-Za-z0-9]{16,}\b"), "[REDACTED]"),
    (re.compile(r"GOCSPX-[A-Za-z0-9_-]{8,}"), "[REDACTED]"),
    (
        re.compile(
            r"(https://(?:discord\.com|discordapp\.com|ptb\.discord\.com|canary\.discord\.com)/api/webhooks/\d+/)[A-Za-z0-9_-]+",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
    (
        re.compile(
            r"((?:x-goog-api-key|x-spacepipe-signature)\s*[:=]\s*)(?:sha256=)?[A-Za-z0-9._~+/=-]{8,}",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
    (
        re.compile(
            r"\b([A-Za-z0-9_]*(?:SECRET|TOKEN|API_KEY|PASSWORD|ACCESS_KEY)[A-Za-z0-9_]*\s*=\s*)['\"]?[A-Za-z0-9._~+/=-]{8,}['\"]?",
            re.IGNORECASE,
        ),
        r"\1[REDACTED]",
    ),
    (
        re.compile(r"([?&](?:key|api_key|token|access_token|secret|signature|X-Amz-Signature)=)[^&\s#]+", re.IGNORECASE),
        r"\1[REDACTED]",
    ),
)


def _read_utf8_raw(fp: Path) -> str:
    """Reads UTF-8 file text preserving exact on-disk CRLF vs LF line endings."""
    return fp.read_bytes().decode("utf-8")


def _write_utf8_raw(fp: Path, content: str) -> None:
    """Writes UTF-8 file text preserving exact CRLF vs LF line endings without os.linesep mangling."""
    fp.write_bytes(content.encode("utf-8"))


def utc_iso_now(offset_seconds: float = 0.0) -> str:
    dt = datetime.now(timezone.utc) + timedelta(seconds=offset_seconds)
    return dt.strftime("%Y-%m-%dT%H:%M:%S.%f")[:-3] + "Z"


def redact_secrets(text: Any, max_len: int = 800) -> str:
    clean = str(text or "").strip()
    for pat, repl in _SECRET_PATTERNS:
        clean = pat.sub(repl, clean)
    if len(clean) > max_len:
        return clean[: max_len - 1] + "…"
    return clean


def sanitize_job_type(job_type: str) -> str:
    safe = re.sub(r"[^a-z0-9]+", "-", str(job_type or "job").lower(), flags=re.ASCII).strip("-")[:16].rstrip("-")
    return safe or "job"


def normalize_signature(job_type: str, error_message: str) -> str:
    safe_job = sanitize_job_type(job_type)
    redacted = redact_secrets(error_message, 600)
    cleaned = re.sub(r"\b[0-9a-f]{8}-[0-9a-f-]{27}\b", "<uuid>", redacted.lower(), flags=re.ASCII)
    cleaned = re.sub(r"/tmp/sp_[a-z0-9_]+", "/tmp/<tmp>", cleaned, flags=re.ASCII)
    cleaned = re.sub(r"\b\d{4,}\b", "<num>", cleaned, flags=re.ASCII)
    cleaned = re.sub(r"\s+", " ", cleaned).strip()[:240]
    digest = hashlib.sha256(f"{safe_job}:{cleaned}".encode("utf-8")).hexdigest()[:12]
    return f"{safe_job}-{digest}"


def normalize_repo_path(rel_path: str) -> str | None:
    """
    Strictly normalizes a relative repo path and blocks all traversal (`..`),
    absolute paths, Windows drive letters, NUL bytes, and denylisted paths.
    """
    raw = str(rel_path or "").strip()
    if not raw or "\x00" in raw or ":" in raw or raw.startswith(("/", "\\")):
        return None
    norm = raw.replace("\\", "/")
    while norm.startswith("./"):
        norm = norm[2:]
    if not norm or norm.startswith("/"):
        return None
    parts = norm.split("/")
    if any(part in ("", ".", "..") for part in parts):
        return None
    clean_rel = "/".join(parts)
    if any(bad in clean_rel for bad in DENIED_SUBSTRINGS):
        return None
    if clean_rel not in SAFE_AUTO_FIX_FILES:
        return None
    try:
        resolved_root = ROOT.resolve()
        resolved_target = (resolved_root / clean_rel).resolve()
        rel_back = resolved_target.relative_to(resolved_root).as_posix()
        if rel_back != clean_rel:
            return None
    except Exception:
        return None
    return clean_rel


def is_safe_path(rel_path: str) -> bool:
    return normalize_repo_path(rel_path) is not None


def extract_relevant_excerpt(rel_path: str, job_type: str, error_message: str, max_chars: int = 12000) -> str:
    """
    Extracts the most relevant function sections from a source file so large workers
    (like `modal_public_ingest.py`) never have their transcription/ingest handlers truncated
    while staying comfortably within Groq's 8,000 TPM on-demand window.
    """
    clean_rel = normalize_repo_path(rel_path)
    if not clean_rel:
        return ""
    fp = ROOT / clean_rel
    if not fp.is_file():
        return ""
    text = _read_utf8_raw(fp)
    if len(text) <= max_chars:
        return text

    anchors: list[str] = []
    if clean_rel == "scripts/modal_public_ingest.py":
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
    elif clean_rel == "functions/_shared/cloudRetry.ts":
        anchors = [
            "export function sanitizeUserFacingError",
            "export function computeNextRetryIso",
            "export async function processSelfHealingRetries",
        ]

    def _snap_to_lines(raw_start: int, raw_end: int) -> tuple[int, int]:
        s = text.rfind("\n", 0, max(0, raw_start))
        s = 0 if s == -1 else s + 1
        e = text.find("\n", min(len(text), raw_end))
        e = len(text) if e == -1 else e
        return s, e

    chunks: list[str] = []
    used_ranges: list[tuple[int, int]] = []
    per_anchor_window = max(2400, min(4200, max_chars // max(1, len(anchors) or 2)))

    # Prioritize windows around specific error tokens (scan all identifiers, match up to 3)
    err_tokens = [
        t
        for t in re.findall(r"[A-Za-z_][A-Za-z0-9_]{4,}", error_message)
        if t.lower() not in ("error", "failed", "exception", "transcription", "download", "runtimeerror", "valueerror")
    ]
    matched_tokens = 0
    for tok in err_tokens:
        if matched_tokens >= 3:
            break
        idx = text.find(tok)
        if idx != -1 and not any(s <= idx <= e for s, e in used_ranges):
            start, end = _snap_to_lines(idx - 800, idx + 2200)
            used_ranges.append((start, end))
            chunks.append(text[start:end])
            matched_tokens += 1

    for anchor in anchors:
        idx = text.find(anchor)
        if idx == -1:
            continue
        start, end = _snap_to_lines(idx - 150, idx + per_anchor_window)
        if any(s <= idx <= e for s, e in used_ranges):
            continue
        used_ranges.append((start, end))
        chunks.append(text[start:end])

    if not chunks:
        _, end = _snap_to_lines(0, max_chars)
        return text[:end]
    combined = "\n\n# --- SECTION ---\n\n".join(chunks)
    if len(combined) > max_chars:
        cut = combined.rfind("\n", 0, max_chars)
        return combined[: cut if cut > 0 else max_chars]
    return combined


def _has_d1_config() -> bool:
    return bool(
        os.environ.get("CLOUDFLARE_API_TOKEN", "").strip()
        and os.environ.get("CLOUDFLARE_ACCOUNT_ID", "").strip()
        and os.environ.get("PUBLIC_D1_DATABASE_ID", "").strip()
    )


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
        headers={
            "Authorization": f"Bearer {tok}",
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        },
    )
    with urllib.request.urlopen(req, timeout=20) as resp:
        data = json.loads(resp.read().decode("utf-8"))
    if not data.get("success", False):
        raise RuntimeError(f"D1 query returned success=false: {redact_secrets(json.dumps(data.get('errors') or []), 240)}")
    result_blocks = data.get("result") or [{}]
    first_block = result_blocks[0] if isinstance(result_blocks, list) and result_blocks else {}
    if isinstance(first_block, dict) and first_block.get("success") is False:
        raise RuntimeError("D1 statement execution returned success=false")
    return list(first_block.get("results") or [])


def check_circuit_breaker(sig: str, dry_run: bool = False) -> bool:
    if not _has_d1_config():
        return True
    try:
        cutoff_iso = utc_iso_now(offset_seconds=-24 * 3600)
        rows = _d1_query(
            "SELECT COUNT(*) AS cnt FROM auto_heal_events "
            "WHERE error_signature = ? AND category = 'auto_heal' AND created_at >= ?",
            [sig, cutoff_iso],
        )
        return int((rows[0] if rows else {}).get("cnt") or 0) < MAX_ATTEMPTS_PER_SIG_24H
    except Exception as exc:
        print(f"[auto-healer] Circuit breaker D1 check failed ({redact_secrets(exc, 240)}).", flush=True)
        # Fail closed on live runs so a D1 outage can never trigger an infinite LLM/PR loop
        return bool(dry_run)


def has_existing_open_pr(sig: str) -> bool:
    gh_tok = (os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or "").strip()
    repo = os.environ.get("GITHUB_REPOSITORY", "").strip()
    if not (gh_tok and repo and re.fullmatch(r"[^/\s]+/[^/\s]+", repo)):
        return False
    try:
        # Query /pulls directly (zero GitHub Search indexing lag right after PR creation)
        req = urllib.request.Request(
            f"https://api.github.com/repos/{repo}/pulls?state=open&per_page=100",
            headers={
                "Authorization": f"Bearer {gh_tok}",
                "Accept": "application/vnd.github+json",
                "X-GitHub-Api-Version": "2022-11-28",
                "User-Agent": USER_AGENT,
            },
        )
        expected_title = f"Auto-Heal Fix ({sig})"
        expected_branch_prefix = f"auto-fix/{sig}-"
        with urllib.request.urlopen(req, timeout=15) as resp:
            pulls = json.loads(resp.read().decode("utf-8"))
            if not isinstance(pulls, list):
                return False
            for pr in pulls:
                if not isinstance(pr, dict):
                    continue
                title = str(pr.get("title") or "")
                head_ref = str((pr.get("head") or {}).get("ref") or "")
                if expected_title in title or head_ref.startswith(expected_branch_prefix):
                    return True
            return False
    except Exception:
        return False


def record_event(sig: str, category: str, action: str, status: str, details: str) -> None:
    try:
        _d1_query(
            "INSERT INTO auto_heal_events (id, error_signature, category, action_taken, status, details, created_at) "
            "VALUES (?, ?, ?, ?, ?, ?, ?)",
            [
                str(uuid.uuid4()),
                sig,
                category,
                action,
                status,
                redact_secrets(details, 500),
                utc_iso_now(),
            ],
        )
    except Exception:
        pass


def parse_llm_json_object(raw_text: str) -> dict[str, Any]:
    """
    Parses a JSON diagnosis response robustly, supporting raw JSON, single or multiple
    ```json ... ``` markdown fences, and code snippets containing triple backticks.
    """
    cleaned = str(raw_text or "").strip()
    if not cleaned:
        raise ValueError("Empty LLM response body.")

    parsed: Any = None
    try:
        parsed = json.loads(cleaned)
    except json.JSONDecodeError:
        decoder = json.JSONDecoder()
        candidates: list[dict[str, Any]] = []
        idx = 0
        while True:
            brace = cleaned.find("{", idx)
            if brace == -1:
                break
            try:
                obj, end_idx = decoder.raw_decode(cleaned, brace)
                if isinstance(obj, dict):
                    candidates.append(obj)
                    idx = end_idx
                    continue
            except json.JSONDecodeError:
                pass
            idx = brace + 1
        # Prefer the candidate object matching our diagnosis schema ("diagnosis" or "edits")
        for cand in reversed(candidates):
            if "diagnosis" in cand or "edits" in cand:
                parsed = cand
                break
        if parsed is None and candidates:
            parsed = candidates[-1]
        if parsed is None:
            raise ValueError("Could not locate a valid JSON object in LLM response.")

    if not isinstance(parsed, dict):
        raise ValueError("LLM response must be a JSON object.")

    edits = parsed.get("edits")
    if edits is None:
        parsed["edits"] = []
    elif not isinstance(edits, list) or any(not isinstance(item, dict) for item in edits):
        raise ValueError("LLM response 'edits' field must be a list of edit objects.")

    parsed["diagnosis"] = str(parsed.get("diagnosis") or "").strip()
    parsed["safe_to_auto_deploy"] = bool(parsed.get("safe_to_auto_deploy"))
    return parsed


def triage_error_with_decisions(job_type: str, error_message: str) -> dict[str, Any]:
    """
    Fast, calibrated pre-filter using `gemini-decision-2` (`/v1beta/decisions`, 0 output tokens)
    to skip unfixable external outages, permanent user/Space errors, and quota/billing errors
    before invoking the code-patching LLM. Always fails OPEN (`should_patch=True`) if Gemini is
    unavailable or confidence is below conservative thresholds.
    """
    if os.environ.get("HEAL_SKIP_TRIAGE", "").strip().lower() in ("true", "1", "yes"):
        return {"should_patch": True, "triaged": False, "reason": "skipped_by_env"}

    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()
    if not gemini_key:
        return {"should_patch": True, "triaged": False, "reason": "no_gemini_key"}

    model = os.environ.get("HEAL_TRIAGE_MODEL", "gemini-decision-2").strip() or "gemini-decision-2"
    safe_err = redact_secrets(error_message, 1200)
    payload = {
        "model": model,
        "input": [
            {
                "type": "text",
                "text": (
                    f"SpacePipe Cloud Worker Failure\n"
                    f"Job Type: {job_type}\n"
                    f"Error Message:\n{safe_err}"
                ),
            }
        ],
        "questions": {
            "error_class": {
                "type": "choice",
                "instructions": "Classify the primary root cause of this failure.",
                "criteria": {
                    "code_bug": "A software bug, crash, TypeError/ValueError/KeyError, audio/tensor/parsing/regex bug, or unhandled exception inside our Python/TypeScript worker code that can be fixed with a small code patch.",
                    "external_outage": "A temporary upstream service outage, network/DNS timeout, or HTTP 429/502/503/504 rate-limit from X.com, Cloudflare, Modal, or CDN where retrying later resolves it without code changes.",
                    "permanent_user_input": "A non-bug Space or user input limitation such as Space not found, replays disabled by host, canceled Space, subscriber-only/protected account, invalid URL, or silent audio with no speech.",
                    "quota_or_billing": "Storage quota full, account/billing limit, missing secret/API key, authentication failure, or database schema/migration issue that must not be auto-patched in code.",
                },
            },
            "patchable_in_code": {
                "type": "noul",
                "instructions": "Can a small surgical edit to our Python or TypeScript worker code realistically fix this failure?",
                "criteria": {
                    "true_description": "Concrete software bug, decoding/parsing edge case, or missing error handling in our code.",
                    "false_description": "External outage, network blip, user/host Space restriction, or quota/auth/billing/schema issue.",
                },
            },
        },
    }
    req = urllib.request.Request(
        "https://generativelanguage.googleapis.com/v1beta/decisions",
        data=json.dumps(payload).encode("utf-8"),
        method="POST",
        headers={
            "x-goog-api-key": gemini_key,
            "Content-Type": "application/json",
            "User-Agent": USER_AGENT,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=15) as resp:
            data = json.loads(resp.read().decode("utf-8"))
        answers = data.get("answers") or {}
        cls_ans = answers.get("error_class") or {}
        patch_ans = answers.get("patchable_in_code") or {}
        err_class = str(cls_ans.get("choice") or "code_bug")
        cls_conf = float(cls_ans.get("confidence") or 0.0)
        patchable_prob = float(patch_ans.get("noul") if patch_ans.get("noul") is not None else 1.0)

        non_patchable_classes = ("external_outage", "permanent_user_input", "quota_or_billing")
        should_skip = err_class in non_patchable_classes and cls_conf >= 0.70 and patchable_prob <= 0.25
        return {
            "should_patch": not should_skip,
            "triaged": True,
            "model": model,
            "error_class": err_class,
            "confidence": round(cls_conf, 3),
            "patchable_prob": round(patchable_prob, 3),
            "reason": (
                f"triage_skip:{err_class} (conf={cls_conf:.2f}, P(patchable)={patchable_prob:.2f})"
                if should_skip
                else f"triage_proceed:{err_class} (conf={cls_conf:.2f}, P(patchable)={patchable_prob:.2f})"
            ),
        }
    except Exception as exc:
        print(f"[auto-healer] Decisions triage unavailable ({redact_secrets(exc, 200)}); failing open to normal diagnosis.", flush=True)
        return {"should_patch": True, "triaged": False, "reason": "triage_error_fail_open"}


def _extract_gemini_text(data: dict[str, Any]) -> str:
    """Extracts the response text from Gemini generateContent, skipping thinking (`thought: true`) parts."""
    candidates = data.get("candidates") or []
    if not candidates or not isinstance(candidates[0], dict):
        raise ValueError("Gemini response missing candidates.")
    parts = (candidates[0].get("content") or {}).get("parts") or []
    non_thought = [
        str(p.get("text") or "")
        for p in parts
        if isinstance(p, dict) and not p.get("thought") and isinstance(p.get("text"), str) and p.get("text").strip()
    ]
    if non_thought:
        return "\n".join(non_thought)
    all_text = [
        str(p.get("text") or "")
        for p in parts
        if isinstance(p, dict) and isinstance(p.get("text"), str) and p.get("text").strip()
    ]
    if all_text:
        return "\n".join(all_text)
    raise ValueError("Gemini response contained no text parts.")


def call_ai_diagnosis(
    job_type: str,
    error_message: str,
    candidate_snippets: dict[str, str],
    prefer_provider: str = "",
    retry_feedback: str = "",
) -> dict[str, Any]:
    system = (
        "You are SpacePipe's conservative auto-healing engineer. "
        "Propose the smallest surgical fix ONLY inside the provided files. "
        "Each 'find' string MUST be copied character-for-character verbatim (exact indentation, quotes, and newlines) "
        "from the provided excerpts so it matches a unique block in the file, and must differ from 'replace'. "
        "Respond strictly with JSON: "
        '{"diagnosis": "...", "safe_to_auto_deploy": true/false, "edits": [{"path": "...", "find": "...", "replace": "..."}]}. '
        "If the error is an external outage (e.g. X.com down), transient network noise, or requires schema/auth/billing changes, "
        'return {"diagnosis": "...", "safe_to_auto_deploy": false, "edits": []}.'
    )
    payload_obj: dict[str, Any] = {
        "job_type": job_type,
        "error_message": redact_secrets(error_message, 1200),
        "allowed_files": sorted(SAFE_AUTO_FIX_FILES),
        "excerpts": candidate_snippets,
    }
    if retry_feedback:
        payload_obj["previous_attempt_validation_error"] = retry_feedback
    user = json.dumps(payload_obj, ensure_ascii=False)

    errors: list[str] = []
    groq_key = os.environ.get("GROQ_API_KEY", "").strip()
    gemini_key = os.environ.get("GEMINI_API_KEY", "").strip()

    providers = ["gemini", "groq"] if prefer_provider == "gemini" else ["groq", "gemini"]

    for provider in providers:
        if provider == "groq" and groq_key:
            for groq_model in ("openai/gpt-oss-120b", "qwen/qwen3.8-27b", "openai/gpt-oss-20b"):
                try:
                    req = urllib.request.Request(
                        "https://api.groq.com/openai/v1/chat/completions",
                        data=json.dumps(
                            {
                                "model": groq_model,
                                "messages": [
                                    {"role": "system", "content": system},
                                    {"role": "user", "content": user},
                                ],
                                "response_format": {"type": "json_object"},
                                "max_completion_tokens": 4000,
                                "temperature": 0.1,
                            }
                        ).encode("utf-8"),
                        method="POST",
                        headers={
                            "Authorization": f"Bearer {groq_key}",
                            "Content-Type": "application/json",
                            "User-Agent": USER_AGENT,
                        },
                    )
                    with urllib.request.urlopen(req, timeout=60) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                        content = data["choices"][0]["message"]["content"]
                        return parse_llm_json_object(content)
                except urllib.error.HTTPError as exc:
                    err_body = exc.read().decode("utf-8", errors="ignore")[:240]
                    msg = redact_secrets(f"Groq({groq_model}) HTTP {exc.code}: {err_body}", 300)
                    errors.append(msg)
                    print(f"[auto-healer] Groq call failed ({msg}); trying next model/fallback...", flush=True)
                except Exception as exc:
                    msg = redact_secrets(f"Groq({groq_model}) error: {exc}", 300)
                    errors.append(msg)
                    print(f"[auto-healer] Groq call failed ({msg}); trying next model/fallback...", flush=True)

        elif provider == "gemini" and gemini_key:
            for gemini_model in ("gemini-3.5-flash-lite", "gemini-3.6-flash", "gemini-helium"):
                try:
                    req = urllib.request.Request(
                        f"https://generativelanguage.googleapis.com/v1beta/models/{gemini_model}:generateContent",
                        data=json.dumps(
                            {
                                "systemInstruction": {"parts": [{"text": system}]},
                                "contents": [{"role": "user", "parts": [{"text": user}]}],
                                "generationConfig": {"responseMimeType": "application/json", "temperature": 0.1},
                            }
                        ).encode("utf-8"),
                        method="POST",
                        headers={
                            "x-goog-api-key": gemini_key,
                            "Content-Type": "application/json",
                            "User-Agent": USER_AGENT,
                        },
                    )
                    with urllib.request.urlopen(req, timeout=60) as resp:
                        data = json.loads(resp.read().decode("utf-8"))
                        txt = _extract_gemini_text(data)
                        return parse_llm_json_object(txt)
                except urllib.error.HTTPError as exc:
                    err_body = exc.read().decode("utf-8", errors="ignore")[:240]
                    msg = redact_secrets(f"Gemini({gemini_model}) HTTP {exc.code}: {err_body}", 300)
                    errors.append(msg)
                    print(f"[auto-healer] Gemini model {gemini_model} failed ({msg}); trying next...", flush=True)
                except Exception as exc:
                    msg = redact_secrets(f"Gemini({gemini_model}) error: {exc}", 300)
                    errors.append(msg)
                    print(f"[auto-healer] Gemini model {gemini_model} failed ({msg}); trying next...", flush=True)

    raise RuntimeError(f"No AI provider succeeded ({'; '.join(errors) or 'no API keys configured'}).")


def validate_and_prepare_edits(edits: list[dict[str, Any]]) -> tuple[list[tuple[str, str, str]], bool]:
    """
    Validates proposed edits against path allowlist, diff size caps, non-empty/non-noop rules,
    and returns normalized `(clean_rel_path, find_str, replace_str)` tuples + `touched_modal`.
    """
    if len(edits) > MAX_EDITS_PER_PATCH:
        raise ValueError(f"Patch exceeds max edits cap ({len(edits)} > {MAX_EDITS_PER_PATCH}).")

    prepared: list[tuple[str, str, str]] = []
    seen_files: set[str] = set()
    touched_modal = False

    for edit in edits:
        raw_path = str(edit.get("path") or "")
        clean_rel = normalize_repo_path(raw_path)
        if not clean_rel:
            raise PermissionError(f"Rejected edit outside safe allowlist: {raw_path}")

        find_s = str(edit.get("find") or "")
        rep_s = str(edit.get("replace") or "")
        if not find_s.strip():
            raise ValueError(f"Rejected empty 'find' block in {clean_rel}.")
        if find_s == rep_s:
            raise ValueError(f"Rejected no-op edit ('find' == 'replace') in {clean_rel}.")
        if len(find_s) > MAX_EDIT_CHARS or len(rep_s) > MAX_EDIT_CHARS:
            raise ValueError(f"Rejected oversized edit in {clean_rel} (> {MAX_EDIT_CHARS} chars).")
        if find_s.count("\n") > MAX_EDIT_LINES or rep_s.count("\n") > MAX_EDIT_LINES:
            raise ValueError(f"Rejected oversized edit in {clean_rel} (> {MAX_EDIT_LINES} lines).")

        seen_files.add(clean_rel)
        if len(seen_files) > MAX_FILES_PER_PATCH:
            raise ValueError(f"Patch touches too many files (> {MAX_FILES_PER_PATCH}).")
        if clean_rel == "scripts/modal_public_ingest.py":
            touched_modal = True
        prepared.append((clean_rel, find_s, rep_s))

    return prepared, touched_modal


def apply_single_unique_replacement(file_text: str, find_s: str, rep_s: str, rel_path: str) -> str:
    """
    Applies an exact, unique (`count == 1`) replacement while preserving CRLF vs LF line endings.
    """
    uses_crlf = "\r\n" in file_text
    norm_file = file_text.replace("\r\n", "\n")
    norm_find = find_s.replace("\r\n", "\n")
    norm_rep = rep_s.replace("\r\n", "\n")

    if norm_find == norm_rep:
        raise ValueError(f"No-op replacement in {rel_path}")
    occurrences = norm_file.count(norm_find)
    if occurrences == 0:
        raise ValueError(f"Exact find block not found in {rel_path}")
    if occurrences > 1:
        raise ValueError(f"Ambiguous find block matched {occurrences} locations in {rel_path}; must be unique")

    updated = norm_file.replace(norm_find, norm_rep, 1)
    if uses_crlf:
        updated = updated.replace("\n", "\r\n")
    return updated


def replay_failed_space(space_id: str, job_type: str) -> bool:
    """
    Re-dispatches an affected failed Space after a verified auto-heal deploy,
    enforcing active-user, duplicate-job/duplicate-source, and atomic storage quota checks.
    """
    worker_url = os.environ.get("INGEST_WORKER_URL", "").strip().rstrip("/")
    worker_secret = os.environ.get("INGEST_WORKER_SECRET", "").strip()
    if not (space_id and worker_url and worker_secret and _has_d1_config()):
        return False

    now_iso = utc_iso_now()
    callback_url = "https://spacepipe.app/api/cloud/internal/job-callback"
    job_id = str(uuid.uuid4())

    if job_type == "transcribe":
        spaces = _d1_query(
            "SELECT s.id, s.user_id, s.duration_sec "
            "FROM spaces s "
            "JOIN users u ON u.id = s.user_id "
            "WHERE s.id = ? AND s.status = 'ready' AND s.audio_cleared_at IS NULL "
            "AND s.transcript_r2_key IS NULL AND u.status = 'active' LIMIT 1",
            [space_id],
        )
        if not spaces:
            return False
        sp = spaces[0]

        active_jobs = _d1_query(
            "SELECT id FROM ingest_jobs "
            "WHERE space_id = ? AND job_type = 'transcribe' "
            "AND status IN ('queued', 'downloading', 'splitting') LIMIT 1",
            [space_id],
        )
        if active_jobs:
            return False

        parts = _d1_query(
            "SELECT part_number, r2_key, start_sec, duration_sec "
            "FROM space_parts WHERE space_id = ? ORDER BY part_number ASC",
            [space_id],
        )
        if not parts:
            return False

        _d1_query(
            "INSERT INTO ingest_jobs "
            "(id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, "
            "audio_duration_sec, attempts, max_attempts, started_at, created_at) "
            "VALUES (?, ?, ?, 'transcribe', 'queued', 'Auto-healed — retrying transcription…', 5, 0, ?, 1, 3, ?, ?)",
            [job_id, sp["user_id"], space_id, max(60, int(sp.get("duration_sec") or 0)), now_iso, now_iso],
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
            "SELECT s.id, s.user_id, s.source_url, s.source_id, "
            "u.storage_bytes_used, u.storage_bytes_reserved, u.storage_quota_bytes "
            "FROM spaces s "
            "JOIN users u ON u.id = s.user_id "
            "WHERE s.id = ? AND s.status = 'failed' AND s.source_url IS NOT NULL "
            "AND u.status = 'active' LIMIT 1",
            [space_id],
        )
        if not spaces:
            return False
        sp = spaces[0]

        # Guard partial unique index `idx_spaces_user_source_active` if user already re-queued this Space
        if sp.get("source_id"):
            dup = _d1_query(
                "SELECT id FROM spaces "
                "WHERE user_id = ? AND source_id = ? AND status NOT IN ('failed', 'deleting') LIMIT 1",
                [sp["user_id"], sp["source_id"]],
            )
            if dup:
                return False

        active_jobs = _d1_query(
            "SELECT id FROM ingest_jobs "
            "WHERE space_id = ? AND job_type = 'url_ingest' "
            "AND status IN ('queued', 'downloading', 'splitting') LIMIT 1",
            [space_id],
        )
        if active_jobs:
            return False

        user_quota = max(DEFAULT_USER_QUOTA_BYTES, int(sp.get("storage_quota_bytes") or 0))
        user_used = int(sp.get("storage_bytes_used") or 0)
        user_reserved = int(sp.get("storage_bytes_reserved") or 0)
        user_remaining = user_quota - user_used - user_reserved
        if user_remaining < DEFAULT_INGEST_RESERVATION_BYTES:
            return False

        g_rows = _d1_query(
            "SELECT total_bytes_used, total_bytes_reserved, global_quota_bytes FROM global_stats WHERE id = 1"
        )
        g_row = g_rows[0] if g_rows else {}
        g_quota = max(DEFAULT_GLOBAL_QUOTA_BYTES, int(g_row.get("global_quota_bytes") or 0))
        g_remaining = g_quota - int(g_row.get("total_bytes_used") or 0) - int(g_row.get("total_bytes_reserved") or 0)
        if g_remaining < DEFAULT_INGEST_RESERVATION_BYTES:
            return False

        _d1_query(
            "UPDATE users SET storage_quota_bytes = MAX(storage_quota_bytes, ?), "
            "storage_bytes_reserved = storage_bytes_reserved + ? WHERE id = ? AND status = 'active'",
            [DEFAULT_USER_QUOTA_BYTES, DEFAULT_INGEST_RESERVATION_BYTES, sp["user_id"]],
        )
        _d1_query(
            "UPDATE global_stats SET global_quota_bytes = MAX(global_quota_bytes, ?), "
            "total_bytes_reserved = total_bytes_reserved + ?, updated_at = ? WHERE id = 1",
            [DEFAULT_GLOBAL_QUOTA_BYTES, DEFAULT_INGEST_RESERVATION_BYTES, now_iso],
        )
        try:
            _d1_query(
                "UPDATE spaces SET status = 'queued', error_message = NULL, internal_error = NULL, live_wait_until = NULL, updated_at = ? WHERE id = ?",
                [now_iso, space_id],
            )
            _d1_query(
                "INSERT INTO ingest_jobs "
                "(id, user_id, space_id, job_type, status, stage_label, progress_pct, reserved_bytes, "
                "attempts, max_attempts, started_at, created_at) "
                "VALUES (?, ?, ?, 'url_ingest', 'queued', 'Auto-healed — retrying download…', 8, ?, 1, 3, ?, ?)",
                [job_id, sp["user_id"], space_id, DEFAULT_INGEST_RESERVATION_BYTES, now_iso, now_iso],
            )
        except Exception:
            _d1_query(
                "UPDATE users SET storage_bytes_reserved = MAX(0, storage_bytes_reserved - ?) WHERE id = ?",
                [DEFAULT_INGEST_RESERVATION_BYTES, sp["user_id"]],
            )
            _d1_query(
                "UPDATE global_stats SET total_bytes_reserved = MAX(0, total_bytes_reserved - ?), updated_at = ? WHERE id = 1",
                [DEFAULT_INGEST_RESERVATION_BYTES, now_iso],
            )
            return False

        max_allowed_bytes = min(user_remaining, g_remaining)
        body = json.dumps(
            {
                "job_id": job_id,
                "space_id": space_id,
                "user_id": sp["user_id"],
                "source_url": sp["source_url"],
                "max_allowed_bytes": max_allowed_bytes,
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
            "User-Agent": USER_AGENT,
        },
    )
    try:
        with urllib.request.urlopen(req, timeout=20) as resp:
            if resp.status not in (200, 202):
                raise RuntimeError(f"Worker returned HTTP {resp.status}")
            return True
    except Exception as exc:
        retry_iso = utc_iso_now(offset_seconds=120)
        _d1_query(
            "UPDATE ingest_jobs SET failure_category = 'transient', next_retry_at = ?, "
            "stage_label = 'Auto-healed — queued for background retry…', internal_error = ? WHERE id = ?",
            [retry_iso, redact_secrets(exc, 300), job_id],
        )
        return False


def run_verification_suite() -> tuple[bool, str]:
    py = sys.executable or "python"
    cmds = [
        [py, "-m", "py_compile", "scripts/modal_public_ingest.py"],
        [py, "tests/test_modal_public_ingest_resilience.py"],
        ["npm", "run", "typecheck"],
        ["npx", "tsc", "-p", "functions/tsconfig.json", "--noEmit"],
        [
            "npx",
            "vitest",
            "run",
            "utils/__tests__/cloudRetry.test.ts",
            "utils/__tests__/cloudAlerts.test.ts",
            "utils/__tests__/cloudAccount.test.ts",
        ],
        ["npm", "run", "build:public"],
        ["node", "scripts/verify_public_build_clean.mjs"],
    ]
    for cmd in cmds:
        use_shell = os.name == "nt" and cmd[0] in ("npm", "npx")
        res = subprocess.run(
            cmd,
            cwd=ROOT,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            timeout=300,
            shell=use_shell,
        )
        if res.returncode != 0:
            return False, redact_secrets(f"Gate failed: {' '.join(cmd)}\n{(res.stdout + res.stderr)[:600]}", 700)
    return True, "All verification gates passed."


def write_github_outputs(outputs: dict[str, str]) -> None:
    gh_out = os.environ.get("GITHUB_OUTPUT", "").strip()
    if not gh_out:
        return
    with open(gh_out, "a", encoding="utf-8") as f:
        for key, val in outputs.items():
            safe_k = re.sub(r"[^A-Za-z0-9_]", "", key)
            safe_v = str(val).replace("\r", " ").replace("\n", " ").strip()
            f.write(f"{safe_k}={safe_v}\n")


def main() -> int:
    if "--replay-only" in sys.argv:
        space_id = os.environ.get("HEAL_SPACE_ID", "").strip()
        job_type = sanitize_job_type(os.environ.get("HEAL_JOB_TYPE", "transcribe"))
        try:
            ok = replay_failed_space(space_id, "transcribe" if job_type == "transcribe" else "url_ingest")
        except Exception as exc:
            print(f"[auto-healer] Post-fix replay skipped ({redact_secrets(exc, 240)})")
            ok = False
        print(f"[auto-healer] Post-fix replay for space={space_id or 'none'} ({job_type}): ok={ok}")
        return 0

    raw_job_type = os.environ.get("HEAL_JOB_TYPE", "transcribe").strip()
    error_message = os.environ.get("HEAL_ERROR_MESSAGE", "").strip()
    dry_run = os.environ.get("HEAL_DRY_RUN", "false").strip().lower() in ("true", "1", "yes")
    prefer_provider = os.environ.get("HEAL_PREFER_PROVIDER", "").strip().lower()

    if not error_message:
        print("[auto-healer] No error message supplied; exiting.")
        write_github_outputs({"has_patch": "false"})
        return 0

    sig = normalize_signature(raw_job_type, error_message)
    print(f"[auto-healer] Signature: {sig} (dry_run={dry_run})")

    if not check_circuit_breaker(sig, dry_run=dry_run):
        print(f"[auto-healer] Circuit breaker open for {sig} (>= {MAX_ATTEMPTS_PER_SIG_24H} attempts in 24h).")
        write_github_outputs({"has_patch": "false", "sig": sig})
        return 0

    if not dry_run and has_existing_open_pr(sig):
        print(f"[auto-healer] Open auto-heal PR already exists for {sig}; skipping duplicate run.")
        write_github_outputs({"has_patch": "false", "sig": sig})
        return 0

    triage = triage_error_with_decisions(raw_job_type, error_message)
    if triage.get("triaged"):
        print(f"[auto-healer] Decisions triage ({triage.get('model')}): {triage.get('reason')}")
    if not triage.get("should_patch", True):
        if not dry_run:
            record_event(sig, "auto_heal", "triage_skip", "skipped", str(triage.get("reason") or ""))
        write_github_outputs({"has_patch": "false", "sig": sig})
        return 0

    norm_job = "transcribe" if sanitize_job_type(raw_job_type) == "transcribe" else (
        "url_ingest" if sanitize_job_type(raw_job_type) in ("url-ingest", "ingest") else raw_job_type.lower()
    )
    snippets: dict[str, str] = {}
    primary_files: list[tuple[str, int]] = []
    err_lower = error_message.lower()
    for candidate in sorted(SAFE_AUTO_FIX_FILES):
        stem = Path(candidate).stem.lower()
        if candidate.lower() in err_lower or stem in err_lower:
            primary_files.append((candidate, 8000))

    default_files = (
        [("scripts/modal_public_ingest.py", 10500), ("functions/_shared/cloudRetry.ts", 6000)]
        if norm_job in ("transcribe", "url_ingest")
        else [("functions/_shared/cloudRetry.ts", 11500)]
    )
    for rel, budget in default_files:
        if not any(existing_rel == rel for existing_rel, _ in primary_files):
            primary_files.append((rel, budget))

    remaining_chars = 16500
    for rel, char_budget in primary_files:
        if remaining_chars < 1500:
            break
        cap = min(char_budget, remaining_chars)
        ex = extract_relevant_excerpt(rel, norm_job, error_message, max_chars=cap)
        if ex:
            snippets[rel] = ex
            remaining_chars -= len(ex)

    diagnosis = ""
    safe_flag = False
    prepared_edits: list[tuple[str, str, str]] = []
    touched_modal = False
    sim_texts: dict[str, str] = {}
    retry_feedback = ""

    for attempt_idx in range(2):
        try:
            plan = call_ai_diagnosis(
                raw_job_type,
                error_message,
                snippets,
                prefer_provider=prefer_provider,
                retry_feedback=retry_feedback,
            )
        except Exception as exc:
            if not dry_run:
                record_event(sig, "auto_heal", "diagnose", "failed", str(exc))
            print(f"[auto-healer] Diagnosis failed: {redact_secrets(exc, 400)}")
            return 1

        diagnosis = redact_secrets(plan.get("diagnosis") or "", 400)
        edits = list(plan.get("edits") or [])
        safe_flag = bool(plan.get("safe_to_auto_deploy"))
        print(f"[auto-healer] Attempt {attempt_idx + 1} diagnosis: {diagnosis}")
        print(f"[auto-healer] Proposed edits: {len(edits)}, safe_to_auto_deploy={safe_flag}")

        if not edits:
            if not dry_run:
                record_event(sig, "auto_heal", "no_patch", "skipped", diagnosis)
            write_github_outputs({"has_patch": "false", "sig": sig})
            return 0

        try:
            prepared_edits, touched_modal = validate_and_prepare_edits(edits)
            sim_texts = {}
            for clean_rel, find_s, rep_s in prepared_edits:
                cur = sim_texts.get(clean_rel)
                if cur is None:
                    cur = _read_utf8_raw(ROOT / clean_rel)
                sim_texts[clean_rel] = apply_single_unique_replacement(cur, find_s, rep_s, clean_rel)
            break
        except PermissionError as exc:
            msg = redact_secrets(exc, 300)
            if not dry_run:
                record_event(sig, "auto_heal", "policy_reject", "blocked", msg)
            print(f"[auto-healer] {msg}")
            write_github_outputs({"has_patch": "false", "sig": sig})
            return 0
        except ValueError as exc:
            msg = redact_secrets(exc, 300)
            print(f"[auto-healer] Attempt {attempt_idx + 1} patch validation error: {msg}")
            if attempt_idx == 0:
                retry_feedback = (
                    f"{msg}. Copy the exact verbatim lines directly from the provided excerpt "
                    "without reformatting quotes, whitespace, or line breaks."
                )
                continue
            if not dry_run:
                record_event(sig, "auto_heal", "invalid_patch", "skipped", msg)
            write_github_outputs({"has_patch": "false", "sig": sig})
            return 0

    if dry_run:
        print(
            f"[auto-healer] Dry run complete — verified {len(prepared_edits)} unique verbatim edit(s) across {sorted(sim_texts.keys())}; no files written."
        )
        write_github_outputs({"has_patch": "false", "sig": sig})
        return 0

    originals_by_path: dict[Path, str] = {}
    patched_rel_paths: list[str] = []
    try:
        for clean_rel, find_s, rep_s in prepared_edits:
            fp = ROOT / clean_rel
            current_text = _read_utf8_raw(fp)
            if fp not in originals_by_path:
                originals_by_path[fp] = current_text
                patched_rel_paths.append(clean_rel)
            updated_text = apply_single_unique_replacement(current_text, find_s, rep_s, clean_rel)
            _write_utf8_raw(fp, updated_text)

        ok, gate_msg = run_verification_suite()
        if not ok:
            for fp, orig in originals_by_path.items():
                _write_utf8_raw(fp, orig)
            record_event(sig, "auto_heal", "verify_failed", "rolled_back", gate_msg)
            print(f"[auto-healer] Verification failed; reverted changes.\n{gate_msg}")
            return 1

        touched_watcher = any(rel.startswith("functions/_shared/") for rel in patched_rel_paths)
        record_event(sig, "auto_heal", "patch_verified", "ok", diagnosis)
        write_github_outputs(
            {
                "sig": sig,
                "safe_to_auto_deploy": "true" if safe_flag else "false",
                "touched_modal": "true" if touched_modal else "false",
                "touched_watcher": "true" if touched_watcher else "false",
                "patched_files": " ".join(patched_rel_paths),
                "has_patch": "true",
            }
        )
        print(f"[auto-healer] Patch verified cleanly across {patched_rel_paths}!")
        return 0
    except Exception as exc:
        for fp, orig in originals_by_path.items():
            _write_utf8_raw(fp, orig)
        err_msg = redact_secrets(exc, 400)
        record_event(sig, "auto_heal", "apply_failed", "rolled_back", err_msg)
        print(f"[auto-healer] Failed applying patch: {err_msg}")
        return 1


if __name__ == "__main__":
    sys.exit(main())
