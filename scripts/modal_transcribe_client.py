#!/usr/bin/env python3
"""
scripts/modal_transcribe_client.py

Client runner and batch orchestrator for SpacePipe Modal WhisperX Neural Transcriber.
Transcribes Twitter Space audio on Modal NVIDIA L4 GPUs with:
- faster-whisper large-v3 + Silero VAD v5
- wav2vec2 millisecond word-level forced alignment
- pyannote.audio 3.1 neural speaker diarization
- SpeechBrain ECAPA-TDNN biometric voiceprint recognition
- Automatic sync to public/transcripts/ and GitHub Release assets
- Automatic highlight clip extraction trigger
"""

import os
import sys
import json
import time
import shutil
import base64
import argparse
import subprocess
import tempfile
import urllib.parse
import urllib.request
from concurrent.futures import ThreadPoolExecutor, as_completed
from pathlib import Path
from typing import List, Dict, Any, Optional, Tuple

try:
    sys.stdout.reconfigure(line_buffering=True)
    sys.stderr.reconfigure(line_buffering=True)
except Exception:
    pass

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

    # Ensure critical CI credentials have no trailing newlines or whitespace (which breaks gRPC metadata)
    for k in [
        "MODAL_TOKEN_ID",
        "MODAL_TOKEN_SECRET",
        "MODAL_PUBLIC_TOKEN_ID",
        "MODAL_PUBLIC_TOKEN_SECRET",
        "MODAL_POOL_2_TOKEN_ID",
        "MODAL_POOL_2_TOKEN_SECRET",
        "GH_TOKEN",
        "GITHUB_TOKEN",
    ]:
        if k in os.environ and os.environ[k]:
            os.environ[k] = os.environ[k].strip()


load_env_files()

_ACTIVE_MODAL_POOL_ACCOUNT: Optional[Any] = None


def _ensure_free_modal_workspace(force_refresh: bool = False) -> Tuple[str, str, str]:
    """
    Selects a Modal workspace from the shared pool that still has free monthly
    credits remaining ($0.00 billed, above safety buffer) and has
    spacepipe-transcribe/transcribe_job deployed.
    """
    global _ACTIVE_MODAL_POOL_ACCOUNT
    if _ACTIVE_MODAL_POOL_ACCOUNT is not None and not force_refresh:
        acc, _st = _ACTIVE_MODAL_POOL_ACCOUNT
        return acc.name, acc.token_id, acc.token_secret

    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)
    import modal_pool

    acc, st = modal_pool.activate_free_modal_account(
        require_app="spacepipe-transcribe",
        require_function="transcribe_job",
        verbose=True,
    )
    _ACTIVE_MODAL_POOL_ACCOUNT = (acc, st)
    return acc.name, acc.token_id, acc.token_secret

DEFAULT_MODAL_ENDPOINT = (os.environ.get("MODAL_TRANSCRIBE_URL") or "").strip()

# The deployed Modal function has a hard 3600s server timeout, and a single ~10h part needs longer than that.
# Long audio is therefore split client-side into short, sample-accurate chunks that run in parallel,
# each bounded by a client-side time limit with one automatic retry.
MODAL_SPLIT_ENABLED = (os.environ.get("MODAL_CLIENT_SPLIT") or "1").strip().lower() not in ("0", "false", "no")
MODAL_SPLIT_THRESHOLD_SEC = float(os.environ.get("MODAL_SPLIT_THRESHOLD_SEC") or 900)  # split parts longer than 15 min across parallel GPUs
MODAL_CHUNK_SEC = float(os.environ.get("MODAL_CHUNK_SEC") or 900)  # 15-min chunks (~13 MB FLAC each)
MODAL_CALL_TIMEOUT_SEC = float(os.environ.get("MODAL_CALL_TIMEOUT_SEC") or 1200)  # 20 min per call
MODAL_UNIT_RETRIES = int(os.environ.get("MODAL_UNIT_RETRIES") or 2)
MODAL_MAX_WORKERS = int(os.environ.get("MODAL_MAX_WORKERS") or 24)


class ModalCallTimeout(RuntimeError):
    """Raised when a single Modal call exceeds the client-side time limit (or Modal's own server timeout)."""


def _is_timeout_error(err: BaseException) -> bool:
    msg = str(err).lower()
    return (
        isinstance(err, TimeoutError)
        or "timeout" in type(err).__name__.lower()
        or "hit its timeout" in msg
        or "timed out" in msg
    )


def _probe_duration(src: str) -> Optional[float]:
    """Returns audio duration in seconds for a local path or URL via ffprobe, or None if unavailable."""
    ffprobe = shutil.which("ffprobe")
    if not ffprobe:
        return None
    try:
        res = subprocess.run(
            [ffprobe, "-v", "error", "-show_entries", "format=duration", "-of", "default=nw=1:nk=1", src],
            capture_output=True, text=True, timeout=60,
        )
        val = float((res.stdout or "").strip().splitlines()[0])
        return val if val > 0 else None
    except Exception:
        return None


def _download_file(url: str, dest: Path, token: Optional[str] = None) -> Path:
    headers = {"User-Agent": "SpacePipe-ModalClient"}
    if token and "api.github.com" in url:
        headers["Authorization"] = f"token {token}"
    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=600) as resp, open(dest, "wb") as out:
        shutil.copyfileobj(resp, out, length=1024 * 1024)
    return dest


def _split_audio_to_flac_chunks(src: Path, out_dir: Path, chunk_sec: float) -> List[Tuple[Path, float]]:
    """
    Single-pass multi-threaded FFmpeg decode + segment into sample-accurate 16 kHz mono FLAC slices
    (no giant intermediate WAV file on disk; ~3x faster). Falls back to 2-pass WAV slicing if needed.
    """
    ffmpeg = shutil.which("ffmpeg")
    if not ffmpeg:
        raise RuntimeError("ffmpeg is required to split long audio for Modal.")
    out_dir.mkdir(parents=True, exist_ok=True)
    seg_res = subprocess.run(
        [
            ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-threads", "0",
            "-i", str(src), "-vn", "-ac", "1", "-ar", "16000",
            "-f", "segment", "-segment_time", f"{chunk_sec:.3f}", "-reset_timestamps", "1",
            "-c:a", "flac", str(out_dir / "chunk_%03d.flac"),
        ],
        check=False,
    )
    seg_files = sorted(p for p in out_dir.glob("chunk_*.flac") if p.is_file() and p.stat().st_size > 0)
    if seg_res.returncode == 0 and seg_files:
        return [(p, _probe_duration(str(p)) or chunk_sec) for p in seg_files]

    for p in out_dir.glob("chunk_*.flac"):
        p.unlink(missing_ok=True)
    wav = out_dir / "decoded_16k_mono.wav"
    subprocess.run(
        [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-threads", "0", "-i", str(src),
         "-vn", "-ac", "1", "-ar", "16000", "-c:a", "pcm_s16le", str(wav)],
        check=True,
    )
    total = _probe_duration(str(wav)) or (max(0, wav.stat().st_size - 44) / (16000 * 2))
    chunks: List[Tuple[Path, float]] = []
    start = 0.0
    idx = 0
    try:
        while start < total - 0.05:
            dur = min(chunk_sec, total - start)
            out = out_dir / f"chunk_{idx:03d}.flac"
            subprocess.run(
                [ffmpeg, "-hide_banner", "-loglevel", "error", "-y", "-threads", "0",
                 "-ss", f"{start:.3f}", "-t", f"{dur:.3f}", "-i", str(wav), "-c:a", "flac", str(out)],
                check=True,
            )
            chunks.append((out, dur))
            start += dur
            idx += 1
    finally:
        wav.unlink(missing_ok=True)
    if not chunks:
        raise RuntimeError(f"ffmpeg produced no chunks for {src.name}")
    return chunks


def build_modal_work_units(
    audio_assets: List[Dict[str, Any]],
    work_dir: Path,
    token: Optional[str] = None,
) -> List[Dict[str, Any]]:
    """
    Turns release audio assets into ordered Modal work units. Parts longer than MODAL_SPLIT_THRESHOLD_SEC are
    downloaded and split into MODAL_CHUNK_SEC FLAC chunks (sent as bytes); shorter parts are sent by URL.
    """
    units: List[Dict[str, Any]] = []
    can_split = MODAL_SPLIT_ENABLED and bool(shutil.which("ffmpeg")) and bool(shutil.which("ffprobe"))
    for p_idx, asset in enumerate(audio_assets, 1):
        url = asset["browser_download_url"]
        dur = _probe_duration(url) if can_split else None
        if can_split and dur and dur > MODAL_SPLIT_THRESHOLD_SEC:
            part_dir = work_dir / f"part{p_idx}"
            part_dir.mkdir(parents=True, exist_ok=True)
            src = part_dir / f"source{Path(asset['name']).suffix or '.mp3'}"
            print(f"[*] Part {p_idx} is {dur / 3600:.1f}h (> {MODAL_SPLIT_THRESHOLD_SEC / 60:.0f} min); downloading to split into {MODAL_CHUNK_SEC / 60:.0f}-min chunks...")
            _download_file(url, src, token)
            chunks = _split_audio_to_flac_chunks(src, part_dir / "chunks", MODAL_CHUNK_SEC)
            src.unlink(missing_ok=True)
            print(f"[✓] Part {p_idx} split into {len(chunks)} chunk(s).")
            for c_idx, (c_path, c_dur) in enumerate(chunks, 1):
                units.append({
                    "label": f"Part {p_idx} chunk {c_idx}/{len(chunks)}",
                    "audio_path": str(c_path),
                    "audio_url": "",
                    "duration": c_dur,
                })
        else:
            units.append({
                "label": f"Part {p_idx}",
                "audio_path": "",
                "audio_url": url,
                "duration": dur,
            })
    return units


def fetch_release_info(repo: str, tag: str, token: Optional[str] = None) -> Dict[str, Any]:
    url = f"https://api.github.com/repos/{repo}/releases/tags/{tag}"
    headers = {
        "Accept": "application/vnd.github.v3+json",
        "User-Agent": "SpacePipe-ModalClient"
    }
    if token:
        headers["Authorization"] = f"token {token}"

    req = urllib.request.Request(url, headers=headers)
    with urllib.request.urlopen(req, timeout=30) as resp:
        return json.loads(resp.read().decode("utf-8"))


def upload_asset_to_release(repo: str, tag: str, file_path: Path, token: Optional[str] = None):
    """Uploads a single asset to a GitHub release using gh CLI or REST API."""
    if not file_path.exists():
        return

    print(f"[*] Uploading {file_path.name} to GitHub Release {tag}...")
    # 1. Try gh release upload
    try:
        env = os.environ.copy()
        if token:
            env["GH_TOKEN"] = token
            env["GITHUB_TOKEN"] = token
        cmd = ["gh", "release", "upload", tag, str(file_path), "--repo", repo, "--clobber"]
        res = subprocess.run(cmd, env=env, capture_output=True, text=True)
        if res.returncode == 0:
            print(f"[✓] Uploaded {file_path.name} via gh CLI.")
            return
    except Exception:
        pass

    # 2. REST API Fallback
    try:
        rel = fetch_release_info(repo, tag, token)
        rel_id = rel.get("id")
        upload_url = f"https://uploads.github.com/repos/{repo}/releases/{rel_id}/assets?name={urllib.parse.quote(file_path.name)}"
        content_type = "application/json" if file_path.suffix == ".json" else "text/plain"
        headers = {
            "Content-Type": content_type,
            "User-Agent": "SpacePipe-ModalClient"
        }
        if token:
            headers["Authorization"] = f"token {token}"

        data = file_path.read_bytes()
        req = urllib.request.Request(upload_url, data=data, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=60) as resp:
            print(f"[✓] Uploaded {file_path.name} via REST API.")
    except Exception as e:
        print(f"[!] Warning: Could not upload {file_path.name}: {e}")


def sync_to_local_transcripts(release_tag: str, payload: Dict[str, Any], title: str, audio_url: str):
    """Saves split transcript artifacts under public/transcripts/episodes/ and syncs transcripts_summary_index.json."""
    repo_root = Path(__file__).resolve().parent.parent
    episodes_dir = repo_root / "public" / "transcripts" / "episodes"
    episodes_dir.mkdir(parents=True, exist_ok=True)
    summary_path = repo_root / "public" / "transcripts" / "transcripts_summary_index.json"

    scripts_dir = str(Path(__file__).resolve().parent)
    if scripts_dir not in sys.path:
        sys.path.insert(0, scripts_dir)

    segments = payload.get("segments", []) or []

    # Preserve existing metadata if re-transcribing an already-indexed episode
    existing_meta: Dict[str, Any] = {}
    if summary_path.exists():
        try:
            existing_rows = json.loads(summary_path.read_text(encoding="utf-8"))
            if isinstance(existing_rows, list):
                existing_meta = next(
                    (row for row in existing_rows if isinstance(row, dict) and row.get("release_tag") == release_tag),
                    {},
                )
        except Exception:
            existing_meta = {}

    full_payload = {
        **existing_meta,
        "release_tag": release_tag,
        "title": title,
        "audio_url": audio_url,
        "duration_sec": payload.get("duration_sec", 0),
        "speakers": payload.get("speakers", []),
        "segments": segments,
    }
    full_payload.pop("segment_count", None)

    try:
        from build_transcripts_index import write_split_episode
        written = write_split_episode(episodes_dir, release_tag, full_payload)
        dest_json = written["episode_file"]
    except Exception:
        dest_json = episodes_dir / f"{release_tag}.json"
        with open(dest_json, "w", encoding="utf-8") as f:
            json.dump(full_payload, f, indent=2, ensure_ascii=False)
    print(f"[✓] Saved local transcript to: {dest_json.relative_to(repo_root)}")

    try:
        from cloud_transcribe_client import build_summary_entry, atomic_update_summary_index
        entry = build_summary_entry(
            release_tag,
            title,
            audio_url,
            segments,
            release_id=int(existing_meta.get("release_id") or 0),
            published_at=existing_meta.get("published_at"),
            episode_date=existing_meta.get("episode_date"),
            host_handle=existing_meta.get("host_handle"),
            body=existing_meta.get("body"),
        )
        if payload.get("duration_sec"):
            entry["duration_sec"] = int(round(float(payload["duration_sec"])))
        if payload.get("speakers"):
            entry["speakers"] = payload["speakers"]
        atomic_update_summary_index(str(summary_path), entry)
    except Exception:
        summaries = []
        if summary_path.exists():
            try:
                summaries = json.loads(summary_path.read_text(encoding="utf-8"))
            except Exception:
                summaries = []
        new_entry = {
            "release_tag": release_tag,
            "title": title,
            "audio_url": audio_url,
            "segment_count": len(segments),
            "duration_sec": payload.get("duration_sec", 0),
            "speakers": payload.get("speakers", []),
        }
        updated = False
        for idx, s in enumerate(summaries):
            if isinstance(s, dict) and s.get("release_tag") == release_tag:
                summaries[idx] = {**s, **new_entry}
                updated = True
                break
        if not updated:
            summaries.append(new_entry)
        summaries.sort(key=lambda x: str(x.get("release_tag", "")), reverse=True)
        with open(summary_path, "w", encoding="utf-8") as f:
            json.dump(summaries, f, indent=2, ensure_ascii=False)

    print(f"[✓] Synchronized {summary_path.relative_to(repo_root)}.")


def format_timestamp_srt(seconds: float) -> str:
    millis = int(round(seconds * 1000))
    hrs = millis // 3600000
    millis %= 3600000
    mins = millis // 60000
    millis %= 60000
    secs = millis // 1000
    millis %= 1000
    return f"{hrs:02d}:{mins:02d}:{secs:02d},{millis:03d}"


def _execute_modal_call(
    post_data: Dict[str, Any],
    modal_endpoint: str,
    active_title: str,
    raw_local_bytes: bytes = b"",
    audio_url: str = "",
    release_tag: str = "",
    host_handle: str = "",
    language: str = "en",
    call_timeout_sec: Optional[float] = None,
) -> Dict[str, Any]:
    # Clean environment variables in case of unstripped secrets injected at runtime
    for k in ["MODAL_TOKEN_ID", "MODAL_TOKEN_SECRET", "GH_TOKEN", "GITHUB_TOKEN"]:
        if k in os.environ and os.environ[k]:
            os.environ[k] = os.environ[k].strip()

    workspace_name, selected_token_id, selected_token_secret = _ensure_free_modal_workspace(force_refresh=False)

    # Check if native Modal RPC is available
    use_rpc = False
    try:
        import modal
        use_rpc = True
    except ImportError:
        use_rpc = False

    result = None
    if use_rpc:
        try:
            print(f"\n=================================================================")
            print(f"[*] Dispatching via Modal Native RPC...")
            print(f"    Workspace: {workspace_name} (shared free-credit pool)")
            print(f"    Function:  spacepipe-transcribe/transcribe_job")
            print(f"    Episode:   {active_title}")
            print(f"=================================================================")
            if hasattr(modal, "Client") and hasattr(modal.Client, "from_credentials"):
                modal_client = modal.Client.from_credentials(selected_token_id, selected_token_secret)
                fn = modal.Function.from_name("spacepipe-transcribe", "transcribe_job", client=modal_client)
            else:
                fn = modal.Function.from_name("spacepipe-transcribe", "transcribe_job")
            call_kwargs = dict(
                audio_bytes=raw_local_bytes,
                audio_url=audio_url if not raw_local_bytes else "",
                title=active_title,
                release_tag=release_tag or "ad-hoc",
                host_handle=host_handle,
                language=language,
                enrolled_profiles=post_data.get("enrolled_profiles"),
            )
            if call_timeout_sec:
                fc = fn.spawn(**call_kwargs)
                try:
                    result = fc.get(timeout=call_timeout_sec)
                except Exception as wait_err:
                    if _is_timeout_error(wait_err):
                        try:
                            fc.cancel()
                        except Exception:
                            pass
                        raise ModalCallTimeout(
                            f"Modal call for '{active_title}' exceeded {call_timeout_sec / 60:.0f} min; cancelled it."
                        ) from wait_err
                    raise
            else:
                result = fn.remote(**call_kwargs)
        except ModalCallTimeout:
            raise
        except Exception as rpc_err:
            # A server-side timeout would just repeat via the webhook, and byte payloads have no URL to fall back to.
            if _is_timeout_error(rpc_err):
                raise ModalCallTimeout(f"Modal server timeout for '{active_title}': {rpc_err}") from rpc_err
            if raw_local_bytes:
                raise RuntimeError(f"Modal Native RPC failed for byte payload '{active_title}': {rpc_err}") from rpc_err
            # Never silently fall back to an HTTP webhook URL belonging to a different/exhausted Modal workspace.
            raise RuntimeError(
                f"Modal Native RPC failed on free-credit workspace '{workspace_name}' for '{active_title}': {rpc_err}"
            ) from rpc_err

    if result is None:
        if not modal_endpoint:
            raise RuntimeError(
                "MODAL_TRANSCRIBE_URL is not configured and Modal Native RPC failed or is unavailable. "
                "Deploy server/modal_transcribe_service.py under Modal profile michaelfoy87 or pass --endpoint."
            )
        print(f"\n=================================================================")
        print(f"[*] Submitting to SpacePipe Modal Cloud Webhook...")
        print(f"    Endpoint: {modal_endpoint}")
        print(f"    Episode:  {active_title}")
        print(f"=================================================================")

        import requests
        try:
            s = requests.Session()
            payload = dict(post_data)
            if audio_url:
                payload["audio_url"] = audio_url
            resp = s.post(modal_endpoint, json=payload, timeout=300, allow_redirects=False)
            if resp.status_code == 200:
                result = resp.json()
            elif resp.status_code == 303:
                poll_url = resp.headers.get("Location")
                if not poll_url.startswith("http"):
                    poll_url = urllib.parse.urljoin(modal_endpoint, poll_url)
                print(f"[*] Job queued on Modal GPU. Polling result from: {poll_url}...")
                for attempt in range(120):  # up to 20 minutes
                    time.sleep(10)
                    try:
                        poll_resp = s.get(poll_url, timeout=300, allow_redirects=False)
                    except (requests.exceptions.Timeout, requests.exceptions.ConnectionError) as conn_err:
                        print(f"    [{attempt+1}/120] Polling read timeout / connection blip ({conn_err}). Retrying...")
                        continue

                    if poll_resp.status_code == 200:
                        result = poll_resp.json()
                        break
                    elif poll_resp.status_code == 303:
                        poll_url = poll_resp.headers.get("Location", poll_url)
                        print(f"    [{attempt+1}/120] Still processing on Modal GPU...")
                    else:
                        raise RuntimeError(f"Modal poll returned HTTP {poll_resp.status_code}: {poll_resp.text[:300]}")
            else:
                raise RuntimeError(f"Modal Endpoint returned HTTP {resp.status_code}: {resp.text[:300]}")
        except Exception as http_err:
            raise RuntimeError(f"Modal HTTP request failed: {http_err}") from http_err

    if "error" in result:
        raise RuntimeError(f"Modal Transcription Error: {result['error']}")

    return result


def transcribe_single(release_tag: Optional[str] = None, **kwargs) -> Dict[str, Any]:
    """Runs a Modal transcription, holding the shared per-episode lock so Kaggle and Modal
    never process the same Release at the same time."""
    if not release_tag:
        return _transcribe_single(release_tag=None, **kwargs)

    import cloud_transcribe_client as cloud

    repo = kwargs.get("repo") or "aiandbotsgalore/copy-spaces-to-youtube-pipeline"
    token = kwargs.get("gh_token") or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or None
    worker_id = f"modal-{os.environ.get('GITHUB_RUN_ID', 'local')}"
    if not cloud.acquire_release_lock(repo, release_tag, worker_id=worker_id, token=token, stale_hours=4.0):
        raise RuntimeError(
            f"{release_tag} is currently claimed by another worker (Kaggle or Modal). "
            "Try again after it finishes."
        )
    try:
        return _transcribe_single(release_tag=release_tag, **kwargs)
    finally:
        cloud.release_lock_only(repo, release_tag, token=token)


def _transcribe_single(
    release_tag: Optional[str] = None,
    audio_file: Optional[str] = None,
    audio_url: Optional[str] = None,
    title: Optional[str] = None,
    language: str = "en",
    repo: str = "aiandbotsgalore/copy-spaces-to-youtube-pipeline",
    modal_endpoint: str = DEFAULT_MODAL_ENDPOINT,
    upload_assets: bool = True,
    cut_clips: bool = True,
    gh_token: Optional[str] = None
) -> Dict[str, Any]:
    t0 = time.time()
    active_token = gh_token or os.environ.get("GH_TOKEN") or os.environ.get("GITHUB_TOKEN") or ""
    active_title = title or "Twitter Space"
    resolved_audio_url = audio_url or ""
    host_handle = ""
    target_audio_assets = []

    # 1. Resolve Audio URL and Metadata from Release Tag if provided
    if release_tag and not audio_file and not resolved_audio_url:
        print(f"[*] Inspecting GitHub Release: {release_tag}...")
        rel_data = fetch_release_info(repo, release_tag, active_token)
        active_title = title or rel_data.get("name") or release_tag
        body = rel_data.get("body") or ""

        # Extract host handle if present
        import re
        m = re.search(r"@([a-zA-Z0-9_]{1,15})", body)
        if m:
            host_handle = m.group(1)

        # Find MP3 or M4A assets (excluding highlight clips)
        candidate_assets = [
            a for a in rel_data.get("assets", [])
            if a["name"].lower().endswith((".mp3", ".m4a")) and not re.match(r"^\d+(?:h\d+)?m\d+s_", a["name"])
        ]
        if not candidate_assets:
            candidate_assets = [a for a in rel_data.get("assets", []) if a["name"].lower().endswith((".mp3", ".m4a"))]
        if not candidate_assets:
            raise RuntimeError(f"No audio asset (.mp3/.m4a) found in release {release_tag}.")

        def part_sort_key(a):
            m_part = re.search(r"Part(\d+)", a.get("name", ""), re.IGNORECASE)
            return int(m_part.group(1)) if m_part else 0

        target_audio_assets = sorted(candidate_assets, key=part_sort_key)
        resolved_audio_url = target_audio_assets[0]["browser_download_url"]
        print(f"[*] Found {len(target_audio_assets)} audio asset(s): {', '.join(a['name'] for a in target_audio_assets)}")

    # 2. Build Request Payload for Modal
    post_data: Dict[str, Any] = {
        "title": active_title,
        "release_tag": release_tag or "ad-hoc",
        "host_handle": host_handle,
        "language": language
    }

    raw_bytes = b""
    if audio_file:
        p = Path(audio_file)
        if not p.exists():
            raise FileNotFoundError(f"Audio file not found: {audio_file}")
        print(f"[*] Reading local audio file: {p.resolve()} ({p.stat().st_size / (1024*1024):.1f} MB)")
        raw_bytes = p.read_bytes()
        post_data["audio_base64"] = base64.b64encode(raw_bytes).decode("ascii")
    elif resolved_audio_url:
        post_data["audio_url"] = resolved_audio_url
    else:
        raise ValueError("Must provide either --release-tag, --audio-file, or --audio-url.")

    # Include local voice profiles if available
    vp_path = Path(__file__).resolve().parent.parent / "voice_profiles.json"
    if vp_path.exists():
        try:
            with open(vp_path, "r", encoding="utf-8") as f:
                post_data["enrolled_profiles"] = json.load(f).get("profiles", {})
        except Exception:
            pass

    # 3. Call Modal Transcribe Service (enforce shared free-credit guardrail before doing any audio split/upload work)
    _ensure_free_modal_workspace(force_refresh=True)
    call_start = time.time()
    result = None

    def _is_non_retryable_modal_error(err: BaseException) -> bool:
        msg = str(err).lower()
        return any(
            needle in msg
            for needle in (
                "spend limit",
                "billing cycle",
                "payment required",
                "insufficient credits",
                "account is disabled",
                "invalid token",
                "guardrail blocked",
                "free monthly credits",
            )
        )

    def _call_unit(unit: Dict[str, Any]) -> Dict[str, Any]:
        """One bounded Modal call per unit, with automatic retry on transient failure (fail-fast on billing/auth)."""
        attempts = 1 + max(0, MODAL_UNIT_RETRIES)
        last_err: Optional[BaseException] = None
        for attempt in range(1, attempts + 1):
            try:
                payload_bytes = Path(unit["audio_path"]).read_bytes() if unit.get("audio_path") else b""
                return _execute_modal_call(
                    post_data=dict(post_data),
                    modal_endpoint=modal_endpoint,
                    active_title=f"{active_title} ({unit['label']})",
                    raw_local_bytes=payload_bytes,
                    audio_url=unit.get("audio_url") or "",
                    release_tag=release_tag or "ad-hoc",
                    host_handle=host_handle,
                    language=language,
                    call_timeout_sec=MODAL_CALL_TIMEOUT_SEC,
                )
            except Exception as unit_err:
                last_err = unit_err
                if _is_non_retryable_modal_error(unit_err):
                    raise RuntimeError(f"{unit['label']} aborted (non-retryable Modal error): {unit_err}") from unit_err
                if attempt < attempts:
                    print(f"[!] {unit['label']} attempt {attempt}/{attempts} failed ({unit_err}); retrying...")
        raise RuntimeError(f"{unit['label']} failed after {attempts} attempt(s): {last_err}")

    work_dir_ctx = tempfile.TemporaryDirectory(prefix="sp_modal_units_")
    work_units: List[Dict[str, Any]] = []
    if target_audio_assets and not raw_bytes:
        work_units = build_modal_work_units(target_audio_assets, Path(work_dir_ctx.name), active_token or None)

    if len(work_units) > 1:
        max_workers = max(1, min(MODAL_MAX_WORKERS, len(work_units)))
        print(
            f"\n[*] Transcribing {len(work_units)} unit(s) in parallel on Modal ({max_workers} concurrent GPU container(s); "
            f"same GPU-second cost, each capped at {MODAL_CALL_TIMEOUT_SEC / 60:.0f} min with {MODAL_UNIT_RETRIES} retry)..."
        )
        unit_results_by_idx: Dict[int, Dict[str, Any]] = {}

        def _run_unit(idx: int, unit: Dict[str, Any]) -> tuple[int, Dict[str, Any]]:
            print(f"[*] Dispatching {unit['label']} ({idx}/{len(work_units)}) to Modal GPU...")
            return idx, _call_unit(unit)

        try:
            with ThreadPoolExecutor(max_workers=max_workers) as pool:
                futures = [pool.submit(_run_unit, idx, unit) for idx, unit in enumerate(work_units, 1)]
                for fut in as_completed(futures):
                    u_idx, u_res = fut.result()
                    unit_results_by_idx[u_idx] = u_res
                    print(
                        f"[✓] Completed {work_units[u_idx - 1]['label']} "
                        f"({len(u_res.get('segments') or [])} segments, {float(u_res.get('duration_sec', 0.0)):.1f}s)."
                    )
        finally:
            work_dir_ctx.cleanup()

        cumulative_offset = 0.0
        part_bundles = []
        total_dur = 0.0

        for idx in range(1, len(work_units) + 1):
            part_res = unit_results_by_idx[idx]
            part_dur = float(part_res.get("duration_sec") or work_units[idx - 1].get("duration") or 0.0)
            part_segs = []
            for seg in part_res.get("segments", []):
                seg_copy = dict(seg)
                seg_copy["start"] = round(float(seg_copy.get("start", 0.0)) + cumulative_offset, 2)
                seg_copy["end"] = round(float(seg_copy.get("end", 0.0)) + cumulative_offset, 2)
                if "words" in seg_copy:
                    updated_words = []
                    for w in seg_copy["words"]:
                        w_copy = dict(w)
                        w_copy["start"] = round(float(w_copy.get("start", 0.0)) + cumulative_offset, 2)
                        w_copy["end"] = round(float(w_copy.get("end", 0.0)) + cumulative_offset, 2)
                        updated_words.append(w_copy)
                    seg_copy["words"] = updated_words
                part_segs.append(seg_copy)

            part_bundles.append((idx, part_segs, part_res.get("speaker_centroids") or {}))
            cumulative_offset += part_dur
            total_dur += part_dur

        import cloud_transcribe_client as cloud
        combined_segments = cloud.reconcile_multipart_speakers(part_bundles) if part_bundles else []
        combined_speakers = {s["speaker"] for s in combined_segments if s.get("speaker")}

        srt_lines = []
        txt_lines = []
        for s_idx, s in enumerate(combined_segments, 1):
            spk = s.get("speaker", "Speaker")
            txt = s.get("text", "").strip()
            srt_lines.append(f"{s_idx}\n{format_timestamp_srt(s['start'])} --> {format_timestamp_srt(s['end'])}\n[{spk}]: {txt}\n")
            txt_lines.append(f"[{format_timestamp_srt(s['start'])}] {spk}: {txt}\n")

        result = {
            "title": active_title,
            "release_tag": release_tag,
            "duration_sec": total_dur,
            "speakers": sorted(list(combined_speakers)),
            "voice_matching": {
                "status": "completed" if post_data.get("enrolled_profiles") else "no_profiles",
                "checked_profiles": len(post_data.get("enrolled_profiles") or {}),
                "matched_speakers": sorted(s for s in combined_speakers if not s.lower().startswith("speaker")),
            },
            "segments": combined_segments,
            "srt_content": "\n".join(srt_lines),
            "txt_content": "".join(txt_lines),
            "elapsed_sec": round(time.time() - call_start, 2)
        }
    elif len(work_units) == 1:
        try:
            result = _call_unit(work_units[0])
        finally:
            work_dir_ctx.cleanup()
    else:
        work_dir_ctx.cleanup()
        result = _execute_modal_call(
            post_data=post_data,
            modal_endpoint=modal_endpoint,
            active_title=active_title,
            raw_local_bytes=raw_bytes,
            audio_url=resolved_audio_url if not raw_bytes else "",
            release_tag=release_tag or "ad-hoc",
            host_handle=host_handle,
            language=language
        )

    # Keep any speaker labels a human already verified on a previous transcript of this Release.
    if release_tag:
        try:
            import cloud_transcribe_client as cloud
            from spacepipe_transcribe_core import preserve_verified_by_iou

            details = cloud.fetch_release_details(repo, release_tag, active_token or None)
            prior_segments = cloud._download_existing_release_segments(details, release_tag, active_token or None)
            if prior_segments:
                result["segments"] = preserve_verified_by_iou(prior_segments, result.get("segments", []), iou_threshold=0.80)
                print(f"[*] Preserved human-verified speaker labels from the previous transcript of {release_tag}.")
        except Exception as exc:
            print(f"[!] Warning: could not check for human-verified labels ({exc}); continuing.")

    dur = result.get("duration_sec", 0.0)
    elapsed = time.time() - call_start
    print(f"\n[✓] Modal Cloud GPU finished in {elapsed:.1f}s (Audio Duration: {dur:.1f}s, {dur/60:.1f} min)")
    print(f"    Segments: {len(result.get('segments', []))}")
    print(f"    Speakers: {result.get('speakers', [])}")

    # 4. Save Artifacts Locally
    out_dir = Path("public/output/transcripts")
    out_dir.mkdir(parents=True, exist_ok=True)
    tag_stem = release_tag or f"transcript_{int(time.time())}"

    json_file = out_dir / f"{tag_stem}.json"
    srt_file = out_dir / f"{tag_stem}.srt"
    txt_file = out_dir / f"{tag_stem}.txt"

    with open(json_file, "w", encoding="utf-8") as f:
        json.dump(result, f, indent=2, ensure_ascii=False)
    with open(srt_file, "w", encoding="utf-8") as f:
        f.write(result.get("srt_content", ""))
    with open(txt_file, "w", encoding="utf-8") as f:
        f.write(result.get("txt_content", ""))

    print(f"[✓] Saved artifacts:")
    print(f"    • {json_file}")
    print(f"    • {srt_file}")
    print(f"    • {txt_file}")

    # 5. Sync to public/transcripts/
    if release_tag:
        sync_to_local_transcripts(release_tag, result, active_title, resolved_audio_url)

    # 6. Upload Assets to GitHub Release
    if release_tag and upload_assets:
        upload_asset_to_release(repo, release_tag, json_file, active_token)
        upload_asset_to_release(repo, release_tag, srt_file, active_token)
        upload_asset_to_release(repo, release_tag, txt_file, active_token)

    # 7. Extract Highlight Clips
    if release_tag and cut_clips:
        print("\n[*] Triggering automated Highlight Clip extraction...")
        clipper_script = Path(__file__).resolve().parent / "find_and_cut_best_clips.py"
        if clipper_script.exists():
            cmd = [sys.executable, str(clipper_script), "--release-tag", release_tag, "--repo", repo, "--limit", "5"]
            subprocess.run(cmd, env=os.environ.copy())

    total_time = time.time() - t0
    print(f"\n[🎉] Complete pipeline finished successfully in {total_time:.1f}s!")
    return result


def main():
    parser = argparse.ArgumentParser(description="SpacePipe Modal Cloud Transcriber Client")
    parser.add_argument("--release-tag", type=str, help="GitHub release tag to transcribe")
    parser.add_argument("--audio-file", type=str, help="Path to local audio file")
    parser.add_argument("--audio-url", type=str, help="Direct audio URL")
    parser.add_argument("--title", type=str, help="Optional title for the space")
    parser.add_argument("--repo", type=str, default="aiandbotsgalore/copy-spaces-to-youtube-pipeline", help="GitHub repo")
    parser.add_argument("--endpoint", type=str, default=DEFAULT_MODAL_ENDPOINT, help="Modal Webhook Endpoint URL")
    parser.add_argument("--language", type=str, default="en", help="Language code (default: 'en')")
    parser.add_argument("--no-upload", action="store_true", help="Do not upload assets to GitHub release")
    parser.add_argument("--no-clips", action="store_true", help="Do not auto-generate highlight clips")
    parser.add_argument("--gh-token", type=str, help="GitHub token for API and release upload")

    args = parser.parse_args()

    transcribe_single(
        release_tag=args.release_tag,
        audio_file=args.audio_file,
        audio_url=args.audio_url,
        title=args.title,
        language=args.language,
        repo=args.repo,
        modal_endpoint=args.endpoint,
        upload_assets=not args.no_upload,
        cut_clips=not args.no_clips,
        gh_token=args.gh_token
    )


if __name__ == "__main__":
    main()
