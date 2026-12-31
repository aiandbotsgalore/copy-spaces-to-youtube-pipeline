#!/usr/bin/env python3
"""
scripts/cloud_transcribe_client.py

Client runner and batch orchestrator for SpacePipe ZeroGPU Cloud Transcriber.
Connects to Hugging Face ZeroGPU Space endpoint (via gradio_client or HTTP REST)
to transcribe and re-diarize Twitter Spaces audio with:
- Zero local GPU requirement (runs in GitHub Actions or locally)
- Quota-aware rate limiting with clean exit 0 on 429
- Atomic sync to public/transcripts/transcripts_summary_index.json
- Deterministic .srt and .txt artifact generation
- Direct asset upload to GitHub Releases
"""

import os
import re
import sys
import json
import time
import shutil
import tempfile
import datetime
import subprocess
import urllib.request
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

DEFAULT_SPACE_ENDPOINT = (os.environ.get("HF_TRANSCRIBE_ENDPOINT") or "").strip() or "loganblack0/spacepipe-transcriber"


def load_env_files():
    for f in [".env.local", ".env"]:
        p = Path(f)
        if p.exists():
            try:
                for line in p.read_text(encoding="utf-8").splitlines():
                    line = line.strip()
                    if line and not line.startswith("#") and "=" in line:
                        k, v = line.split("=", 1)
                        os.environ.setdefault(k.strip(), v.strip().strip('"').strip("'"))
            except Exception:
                pass


load_env_files()


def is_quota_error(msg: str) -> bool:
    """Detects whether an error string represents a ZeroGPU / API quota exhaustion."""
    if not msg:
        return False
    lower = msg.lower()
    return any(p in lower for p in [
        "429",
        "quota exceeded",
        "quota_exceeded",
        "zerogpu quota",
        "exceeded your gpu quota",
        "exceeded your free zerogpu quota",
        "rate limit",
        "too many requests"
    ])


def is_transient_zerogpu_error(msg: str) -> bool:
    """Detects transient proxy-token or transport errors safe to retry with a fresh client."""
    if not msg:
        return False
    lower = msg.lower()
    return any(p in lower for p in [
        "expired zerogpu proxy token",
        "readtimeout",
        "timed out",
        "connection reset",
        "connection aborted",
        "remoteprotocolerror",
        "server disconnected",
        "502 bad gateway",
        "503 service unavailable",
        "504 gateway timeout",
        "gpu task aborted",
    ])


def format_timestamp_srt(seconds: float) -> str:
    """Formats float seconds to SRT time format: HH:MM:SS,mmm"""
    total_ms = max(0, int(round(seconds * 1000)))
    ms = total_ms % 1000
    total_s = total_ms // 1000
    s = total_s % 60
    m = (total_s // 60) % 60
    h = total_s // 3600
    return f"{h:02d}:{m:02d}:{s:02d},{ms:03d}"


def format_timestamp_txt(seconds: float) -> str:
    """Formats float seconds to TXT time format: [HH:MM:SS]"""
    s = int(seconds) % 60
    m = (int(seconds) // 60) % 60
    h = int(seconds) // 3600
    return f"[{h:02d}:{m:02d}:{s:02d}]"


def generate_srt_content(segments: List[Dict[str, Any]]) -> str:
    """Generates valid SubRip (.srt) transcript content."""
    lines = []
    idx = 1
    for s in segments:
        st = format_timestamp_srt(float(s.get("start", 0.0)))
        et = format_timestamp_srt(float(s.get("end", 0.0)))
        spk = s.get("speaker", "Speaker")
        txt = str(s.get("text", "")).strip()
        lines.append(f"{idx}\n{st} --> {et}\n{spk}: {txt}\n")
        idx += 1
    return "\n".join(lines)


def generate_txt_content(segments: List[Dict[str, Any]]) -> str:
    """Generates plain text (.txt) transcript content with timestamp headers."""
    lines = []
    for s in segments:
        st = format_timestamp_txt(float(s.get("start", 0.0)))
        spk = s.get("speaker", "Speaker")
        txt = str(s.get("text", "")).strip()
        lines.append(f"{st} {spk}: {txt}")
    return "\n".join(lines)


def build_summary_entry(
    release_tag: str,
    title: str,
    audio_url: str,
    segments: List[Dict[str, Any]],
    release_id: int = 0,
    published_at: Optional[str] = None,
    episode_date: Optional[str] = None,
    host_handle: Optional[str] = None,
    body: Optional[str] = None
) -> Dict[str, Any]:
    """Builds a summary entry adhering strictly to EpisodeSummary."""
    speakers_set = set()
    total_duration = 0.0
    for s in segments:
        spk = s.get("speaker")
        if spk:
            speakers_set.add(spk)
        e = float(s.get("end", 0.0))
        if e > total_duration:
            total_duration = e

    speakers = sorted(list(speakers_set))
    now_iso = datetime.datetime.now(datetime.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")

    return {
        "release_id": release_id or int(time.time()),
        "release_tag": release_tag,
        "title": title,
        "published_at": published_at or now_iso,
        "episode_date": episode_date or (release_tag[:8] if len(release_tag) >= 8 and release_tag[:8].isdigit() else None),
        "audio_url": audio_url,
        "segment_count": len(segments),
        "duration_sec": int(round(total_duration)),
        "host_handle": host_handle,
        "speakers": speakers,
        "body": body or f"- **Title:** {title}\n- **Duration:** {int(round(total_duration))}s"
    }


def atomic_update_summary_index(index_path: str, new_entry: Dict[str, Any]):
    """
    Atomically updates transcripts_summary_index.json using a tempfile and os.replace
    to prevent file corruption during concurrent operations or CI interruptions.
    """
    index_file = Path(index_path)
    existing_entries: List[Dict[str, Any]] = []

    if index_file.exists():
        try:
            with open(index_file, "r", encoding="utf-8") as f:
                content = f.read().strip()
                if content:
                    existing_entries = json.loads(content)
        except Exception as e:
            raise ValueError(f"Cannot safely update unreadable summary index: {e}") from e

    # Upsert new_entry by release_tag
    updated = False
    for i, item in enumerate(existing_entries):
        if item.get("release_tag") == new_entry.get("release_tag"):
            # Merge fields while preserving original published_at / release_id if not supplied
            merged = dict(item)
            merged.update({k: v for k, v in new_entry.items() if v is not None})
            existing_entries[i] = merged
            updated = True
            break

    if not updated:
        existing_entries.append(new_entry)

    # Sort by release_tag descending
    existing_entries.sort(key=lambda x: str(x.get("release_tag", "")), reverse=True)

    # Atomic write via tempfile in same directory
    dir_name = os.path.dirname(os.path.abspath(index_path))
    os.makedirs(dir_name, exist_ok=True)
    temp_fd, temp_path = tempfile.mkstemp(dir=dir_name, prefix="summary_idx_", suffix=".tmp")
    try:
        with open(temp_fd, "w", encoding="utf-8") as f:
            json.dump(existing_entries, f, indent=2, ensure_ascii=False)
        os.replace(temp_path, index_path)
    finally:
        if os.path.exists(temp_path):
            try:
                os.remove(temp_path)
            except Exception:
                pass


def sync_to_local_transcripts(
    tag: str,
    title: str,
    segments: List[Dict[str, Any]],
    turns: Optional[List[Dict[str, Any]]] = None,
    audio_url: str = "",
    base_dir: str = "public/transcripts"
) -> Dict[str, str]:
    """
    Writes verified transcript JSON, SRT, and TXT artifacts and updates summary index.
    """
    ep_dir = Path(base_dir) / "episodes"
    ep_dir.mkdir(parents=True, exist_ok=True)

    json_path = ep_dir / f"{tag}.json"
    srt_path = ep_dir / f"{tag}.srt"
    txt_path = ep_dir / f"{tag}.txt"

    # Save full transcript JSON
    full_data = json.loads(json_path.read_text(encoding="utf-8")) if json_path.exists() else {}
    if not isinstance(full_data, dict):
        full_data = {}
    full_data.update({
        "release_tag": tag,
        "title": title,
        "audio_url": audio_url,
        "segments": segments,
        "turns": turns or []
    })
    contents = {
        json_path: json.dumps(full_data, indent=2, ensure_ascii=False, allow_nan=False),
        srt_path: generate_srt_content(segments),
        txt_path: generate_txt_content(segments),
    }
    staged = []
    try:
        # Stage every artifact before replacing any source file.
        for path, content in contents.items():
            with tempfile.NamedTemporaryFile(mode="w", encoding="utf-8", dir=ep_dir,
                                             suffix=".tmp", delete=False) as handle:
                staged.append((Path(handle.name), path))
                handle.write(content)
                handle.flush()
                os.fsync(handle.fileno())
        for temporary, destination in staged:
            os.replace(temporary, destination)
    finally:
        for temporary, _ in staged:
            temporary.unlink(missing_ok=True)

    # Update index
    summary_path = Path(base_dir) / "transcripts_summary_index.json"
    existing_summary = {}
    if summary_path.exists():
        entries = json.loads(summary_path.read_text(encoding="utf-8"))
        existing_summary = next((item for item in entries if item.get("release_tag") == tag), {})
    entry = build_summary_entry(tag, title, audio_url, segments,
                                **{key: existing_summary.get(key) for key in
                                   ("release_id", "published_at", "episode_date", "host_handle", "body")})
    atomic_update_summary_index(str(summary_path), entry)

    # Keep existing search-index rows consistent with the repaired canonical episode.
    search_path = Path(base_dir) / "transcripts_search_index.json"
    if search_path.exists():
        search_entries = json.loads(search_path.read_text(encoding="utf-8"))
        for episode in search_entries:
            if episode.get("release_tag") == tag:
                episode.update({"segments": segments, "segment_count": len(segments),
                                "speakers": entry["speakers"]})
        temporary = search_path.with_suffix(".tmp")
        temporary.write_text(json.dumps(search_entries, ensure_ascii=False), encoding="utf-8")
        os.replace(temporary, search_path)
    if Path(base_dir).resolve() == Path("public/transcripts").resolve():
        dist = Path("dist/transcripts")
        if dist.exists():
            (dist / "episodes").mkdir(exist_ok=True)
            for source in (json_path, srt_path, txt_path):
                shutil.copy2(source, dist / "episodes" / source.name)
            shutil.copy2(summary_path, dist / summary_path.name)
            if search_path.exists():
                shutil.copy2(search_path, dist / search_path.name)

    return {
        "json": str(json_path),
        "srt": str(srt_path),
        "txt": str(txt_path)
    }


def create_gradio_client(endpoint, token=None):
    import inspect
    from gradio_client import Client
    params = inspect.signature(Client).parameters
    kwargs = {}
    if "httpx_kwargs" in params:
        kwargs["httpx_kwargs"] = {"timeout": 300.0}
    if token:
        if "token" in params:
            kwargs["token"] = token
        elif "hf_token" in params:
            kwargs["hf_token"] = token
        else:
            raise RuntimeError("Installed gradio_client has no supported token authentication parameter")
    return Client(endpoint, **kwargs)


def clobber_upload_to_github_release(repo, tag, file_paths, token=None):
    """Uploads files to a GitHub Release with clobber semantics (uses gh CLI or pure REST fallback)."""
    str_paths = [str(p) for p in file_paths]
    if shutil.which("gh"):
        env = os.environ.copy()
        if token:
            env["GH_TOKEN"] = token
        subprocess.run(["gh", "release", "upload", tag, *str_paths, "--repo", repo, "--clobber"],
                       env=env, check=True, capture_output=True)
        return

    import urllib.parse
    tok = token or os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    rel = _gh_api_request(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", token=tok)
    existing = {a.get("name"): a.get("id") for a in rel.get("assets", [])}
    upload_base = str(rel.get("upload_url", "")).split("{", 1)[0]
    if not upload_base:
        raise RuntimeError(f"Release {tag} has no upload_url")
    for fp_str in str_paths:
        fp = Path(fp_str)
        candidate_names = {fp.name, f"default{fp.name}"} if fp.name.startswith(".") else {fp.name}
        for cname in candidate_names:
            if cname in existing and existing[cname]:
                _gh_api_request(f"https://api.github.com/repos/{repo}/releases/assets/{existing[cname]}", token=tok, method="DELETE")
        q_name = urllib.parse.quote(fp.name)
        _gh_api_request(
            f"{upload_base}?name={q_name}",
            token=tok,
            method="POST",
            data=fp.read_bytes(),
            content_type="application/octet-stream",
        )


def _gh_api_request(url: str, token: Optional[str] = None, method: str = "GET", data: Optional[bytes] = None, content_type: str = "application/json") -> Any:
    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-CloudClient"}
    if token:
        headers["Authorization"] = f"token {token}"
    if data is not None:
        headers["Content-Type"] = content_type
    req = urllib.request.Request(url, data=data, headers=headers, method=method)
    with urllib.request.urlopen(req, timeout=45) as resp:
        raw = resp.read()
        return json.loads(raw.decode("utf-8")) if raw else {}


def _is_lock_asset_name(name: str) -> bool:
    return name in (".transcribing.lock", "default.transcribing.lock", "spacepipe.transcribing.lock")


def _parse_checkpoint_part_index(name: str) -> Optional[int]:
    m = re.match(r"^(?:default|spacepipe)?\.part(\d+)\.checkpoint\.json$", str(name or ""))
    return int(m.group(1)) if m else None


def delete_release_asset_by_name(repo: str, tag: str, asset_name: str, token: Optional[str] = None) -> bool:
    """Deletes a named release asset (including GitHub dot-normalized aliases) if present."""
    try:
        rel = _gh_api_request(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", token=token)
        target_names = {asset_name}
        if asset_name in (".transcribing.lock", "spacepipe.transcribing.lock"):
            target_names.update({".transcribing.lock", "default.transcribing.lock", "spacepipe.transcribing.lock"})
        elif asset_name.startswith("."):
            target_names.add(f"default{asset_name}")
        deleted = False
        for asset in rel.get("assets", []):
            if asset.get("name") in target_names and asset.get("id"):
                _gh_api_request(f"https://api.github.com/repos/{repo}/releases/assets/{asset['id']}", token=token, method="DELETE")
                deleted = True
        return deleted
    except Exception:
        pass
    return False


def is_lock_stale(lock_payload: Dict[str, Any], stale_hours: float = 4.0, now_utc: Optional[datetime.datetime] = None) -> bool:
    """Returns True if a .transcribing.lock payload is missing/unparseable or >= stale_hours old."""
    ts_str = str(lock_payload.get("started_at") or lock_payload.get("timestamp") or "").strip()
    if not ts_str:
        return True
    try:
        started = datetime.datetime.fromisoformat(ts_str.replace("Z", "+00:00"))
        if started.tzinfo is None:
            started = started.replace(tzinfo=datetime.timezone.utc)
        now_dt = now_utc or datetime.datetime.now(datetime.timezone.utc)
        return (now_dt - started).total_seconds() >= (stale_hours * 3600.0)
    except Exception:
        return True


def acquire_release_lock(repo: str, tag: str, worker_id: str, token: Optional[str] = None, stale_hours: float = 4.0) -> bool:
    """Claims an episode by uploading spacepipe.transcribing.lock to the Release; skips if active lock < stale_hours."""
    details = fetch_release_details(repo, tag, token)
    for asset in details.get("assets", []):
        if _is_lock_asset_name(asset.get("name", "")):
            dl_url = asset.get("browser_download_url")
            if dl_url:
                try:
                    req = urllib.request.Request(dl_url, headers={"User-Agent": "SpacePipe-CloudClient"})
                    with urllib.request.urlopen(req, timeout=20) as resp:
                        lock_data = json.loads(resp.read().decode("utf-8"))
                    if not is_lock_stale(lock_data, stale_hours=stale_hours) and lock_data.get("worker_id") != worker_id:
                        return False
                except Exception:
                    return False

    with tempfile.TemporaryDirectory(prefix="sp_lock_") as tmp_dir:
        lock_file = Path(tmp_dir) / "spacepipe.transcribing.lock"
        lock_file.write_text(json.dumps({
            "worker_id": worker_id,
            "started_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
            "release_tag": tag,
        }, indent=2), encoding="utf-8")
        clobber_upload_to_github_release(repo, tag, [lock_file], token=token)
    return True


def release_lock_and_checkpoints(repo: str, tag: str, token: Optional[str] = None) -> None:
    """Deletes lock and any temporary checkpoint assets (including GitHub default.* aliases) on the Release."""
    try:
        rel = _gh_api_request(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", token=token)
        for asset in rel.get("assets", []):
            name = asset.get("name", "")
            if _is_lock_asset_name(name) or _parse_checkpoint_part_index(name) is not None:
                if asset.get("id"):
                    try:
                        _gh_api_request(f"https://api.github.com/repos/{repo}/releases/assets/{asset['id']}", token=token, method="DELETE")
                    except Exception:
                        pass
    except Exception:
        pass


def release_lock_only(repo: str, tag: str, token: Optional[str] = None) -> bool:
    """Deletes only active lock asset(s) (including dot/default aliases) on the Release."""
    deleted = False
    try:
        rel = _gh_api_request(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", token=token)
        for asset in rel.get("assets", []):
            name = asset.get("name", "")
            if _is_lock_asset_name(name) and asset.get("id"):
                try:
                    _gh_api_request(f"https://api.github.com/repos/{repo}/releases/assets/{asset['id']}", token=token, method="DELETE")
                    deleted = True
                except Exception:
                    pass
    except Exception:
        pass
    return deleted


def release_checkpoints_only(repo: str, tag: str, token: Optional[str] = None) -> None:
    """Deletes only temporary part checkpoint assets on the Release without touching any lock."""
    try:
        rel = _gh_api_request(f"https://api.github.com/repos/{repo}/releases/tags/{tag}", token=token)
        for asset in rel.get("assets", []):
            name = asset.get("name", "")
            if _parse_checkpoint_part_index(name) is not None and asset.get("id"):
                try:
                    _gh_api_request(f"https://api.github.com/repos/{repo}/releases/assets/{asset['id']}", token=token, method="DELETE")
                except Exception:
                    pass
    except Exception:
        pass


def upload_part_checkpoint(
    repo: str,
    tag: str,
    part_index: int,
    segments: List[Dict[str, Any]],
    duration_sec: float,
    token: Optional[str] = None,
    speaker_centroids: Optional[Dict[str, List[float]]] = None,
    *,
    partial: bool = False,
    completed_until_sec: Optional[float] = None,
    absolute_start_sec: float = 0.0,
    completed_stages: Optional[List[str]] = None,
    model_versions: Optional[Dict[str, str]] = None,
) -> None:
    """
    Uploads spacepipe.part{N}.checkpoint.json cleanly to the GitHub Release.
    Supports both full-part checkpoints (partial=False) and incremental intra-part
    window checkpoints (partial=True) with model-version compatibility metadata.
    """
    with tempfile.TemporaryDirectory(prefix="sp_ckpt_") as tmp_dir:
        ckpt_path = Path(tmp_dir) / f"spacepipe.part{part_index}.checkpoint.json"
        done_sec = float(completed_until_sec if completed_until_sec is not None else duration_sec)
        payload: Dict[str, Any] = {
            "schema_version": 2,
            "recording_id": f"{tag}:part{part_index}",
            "part_index": part_index,
            "partial": bool(partial),
            "duration_sec": round(float(duration_sec), 3),
            "absolute_timestamps": {
                "start_sec": round(float(absolute_start_sec), 3),
                "completed_until_sec": round(float(absolute_start_sec + done_sec), 3),
                "end_sec": round(float(absolute_start_sec + duration_sec), 3),
            },
            "completed_until_local_sec": round(done_sec, 3),
            "completed_stages": list(completed_stages or ["asr", "diarization", "voiceprints"]),
            "model_versions": dict(model_versions or {}),
            "segments": segments,
            "saved_at": datetime.datetime.now(datetime.timezone.utc).isoformat(),
        }
        if speaker_centroids:
            payload["speaker_centroids"] = speaker_centroids
        ckpt_path.write_text(json.dumps(payload, ensure_ascii=False), encoding="utf-8")
        clobber_upload_to_github_release(repo, tag, [ckpt_path], token=token)


def is_checkpoint_compatible(
    ckpt: Optional[Dict[str, Any]],
    expected_model_versions: Optional[Dict[str, str]] = None,
) -> bool:
    """
    Verifies a loaded Release checkpoint matches current model versions so resume
    never mixes incompatible ASR, diarization, or voiceprint outputs across upgrades.
    Legacy v1 checkpoints (without model_versions) remain compatible when no strict
    version mismatch is specified.
    """
    if not isinstance(ckpt, dict) or not isinstance(ckpt.get("segments"), list):
        return False
    if not expected_model_versions:
        return True
    saved = ckpt.get("model_versions")
    if not isinstance(saved, dict) or not saved:
        return True
    for k, expected_val in expected_model_versions.items():
        if expected_val and k in saved and saved[k] and saved[k] != expected_val:
            return False
    return True


_GENERIC_CLUSTER_RE = re.compile(r"^(?:Speaker\s+|UNKNOWN_|SPEAKER_)\d+$", re.IGNORECASE)


def reconcile_multipart_speakers(
    part_bundles: List[Tuple[int, List[Dict[str, Any]], Dict[str, List[float]]]],
    min_similarity: float = 0.62,
) -> List[Dict[str, Any]]:
    """
    Reconciles unmatched generic 'Speaker N' labels across independently processed parts using
    complete-linkage acoustic centroid matching (reconcile_chunk_speakers) when centroids exist,
    while safely keeping un-profiled parts non-colliding via sequential numbering.
    """
    from spacepipe_transcribe_core import reconcile_chunk_speakers

    pooled_turns: List[Dict[str, Any]] = []
    pooled_embeddings: Dict[str, List[float]] = {}
    turn_locations: List[Tuple[int, int]] = []
    out_parts: List[List[Dict[str, Any]]] = []
    next_fallback_num = 1

    for p_list_idx, (part_idx, part_segs, centroids) in enumerate(part_bundles):
        copied_part = [dict(s) for s in part_segs]
        out_parts.append(copied_part)
        prefix = f"chunk{part_idx}"
        part_generic_labels: Dict[str, int] = {}

        for s_idx, seg in enumerate(copied_part):
            spk = str(seg.get("speaker") or "").strip()
            if not _GENERIC_CLUSTER_RE.match(spk):
                continue
            if spk in centroids:
                chunk_key = f"{prefix}_{spk}"
                pooled_embeddings.setdefault(chunk_key, centroids[spk])
                pooled_turns.append({
                    "speaker": chunk_key,
                    "start": float(seg.get("start", 0.0)),
                    "end": float(seg.get("end", 0.0)),
                })
                turn_locations.append((p_list_idx, s_idx))
            elif spk not in part_generic_labels:
                part_generic_labels[spk] = next_fallback_num
                next_fallback_num += 1

        if part_generic_labels:
            for seg in copied_part:
                spk = str(seg.get("speaker") or "").strip()
                if spk in part_generic_labels:
                    mapped = f"Speaker {part_generic_labels[spk]}"
                    seg["speaker"] = mapped
                    if not seg.get("raw_speaker") or _GENERIC_CLUSTER_RE.match(str(seg.get("raw_speaker"))):
                        seg["raw_speaker"] = mapped
                    if seg.get("words"):
                        seg["words"] = [dict(w, speaker=mapped) for w in seg["words"]]

    if pooled_turns:
        reconciled_turns, _ = reconcile_chunk_speakers(pooled_turns, pooled_embeddings, min_similarity=min_similarity)
        offset = next_fallback_num - 1
        for (p_list_idx, s_idx), r_turn in zip(turn_locations, reconciled_turns):
            raw_label = str(r_turn["speaker"])
            if offset > 0:
                m = _GENERIC_CLUSTER_RE.match(raw_label)
                final_label = f"Speaker {int(raw_label.split()[-1]) + offset}" if m else raw_label
            else:
                final_label = raw_label
            seg = out_parts[p_list_idx][s_idx]
            seg["speaker"] = final_label
            if not seg.get("raw_speaker") or _GENERIC_CLUSTER_RE.match(str(seg.get("raw_speaker"))):
                seg["raw_speaker"] = final_label
            if seg.get("words"):
                seg["words"] = [dict(w, speaker=final_label) for w in seg["words"]]

    return [seg for part in out_parts for seg in part]


def load_part_checkpoint(repo: str, tag: str, part_index: int, token: Optional[str] = None) -> Optional[Dict[str, Any]]:
    """Loads part{N}.checkpoint.json (or dot/default aliases) from the GitHub Release if already completed."""
    details = fetch_release_details(repo, tag, token)
    for asset in details.get("assets", []):
        if _parse_checkpoint_part_index(asset.get("name", "")) == part_index and asset.get("browser_download_url"):
            try:
                req = urllib.request.Request(asset["browser_download_url"], headers={"User-Agent": "SpacePipe-CloudClient"})
                with urllib.request.urlopen(req, timeout=30) as resp:
                    return json.loads(resp.read().decode("utf-8"))
            except Exception:
                return None
    return None


def _candidate_hf_tokens(explicit_token: Optional[str] = None) -> List[Optional[str]]:
    tokens: List[Optional[str]] = []
    for t in (explicit_token, os.environ.get("HF_TOKEN"), os.environ.get("HF_BACKUP_TOKEN")):
        cleaned = (t or "").strip()
        if cleaned and cleaned not in tokens:
            tokens.append(cleaned)
    return tokens or [None]


def _invoke_zerogpu_once(
    action: str,
    audio_url: str,
    target_endpoint: str,
    token: Optional[str],
    api_key: str,
    existing_segments: Optional[List[Dict[str, Any]]] = None,
    enrolled_profiles: Optional[Dict[str, Any]] = None,
) -> Dict[str, Any]:
    client = create_gradio_client(target_endpoint, token)

    if action == "transcribe":
        result = client.predict(
            audio_url=audio_url,
            api_key=api_key,
            min_speakers=1,
            max_speakers=15,
            api_name="/transcribe"
        )
    elif action == "rediarize":
        segs_json = json.dumps(existing_segments or [])
        profiles_json = json.dumps(enrolled_profiles or {})
        result = client.predict(
            audio_url=audio_url,
            existing_segments_json=segs_json,
            api_key=api_key,
            enrolled_profiles_json=profiles_json,
            min_speakers=1,
            max_speakers=15,
            api_name="/rediarize"
        )
    else:
        raise ValueError(f"Unknown action: {action}")

    if isinstance(result, str):
        return json.loads(result)
    return result


def _invoke_zerogpu_chunk_once(
    chunk_path: str,
    target_endpoint: str,
    token: Optional[str],
    api_key: str,
    min_speakers: int = 1,
    max_speakers: int = 15,
) -> Dict[str, Any]:
    import base64
    raw_bytes = Path(chunk_path).read_bytes()
    audio_b64 = base64.b64encode(raw_bytes).decode("ascii")
    audio_ext = Path(chunk_path).suffix.lstrip(".").lower() or "mp3"
    client = create_gradio_client(target_endpoint, token)
    result = client.predict(
        audio_b64=audio_b64,
        api_key=api_key,
        min_speakers=min_speakers,
        max_speakers=max_speakers,
        audio_ext=audio_ext,
        api_name="/transcribe_chunk",
    )
    if isinstance(result, str):
        return json.loads(result)
    return result


def _download_audio_for_chunking(audio_url: str, dest_path: str) -> None:
    """Streams remote audio to local disk for exact sample-accurate silence chunking."""
    headers = {"User-Agent": "SpacePipe-ZeroGPUClient/2.0"}
    gh_tok = (os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or "").strip()
    if gh_tok and ("github.com" in audio_url or "githubusercontent.com" in audio_url):
        headers["Authorization"] = f"token {gh_tok}"
    req = urllib.request.Request(audio_url, headers=headers)
    with urllib.request.urlopen(req, timeout=180) as resp, open(dest_path, "wb") as f_out:
        shutil.copyfileobj(resp, f_out, length=1024 * 1024)


def _transcribe_audio_url_chunked(
    audio_url: str,
    target_endpoint: str,
    tokens: List[Optional[str]],
    api_key: str,
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    max_chunk_sec: float = 720.0,
) -> Dict[str, Any]:
    """
    Downloads and silence-chunks an episode locally on CPU, sending each bounded chunk
    (<=12 min lossless 16kHz mono FLAC) as its own /transcribe_chunk request so every
    chunk gets a fresh ZeroGPU proxy token and supports mid-episode HF token rotation.
    """
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from spacepipe_transcribe_core import (
        condition_audio_to_16k_mono,
        detect_silence_cut_points,
        find_ffmpeg,
        match_biometrics_1to1,
        project_diarization_onto_segments,
        reconcile_chunk_speakers,
        split_segments_by_word_speakers,
    )

    with tempfile.TemporaryDirectory(prefix="sp_zg_chunks_") as tmp_dir:
        raw_audio = os.path.join(tmp_dir, "input_audio")
        conditioned_wav = os.path.join(tmp_dir, "conditioned.wav")

        print(f"[ZeroGPU] Downloading audio for silence-aligned chunking...")
        _download_audio_for_chunking(audio_url, raw_audio)
        condition_audio_to_16k_mono(raw_audio, conditioned_wav)
        try:
            os.remove(raw_audio)
        except OSError:
            pass

        cut_points = detect_silence_cut_points(conditioned_wav, max_chunk_sec=max_chunk_sec)
        total_dur = float(cut_points[-1]) if cut_points else 0.0
        chunk_specs: List[Tuple[float, float]] = []
        curr = 0.0
        for ct in cut_points:
            if (ct - curr) > 0.5:
                chunk_specs.append((curr, ct))
            curr = ct

        print(f"[ZeroGPU] Split {total_dur / 60.0:.1f} min audio into {len(chunk_specs)} chunk(s) (<= {int(max_chunk_sec // 60)} min each).")

        all_segments: List[Dict[str, Any]] = []
        all_turns: List[Dict[str, Any]] = []
        cluster_embs: Dict[str, List[float]] = {}
        ffmpeg_bin = find_ffmpeg()
        token_idx = 0

        for i, (start_sec, end_sec) in enumerate(chunk_specs):
            chunk_len = end_sec - start_sec
            chunk_mp3 = os.path.join(tmp_dir, f"chunk_{i}.mp3")
            subprocess.run(
                [
                    ffmpeg_bin, "-nostdin", "-y",
                    "-ss", f"{start_sec:.3f}",
                    "-t", f"{chunk_len:.3f}",
                    "-i", conditioned_wav,
                    "-ar", "16000",
                    "-ac", "1",
                    "-b:a", "48k",
                    chunk_mp3,
                ],
                stdout=subprocess.PIPE,
                stderr=subprocess.PIPE,
                check=True,
            )

            t0 = time.monotonic()
            chunk_res: Optional[Dict[str, Any]] = None
            last_err_msg = ""

            try:
                while token_idx < len(tokens):
                    tok = tokens[token_idx]
                    transient_retries = 0
                    rotated = False
                    while transient_retries <= 2:
                        try:
                            res = _invoke_zerogpu_chunk_once(
                                chunk_path=chunk_mp3,
                                target_endpoint=target_endpoint,
                                token=tok,
                                api_key=api_key,
                            )
                            if isinstance(res, dict) and res.get("error"):
                                err_str = str(res["error"])
                                last_err_msg = err_str
                                if is_quota_error(err_str):
                                    if token_idx + 1 < len(tokens):
                                        print(f"[!] ZeroGPU quota hit on HF token #{token_idx + 1} at chunk {i + 1}/{len(chunk_specs)}; rotating to backup HF token...")
                                        token_idx += 1
                                        rotated = True
                                        break
                                    return {"error": err_str}
                                if is_transient_zerogpu_error(err_str) and transient_retries < 2:
                                    transient_retries += 1
                                    print(f"[!] Transient ZeroGPU error on chunk {i + 1}/{len(chunk_specs)} ({err_str[:120]}); retrying ({transient_retries}/2) with fresh client...")
                                    time.sleep(3 * transient_retries)
                                    continue
                                return {"error": err_str}
                            chunk_res = res
                            break
                        except Exception as exc:
                            err_str = f"{type(exc).__name__}: {exc}"
                            last_err_msg = err_str
                            if "cannot find a function with `api_name`" in err_str.lower() or "invalid api_name" in err_str.lower():
                                raise NotImplementedError(err_str) from exc
                            if is_quota_error(err_str):
                                if token_idx + 1 < len(tokens):
                                    print(f"[!] ZeroGPU quota hit on HF token #{token_idx + 1} at chunk {i + 1}/{len(chunk_specs)}; rotating to backup HF token...")
                                    token_idx += 1
                                    rotated = True
                                    break
                                return {"error": err_str}
                            if is_transient_zerogpu_error(err_str) and transient_retries < 2:
                                transient_retries += 1
                                print(f"[!] Transient ZeroGPU exception on chunk {i + 1}/{len(chunk_specs)} ({err_str[:120]}); retrying ({transient_retries}/2) with fresh client...")
                                time.sleep(3 * transient_retries)
                                continue
                            return {"error": err_str}
                    if chunk_res is not None:
                        break
                    if not rotated:
                        return {"error": last_err_msg or f"ZeroGPU chunk {i + 1} failed"}
            finally:
                try:
                    os.remove(chunk_mp3)
                except OSError:
                    pass

            if chunk_res is None:
                return {"error": last_err_msg or f"ZeroGPU chunk {i + 1} returned no data"}

            c_segs = chunk_res.get("segments", [])
            for s in c_segs:
                s_copy = dict(s)
                s_copy["start"] = float(s_copy.get("start", 0.0)) + start_sec
                s_copy["end"] = float(s_copy.get("end", 0.0)) + start_sec
                if isinstance(s_copy.get("words"), list):
                    s_copy["words"] = [
                        dict(w, start=float(w["start"]) + start_sec, end=float(w["end"]) + start_sec)
                        if isinstance(w, dict) and w.get("start") is not None and w.get("end") is not None
                        else w
                        for w in s_copy["words"]
                    ]
                all_segments.append(s_copy)

            for t in chunk_res.get("turns", []):
                t_copy = dict(t)
                t_copy["speaker"] = f"chunk{i}_{t_copy['speaker']}"
                t_copy["start"] = float(t_copy.get("start", 0.0)) + start_sec
                t_copy["end"] = float(t_copy.get("end", 0.0)) + start_sec
                all_turns.append(t_copy)

            for spk, emb in (chunk_res.get("embeddings") or {}).items():
                cluster_embs[f"chunk{i}_{spk}"] = emb

            elapsed = time.monotonic() - t0
            print(f"[ZeroGPU] Chunk {i + 1}/{len(chunk_specs)} ({start_sec / 60.0:.1f}m-{end_sec / 60.0:.1f}m) done in {elapsed:.1f}s ({len(c_segs)} segments)")

    centroids: Dict[str, List[float]] = {}
    matched_speakers: Dict[str, str] = {}
    if all_turns:
        all_turns, centroids = reconcile_chunk_speakers(all_turns, cluster_embs)
        all_segments = project_diarization_onto_segments(all_segments, all_turns)
        all_segments = split_segments_by_word_speakers(all_segments)
    else:
        for seg in all_segments:
            seg.setdefault("speaker", "Speaker 1")

    resolved_biometrics = False
    if enrolled_profiles and centroids:
        matched_speakers = match_biometrics_1to1(
            centroids,
            enrolled_profiles,
            min_similarity=0.54,
            min_margin=0.06,
        )
        for seg in all_segments:
            raw_spk = seg.get("speaker", "Speaker 1")
            seg.setdefault("raw_speaker", raw_spk)
            if raw_spk in matched_speakers:
                seg["speaker"] = matched_speakers[raw_spk]
                seg["attribution"] = {"method": "acoustic", "model": "speechbrain/spkrec-ecapa-voxceleb"}
            for word in seg.get("words", []):
                if isinstance(word, dict):
                    w_raw = word.get("speaker", raw_spk)
                    word["raw_speaker"] = w_raw
                    word["speaker"] = matched_speakers.get(w_raw, w_raw)
        resolved_biometrics = True
        print(f"[✓] Local biometric matching on ZeroGPU embeddings: {matched_speakers or 'no confident matches'}")

    return {
        "status": "success",
        "segments": all_segments,
        "turns": all_turns,
        "matched_speakers": matched_speakers,
        "clusters": centroids,
        "duration_seconds": total_dur,
        "resolved_biometrics": resolved_biometrics,
    }


def call_zerogpu_space(
    action: str,
    audio_url: str,
    endpoint: Optional[str] = None,
    existing_segments: Optional[List[Dict[str, Any]]] = None,
    enrolled_profiles: Optional[Dict[str, Any]] = None,
    hf_token: Optional[str] = None,
    space_api_key: Optional[str] = None
) -> Dict[str, Any]:
    """
    Calls the Hugging Face ZeroGPU Space endpoint with HF_TOKEN -> HF_BACKUP_TOKEN rotation.
    For action='transcribe', chunks audio locally into <=12 min silence-aligned FLAC slices
    so each chunk runs under a fresh ZeroGPU proxy token in a single GPU lease.
    """
    api_key = space_api_key or os.environ.get("SPACE_API_KEY", "")
    target_endpoint = (endpoint or DEFAULT_SPACE_ENDPOINT or "").strip() or "loganblack0/spacepipe-transcriber"

    try:
        from gradio_client import Client  # noqa: F401
    except ImportError:
        raise RuntimeError("gradio_client is required to connect to SpacePipe ZeroGPU Space.")

    tokens = _candidate_hf_tokens(hf_token)

    if action == "transcribe":
        try:
            return _transcribe_audio_url_chunked(
                audio_url=audio_url,
                target_endpoint=target_endpoint,
                tokens=tokens,
                api_key=api_key,
                enrolled_profiles=enrolled_profiles,
            )
        except NotImplementedError:
            print("[!] Space does not expose /transcribe_chunk yet; falling back to legacy /transcribe endpoint...")

    last_err: Optional[Exception] = None
    last_res: Optional[Dict[str, Any]] = None

    for idx, tok in enumerate(tokens):
        try:
            res = _invoke_zerogpu_once(
                action=action,
                audio_url=audio_url,
                target_endpoint=target_endpoint,
                token=tok,
                api_key=api_key,
                existing_segments=existing_segments,
                enrolled_profiles=enrolled_profiles,
            )
            last_res = res
            if isinstance(res, dict) and res.get("error") and is_quota_error(str(res["error"])) and idx + 1 < len(tokens):
                print(f"[!] ZeroGPU quota hit on HF token #{idx + 1}; retrying with backup HF token...")
                continue
            return res
        except Exception as exc:
            last_err = exc
            if is_quota_error(str(exc)) and idx + 1 < len(tokens):
                print(f"[!] ZeroGPU quota hit on HF token #{idx + 1}; retrying with backup HF token...")
                continue
            raise

    if last_res is not None:
        return last_res
    if last_err is not None:
        raise last_err
    return {"error": "ZeroGPU call failed without response"}


def fetch_release_details(repo: str, tag: str, token: Optional[str] = None) -> Dict[str, Any]:
    """Finds primary audio download URL and release metadata for a release tag."""
    import re
    url = f"https://api.github.com/repos/{repo}/releases/tags/{tag}"
    headers = {"Accept": "application/vnd.github.v3+json", "User-Agent": "SpacePipe-ZeroGPUClient"}
    if token:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(url, headers=headers)
    details: Dict[str, Any] = {}
    try:
        with urllib.request.urlopen(req, timeout=30) as resp:
            data = json.loads(resp.read().decode("utf-8"))
            details["release_id"] = data.get("id")
            details["title"] = data.get("name") or tag
            details["published_at"] = data.get("published_at") or data.get("created_at")
            body = data.get("body") or ""
            details["body"] = body
            m_host = re.search(r"METADATA::HOST::@?([A-Za-z0-9_.\-]+)", body)
            if m_host:
                details["host_handle"] = m_host.group(1)
            m_date = re.search(r"METADATA::EPISODE_DATE::(\d{8})", body)
            if m_date:
                d = m_date.group(1)
                details["episode_date"] = f"{d[:4]}-{d[4:6]}-{d[6:8]}"
            details["assets"] = data.get("assets", [])
            audio_assets = [
                asset for asset in details["assets"]
                if asset.get("name", "").lower().endswith((".mp3", ".m4a", ".wav"))
                and not asset.get("name", "").lower().startswith("clip_")
                and not re.match(r"^(?:(\d+)h)?(\d+)m(\d+)s", asset.get("name", "").lower())
            ]
            def _part_sort_key(asset_item):
                nm = asset_item.get("name", "")
                m_p = re.search(r"part[_-]?(\d+)", nm, re.IGNORECASE)
                return (0, int(m_p.group(1)), nm) if m_p else (1, 0, nm)
            audio_assets.sort(key=_part_sort_key)
            audio_urls = [a.get("browser_download_url") for a in audio_assets if a.get("browser_download_url")]
            if audio_urls:
                details["audio_url"] = audio_urls[0]
                details["audio_urls"] = audio_urls
    except Exception as e:
        print(f"[Warning] Could not fetch release info for {tag}: {e}")
    return details


def fetch_release_audio_url(repo: str, tag: str, token: Optional[str] = None) -> Optional[str]:
    """Finds the primary audio download URL for a release tag."""
    return fetch_release_details(repo, tag, token).get("audio_url")


def load_verified_voice_profiles(expected_embedding_model: Optional[str] = None) -> Dict[str, Any]:
    """
    Loads verified voice profiles from voice_profiles.json matching `expected_embedding_model`
    (defaults to config/pipeline_models.json's active `voiceprints.default_model`, falling back
    to `speechbrain/spkrec-ecapa-voxceleb`). Strictly rejects cross-model embeddings even when
    vector dimensions match.
    """
    from spacepipe_transcribe_core import (
        ECAPA_MODEL_ID,
        extract_profile_embedding,
        load_pipeline_model_config,
    )

    if not expected_embedding_model:
        cfg = load_pipeline_model_config()
        expected_embedding_model = (
            os.environ.get("VOICEPRINT_MODEL")
            or (cfg.get("voiceprints") or {}).get("default_model")
            or ECAPA_MODEL_ID
        )

    for candidate in (
        Path("voice_profiles.json"),
        Path(__file__).resolve().parent.parent / "voice_profiles.json",
        Path("public/voice_profiles.json"),
    ):
        if candidate.exists():
            try:
                raw = json.loads(candidate.read_text(encoding="utf-8"))
                profiles = raw.get("profiles", {}) if isinstance(raw, dict) else {}
                out: Dict[str, Any] = {}
                for name, p in profiles.items():
                    if not isinstance(p, dict):
                        continue
                    if p.get("identity_verified") is not True or p.get("suggestions_paused") is True:
                        continue
                    if not (
                        p.get("sample_audio_url_cdn")
                        or p.get("sample_audio_path")
                        or p.get("sample_audio_url")
                        or p.get("samples")
                    ):
                        continue
                    vec = extract_profile_embedding(
                        p,
                        expected_embedding_model=expected_embedding_model,
                        require_verified=True,
                    )
                    if vec is not None:
                        out[name] = p
                return out
            except Exception as e:
                print(f"[Warning] Could not parse {candidate}: {e}")
    return {}


def _download_existing_release_segments(rel_details: Dict[str, Any], tag: str, token: Optional[str] = None) -> List[Dict[str, Any]]:
    """Loads existing segments from local archive or Release JSON/TXT asset for --rediarize-only."""
    local_ep = Path("public/transcripts/episodes") / f"{tag}.json"
    tok = (token or os.environ.get("RELEASE_UPLOAD_PAT") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or "").strip()
    headers = {"User-Agent": "SpacePipe-CloudClient"}
    if tok:
        headers["Authorization"] = f"token {tok}"
    assets = rel_details.get("assets", [])
    clip_re = re.compile(r"^(?:\d+h)?\d{1,3}m\d{2}s_", re.IGNORECASE)
    json_assets = [
        a for a in assets
        if a.get("name", "").endswith(".json")
        and not a.get("name", "").endswith(("_clips.json", ".embeddings.json", "_voiceprints.json", ".checkpoint.json"))
        and a.get("name") != "clips_catalog.json"
        and not clip_re.match(a.get("name", ""))
        and a.get("browser_download_url")
    ]
    json_assets.sort(
        key=lambda a: (a.get("updated_at") or a.get("created_at") or "", int(a.get("size") or 0)),
        reverse=True,
    )
    for a in json_assets:
        try:
            req = urllib.request.Request(a["browser_download_url"], headers=headers)
            with urllib.request.urlopen(req, timeout=45) as resp:
                payload = json.loads(resp.read().decode("utf-8"))
            segs = payload.get("segments", []) if isinstance(payload, dict) else (payload if isinstance(payload, list) else [])
            if segs:
                return segs
        except Exception:
            pass
    if local_ep.exists():
        try:
            d = json.loads(local_ep.read_text(encoding="utf-8"))
            if isinstance(d, dict) and d.get("segments"):
                return d["segments"]
        except Exception:
            pass
    return []


def _ensure_speaker_resolution_cpu(segments: List[Dict[str, Any]], audio_url: str, title: str, tag: str) -> List[Dict[str, Any]]:
    """Runs SpeechBrain diarization (if single/un-diarized) + biometric voiceprint matching on downloaded audio."""
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    from transcribe_and_diarize import _diarize_segments_speechbrain, resolve_speakers_intelligently
    from spacepipe_transcribe_core import align_raw_speaker_tags, preserve_verified_by_iou

    orig_segments = [dict(s) for s in segments]
    unverified_prep = []
    for s in segments:
        ns = dict(s)
        is_verified = bool(ns.get("speaker_verified")) or (
            isinstance(ns.get("attribution"), dict) and ns["attribution"].get("method") == "human_verified"
        )
        if not is_verified:
            ns["speaker"] = "Speaker 1"
            ns.pop("raw_speaker", None)
            ns.pop("attribution", None)
            ns.pop("diarization_status", None)
        unverified_prep.append(ns)

    with tempfile.TemporaryDirectory(prefix="sp_cpu_diar_") as tmp_audio_dir:
        src_ext = ".m4a" if audio_url.lower().split("?")[0].endswith(".m4a") else ".mp3"
        local_mp3 = Path(tmp_audio_dir) / f"{tag}{src_ext}"
        import requests as _req
        with _req.get(audio_url, stream=True, timeout=180) as r:
            r.raise_for_status()
            with open(local_mp3, "wb") as f_out:
                for chunk in r.iter_content(chunk_size=1048576):
                    if chunk:
                        f_out.write(chunk)
        diarized = _diarize_segments_speechbrain(local_mp3, unverified_prep)
        resolved, _ = resolve_speakers_intelligently(diarized, title=title, audio_path=local_mp3)
        resolved = preserve_verified_by_iou(orig_segments, resolved, iou_threshold=0.80)
        align_raw_speaker_tags(resolved)
        return resolved


def main():
    import argparse
    parser = argparse.ArgumentParser(description="SpacePipe ZeroGPU Cloud Transcriber Client")
    parser.add_argument("--release-tag", type=str, help="Release tag to transcribe")
    parser.add_argument("--audio-url", type=str, help="Direct audio URL")
    parser.add_argument("--title", type=str, help="Episode title")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline", help="GitHub repo")
    parser.add_argument("--endpoint", type=str, help="ZeroGPU Space endpoint")
    parser.add_argument("--no-upload", action="store_true", help="Do not upload assets to release")
    parser.add_argument("--rediarize-only", action="store_true", help="Re-diarize and re-label existing transcript speakers without re-transcribing")
    parser.add_argument("--skip-index", action="store_true", help="Skip updating local summary/search index files")
    parser.add_argument("--fallback-engine", type=str, default="none", choices=["none", "whisper"], help="Optional fallback engine when ZeroGPU hits quota")
    parser.add_argument(
        "--no-kaggle-fallback",
        action="store_true",
        help="Disable bouncing multi-part ZeroGPU quota failures back to batch_transcribe_kaggle.yml (prevents ping-pong loops)",
    )
    parser.add_argument(
        "--modal-fallback",
        action="store_true",
        help="When Kaggle fallback is disabled and Modal credentials are configured, escalate multi-part ZeroGPU quota failures to Modal GPU",
    )
    parser.add_argument("--gh-token", type=str, help="GitHub token")

    args = parser.parse_args()

    token = args.gh_token or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN")
    rel_details: Dict[str, Any] = {}
    if args.release_tag:
        rel_details = fetch_release_details(args.repo, args.release_tag, token)
    audio_urls: List[str] = [args.audio_url] if args.audio_url else list(rel_details.get("audio_urls") or [])
    if not audio_urls and rel_details.get("audio_url"):
        audio_urls = [rel_details["audio_url"]]

    if not audio_urls:
        print("[Error] No audio URL provided or found on release.")
        sys.exit(1)

    audio_url = audio_urls[0]
    tag = args.release_tag or "custom_transcription"
    title = args.title or rel_details.get("title") or tag
    enrolled_profiles = load_verified_voice_profiles()

    if args.rediarize_only:
        existing_segs = _download_existing_release_segments(rel_details, tag, token=token)
        if not existing_segs:
            print(f"[Error] No existing transcript found for --rediarize-only on {tag}.")
            sys.exit(1)
        print(f"[*] Cloud --rediarize-only on {tag} ({len(existing_segs)} segments, {len(audio_urls)} audio part(s))...")
        if len(audio_urls) == 1:
            segments = _ensure_speaker_resolution_cpu(existing_segs, audio_urls[0], title, tag)
        else:
            # Part-by-part SpeechBrain diarization + cross-part centroid reconciliation (no multi-hour RAM concat)
            sys.path.insert(0, str(Path(__file__).resolve().parent))
            from transcribe_and_diarize import (
                _clear_speechbrain_encoders,
                _decode_audio_16k_mono,
                _diarize_segments_speechbrain,
                extract_generic_speaker_centroids,
                resolve_speakers_intelligently,
            )
            from spacepipe_transcribe_core import align_raw_speaker_tags, compute_pcm_duration_sec, preserve_verified_by_iou
            import requests as _req
            orig_segments = [dict(s) for s in existing_segs]
            part_bundles: List[Tuple[int, List[Dict[str, Any]], Dict[str, List[float]]]] = []
            seg_cursor = 0
            time_offset = 0.0
            try:
                with tempfile.TemporaryDirectory(prefix="sp_mp_rediar_") as tmp_dir:
                    for idx_p, u_p in enumerate(audio_urls, 1):
                        p_ext = ".m4a" if u_p.lower().split("?")[0].endswith(".m4a") else ".mp3"
                        p_mp3 = Path(tmp_dir) / f"part_{idx_p}{p_ext}"
                        with _req.get(u_p, stream=True, timeout=180) as r:
                            r.raise_for_status()
                            with open(p_mp3, "wb") as f_out:
                                for ch in r.iter_content(chunk_size=1048576):
                                    if ch:
                                        f_out.write(ch)
                        arr, _, wav_d = _decode_audio_16k_mono(p_mp3)
                        p_mp3.unlink(missing_ok=True)
                        if arr is None:
                            if wav_d:
                                shutil.rmtree(wav_d, ignore_errors=True)
                            continue
                        part_dur = compute_pcm_duration_sec(arr, 16000)
                        if idx_p == len(audio_urls):
                            part_slice = existing_segs[seg_cursor:]
                        else:
                            part_end_time = time_offset + part_dur
                            next_cursor = seg_cursor
                            while next_cursor < len(existing_segs) and float(existing_segs[next_cursor].get("start", 0.0)) < part_end_time + 1.0:
                                next_cursor += 1
                            part_slice = existing_segs[seg_cursor:next_cursor]
                            seg_cursor = next_cursor
                        if part_slice:
                            prep = [dict(s, speaker="Speaker 1") for s in part_slice]
                            diarized = _diarize_segments_speechbrain(
                                Path(f"{tag}_part{idx_p}"),
                                prep,
                                time_offset=time_offset,
                                predecoded_audio=arr,
                                clear_encoder_cache=False,
                            )
                            resolved, _ = resolve_speakers_intelligently(
                                diarized,
                                title=title,
                                predecoded_audio=arr,
                                time_offset=time_offset,
                                clear_encoder_cache=False,
                            )
                            part_centroids = extract_generic_speaker_centroids(
                                resolved,
                                predecoded_audio=arr,
                                time_offset=time_offset,
                                clear_encoder_cache=False,
                            )
                            part_bundles.append((idx_p, resolved, part_centroids))
                        del arr
                        if wav_d:
                            shutil.rmtree(wav_d, ignore_errors=True)
                        time_offset += part_dur
            finally:
                _clear_speechbrain_encoders()
            reconciled = reconcile_multipart_speakers(part_bundles) if part_bundles else existing_segs
            segments = preserve_verified_by_iou(orig_segments, reconciled, iou_threshold=0.80)
            align_raw_speaker_tags(segments)
        turns = []
    else:
        print(f"[*] Calling ZeroGPU Space endpoint for {tag} ({len(audio_urls)} audio part(s))...")
        all_segments: List[Dict[str, Any]] = []
        part_bundles: List[Tuple[int, List[Dict[str, Any]], Dict[str, List[float]]]] = []
        turns: List[Dict[str, Any]] = []
        time_offset = 0.0
        fallback_needed = False
        any_part_resolved_via_zerogpu = False

        for idx_p, p_url in enumerate(audio_urls, 1):
            try:
                res = call_zerogpu_space(
                    action="transcribe",
                    audio_url=p_url,
                    endpoint=args.endpoint,
                    enrolled_profiles=enrolled_profiles,
                )
            except Exception as exc:
                res = {"error": f"ZeroGPU call raised {type(exc).__name__}: {exc}"}
            if res.get("error"):
                err_msg = str(res["error"])
                if args.fallback_engine != "none":
                    print(
                        f"[!] ZeroGPU quota/error hit on part {idx_p}/{len(audio_urls)} "
                        f"({err_msg[:140]}); activating fallback..."
                    )
                    fallback_needed = True
                    break
                print(f"[Error] ZeroGPU transcription failed: {err_msg}")
                sys.exit(1)

            part_segs = res.get("segments", [])
            part_centroids: Dict[str, List[float]] = {}
            if res.get("resolved_biometrics"):
                raw_clusters = res.get("clusters") or {}
                matched = res.get("matched_speakers") or {}
                part_centroids = {
                    k: v for k, v in raw_clusters.items()
                    if k not in matched and isinstance(v, list)
                }
                any_part_resolved_via_zerogpu = True
            else:
                part_has_generic = any(str(s.get("speaker", "")).strip().lower().startswith("speaker") for s in part_segs)
                if part_segs and part_has_generic and enrolled_profiles:
                    print(
                        f"[*] Matching part {idx_p}/{len(audio_urls)} diarized clusters against "
                        f"{len(enrolled_profiles)} verified voice profile(s) via /rediarize..."
                    )
                    try:
                        redi = call_zerogpu_space(
                            action="rediarize",
                            audio_url=p_url,
                            existing_segments=part_segs,
                            enrolled_profiles=enrolled_profiles,
                            endpoint=args.endpoint,
                        )
                        if isinstance(redi, dict) and not redi.get("error") and redi.get("segments"):
                            part_segs = redi["segments"]
                            if redi.get("turns"):
                                res["turns"] = redi["turns"]
                            raw_clusters = redi.get("clusters") or {}
                            matched = redi.get("matched_speakers") or {}
                            part_centroids = {
                                k: v for k, v in raw_clusters.items()
                                if k not in matched and isinstance(v, list)
                            }
                            any_part_resolved_via_zerogpu = True
                            print(f"[✓] Part {idx_p} biometric speaker matching resolved: {matched or 'no confident matches'}")
                    except Exception as e:
                        print(f"[Warning] Biometric ZeroGPU /rediarize skipped on part {idx_p}: {e}")

            shifted_part_segs: List[Dict[str, Any]] = []
            for ps in part_segs:
                ps_copy = dict(ps)
                ps_copy["start"] = round(float(ps_copy.get("start", 0.0)) + time_offset, 2)
                ps_copy["end"] = round(float(ps_copy.get("end", 0.0)) + time_offset, 2)
                if isinstance(ps_copy.get("words"), list) and time_offset:
                    shifted_words = []
                    for w in ps_copy["words"]:
                        if isinstance(w, dict):
                            w_copy = dict(w)
                            if w_copy.get("start") is not None:
                                w_copy["start"] = round(float(w_copy["start"]) + time_offset, 2)
                            if w_copy.get("end") is not None:
                                w_copy["end"] = round(float(w_copy["end"]) + time_offset, 2)
                            shifted_words.append(w_copy)
                        else:
                            shifted_words.append(w)
                    ps_copy["words"] = shifted_words
                shifted_part_segs.append(ps_copy)
                all_segments.append(ps_copy)
            part_bundles.append((idx_p, shifted_part_segs, part_centroids))
            if part_segs:
                part_end = max(float(s.get("end", 0.0)) for s in part_segs)
                time_offset += max(part_end, float(res.get("duration_seconds") or 0.0))
            turns.extend(res.get("turns") or [])

        if fallback_needed:
            if len(audio_urls) > 1:
                disable_kaggle = bool(
                    args.no_kaggle_fallback
                    or os.environ.get("NO_KAGGLE_FALLBACK", "").strip().lower() in ("1", "true", "yes")
                )
                if disable_kaggle:
                    allow_modal = bool(
                        args.modal_fallback
                        or os.environ.get("ALLOW_MODAL_FALLBACK", "").strip().lower() in ("1", "true", "yes")
                    )
                    has_modal_creds = False
                    try:
                        import modal_pool
                        has_modal_creds = bool(modal_pool.discover_modal_accounts())
                    except Exception:
                        has_modal_creds = bool(
                            ((os.environ.get("MODAL_TOKEN_ID") or "").strip() and (os.environ.get("MODAL_TOKEN_SECRET") or "").strip())
                            or ((os.environ.get("MODAL_PUBLIC_TOKEN_ID") or "").strip() and (os.environ.get("MODAL_PUBLIC_TOKEN_SECRET") or "").strip())
                            or ((os.environ.get("MODAL_POOL_2_TOKEN_ID") or "").strip() and (os.environ.get("MODAL_POOL_2_TOKEN_SECRET") or "").strip())
                            or (os.environ.get("MODAL_ACCOUNTS_JSON") or "").strip()
                        )
                    if allow_modal and has_modal_creds and tag and not args.no_upload and shutil.which("gh"):
                        gh_env = dict(os.environ)
                        if getattr(args, "gh_token", None):
                            gh_env["GH_TOKEN"] = args.gh_token
                        print(
                            f"[*] Multi-part episode ({len(audio_urls)} parts) hit ZeroGPU quota while Kaggle is unavailable; "
                            f"escalating {tag} to Modal L4 GPU (transcribe_episode.yml engine=modal)..."
                        )
                        dispatch_m = subprocess.run(
                            [
                                "gh", "workflow", "run", "transcribe_episode.yml",
                                "--repo", args.repo,
                                "-f", f"release_tag={tag}",
                                "-f", "engine=modal",
                                "-f", "force=false",
                            ],
                            env=gh_env,
                            capture_output=True,
                            text=True,
                        )
                        if dispatch_m.returncode != 0:
                            print(
                                f"[Error] Failed dispatching Modal GPU fallback for {tag}: "
                                f"{(dispatch_m.stderr or dispatch_m.stdout).strip()}"
                            )
                            sys.exit(1)
                        gh_out = os.environ.get("GITHUB_OUTPUT")
                        if gh_out:
                            with open(gh_out, "a", encoding="utf-8") as gf:
                                gf.write("delegated_to_modal=true\n")
                        print(f"[✓] Escalated {tag} to Modal GPU workflow.")
                        return
                    print(
                        f"[Error] Multi-part episode ({len(audio_urls)} parts) hit ZeroGPU quota/error "
                        "and Kaggle fallback is disabled (--no-kaggle-fallback) to prevent a Kaggle<->ZeroGPU ping-pong loop."
                    )
                    sys.exit(1)
                if not tag or args.no_upload or not shutil.which("gh"):
                    print(
                        f"[Error] Multi-part episode ({len(audio_urls)} parts) hit ZeroGPU fallback; "
                        "CPU runner cannot safely finish multi-part marathons within workflow limits."
                    )
                    sys.exit(1)
                gh_env = dict(os.environ)
                if getattr(args, "gh_token", None):
                    gh_env["GH_TOKEN"] = args.gh_token
                print(
                    f"[!] Multi-part episode ({len(audio_urls)} parts); dispatching Kaggle T4x2 GPU workflow "
                    f"(batch_transcribe_kaggle.yml) for {tag}..."
                )
                dispatch = subprocess.run(
                    [
                        "gh", "workflow", "run", "batch_transcribe_kaggle.yml",
                        "--repo", args.repo, "-f", f"tags={tag}",
                    ],
                    env=gh_env,
                    capture_output=True,
                    text=True,
                )
                if dispatch.returncode != 0:
                    print(
                        f"[Error] Failed dispatching Kaggle GPU fallback for {tag}: "
                        f"{(dispatch.stderr or dispatch.stdout).strip()}"
                    )
                    sys.exit(1)
                gh_out = os.environ.get("GITHUB_OUTPUT")
                if gh_out:
                    with open(gh_out, "a", encoding="utf-8") as gf:
                        gf.write("delegated_to_kaggle=true\n")
                print(f"[✓] Dispatched batch_transcribe_kaggle.yml for {tag}.")
                return

            if not tag:
                print("[Error] Local CPU Whisper fallback requires --release-tag.")
                sys.exit(1)
            print("[*] Running single-part CPU faster-whisper + SpeechBrain fallback...")
            subprocess.run(
                [sys.executable, str(Path(__file__).resolve().parent / "transcribe_and_diarize.py"),
                 "--release-tag", tag, "--repo", args.repo, "--engine", "whisper", "--force", "--skip-clips"],
                env={**os.environ, "SKIP_CLIPS": "1"},
                check=True,
            )
            return

        if len(part_bundles) > 1:
            segments = reconcile_multipart_speakers(part_bundles)
        else:
            segments = all_segments
        has_generic_speakers = any(str(s.get("speaker", "")).strip().lower().startswith("speaker") for s in segments)
        if segments and not any_part_resolved_via_zerogpu and len(audio_urls) == 1 and (has_generic_speakers or len({s.get("speaker") for s in segments}) <= 1):
            try:
                segments = _ensure_speaker_resolution_cpu(segments, audio_url, title, tag)
            except Exception as cpu_err:
                print(f"[Warning] CPU SpeechBrain resolution fallback unavailable: {cpu_err}")

    if args.skip_index:
        with tempfile.TemporaryDirectory(prefix="sp_rel_up_") as tmp_up:
            ep_title = rel_details.get("title") or title
            json_p = Path(tmp_up) / f"{re.sub(r'[^a-zA-Z0-9._-]', '_', ep_title) or tag}.json"
            srt_p = json_p.with_suffix(".srt")
            txt_p = json_p.with_suffix(".txt")
            json_p.write_text(json.dumps({
                "release_tag": tag, "title": title, "audio_url": audio_url, "segments": segments, "turns": turns
            }, indent=2, ensure_ascii=False), encoding="utf-8")
            srt_p.write_text(generate_srt_content(segments), encoding="utf-8")
            txt_p.write_text(generate_txt_content(segments), encoding="utf-8")
            if not args.no_upload and args.release_tag:
                clobber_upload_to_github_release(args.repo, tag, [json_p, srt_p, txt_p], token)
                print(f"[✓] Uploaded release-first assets to {tag} (index skipped)")
        return

    artifacts = sync_to_local_transcripts(tag, title, segments, turns, audio_url)
    if rel_details:
        summary_path = Path("public/transcripts/transcripts_summary_index.json")
        entry = build_summary_entry(
            tag,
            title,
            audio_url,
            segments,
            release_id=rel_details.get("release_id") or 0,
            published_at=rel_details.get("published_at"),
            episode_date=rel_details.get("episode_date"),
            host_handle=rel_details.get("host_handle"),
            body=rel_details.get("body"),
        )
        atomic_update_summary_index(str(summary_path), entry)
    print(f"[✓] Transcribed/resolved {len(segments)} segments. Synced to {artifacts['json']}")

    if not args.no_upload and args.release_tag:
        clobber_upload_to_github_release(args.repo, tag, [artifacts["json"], artifacts["srt"], artifacts["txt"]], token)
        print(f"[✓] Uploaded assets to release {tag}")


if __name__ == "__main__":
    main()
