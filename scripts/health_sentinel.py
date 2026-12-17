#!/usr/bin/env python3
"""
scripts/health_sentinel.py
SpacePipe Proactive Health Sentinel & Incident Alerting

Audits recent workflow executions, triages transient vs permanent pipeline failures,
checks archive transcript gaps and voice registry integrity, and posts structured alerts
to configured Discord and Slack webhooks.
"""

import os
import re
import io
import sys
import json
import zipfile
import tempfile
import argparse
import subprocess
from datetime import datetime, timezone
from pathlib import Path
from typing import Dict, List, Any, Optional
import urllib.request

sys.path.insert(0, str(Path(__file__).resolve().parent))
try:
    from report_dlq_issue import diagnose_root_cause
except ImportError:
    def diagnose_root_cause(log_path: str, fallback_error: str) -> tuple[str, str]:
        content = ""
        if log_path and os.path.exists(log_path):
            try:
                content = Path(log_path).read_text(encoding="utf-8", errors="ignore")
            except Exception:
                pass
        combined = f"{content}\n{fallback_error}".lower()
        if any(t in combined for t in ("429", "timeout", "errno 104", "connection reset", "zerogpu", "quota")):
            return ("Transient Network / Rate Limit / Quota Failure", "Auto-retry with exponential backoff.")
        if "replay is disabled" in combined or "space not found" in combined or "deleted" in combined:
            return ("Resource Not Found (Permanent)", "Quarantine resource; cannot be recovered.")
        return ("Unclassified Execution Failure", fallback_error[:100])

HEALTH_OUT = Path("public/pipeline_health.json")
HEALTH_NOTE_OUT = Path("public/pipeline_health_note.md")
EPISODES_DIR = Path("public/transcripts/episodes")
PROFILES_PATH = Path("voice_profiles.json")
TRANSCRIPTION_STATUS_PATH = Path("public/transcripts/transcription_status.json")
SPEAKER_AUDIT_LOG_PATH = Path("public/transcripts/speaker_label_audit.jsonl")
QUALITY_CACHE_PATH = Path("public/transcripts/cache/transcript_quality_audit.json")
TRANSCRIPT_ALERT_THRESHOLD = 0.75
GENERIC_SPEAKER_RE = re.compile(r"^(?:speaker|caller|guest|host|unknown|unidentified|unassigned)(?:[\s_#-]*\d+)?$", re.I)

_REPO_ROOT = str(Path(__file__).resolve().parent.parent)
if _REPO_ROOT not in sys.path:
    sys.path.insert(0, _REPO_ROOT)

try:
    from scripts.gemini_decisions_client import (
        TRANSCRIPT_QUALITY_CATEGORIES,
        audit_transcript_quality_with_decisions,
    )
except ImportError:
    try:
        from gemini_decisions_client import (
            TRANSCRIPT_QUALITY_CATEGORIES,
            audit_transcript_quality_with_decisions,
        )
    except ImportError:
        TRANSCRIPT_QUALITY_CATEGORIES = (
            "clean",
            "whisper_hallucination_loop",
            "garbled_nonsense",
            "wrong_language_or_music",
            "truncated_or_empty",
        )

        def audit_transcript_quality_with_decisions(*args, **kwargs):  # type: ignore
            return None


def is_transient_failure(root_cause: str) -> bool:
    low = root_cause.lower()
    return any(
        term in low
        for term in [
            "transient",
            "rate limit",
            "timeout",
            "timed out",
            "network",
            "429",
            "502",
            "503",
            "504",
            "errno 104",
            "connection reset",
            "zerogpu",
            "quota",
        ]
    )


def audit_voice_profiles() -> Dict[str, Any]:
    if not PROFILES_PATH.exists():
        return {"total": 0, "enrolled": 0, "status": "missing_file"}
    try:
        with open(PROFILES_PATH, "r", encoding="utf-8") as f:
            data = json.load(f)
        raw = data.get("profiles", {})
        profiles = list(raw.values()) if isinstance(raw, dict) else (raw if isinstance(raw, list) else [])
        enrolled = [p for p in profiles if (isinstance(p.get("embedding"), list) and len(p["embedding"]) == 192) or p.get("sample_count", 0) > 0]
        return {
            "total": len(profiles),
            "enrolled": len(enrolled),
            "status": "healthy" if len(enrolled) > 0 else "empty",
        }
    except Exception as e:
        return {"total": 0, "enrolled": 0, "status": "error", "error": str(e)}


def fetch_live_release_count(repo: str, headers: Dict[str, str]) -> Optional[int]:
    """Determines exact release count using GitHub Releases API Link pagination (2 requests)."""
    if not repo:
        return None
    try:
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100"
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            first_page = json.loads(resp.read().decode("utf-8"))
            link_header = resp.headers.get("Link", "")
        if not isinstance(first_page, list):
            return None
        last_match = re.search(r'<([^>]*[?&]page=(\d+)[^>]*)>;\s*rel="last"', link_header)
        if not last_match:
            return len(first_page)
        last_url = last_match.group(1)
        last_page_num = int(last_match.group(2))
        # GitHub REST API rejects page > 10 (1,000-item ceiling) with HTTP 422 on some tokens/endpoints.
        if last_page_num > 10:
            try:
                req_last = urllib.request.Request(last_url, headers=headers)
                with urllib.request.urlopen(req_last, timeout=15.0) as resp_last:
                    last_page = json.loads(resp_last.read().decode("utf-8"))
                if isinstance(last_page, list):
                    return (last_page_num - 1) * 100 + len(last_page)
            except urllib.error.HTTPError as he:
                if he.code == 422:
                    return 1000
                raise
        req_last = urllib.request.Request(last_url, headers=headers)
        with urllib.request.urlopen(req_last, timeout=15.0) as resp_last:
            last_page = json.loads(resp_last.read().decode("utf-8"))
        if isinstance(last_page, list):
            return (last_page_num - 1) * 100 + len(last_page)
    except Exception as e:
        print(f"[!] Notice: Could not query live release count: {e}")
    return None


def audit_transcript_coverage(live_release_count: Optional[int] = None) -> Dict[str, Any]:
    local_count = 0
    if EPISODES_DIR.exists():
        local_count = len([p for p in EPISODES_DIR.glob("*.json") if not p.name.endswith(".words.json")])

    summary_count = 0
    for summary_file in (
        Path("public/transcripts/transcripts_summary_index.json"),
        Path("public/transcripts/episodes_summary.json"),
    ):
        if not summary_file.exists():
            continue
        try:
            with open(summary_file, "r", encoding="utf-8") as f:
                s_data = json.load(f)
                if isinstance(s_data, dict):
                    eps = s_data.get("episodes", s_data)
                    summary_count = len(eps)
                elif isinstance(s_data, list):
                    summary_count = len(s_data)
            if summary_count > 0:
                break
        except Exception:
            pass

    expected = live_release_count if live_release_count is not None else max(local_count, summary_count)
    return {
        "on_disk_transcripts": local_count,
        "indexed_transcripts": summary_count,
        "expected_releases_live": expected,
        "gap_estimate": max(0, expected - max(local_count, summary_count)),
    }


def audit_recent_transcript_quality(
    *,
    episodes_dir: Path = EPISODES_DIR,
    cache_path: Path = QUALITY_CACHE_PATH,
    max_new_audits: int = 25,
    alert_threshold: float = TRANSCRIPT_ALERT_THRESHOLD,
    api_key: Optional[str] = None,
) -> Dict[str, Any]:
    """
    Phase C cached transcript quality audit on newly finished or updated transcripts
    using $0 `gemini-decision-1`. Classifies transcripts into:
      clean | whisper_hallucination_loop | garbled_nonsense | wrong_language_or_music | truncated_or_empty
    and flags items ONLY when `needs_retranscription >= alert_threshold` (default 0.75).
    """
    cache: Dict[str, Dict[str, Any]] = {}
    if cache_path.exists():
        try:
            loaded = json.loads(cache_path.read_text(encoding="utf-8"))
            if isinstance(loaded, dict) and isinstance(loaded.get("entries"), dict):
                cache = loaded["entries"]
        except Exception:
            cache = {}

    newly_audited = 0
    cache_dirty = False

    if episodes_dir.exists():
        ep_files = sorted(
            (p for p in episodes_dir.glob("*.json") if not p.name.endswith(".words.json")),
            key=lambda p: (p.stat().st_mtime_ns, p.name),
            reverse=True,
        )
        for ep_file in ep_files:
            tag = ep_file.stem
            try:
                st = ep_file.stat()
                sig = f"{st.st_mtime_ns}:{st.st_size}"
            except OSError:
                continue

            cached_entry = cache.get(tag)
            if isinstance(cached_entry, dict) and cached_entry.get("sig") == sig:
                continue

            if newly_audited >= max_new_audits:
                break

            try:
                ep_data = json.loads(ep_file.read_text(encoding="utf-8"))
            except Exception:
                continue

            verdict = audit_transcript_quality_with_decisions(
                ep_data,
                release_tag=tag,
                alert_threshold=alert_threshold,
                api_key=api_key,
            )
            if verdict is None:
                # Fail open if Decisions API or key is unavailable — don't poison cache
                break

            cache[tag] = {
                "sig": sig,
                "release_tag": tag,
                "title": str(ep_data.get("title") or tag),
                "category": verdict["category"],
                "category_confidence": verdict["category_confidence"],
                "needs_retranscription": verdict["needs_retranscription"],
                "segment_count": verdict.get("stats", {}).get("segment_count", 0),
                "total_words": verdict.get("stats", {}).get("total_words", 0),
                "model": verdict.get("model", "gemini-decision-1"),
                "audited_at": datetime.now(timezone.utc).isoformat(),
            }
            newly_audited += 1
            cache_dirty = True

    if cache_dirty:
        cache_path.parent.mkdir(parents=True, exist_ok=True)
        tmp_cache = cache_path.with_suffix(".json.tmp")
        tmp_cache.write_text(
            json.dumps(
                {
                    "version": "1.0",
                    "updated_at": datetime.now(timezone.utc).isoformat(),
                    "alert_threshold": alert_threshold,
                    "entries": cache,
                },
                indent=2,
                ensure_ascii=False,
            ),
            encoding="utf-8",
        )
        os.replace(tmp_cache, cache_path)

    counts_by_category: Dict[str, int] = {cat: 0 for cat in TRANSCRIPT_QUALITY_CATEGORIES}
    flagged: List[Dict[str, Any]] = []
    for entry in cache.values():
        cat = str(entry.get("category") or "clean")
        counts_by_category[cat] = counts_by_category.get(cat, 0) + 1
        score = float(entry.get("needs_retranscription") or 0.0)
        if score >= alert_threshold and cat != "clean":
            flagged.append({
                "release_tag": entry.get("release_tag"),
                "title": entry.get("title"),
                "category": cat,
                "category_confidence": entry.get("category_confidence", 0.0),
                "needs_retranscription": score,
                "segment_count": entry.get("segment_count", 0),
                "audited_at": entry.get("audited_at", ""),
            })

    flagged.sort(key=lambda x: (-float(x.get("needs_retranscription") or 0.0), str(x.get("release_tag") or "")))

    return {
        "cached_audited_total": len(cache),
        "newly_audited_this_run": newly_audited,
        "alert_threshold": alert_threshold,
        "flagged_count": len(flagged),
        "flagged_for_retranscription": flagged[:25],
        "counts_by_category": counts_by_category,
    }


def send_discord_alert(webhook_url: str, title: str, description: str, fields: List[Dict[str, Any]], color: int = 0x6366f1) -> bool:
    if not webhook_url or not webhook_url.startswith("http"):
        return False

    payload = {
        "embeds": [
            {
                "title": f"🛡️ SpacePipe Sentinel: {title}",
                "description": description,
                "color": color,
                "fields": fields,
                "timestamp": datetime.now(timezone.utc).isoformat(),
                "footer": {"text": "SpacePipe Gen Self-Healing Pipeline Sentinel"},
            }
        ]
    }

    try:
        req = urllib.request.Request(
            webhook_url,
            data=json.dumps(payload).encode("utf-8"),
            headers={"Content-Type": "application/json", "User-Agent": "SpacePipe-Sentinel"},
            method="POST",
        )
        with urllib.request.urlopen(req, timeout=10.0) as resp:
            return resp.status in (200, 204)
    except Exception as e:
        print(f"[!] Discord alert failed: {e}")
        return False


def fetch_run_failure_context(repo: str, run_id: int, headers: Dict[str, str]) -> tuple[str, str]:
    """Fetches failed job/step names and extracts real log tail for diagnose_root_cause."""
    step_summary = ""
    failed_job_names: List[str] = []
    try:
        jobs_url = f"https://api.github.com/repos/{repo}/actions/runs/{run_id}/jobs"
        req = urllib.request.Request(jobs_url, headers=headers)
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            jobs_data = json.loads(resp.read().decode("utf-8"))
        for job in jobs_data.get("jobs", []):
            if job.get("conclusion") == "failure":
                failed_job_names.append(job.get("name", ""))
                failed_steps = [s.get("name", "") for s in job.get("steps", []) if s.get("conclusion") == "failure"]
                if failed_steps:
                    step_summary += f"Job '{job.get('name')}' failed at step(s): {', '.join(failed_steps)}. "
    except Exception:
        pass

    tmp_log_path = ""
    try:
        logs_url = f"https://api.github.com/repos/{repo}/actions/runs/{run_id}/logs"
        req = urllib.request.Request(logs_url, headers=headers)
        with urllib.request.urlopen(req, timeout=25.0) as resp:
            zip_bytes = resp.read()
        with zipfile.ZipFile(io.BytesIO(zip_bytes)) as zf:
            collected_chunks: List[str] = []
            for zname in zf.namelist():
                if not zname.endswith(".txt"):
                    continue
                if failed_job_names and not any(jn.lower()[:12] in zname.lower() for jn in failed_job_names if jn):
                    continue
                raw_txt = zf.read(zname).decode("utf-8", errors="ignore")
                collected_chunks.append(raw_txt[-16000:])
            if not collected_chunks:
                for zname in zf.namelist():
                    if zname.endswith(".txt"):
                        collected_chunks.append(zf.read(zname).decode("utf-8", errors="ignore")[-8000:])
            if collected_chunks:
                fd, tmp_log_path = tempfile.mkstemp(prefix=f"sentinel_run_{run_id}_", suffix=".log")
                with os.fdopen(fd, "w", encoding="utf-8") as lf:
                    lf.write("\n".join(collected_chunks))
    except Exception:
        pass

    return tmp_log_path, step_summary


def _load_enrolled_speaker_tokens(profiles_path: Path = PROFILES_PATH) -> set[str]:
    """Builds normalized name/alias/handle tokens for enrolled voice profiles."""
    tokens: set[str] = set()
    if profiles_path.exists():
        try:
            raw = json.loads(profiles_path.read_text(encoding="utf-8"))
            for name, p in (raw.get("profiles") or {}).items():
                if not isinstance(p, dict) or not p.get("embedding"):
                    continue
                for val in [name, p.get("name"), p.get("handle"), p.get("twitter_handle"), p.get("x_handle")] + list(p.get("aliases") or []):
                    cleaned = re.sub(r"[^a-z0-9]", "", str(val or "").lower())
                    if len(cleaned) >= 3:
                        tokens.add(cleaned)
        except Exception:
            pass
    # Known primary X handles for enrolled regulars
    tokens.update({"loganblack", "loganblack0", "angelamaggard", "erichecker"})
    return tokens


def _load_summary_host_map(summary_path: Path = Path("public/transcripts/transcripts_summary_index.json")) -> Dict[str, str]:
    """Maps release_tag -> host_handle from transcripts_summary_index.json when present."""
    hosts: Dict[str, str] = {}
    if summary_path.exists():
        try:
            rows = json.loads(summary_path.read_text(encoding="utf-8"))
            if isinstance(rows, list):
                for row in rows:
                    if isinstance(row, dict) and row.get("release_tag"):
                        host = str(row.get("host_handle") or "").strip().lstrip("@")
                        if not host:
                            m = re.search(r"METADATA::HOST::@?([A-Za-z0-9_.\-]+)", str(row.get("body") or ""))
                            if m:
                                host = m.group(1)
                        if host:
                            hosts[str(row["release_tag"])] = host
        except Exception:
            pass
    return hosts


def audit_recent_speaker_labels(
    episodes_dir: Path = EPISODES_DIR,
    *,
    limit: int = 15,
    audit_log_path: Path = SPEAKER_AUDIT_LOG_PATH,
    profiles_path: Path = PROFILES_PATH,
    summary_path: Path = Path("public/transcripts/transcripts_summary_index.json"),
) -> Dict[str, Any]:
    """Audits the newest episode transcripts for missing speaker names or speaker-count explosion."""
    zero_named: List[str] = []
    zero_named_enrolled_or_failed: List[str] = []
    zero_named_unenrolled: List[str] = []
    diarization_collapsed: List[str] = []
    exploded: List[Dict[str, Any]] = []
    checked = 0

    enrolled_tokens = _load_enrolled_speaker_tokens(profiles_path)
    host_by_tag = _load_summary_host_map(summary_path)

    if episodes_dir.exists():
        ep_files = sorted(
            (p for p in episodes_dir.glob("*.json") if not p.name.endswith(".words.json")),
            key=lambda p: p.name,
            reverse=True,
        )[:limit]
        for p in ep_files:
            try:
                data = json.loads(p.read_text(encoding="utf-8"))
            except Exception:
                continue
            segs = data.get("segments") if isinstance(data, dict) else None
            if not isinstance(segs, list) or len(segs) < 50:
                continue
            checked += 1
            generic_labels = set()
            named_turns = 0
            not_diarized = False
            for s in segs:
                if (s or {}).get("diarization_status") == "not_performed":
                    not_diarized = True
                spk = str((s or {}).get("speaker") or "").strip()
                if not spk or GENERIC_SPEAKER_RE.match(spk):
                    if spk:
                        generic_labels.add(spk)
                else:
                    named_turns += 1
            vm = data.get("voice_matching") if isinstance(data.get("voice_matching"), dict) else {}
            vm_failed = vm.get("status") in ("no_profiles", "error")
            if not_diarized or (len(segs) >= 100 and named_turns == 0 and len(generic_labels) <= 1):
                diarization_collapsed.append(p.stem)
            if named_turns == 0:
                zero_named.append(p.stem)
                host = str(data.get("host_handle") or host_by_tag.get(p.stem) or "").strip().lstrip("@")
                host_norm = re.sub(r"[^a-z0-9]", "", host.lower())
                host_is_enrolled = bool(host_norm and any(tok in host_norm or host_norm in tok for tok in enrolled_tokens))
                if vm_failed or host_is_enrolled or (not host and not host_by_tag):
                    zero_named_enrolled_or_failed.append(p.stem)
                else:
                    zero_named_unenrolled.append(p.stem)
            if len(generic_labels) > 20:
                exploded.append({"episode": p.stem, "generic_speakers": len(generic_labels)})

    auto_changes = 0
    blocked_overwrites = 0
    if audit_log_path.exists():
        try:
            for line in audit_log_path.read_text(encoding="utf-8", errors="ignore").splitlines()[-200:]:
                if not line.strip():
                    continue
                rec = json.loads(line)
                act = rec.get("action")
                if act == "automated_change":
                    auto_changes += int(rec.get("turns") or 1)
                elif act == "blocked_overwrite_preserved_human":
                    blocked_overwrites += int(rec.get("turns") or 1)
        except Exception:
            pass

    return {
        "checked_recent_episodes": checked,
        "zero_named_episodes": zero_named,
        "zero_named_enrolled_or_failed_episodes": zero_named_enrolled_or_failed,
        "zero_named_unenrolled_episodes": zero_named_unenrolled,
        "diarization_collapsed_episodes": diarization_collapsed,
        "speaker_explosion_episodes": exploded,
        "recent_automated_label_changes": auto_changes,
        "recent_human_labels_protected": blocked_overwrites,
    }


def build_four_area_summary(
    *,
    latest_by_workflow: Dict[str, Dict[str, Any]],
    transcript_audit: Dict[str, Any],
    speaker_audit: Dict[str, Any],
    transcription_status_path: Path = TRANSCRIPTION_STATUS_PATH,
    now_utc: Optional[datetime] = None,
    stuck_locks: Optional[List[Dict[str, Any]]] = None,
) -> Dict[str, Dict[str, Any]]:
    """Builds plain-language health status for Tracking, Downloading, Transcribing, and Speaker Labels."""
    now = now_utc or datetime.now(timezone.utc)

    def _find_wf(*needles: str) -> Optional[Dict[str, Any]]:
        for run in latest_by_workflow.values():
            hay = f"{run.get('name', '')} {run.get('path', '')}".lower()
            if any(n in hay for n in needles):
                return run
        return None

    def _age_hours(run: Optional[Dict[str, Any]]) -> Optional[float]:
        if not run:
            return None
        ts = run.get("updated_at") or run.get("created_at") or ""
        try:
            dt = datetime.fromisoformat(str(ts).replace("Z", "+00:00"))
            return max(0.0, (now - dt).total_seconds() / 3600.0)
        except Exception:
            return None

    ad_run = _find_wf("auto-detect", "auto_detect_spaces")
    ad_age = _age_hours(ad_run)
    if ad_run and ad_run.get("conclusion") == "failure":
        tracking = {
            "status": "broken",
            "what_broke": "Finding new Spaces failed on the last Auto-Detect run.",
            "why": "Twitter/X scan (xactions) or GitHub release check failed. Check Auto-Detect logs or X auth cookie.",
        }
    elif ad_age is not None and ad_age > 12.0:
        tracking = {
            "status": "warning",
            "what_broke": f"Auto-Detect has not finished in {ad_age:.0f} hours.",
            "why": "Scheduled GitHub cron may be delayed or paused.",
        }
    else:
        tracking = {
            "status": "ok",
            "what_broke": "",
            "why": "Tracking ran cleanly recently.",
        }

    ing_run = None
    for run in latest_by_workflow.values():
        r_name = str(run.get("name") or "").strip().lower()
        r_path = str(run.get("path") or "").strip().lower()
        if r_path.endswith("ingest.yml") or (r_name == "ingest space"):
            ing_run = run
            break
    if ing_run and ing_run.get("conclusion") == "failure":
        downloading = {
            "status": "broken",
            "what_broke": "The latest Space download (Ingest) failed.",
            "why": "yt-dlp hit an error from X/Twitter or a dead Space; check if the Space expired or X cookies need refresh.",
        }
    else:
        downloading = {
            "status": "ok",
            "what_broke": "",
            "why": "Recent Space downloads succeeded.",
        }

    kag_run = _find_wf("kaggle", "batch_transcribe_kaggle")
    tr_run = _find_wf("transcribe or re-diarize", "transcribe_episode.yml")
    recent_untranscribed = 0
    if transcription_status_path.exists():
        try:
            ts_data = json.loads(transcription_status_path.read_text(encoding="utf-8"))
            recent_untranscribed = int(ts_data.get("recent_untranscribed_count") or 0)
        except Exception:
            pass
    kag_failed = bool(kag_run and kag_run.get("conclusion") == "failure")
    tr_ok_after_kag = bool(
        kag_failed
        and tr_run
        and tr_run.get("conclusion") == "success"
        and str(tr_run.get("created_at") or "") >= str(kag_run.get("created_at") or "")
    )
    if kag_failed and not tr_ok_after_kag:
        transcribing = {
            "status": "broken",
            "what_broke": "The scheduled Kaggle transcription batch failed or stalled in queue.",
            "why": "Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered).",
        }
    elif tr_run and tr_run.get("conclusion") == "failure":
        transcribing = {
            "status": "warning",
            "what_broke": "The latest single-episode transcription job failed.",
            "why": "Cloud GPU worker timed out or hit a transient error.",
        }
    elif recent_untranscribed > 0:
        transcribing = {
            "status": "warning",
            "what_broke": f"{recent_untranscribed} recent episode(s) are still waiting for a transcript.",
            "why": (
                "Episodes downloaded cleanly and are waiting for transcription "
                "(Kaggle weekly GPU queue is busy, so free ZeroGPU / Cloud CPU fallback is handling them)."
                if tr_ok_after_kag
                else "Episodes downloaded cleanly and are waiting for the next free GPU batch slot."
            ),
        }
    else:
        transcribing = {
            "status": "ok",
            "what_broke": "",
            "why": (
                f"Transcription healthy via ZeroGPU / Cloud CPU fallback while Kaggle weekly quota resets "
                f"({transcript_audit.get('on_disk_transcripts', 0)} transcripts on disk)."
                if tr_ok_after_kag
                else f"Transcription healthy ({transcript_audit.get('on_disk_transcripts', 0)} transcripts on disk)."
            ),
        }

    if stuck_locks:
        lock_list = ", ".join(f"{lk['tag']} ({float(lk['age_hours']):.1f}h)" for lk in stuck_locks[:5])
        lock_msg = f"{len(stuck_locks)} episode(s) have a stuck 'in progress' claim: {lock_list}"
        lock_why = (
            "A transcription job stopped without cleaning up its claim, so retries skip these episodes "
            "until the claim is removed or reaches 4 hours old."
        )
        if transcribing.get("status") == "ok":
            transcribing = {"status": "warning", "what_broke": f"{lock_msg}.", "why": lock_why}
        else:
            transcribing = {
                **transcribing,
                "what_broke": f"{transcribing.get('what_broke', '')} Also: {lock_msg}.".strip(),
                "why": f"{transcribing.get('why', '')} {lock_why}".strip(),
            }

    zero_eps = speaker_audit.get("zero_named_episodes") or []
    has_breakdown = "zero_named_enrolled_or_failed_episodes" in speaker_audit or "zero_named_unenrolled_episodes" in speaker_audit
    zero_failed_eps = (
        (speaker_audit.get("zero_named_enrolled_or_failed_episodes") or [])
        if has_breakdown
        else zero_eps
    )
    zero_unenrolled_eps = speaker_audit.get("zero_named_unenrolled_episodes") or []
    collapsed_eps = speaker_audit.get("diarization_collapsed_episodes") or []
    checked_recent = int(speaker_audit.get("checked_recent_episodes") or 0)
    systemic_zero = checked_recent >= 3 and len(zero_eps) == checked_recent
    exploded_eps = speaker_audit.get("speaker_explosion_episodes") or []

    if zero_failed_eps or collapsed_eps or systemic_zero or exploded_eps:
        parts = []
        if zero_failed_eps or systemic_zero:
            n_zero = len(zero_failed_eps) if zero_failed_eps else len(zero_eps)
            parts.append(f"{n_zero} recent episode(s) have 0 named speakers where voice matching was expected")
        if collapsed_eps:
            parts.append(f"{len(collapsed_eps)} recent episode(s) collapsed into a single generic speaker")
        if exploded_eps:
            parts.append(f"{len(exploded_eps)} recent episode(s) split into >20 generic Speaker labels")
        why_bits = []
        if exploded_eps:
            why_bits.append("Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones).")
        if zero_failed_eps or systemic_zero or collapsed_eps:
            why_bits.append("Voice matching or diarization missed speakers on an enrolled-host recording.")
        if zero_unenrolled_eps and not systemic_zero:
            why_bits.append(f"({len(zero_unenrolled_eps)} other recent Spaces were hosted by unenrolled voices, which is normal.)")
        why_bits.append("Your manual corrections remain locked and protected.")
        speaker_labels = {
            "status": "warning",
            "what_broke": "; ".join(parts) + ".",
            "why": " ".join(why_bits),
        }
    else:
        note_extra = (
            f" ({len(zero_unenrolled_eps)} recent Space(s) were hosted by unenrolled people, so generic Speaker labels are expected there.)"
            if zero_unenrolled_eps
            else ""
        )
        speaker_labels = {
            "status": "ok",
            "what_broke": "",
            "why": f"Recent transcripts have clean speaker labels and human overrides are protected.{note_extra}",
        }

    return {
        "tracking": tracking,
        "downloading": downloading,
        "transcribing": transcribing,
        "speaker_labels": speaker_labels,
    }


def render_plain_language_note(report: Dict[str, Any]) -> str:
    """Renders a short plain-English 'What Broke and Why' note for Logan."""
    status = report.get("overall_status", "UNKNOWN")
    ts = str(report.get("timestamp") or "")[:19].replace("T", " ")
    areas = report.get("four_areas") or {}
    lines = [
        f"# SpacePipe Pipeline Health — {status}",
        f"_Updated: {ts} UTC_",
        "",
    ]

    broken_or_warn = [(k, v) for k, v in areas.items() if v.get("status") != "ok"]
    if not broken_or_warn and not report.get("triaged_failures"):
        lines.append("Everything is working normally across tracking, downloading, transcribing, and speaker labels.")
    else:
        lines.append("## What Broke and Why")
        for key, info in broken_or_warn:
            label = key.replace("_", " ").title()
            badge = "BROKEN" if info.get("status") == "broken" else "NEEDS ATTENTION"
            lines.append(f"- **{label} ({badge}):** {info.get('what_broke')} — _{info.get('why')}_")
        for tf in (report.get("triaged_failures") or [])[:3]:
            lines.append(
                f"- **Workflow failed ({tf.get('name')}):** {tf.get('root_cause')} — _{tf.get('advice')}_"
            )

    ok_areas = [k.replace("_", " ").title() for k, v in areas.items() if v.get("status") == "ok"]
    if ok_areas:
        lines.append("")
        lines.append(f"**Working fine:** {', '.join(ok_areas)}.")

    spk = report.get("speaker_labels_audit") or {}
    if spk.get("recent_automated_label_changes") or spk.get("recent_human_labels_protected"):
        lines.append(
            f"**Speaker protection log:** {spk.get('recent_automated_label_changes', 0)} automated turn change(s) logged, "
            f"{spk.get('recent_human_labels_protected', 0)} human-corrected turn(s) protected from overwrite."
        )
    return "\n".join(lines).strip() + "\n"


LOCK_ASSET_NAMES = (".transcribing.lock", "default.transcribing.lock", "spacepipe.transcribing.lock")
_TRANSCRIBE_WF_NEEDLES = ("transcribe", "kaggle")


def classify_stuck_locks(
    releases: List[Dict[str, Any]],
    active_runs: List[Dict[str, Any]],
    now_utc: Optional[datetime] = None,
    min_age_hours: float = 1.0,
    hard_age_hours: float = 6.0,
) -> List[Dict[str, Any]]:
    """
    Flags release locks that look abandoned: older than min_age_hours with no active transcription run naming
    that episode (and no active Kaggle batch, which can legitimately hold locks for hours), or older than
    hard_age_hours regardless of activity.
    """
    now = now_utc or datetime.now(timezone.utc)
    active_titles = []
    kaggle_batch_active = False
    for run in active_runs or []:
        hay = f"{run.get('name', '')} {run.get('path', '')}".lower()
        if not any(n in hay for n in _TRANSCRIBE_WF_NEEDLES):
            continue
        title = str(run.get("display_title") or run.get("displayTitle") or "")
        active_titles.append(title)
        if "kaggle" in hay:
            kaggle_batch_active = True

    stuck: List[Dict[str, Any]] = []
    for rel in releases or []:
        tag = str(rel.get("tag_name") or "")
        for asset in rel.get("assets") or []:
            if asset.get("name") not in LOCK_ASSET_NAMES:
                continue
            ts = str(asset.get("updated_at") or asset.get("created_at") or "")
            try:
                age_h = max(0.0, (now - datetime.fromisoformat(ts.replace("Z", "+00:00"))).total_seconds() / 3600.0)
            except Exception:
                continue
            tag_active = any(tag and tag in t for t in active_titles)
            if age_h >= hard_age_hours or (age_h >= min_age_hours and not tag_active and not kaggle_batch_active):
                stuck.append({"tag": tag, "age_hours": round(age_h, 2), "html_url": rel.get("html_url", "")})
            break
    stuck.sort(key=lambda x: -x["age_hours"])
    return stuck


def fetch_all_releases_for_locks(repo: str, headers: Dict[str, str], max_pages: int = 15) -> List[Dict[str, Any]]:
    releases: List[Dict[str, Any]] = []
    for page in range(1, max_pages + 1):
        url = f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
        try:
            req = urllib.request.Request(url, headers=headers)
            with urllib.request.urlopen(req, timeout=20.0) as resp:
                batch = json.loads(resp.read().decode("utf-8"))
        except Exception as e:
            print(f"[!] Warning: release scan for stuck locks stopped on page {page}: {e}")
            break
        if not batch:
            break
        releases.extend(batch)
        if len(batch) < 100:
            break
    return releases


def run_sentinel(
    repo: str = "aiandbotsgalore/copy-spaces-to-youtube-pipeline",
    github_token: Optional[str] = None,
    discord_webhook: Optional[str] = None,
    auto_retry_transient: bool = False,
    max_quality_audits: int = 25,
) -> Dict[str, Any]:
    token = github_token or os.environ.get("GITHUB_TOKEN") or os.environ.get("GH_TOKEN")
    discord_url = discord_webhook or os.environ.get("DISCORD_WEBHOOK_URL")

    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-Sentinel"}
    if token:
        headers["Authorization"] = f"token {token}"

    voice_audit = audit_voice_profiles()
    live_release_count = fetch_live_release_count(repo, headers)
    transcript_audit = audit_transcript_coverage(live_release_count)
    quality_audit = audit_recent_transcript_quality(max_new_audits=max_quality_audits)

    # Query recent runs and group by workflow to judge latest status per workflow
    runs_failed: List[Dict[str, Any]] = []
    latest_by_workflow: Dict[str, Dict[str, Any]] = {}
    active_runs: List[Dict[str, Any]] = []

    url = f"https://api.github.com/repos/{repo}/actions/runs?per_page=40"
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            all_runs = data.get("workflow_runs", [])
            for r in all_runs:
                if r.get("status") != "completed":
                    active_runs.append(r)
                    continue
                wf_key = str(r.get("workflow_id") or r.get("name") or "unknown")
                if wf_key not in latest_by_workflow:
                    latest_by_workflow[wf_key] = r
                if r.get("conclusion") == "failure":
                    runs_failed.append(r)
    except Exception as e:
        print(f"[!] Warning: Unable to fetch live workflow runs: {e}")

    unresolved_failures = [
        r for r in latest_by_workflow.values() if r.get("conclusion") == "failure"
    ]

    # Triage active (unresolved) workflow failures with real log inspection
    triaged_failures = []
    retried_count = 0
    quarantined_count = 0

    for r in unresolved_failures[:6]:
        run_id = r.get("id")
        name = r.get("name", "Workflow")
        html_url = r.get("html_url", "")
        tmp_log_path, step_summary = fetch_run_failure_context(repo, run_id, headers)
        try:
            fallback_msg = f"{step_summary}Run {run_id} failed in {name}".strip()
            root_cause, advice = diagnose_root_cause(tmp_log_path, fallback_msg)
        finally:
            if tmp_log_path and os.path.exists(tmp_log_path):
                try:
                    os.unlink(tmp_log_path)
                except OSError:
                    pass

        transient = is_transient_failure(root_cause)

        status_action = "quarantined"
        if transient:
            status_action = "auto_retried" if auto_retry_transient else "retry_recommended"
            already_retried = int(r.get("run_attempt") or 1) >= 2
            if already_retried:
                # One automatic retry per run; never loop on the same failure.
                status_action = "retry_recommended"
            elif auto_retry_transient and token:
                # Dispatch rerun
                try:
                    wf_path = str(r.get("path") or "")
                    if wf_path.endswith("update_rss.yml"):
                        # A rerun of the Pages deploy always fails ("Multiple artifacts named
                        # github-pages"), so start a fresh run instead.
                        rerun_url = f"https://api.github.com/repos/{repo}/actions/workflows/update_rss.yml/dispatches"
                        rr_req = urllib.request.Request(
                            rerun_url,
                            data=json.dumps({"ref": "master"}).encode("utf-8"),
                            headers={**headers, "Content-Type": "application/json"},
                            method="POST",
                        )
                    else:
                        rerun_url = f"https://api.github.com/repos/{repo}/actions/runs/{run_id}/rerun-failed-jobs"
                        rr_req = urllib.request.Request(rerun_url, headers=headers, method="POST")
                    with urllib.request.urlopen(rr_req, timeout=10.0) as rr_resp:
                        if rr_resp.status in (201, 202, 204):
                            retried_count += 1
                except Exception:
                    pass
        else:
            quarantined_count += 1

        triaged_failures.append({
            "run_id": run_id,
            "name": name,
            "html_url": html_url,
            "root_cause": root_cause,
            "advice": advice,
            "is_transient": transient,
            "action": status_action,
        })

    flagged_transcripts = quality_audit.get("flagged_for_retranscription") or []
    speaker_audit = audit_recent_speaker_labels(EPISODES_DIR)
    stuck_locks = classify_stuck_locks(fetch_all_releases_for_locks(repo, headers), active_runs)
    four_areas = build_four_area_summary(
        latest_by_workflow=latest_by_workflow,
        transcript_audit=transcript_audit,
        speaker_audit=speaker_audit,
        stuck_locks=stuck_locks,
    )
    any_area_broken = any(v.get("status") == "broken" for v in four_areas.values())
    any_area_warning = any(v.get("status") == "warning" for v in four_areas.values())
    is_healthy = (
        len(triaged_failures) == 0
        and len(flagged_transcripts) == 0
        and voice_audit.get("status") == "healthy"
        and not any_area_broken
        and not any_area_warning
    )
    overall_status = "HEALTHY" if is_healthy else ("CRITICAL" if (len(triaged_failures) > 2 or any_area_broken) else "DEGRADED")

    report = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "overall_status": overall_status,
        "voice_profiles": voice_audit,
        "transcript_coverage": transcript_audit,
        "transcript_quality": quality_audit,
        "speaker_labels_audit": speaker_audit,
        "four_areas": four_areas,
        "stuck_release_locks": stuck_locks,
        "recent_failures_count": len(runs_failed),
        "triaged_failures": triaged_failures,
        "auto_retried_count": retried_count,
        "quarantined_count": quarantined_count,
    }
    plain_note = render_plain_language_note(report)
    report["plain_language_note"] = plain_note

    HEALTH_OUT.parent.mkdir(parents=True, exist_ok=True)
    with open(HEALTH_OUT, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)
    HEALTH_NOTE_OUT.write_text(plain_note, encoding="utf-8")

    # Post Discord webhook if configured and failures OR >=0.75 transcript quality alerts exist
    if discord_url and (triaged_failures or flagged_transcripts or stuck_locks):
        fields = [
            {"name": "Overall Status", "value": f"**{overall_status}**", "inline": True},
            {"name": "Voice Profiles", "value": f"{voice_audit.get('enrolled', 0)} / {voice_audit.get('total', 0)} Enrolled", "inline": True},
            {"name": "Transcripts On Disk", "value": f"{transcript_audit.get('on_disk_transcripts', 0)} ({transcript_audit.get('gap_estimate', 0)} missing)", "inline": True},
        ]
        for tf in triaged_failures[:3]:
            fields.append({
                "name": f"❌ {tf['name']} (Run #{tf['run_id']})",
                "value": f"**Cause:** {tf['root_cause']}\n**Action:** {tf['action']}\n[View Run Logs]({tf['html_url']})",
                "inline": False,
            })
        for fq in flagged_transcripts[:3]:
            fields.append({
                "name": f"⚠️ Transcript Quality Alert: {fq['release_tag']}",
                "value": (
                    f"**Issue:** `{fq['category']}` "
                    f"(needs_retranscription={fq['needs_retranscription']:.2f})\n"
                    f"**Episode:** {fq.get('title', fq['release_tag'])}"
                ),
                "inline": False,
            })
        for lk in stuck_locks[:3]:
            fields.append({
                "name": f"🔒 Stuck episode claim: {lk['tag']}",
                "value": f"Claimed {lk['age_hours']:.1f}h ago with no active job. [Open release]({lk['html_url']})",
                "inline": False,
            })

        color = 0x10b981 if is_healthy else (0xf59e0b if overall_status == "DEGRADED" else 0xef4444)
        alert_parts = []
        if triaged_failures:
            alert_parts.append(f"{len(triaged_failures)} Workflow Failure(s)")
        if flagged_transcripts:
            alert_parts.append(f"{len(flagged_transcripts)} Transcript Retranscription Alert(s)")
        if stuck_locks:
            alert_parts.append(f"{len(stuck_locks)} Stuck Episode Claim(s)")
        send_discord_alert(
            discord_url,
            f"Health Audit: {overall_status} ({', '.join(alert_parts)})",
            "Automated audit completed by SpacePipe Sentinel.",
            fields,
            color=color,
        )

    return report


def main():
    parser = argparse.ArgumentParser(description="SpacePipe Pipeline Sentinel & Incident Alerting")
    parser.add_argument("--repo", default="aiandbotsgalore/copy-spaces-to-youtube-pipeline", help="GitHub repo")
    parser.add_argument("--auto-retry", action="store_true", help="Automatically dispatch rerun for transient failures")
    parser.add_argument("--max-quality-audits", type=int, default=25, help="Max new LLM transcript audits (0 = offline/no LLM)")
    args = parser.parse_args()

    print("[*] Running SpacePipe Health Sentinel audit...")
    res = run_sentinel(
        repo=args.repo,
        auto_retry_transient=args.auto_retry,
        max_quality_audits=max(0, int(args.max_quality_audits)),
    )
    print(f"[✓] Sentinel status: {res['overall_status']}. Written to {HEALTH_OUT} & {HEALTH_NOTE_OUT}")


if __name__ == "__main__":
    main()
