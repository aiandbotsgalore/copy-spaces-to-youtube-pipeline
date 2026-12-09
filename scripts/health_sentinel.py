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
EPISODES_DIR = Path("public/transcripts/episodes")
PROFILES_PATH = Path("voice_profiles.json")
QUALITY_CACHE_PATH = Path("public/transcripts/cache/transcript_quality_audit.json")
TRANSCRIPT_ALERT_THRESHOLD = 0.75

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

    url = f"https://api.github.com/repos/{repo}/actions/runs?per_page=40"
    try:
        req = urllib.request.Request(url, headers=headers)
        with urllib.request.urlopen(req, timeout=15.0) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            all_runs = data.get("workflow_runs", [])
            for r in all_runs:
                if r.get("status") != "completed":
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
    is_healthy = (
        len(triaged_failures) == 0
        and len(flagged_transcripts) == 0
        and voice_audit.get("status") == "healthy"
    )
    overall_status = "HEALTHY" if is_healthy else ("DEGRADED" if len(triaged_failures) <= 2 else "CRITICAL")

    report = {
        "timestamp": datetime.now(timezone.utc).isoformat(),
        "overall_status": overall_status,
        "voice_profiles": voice_audit,
        "transcript_coverage": transcript_audit,
        "transcript_quality": quality_audit,
        "recent_failures_count": len(runs_failed),
        "triaged_failures": triaged_failures,
        "auto_retried_count": retried_count,
        "quarantined_count": quarantined_count,
    }

    HEALTH_OUT.parent.mkdir(parents=True, exist_ok=True)
    with open(HEALTH_OUT, "w", encoding="utf-8") as f:
        json.dump(report, f, indent=2)

    # Post Discord webhook if configured and failures OR >=0.75 transcript quality alerts exist
    if discord_url and (triaged_failures or flagged_transcripts):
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

        color = 0x10b981 if is_healthy else (0xf59e0b if overall_status == "DEGRADED" else 0xef4444)
        alert_parts = []
        if triaged_failures:
            alert_parts.append(f"{len(triaged_failures)} Workflow Failure(s)")
        if flagged_transcripts:
            alert_parts.append(f"{len(flagged_transcripts)} Transcript Retranscription Alert(s)")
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
    args = parser.parse_args()

    print("[*] Running SpacePipe Health Sentinel audit...")
    res = run_sentinel(repo=args.repo, auto_retry_transient=args.auto_retry)
    print(f"[✓] Sentinel status: {res['overall_status']}. Written to {HEALTH_OUT}")


if __name__ == "__main__":
    main()
