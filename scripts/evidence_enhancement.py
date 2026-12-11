#!/usr/bin/env python3
"""
scripts/evidence_enhancement.py

Cloud-Independent Selective Evidence Enhancement Engine for THE PAPER TRAIL.
Operates standalone (callable via CLI, Python API, ZeroGPU staged Gradio API,
Modal web endpoint, or GitHub Actions) with zero dependency on any local PC.

Capabilities:
- Computes strict cache keys incorporating:
  * episode_tag, audio_url, exact timestamps & context padding
  * source_audio_hash (HTTP ETag / Content-Length / audio bytes SHA-256)
  * transcript_revision (SHA-256 of original passage segments)
  * speaker_profiles_hash (SHA-256 of voice_profiles.json)
  * thresholds_and_config_hash (SHA-256 of config/pipeline_models.json)
- Runs staged, ZeroGPU-safe independent analysis (Parakeet + Whisper diff,
  Pyannote regular+exclusive overlap audit, and voiceprint top-K candidate scoring).
- Never modifies the original transcript; stores enhanced audit record separately.
- Exports archival-quality WAV (or native stream copy) with exact source timestamps.
"""

from __future__ import annotations

import difflib
import hashlib
import json
import os
import re
import shutil
import subprocess
import sys
import tempfile
import urllib.request
from datetime import datetime, timezone
from pathlib import Path
from typing import Any, Dict, List, Optional, Tuple

REPO_ROOT = Path(__file__).resolve().parent.parent
CORE_DIR = REPO_ROOT / "spaces" / "zerogpu-transcriber"
if str(CORE_DIR) not in sys.path:
    sys.path.insert(0, str(CORE_DIR))


def _sha256_json(obj: Any) -> str:
    raw = json.dumps(obj, sort_keys=True, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    return hashlib.sha256(raw).hexdigest()


def _sha256_file(path: Path) -> str:
    if not path.is_file():
        return "missing"
    h = hashlib.sha256()
    with open(path, "rb") as fh:
        for chunk in iter(lambda: fh.read(65536), b""):
            h.update(chunk)
    return h.hexdigest()


def compute_enhancement_cache_key(
    *,
    episode_tag: str,
    audio_url: str,
    start_sec: float,
    end_sec: float,
    context_pad_sec: float = 15.0,
    source_audio_hash: str = "",
    transcript_revision: str = "",
    voice_profiles_hash: str = "",
    thresholds_and_config_hash: str = "",
    model_versions: Optional[Dict[str, str]] = None,
) -> str:
    """
    Deterministic SHA-256 cache key that automatically invalidates whenever:
    - passage boundaries or source audio change
    - transcript revision changes
    - speaker profiles (voice_profiles.json) change
    - calibrated thresholds, model versions, or pipeline_models.json config change
    """
    payload = {
        "schema": "evidence_enhancement_v1",
        "episode_tag": str(episode_tag or "").strip(),
        "audio_url": str(audio_url or "").strip(),
        "start_sec": round(float(start_sec), 3),
        "end_sec": round(float(end_sec), 3),
        "context_pad_sec": round(float(context_pad_sec), 3),
        "source_audio_hash": str(source_audio_hash or ""),
        "transcript_revision": str(transcript_revision or ""),
        "voice_profiles_hash": str(voice_profiles_hash or ""),
        "thresholds_and_config_hash": str(thresholds_and_config_hash or ""),
        "model_versions": dict(sorted((model_versions or {}).items())),
    }
    return _sha256_json(payload)[:32]


def compute_transcript_revision(original_segments: Optional[List[Dict[str, Any]]]) -> str:
    """Hashes original passage segments (text, speaker, timestamps, verification flags)."""
    if not original_segments:
        return "empty"
    normalized = [
        {
            "start": round(float(s.get("start", 0.0)), 3),
            "end": round(float(s.get("end", 0.0)), 3),
            "speaker": str(s.get("speaker") or ""),
            "text": str(s.get("text") or "").strip(),
            "speaker_verified": bool(s.get("speaker_verified", False)),
        }
        for s in original_segments
    ]
    return _sha256_json(normalized)


def compute_repo_state_hashes(
    *,
    profiles_path: Optional[Path] = None,
    config_path: Optional[Path] = None,
    profiles_dict: Optional[Dict[str, Any]] = None,
    config_dict: Optional[Dict[str, Any]] = None,
) -> Tuple[str, str]:
    """Returns (voice_profiles_hash, thresholds_and_config_hash)."""
    vp_hash = (
        _sha256_json(profiles_dict)
        if profiles_dict is not None
        else _sha256_file(profiles_path or (REPO_ROOT / "voice_profiles.json"))
    )
    cfg_hash = (
        _sha256_json(config_dict)
        if config_dict is not None
        else _sha256_file(config_path or (REPO_ROOT / "config" / "pipeline_models.json"))
    )
    return vp_hash, cfg_hash


def probe_remote_source_fingerprint(audio_url: str, timeout: float = 10.0) -> str:
    """Lightweight HTTP HEAD fingerprint (ETag + Content-Length + Last-Modified) without downloading the full file."""
    if not audio_url or not audio_url.startswith(("http://", "https://")):
        p = Path(audio_url)
        if p.is_file():
            st = p.stat()
            return f"local:{st.st_size}:{int(st.st_mtime)}"
        return "unknown"
    try:
        req = urllib.request.Request(audio_url, method="HEAD", headers={"User-Agent": "SpacePipe-EvidenceEnhance/1.0"})
        with urllib.request.urlopen(req, timeout=timeout) as resp:
            etag = resp.headers.get("ETag", "")
            clen = resp.headers.get("Content-Length", "")
            lm = resp.headers.get("Last-Modified", "")
            return _sha256_json({"etag": etag, "len": clen, "lm": lm})[:24]
    except Exception:
        return _sha256_json({"url": audio_url})[:24]


def _normalize_words(text: str) -> List[str]:
    return re.findall(r"[a-z0-9']+", (text or "").lower())


def diff_dual_transcripts(
    parakeet_text: str,
    whisper_text: str,
    original_text: str = "",
) -> Dict[str, Any]:
    """
    Compares Parakeet TDT and Whisper large-v3-turbo outputs word-by-word and flags
    meaningful transcription disagreements for human audio review.
    Agreement increases confidence but is NEVER treated as conclusive verification.
    """
    pw = _normalize_words(parakeet_text)
    ww = _normalize_words(whisper_text)
    matcher = difflib.SequenceMatcher(a=pw, b=ww)
    similarity = round(float(matcher.ratio()), 4)

    disagreements: List[Dict[str, Any]] = []
    for tag, i1, i2, j1, j2 in matcher.get_opcodes():
        if tag == "equal":
            continue
        p_span = " ".join(pw[i1:i2])
        w_span = " ".join(ww[j1:j2])
        # Ignore trivial filler-only diffs when flagging meaningful disagreements
        fillers = {"uh", "um", "uhh", "umm", "hm", "hmm", "ah"}
        if p_span in fillers and not w_span or w_span in fillers and not p_span:
            continue
        disagreements.append({
            "type": tag,
            "parakeet": p_span,
            "whisper": w_span,
        })

    meaningful = len(disagreements) > 0
    return {
        "word_similarity": similarity,
        "meaningful_disagreement_detected": meaningful,
        "audio_review_required": True,  # Original archival audio is always the final authority
        "verification_note": (
            "Meaningful transcription disagreement detected between Parakeet and Whisper. Human audio review required."
            if meaningful
            else "Parakeet and Whisper substantially agree (higher confidence, not conclusive verification — verify against archival audio)."
        ),
        "disagreements": disagreements[:25],
        "original_text_preserved": original_text,
    }


def export_archival_audio_clip(
    audio_url: str,
    start_sec: float,
    end_sec: float,
    output_path: Path,
    *,
    export_format: str = "wav",
) -> Path:
    """
    Exports precise archival audio slice (lossless 16-bit WAV or native container copy)
    directly from the source URL using accurate input seeking (no coarse -usetoc 1).
    """
    ffmpeg = shutil.which("ffmpeg") or "ffmpeg"
    dur = max(0.5, float(end_sec) - float(start_sec))
    output_path.parent.mkdir(parents=True, exist_ok=True)
    cmd = [
        ffmpeg, "-y", "-nostdin", "-hide_banner", "-loglevel", "error",
        "-ss", f"{max(0.0, float(start_sec)):.3f}",
        "-i", audio_url,
        "-t", f"{dur:.3f}",
        "-vn", "-sn", "-dn",
    ]
    if export_format == "native":
        cmd.extend(["-c:a", "copy"])
    else:
        cmd.extend(["-c:a", "pcm_s16le", "-ar", "48000", "-ac", "1"])
    cmd.append(str(output_path))
    subprocess.run(cmd, check=True)
    return output_path


def load_cached_enhancement(cache_dir: Path, cache_key: str) -> Optional[Dict[str, Any]]:
    """Loads a persisted enhancement record by strict cache key (0 GPU cost on hit)."""
    p = cache_dir / f"enhance_{cache_key}.json"
    if not p.is_file():
        return None
    try:
        data = json.loads(p.read_text(encoding="utf-8"))
        if data.get("cache_key") == cache_key:
            data["cache_hit"] = True
            return data
    except Exception:
        return None
    return None


def save_cached_enhancement(cache_dir: Path, cache_key: str, record: Dict[str, Any]) -> Path:
    """Atomically persists an enhancement record so partial writes never corrupt cache."""
    cache_dir.mkdir(parents=True, exist_ok=True)
    final_path = cache_dir / f"enhance_{cache_key}.json"
    tmp_path = cache_dir / f"enhance_{cache_key}.json.tmp.{os.getpid()}"
    payload = dict(record)
    payload["cache_key"] = cache_key
    payload["saved_at"] = datetime.now(timezone.utc).isoformat()
    tmp_path.write_text(json.dumps(payload, indent=2, ensure_ascii=False), encoding="utf-8")
    os.replace(tmp_path, final_path)
    return final_path


def _load_env_defaults() -> None:
    """Loads missing keys from .env.local / .env when invoked outside Studio."""
    for fname in (".env.local", ".env"):
        p = REPO_ROOT / fname
        if not p.is_file():
            continue
        try:
            for line in p.read_text(encoding="utf-8").splitlines():
                s = line.strip()
                if s and not s.startswith("#") and "=" in s:
                    k, v = s.split("=", 1)
                    k = k.strip()
                    v = v.strip().strip('"').strip("'")
                    if k and k not in os.environ:
                        os.environ[k] = v
        except Exception:
            pass


def call_cloud_enhance_passage(
    *,
    episode_tag: str,
    audio_url: str,
    start_sec: float,
    end_sec: float,
    original_segments: Optional[List[Dict[str, Any]]] = None,
    context_pad_sec: float = 15.0,
    force_refresh: bool = False,
    cache_dir: Optional[Path] = None,
    cloud_endpoint_url: Optional[str] = None,
    zerogpu_space: Optional[str] = None,
    api_key: Optional[str] = None,
    hf_token: Optional[str] = None,
    prefer_provider: str = "zerogpu",
) -> Dict[str, Any]:
    """
    Cloud-independent client entrypoint for Selective Evidence Enhancement.
    Routing policy (per config/pipeline_models.json):
      1. Returns persisted cache immediately on hit (0 GPU usage) unless force_refresh=True.
      2. Primary: Staged Hugging Face ZeroGPU Space (/enhance_passage_asr + /enhance_passage_diarize)
         to keep Modal credits preserved.
      3. Fallback: Authenticated Modal HTTPS endpoint (SPACEPIPE_ENHANCE_API_URL + SPACE_API_KEY)
         only when ZeroGPU fails/is unavailable or prefer_provider='modal'.
    """
    _load_env_defaults()
    vp_hash, cfg_hash = compute_repo_state_hashes()
    tx_rev = compute_transcript_revision(original_segments)
    src_fp = probe_remote_source_fingerprint(audio_url)

    from spacepipe_transcribe_core import load_pipeline_model_config
    cfg = load_pipeline_model_config(str(REPO_ROOT))
    model_versions = {
        "parakeet": str(((cfg.get("asr") or {}).get("parakeet") or {}).get("onnx_asr_v2") or "nemo-parakeet-tdt-0.6b-v2"),
        "whisper": str(((cfg.get("asr") or {}).get("whisper") or {}).get("model") or "large-v3-turbo"),
        "diarization": str((cfg.get("diarization") or {}).get("default_model") or "pyannote/speaker-diarization-community-1"),
        "voiceprint": str((cfg.get("voiceprints") or {}).get("default_model") or "speechbrain/spkrec-ecapa-voxceleb"),
    }

    cache_key = compute_enhancement_cache_key(
        episode_tag=episode_tag,
        audio_url=audio_url,
        start_sec=start_sec,
        end_sec=end_sec,
        context_pad_sec=context_pad_sec,
        source_audio_hash=src_fp,
        transcript_revision=tx_rev,
        voice_profiles_hash=vp_hash,
        thresholds_and_config_hash=cfg_hash,
        model_versions=model_versions,
    )

    c_dir = cache_dir or (REPO_ROOT / ".cache" / "evidence_enhancements")
    if not force_refresh:
        cached = load_cached_enhancement(c_dir, cache_key)
        if cached is not None:
            return cached

    endpoint = (cloud_endpoint_url or os.environ.get("SPACEPIPE_ENHANCE_API_URL") or "").strip()
    space_id = (zerogpu_space or os.environ.get("SPACEPIPE_ZEROGPU_SPACE") or "loganblack0/spacepipe-transcriber").strip()
    key = (api_key or os.environ.get("SPACE_API_KEY") or "").strip()
    tok = (hf_token or os.environ.get("HF_TOKEN") or "").strip()

    profiles_obj = {}
    vp_path = REPO_ROOT / "voice_profiles.json"
    if vp_path.is_file():
        profiles_obj = json.loads(vp_path.read_text(encoding="utf-8"))

    def _run_zerogpu() -> Dict[str, Any]:
        from gradio_client import Client

        client = Client(space_id, token=tok or None, httpx_kwargs={"timeout": 180.0})
        asr_raw = client.predict(
            audio_url,
            float(start_sec),
            float(end_sec),
            float(context_pad_sec),
            key,
            api_name="/enhance_passage_asr",
        )
        asr_res = json.loads(asr_raw) if isinstance(asr_raw, str) else asr_raw
        if asr_res.get("error"):
            raise RuntimeError(f"ZeroGPU Stage A (ASR) failed: {asr_res['error']}")

        diar_raw = client.predict(
            audio_url,
            float(start_sec),
            float(end_sec),
            float(context_pad_sec),
            json.dumps(profiles_obj),
            key,
            api_name="/enhance_passage_diarize",
        )
        diar_res = json.loads(diar_raw) if isinstance(diar_raw, str) else diar_raw
        if diar_res.get("error"):
            raise RuntimeError(f"ZeroGPU Stage B (Diarization/Voiceprints) failed: {diar_res['error']}")

        orig_text = " ".join((s.get("text") or "").strip() for s in (original_segments or [])).strip()
        diff_res = diff_dual_transcripts(
            parakeet_text=asr_res.get("parakeet_text", ""),
            whisper_text=asr_res.get("whisper_text", ""),
            original_text=orig_text,
        )
        return {
            "status": "success",
            "provider": "zerogpu",
            "cache_hit": False,
            "cache_key": cache_key,
            "episode_tag": episode_tag,
            "audio_url": audio_url,
            "passage_bounds": {
                "start_sec": float(start_sec),
                "end_sec": float(end_sec),
                "context_start_sec": max(0.0, float(start_sec) - float(context_pad_sec)),
                "context_end_sec": float(end_sec) + float(context_pad_sec),
            },
            "invalidation_hashes": {
                "source_audio_hash": src_fp,
                "transcript_revision": tx_rev,
                "voice_profiles_hash": vp_hash,
                "thresholds_and_config_hash": cfg_hash,
            },
            "model_versions": model_versions,
            "original_segments_preserved": original_segments or [],
            "asr_comparison": {
                "parakeet": asr_res.get("parakeet_segments", []),
                "parakeet_text": asr_res.get("parakeet_text", ""),
                "whisper": asr_res.get("whisper_segments", []),
                "whisper_text": asr_res.get("whisper_text", ""),
                "diff": diff_res,
            },
            "diarization_and_speakers": {
                "diarization_model": diar_res.get("diarization_model"),
                "exclusive_turns": diar_res.get("exclusive_turns", []),
                "regular_turns": diar_res.get("regular_turns", []),
                "overlaps": diar_res.get("overlaps", []),
                "speaker_candidates": diar_res.get("speaker_candidates", {}),
            },
        }

    def _run_modal() -> Dict[str, Any]:
        if not endpoint:
            raise RuntimeError("SPACEPIPE_ENHANCE_API_URL is not configured for Modal fallback")
        req_body = json.dumps({
            "episode_tag": episode_tag,
            "audio_url": audio_url,
            "start_sec": start_sec,
            "end_sec": end_sec,
            "context_pad_sec": context_pad_sec,
            "original_segments": original_segments or [],
            "voice_profiles": profiles_obj,
            "cache_key": cache_key,
            "force_refresh": force_refresh,
            "model_versions": model_versions,
            "api_key": key,
        }).encode("utf-8")
        headers = {"Content-Type": "application/json", "User-Agent": "SpacePipe-EvidenceEnhance/1.0"}
        if key:
            headers["Authorization"] = f"Bearer {key}"
        req = urllib.request.Request(endpoint, data=req_body, headers=headers, method="POST")
        with urllib.request.urlopen(req, timeout=240) as resp:
            result = json.loads(resp.read().decode("utf-8"))
        result["provider"] = "modal"
        return result

    if prefer_provider == "modal":
        result = _run_modal()
    else:
        try:
            result = _run_zerogpu()
        except Exception as z_err:
            if endpoint:
                result = _run_modal()
                result["fallback_reason"] = f"zerogpu_unavailable: {str(z_err)[:200]}"
            else:
                raise

    save_cached_enhancement(c_dir, cache_key, result)
    return result
