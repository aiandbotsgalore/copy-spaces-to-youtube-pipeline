# `find_and_cut_best_clips.py` Hardening & Enhancement Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Patch all security, data-loss, reliability, audio-slicing, and transcript-normalization defects in `scripts/find_and_cut_best_clips.py` and unblock AI clip discovery in `.github/workflows/batch_transcribe.yml`, backed by fast mocked unit tests.

**Architecture:** Keep `scripts/find_and_cut_best_clips.py` as a self-contained single-file CLI (so callers like `scripts/batch_transcribe_queue.py`, `scripts/transcribe_and_diarize.py`, `scripts/modal_transcribe_client.py`, and GitHub Actions can invoke it directly from any working directory with zero extra dependencies beyond `requests` and system `ffmpeg`/`ffprobe`). Structure the file into clean, testable layers: config/env & boundary validation, transcript normalization & budgeted windowing, shared HTTP/CLI provider runner with tolerant JSON parsing, `ffprobe`-verified FFmpeg slicing, atomic/locked catalog & non-destructive `public/clips` sync, and idempotent GitHub Release upload/manifest reconciliation.

**Tech Stack:** Python 3.11+, `requests`, `ffmpeg`/`ffprobe`, `gh` CLI (optional with checked REST fallback), `pytest` / `unittest.mock` for tests, GitHub Actions YAML.

**Spec:** Production audit of `scripts/find_and_cut_best_clips.py` (`AI-01`–`AI-09`, `AU-01`–`AU-05`, `GH-01`–`GH-09`, `SEC-01`–`SEC-03`, `EH-01`–`EH-05`) plus repository verification findings (4 millisecond-unit transcripts, 21 unsorted transcripts, 7 inverted `end < start` segments, `public/clips` 450-entry shared library with `public/clips/angela/`, and missing provider secrets in `.github/workflows/batch_transcribe.yml`).

---

## Global Constraints

- **Personal project scope (YAGNI):** Keep everything in `scripts/find_and_cut_best_clips.py` + `tests/test_find_and_cut_best_clips.py` + `.github/workflows/batch_transcribe.yml`. No new PyPI packages (`requirements-worker.txt` stays unchanged), no external database/daemon, no enterprise service wrappers.
- **Downstream catalog compatibility (`utils/contracts/clipCatalog.ts` & `scripts/sync_clips_catalog.py`):**
  - `clips_catalog.json` and `<ep_stem>_clips.json` MUST remain a JSON `list` of clip objects (`title`, `category`, `start_seconds`, `end_seconds`, `duration`, `speakers`, `viral_score`, `reason`, `transcript_snippet`, `episode`, `file_path`, optional `download_url`, `source_duration_sec`).
  - Clip MP3 filenames MUST keep the leading `^(?:(\d+)h)?(\d+)m(\d+)s_` prefix so `sync_clips_catalog.py`, `batch_transcribe_queue.py`, and `build_transcripts_index.py` continue to recognize them as clips rather than episode audio.
  - Any episode manifest sidecar MUST NOT end with `_clips.json` (use `<ep_stem>.clips_manifest.json`) so `sync_clips_catalog.py` does not mistake a dict manifest for a clip list.
- **Protect existing assets:** Never delete `public/clips/<category>/` folders or touch `public/clips/angela/`.
- **No secret leakage:** Never pass full `os.environ` to `gh`/`agy` subprocesses; never log API keys, tokens, or `.env` values.
- **Accurate exit status:** Exit `0` only when all requested work succeeded cleanly; exit nonzero on fatal config/IO errors, release download/upload failures, or partial/zero clip failures when candidates existed.

## Review Focus

1. **Millisecond-unit transcripts vs. multi-day marathon Spaces (seconds):** 4 real repo transcripts (`20260503_1dGYljWZmzlKX.json`, `20260503_1qxoNeXowpvJv.json`, `20260823_1YGNrbvMDlQGw.json`, `20260824_1MKgNbarPMgxL.json`) use integer milliseconds (`max > 5_000_000`), while marathon Spaces in seconds reach `193_743.56` s (~53.8 h). Heuristic must never misclassify a 54h seconds-based Space as ms; pin with tests in Task 3.
2. **Unsorted and inverted (`end < start`) transcript segments:** 21 real transcripts are unsorted and 7 segments have `end < start`. Windowing, heuristics, and slicing must normalize/sort/repair before scoring or cutting; pin with tests in Task 3.
3. **Path traversal & Windows reserved filenames with extensions (`CON.txt`, `../escape.mp3`, `C:\evil`):** `sanitize_filename` only checked bare stems before, and `process_release` joined untrusted `asset["name"]` directly onto `tmp_path`; pin with tests in Task 2.
4. **Partial REST upload & destructive `public/clips` sync:** `process_release` previously ignored REST upload HTTP status/timeouts and `main()` ran `shutil.rmtree` on matching `public/clips/<category>` directories; pin with tests in Task 6 and Task 7.
5. **CI provider blindness + `NaN`/`Inf` model timestamps:** `batch_transcribe.yml` `--missing-clips` omitted `OPENROUTER_API_KEY`/`COHERE_API_KEY`/`INCEPTION_API_KEY` and lacked direct `GEMINI_API_KEY` REST support, while `parse_and_clean_clips` accepted `NaN`/`Inf`/negative/tiny ranges; pin with tests in Task 4 and Task 8.

---

## File Map

- **Modify:** `scripts/find_and_cut_best_clips.py` — complete hardening across all 7 areas below.
- **Modify:** `scripts/sync_clips_catalog.py:63-95` — strip trailing `_[0-9a-f]{6}` deterministic clip hash in `parse_clip_info()` fallback so hashes never leak into display titles if companion JSON is absent.
- **Modify:** `.github/workflows/batch_transcribe.yml` (`Process Missing Highlight Clips` step, lines 83–93) — export `OPENROUTER_API_KEY`, `COHERE_API_KEY`, `INCEPTION_API_KEY` alongside `GEMINI_API_KEY`/`GOOGLE_API_KEY`/`GH_TOKEN`.
- **Create:** `tests/test_find_and_cut_best_clips.py` — fast, zero-network `pytest` regression suite covering every defect and Review Focus case.

---

### Task 1: Centralized Config, Safe `.env` Loader, Minimal Subprocess Env, and Lazy Binary Validation (`SEC-01`, `AU-03`, `EH-04`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:34-73`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `ClipperConfig` dataclass (or frozen constants dict + `get_config()`): `pre_roll_seconds=1.5`, `trailing_pad_seconds=0.8`, `fade_seconds=0.3`, `min_clip_seconds=20.0`, `max_clip_seconds=90.0`, `min_buildable_seconds=3.0`, `window_size=1500`, `window_overlap=100`, `max_prompt_chars=24000`, `http_connect_timeout=10.0`, `http_read_timeout=90.0`, `download_read_timeout=180.0`, `agy_timeout=120.0`, `gh_view_timeout=60.0`, `gh_upload_timeout=300.0`, `ffmpeg_timeout=60.0`, `ffprobe_timeout=20.0`, `discovery_deadline_seconds=600.0`, `dedup_start_gap_seconds=15.0`, `dedup_overlap_ratio=0.5`, `provider_order=("inception", "cohere", "gemini_api", "agy", "openrouter")`.
  - `configure_stdio_utf8()` at startup (`sys.stdout.reconfigure(encoding="utf-8", errors="replace")` when supported) so Windows `cp1252` consoles never crash on `[✓]` or Unicode transcript text.
  - `ALLOWED_ENV_KEYS: frozenset[str]` covering only keys needed by this script (`OPENROUTER_API_KEY`, `COHERE_API_KEY`, `INCEPTION_API_KEY`, `DIRECTOR_API_KEY`, `INCEPTION_BASE_URL`, `GEMINI_API_KEY`, `GOOGLE_API_KEY`, `GH_TOKEN`, `GITHUB_TOKEN`, `FFMPEG_PATH`, `FFPROBE_PATH`, `CLIPPER_PROVIDER_ORDER`, `CLIPPER_DISCOVERY_DEADLINE_SEC`, `CLIPPER_MAX_PROMPT_CHARS`).
  - `load_env_files(paths: tuple[Path, ...] = (Path(".env.local"), Path(".env"))) -> list[str]` (returns warning strings for malformed lines instead of silent `pass`; handles `export K=V`, quotes, and ignores non-allowlisted keys).
  - `build_subprocess_env(purpose: str, token: Optional[str] = None) -> dict[str, str]` (only passes `PATH`, `SYSTEMROOT`/`COMSPEC`/`TEMP`/`TMP`/`LOCALAPPDATA`/`APPDATA`/`HOME`/`USERPROFILE`, plus `GH_TOKEN`/`GITHUB_TOKEN` when `purpose == "gh"`).
  - `find_ffmpeg(validate: bool = False) -> Optional[str]` and `find_ffprobe(validate: bool = False) -> Optional[str]` (lazy, cached or validated on call with `["<bin>", "-version"]`, `timeout=5`, never crashing at import time).

- [ ] **Step 1: Write failing tests for env loading, subprocess env isolation, and binary discovery**

```python
def test_load_env_files_strict_and_allowlisted(tmp_path, monkeypatch):
    env_file = tmp_path / ".env.local"
    env_file.write_text(
        'export COHERE_API_KEY="coh-123"\n'
        'R2_SECRET_ACCESS_KEY=must_not_load\n'
        'BROKEN_LINE_WITHOUT_EQUALS\n',
        encoding="utf-8",
    )
    monkeypatch.delenv("COHERE_API_KEY", raising=False)
    monkeypatch.delenv("R2_SECRET_ACCESS_KEY", raising=False)
    warnings = clipper.load_env_files((env_file,))
    assert os.environ["COHERE_API_KEY"] == "coh-123"
    assert "R2_SECRET_ACCESS_KEY" not in os.environ
    assert any("BROKEN_LINE_WITHOUT_EQUALS" in w for w in warnings)

def test_build_subprocess_env_strips_unrelated_secrets(monkeypatch):
    monkeypatch.setenv("COHERE_API_KEY", "secret-cohere")
    monkeypatch.setenv("R2_SECRET_ACCESS_KEY", "secret-r2")
    monkeypatch.setenv("GH_TOKEN", "ghp-123")
    agy_env = clipper.build_subprocess_env("agy")
    gh_env = clipper.build_subprocess_env("gh", token="ghp-override")
    assert "COHERE_API_KEY" not in agy_env
    assert "R2_SECRET_ACCESS_KEY" not in agy_env
    assert "GH_TOKEN" not in agy_env
    assert gh_env["GH_TOKEN"] == "ghp-override"
    assert "COHERE_API_KEY" not in gh_env
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "env or subprocess" -v`
Expected: FAIL (`AttributeError` / missing functions).

- [ ] **Step 3: Implement `ClipperConfig`, `load_env_files`, `build_subprocess_env`, `find_ffmpeg`, `find_ffprobe` in `scripts/find_and_cut_best_clips.py`**
Replace lines 34–73 with `ClipperConfig` (supporting env overrides for `CLIPPER_PROVIDER_ORDER`, `CLIPPER_DISCOVERY_DEADLINE_SEC`, `CLIPPER_MAX_PROMPT_CHARS`), strict allowlisted `load_env_files`, minimal `build_subprocess_env`, and lazy `find_ffmpeg` / `find_ffprobe` that check `FFMPEG_PATH`/`FFPROBE_PATH` -> `shutil.which` -> `imageio_ffmpeg` (for ffmpeg) -> legacy Windows fallbacks, verifying `-version` exits `0` before returning. Keep `sys.path` repo-root helper safe when invoked directly (`python scripts/find_and_cut_best_clips.py`).

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "env or subprocess" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "refactor(clipper): add centralized config, safe env loading, and subprocess env isolation"`

---

### Task 2: Boundary Validation, Path-Traversal Guard, Windows Filename Hygiene, and Collision-Safe IDs (`GH-01`, `GH-02`, `AU-04`, `AU-05`, `SEC-03`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:74-100` and `803-821`, `834-864`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `validate_repo_slug(repo: str) -> str` (matches `^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$`, raises `ValueError` otherwise).
  - `validate_release_tag(tag: str) -> str` (rejects empty, `/`, `\`, `..`, whitespace, control chars; matches `^[A-Za-z0-9_.+-]+$`, raises `ValueError` otherwise).
  - `safe_path_under_root(root: Path, untrusted_name: str) -> Path` (rejects path separators, `..`, drive letters, control/NUL chars; resolves and verifies `is_relative_to(root.resolve())`).
  - `sanitize_filename(name: str, max_len: int = 50, fallback: str = "clip") -> str` (NFKC Unicode normalization, strips control chars, sanitizes stem and extension separately so `CON.txt` becomes `CON_safe.txt` and `nul` becomes `nul_safe`, trims to `max_len`).
  - `build_clip_filename(episode_id: str, start_seconds: float, end_seconds: float, title: str, max_path_dir: Optional[Path] = None) -> str` (returns `{ts_label}_{title_clean}_{short_hash}.mp3` where `short_hash` is 6 hex chars of SHA-256 over `f"{episode_id}|{start_seconds:.2f}|{end_seconds:.2f}|{title}"`, preserving `MMmSSs_` / `HHhMMmSSs_` prefix and clamping stem length so full path stays under 240 chars on Windows).

- [ ] **Step 1: Write failing tests for repo/tag validation, traversal rejection, Windows reserved names, and collision-safe clip filenames**

```python
@pytest.mark.parametrize("bad_name", ["../pwn.mp3", "..\\pwn.mp3", "sub/file.json", "C:evil.mp3", "a\x00b.mp3", ""])
def test_safe_path_under_root_rejects_traversal(tmp_path, bad_name):
    with pytest.raises(ValueError):
        clipper.safe_path_under_root(tmp_path, bad_name)

def test_sanitize_filename_handles_reserved_names_with_extensions_and_unicode():
    assert clipper.sanitize_filename("CON.txt").lower().startswith("con_safe")
    assert clipper.sanitize_filename("aux").lower() == "aux_safe"
    assert "\x07" not in clipper.sanitize_filename("bad\x07title\nname")
    assert clipper.sanitize_filename("   ") == "clip"

def test_build_clip_filename_unique_and_keeps_timestamp_prefix():
    f1 = clipper.build_clip_filename("ep1", 439.0, 469.0, "Same Long Title " * 5)
    f2 = clipper.build_clip_filename("ep1", 439.0, 485.0, "Same Long Title " * 5)
    assert re.match(r"^07m19s_.+_[0-9a-f]{6}\.mp3$", f1)
    assert re.match(r"^07m19s_.+_[0-9a-f]{6}\.mp3$", f2)
    assert f1 != f2
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "traversal or reserved or clip_filename" -v`
Expected: FAIL.

- [ ] **Step 3: Implement validation & filename helpers and wire them into `process_single_episode()` and `process_release()`**
Add `validate_repo_slug`, `validate_release_tag`, `safe_path_under_root`, updated `sanitize_filename`, and `build_clip_filename`. Update `process_single_episode()` clip path construction to use `build_clip_filename` and `os.makedirs(..., exist_ok=True)`.

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "traversal or reserved or clip_filename" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "fix(clipper): add path traversal guards, repo/tag validation, and collision-safe filenames"`

---

### Task 3: Transcript Normalization (Milliseconds, Unsorted, Inverted), Token-Budgeted Windowing, and Upgraded Heuristic Fallback (`AI-06`, `AI-07`, `AI-08`, `AI-09`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:216-302` and `719-798`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `normalize_transcript_payload(data: Any, default_title: str = "Episode", media_duration_sec: Optional[float] = None) -> tuple[str, list[dict[str, Any]], dict[str, Any]]`
    Returns `(episode_title, normalized_segments, stats)` where each segment is `{"start": float, "end": float, "speaker": str, "text": str}` sorted by `(start, end)`.
    - Extracts segments from `list`, or `dict` keys `segments`, `utterances`, `chunks`, `transcript.segments`, `data.segments`.
    - Reads timestamps from `start`/`start_time`/`start_sec` and `end`/`end_time`/`end_sec`, text from `text`/`transcript`/`words`, speaker from `speaker`/`speaker_label`/`speaker_id`.
    - Drops non-dict items, empty text, or non-finite/negative timestamps.
    - Detects millisecond units accurately: either `media_duration_sec` is given and `raw_max_end > media_duration_sec * 10` (with `raw_max_end / 1000.0 <= media_duration_sec * 1.5`), OR (when `media_duration_sec` is `None`) `median(end - start for end > start) > 500.0` AND `raw_max_end > 10_000`. Scales by `1 / 1000.0` only when detected, recording `stats["unit_scaled"] = "ms_to_s"`.
    - Repairs inverted segments (`end < start`, seen in 7 repo segments): if `start - end <= 15.0`, drops or swaps? Drop inverted segment if `start - end > 15.0`, otherwise clamp `end = start + 1.0` (or swap if strictly minor jitter — wait: let's be explicit and deterministic: if `end < start`, drop the inverted segment and increment `stats["dropped_inverted"]` so we never fabricate spoken bounds, or swap? Checking the real repo example `(25805.98, 25803.04)` in `20260218_1zqKVPywdyZJB.json`: dropping inverted segments cleanly avoids wrong seeks; record `stats["dropped_inverted"]`).
  - `build_transcript_windows(segments: list[dict[str, Any]], max_turns: int = 1500, overlap_turns: int = 100, max_chars: int = 24000) -> list[dict[str, Any]]`
    Produces bounded text chunks preserving `[start - end] speaker: text` lines, honoring BOTH turn limit and a single shared `max_chars` budget across all providers (truncating overlong single lines safely and tracking `dropped_lines` / `window_count`).
  - `deduplicate_candidates(candidates: list[dict[str, Any]], limit: int, start_gap_sec: float = 15.0, overlap_ratio: float = 0.5) -> list[dict[str, Any]]`
    Sorts by `viral_score` descending and rejects candidates overlapping an already-selected clip by `>= overlap_ratio` of the shorter clip OR `abs(start_a - start_b) < start_gap_sec` (for the same episode).
  - `extract_heuristic_highlights(segments: list[dict[str, Any]], limit: int = 5, max_duration_sec: Optional[float] = None) -> list[dict[str, Any]]`
    Uses compiled word-boundary regexes (`\b...\b`), normalizes score by word count and duration, penalizes internal silence gaps `> 8.0s`, requires `>= 12` words for normal windows, uses `deduplicate_candidates`, and for sparse/short transcripts starts from `segments[0]["start"]` (never `0.0` blindly) and emits 1 bounded short clip if `>= 3.0s` of usable speech exists.

- [ ] **Step 1: Write failing tests for ms detection vs marathon seconds, unsorted/inverted segments, char-budgeted windows, and upgraded heuristics**

```python
def test_normalize_transcript_converts_milliseconds_without_breaking_marathon_seconds():
    ms_payload = {
        "title": "MS Space",
        "segments": [
            {"start": 34620, "end": 38361, "speaker": "A", "text": "Hello world one"},
            {"start": 40946, "end": 41411, "speaker": "B", "text": "Oh you did?"},
        ],
    }
    _, segs_ms, stats_ms = clipper.normalize_transcript_payload(ms_payload)
    assert stats_ms["unit_scaled"] == "ms_to_s"
    assert segs_ms[0]["start"] == pytest.approx(34.62)
    assert segs_ms[0]["end"] == pytest.approx(38.361)

    marathon_sec = {
        "title": "54h Space",
        "segments": [
            {"start": 193730.1, "end": 193743.56, "speaker": "Host", "text": "Long space ending"},
            {"start": 23.16, "end": 25.0, "speaker": "Host", "text": "Opening line"},
        ],
    }
    _, segs_s, stats_s = clipper.normalize_transcript_payload(marathon_sec)
    assert stats_s["unit_scaled"] == "none"
    assert segs_s[0]["start"] == pytest.approx(23.16)  # sorted ascending!

def test_normalize_transcript_drops_inverted_and_nan_segments():
    payload = [
        {"start": 10.0, "end": 5.0, "speaker": "A", "text": "Inverted"},
        {"start": float("nan"), "end": 12.0, "speaker": "A", "text": "NaN"},
        {"start": 12.0, "end": 18.0, "speaker": "A", "text": "Valid line"},
    ]
    _, segs, stats = clipper.normalize_transcript_payload(payload)
    assert len(segs) == 1
    assert segs[0]["text"] == "Valid line"
    assert stats["dropped_inverted"] == 1

def test_heuristic_handles_short_offset_episode_and_word_boundaries():
    segs = [
        {"start": 240.0, "end": 246.0, "speaker": "Host", "text": "Short delayed opening"},
        {"start": 246.5, "end": 252.0, "speaker": "Guest", "text": "Second short line"},
    ]
    clips = clipper.extract_heuristic_highlights(segs, limit=3)
    assert len(clips) == 1
    assert clips[0]["start_seconds"] >= 240.0
    assert clips[0]["end_seconds"] <= 252.0
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "normalize_transcript or heuristic" -v`
Expected: FAIL.

- [ ] **Step 3: Implement transcript normalization, budgeted windowing, interval deduplication, and upgraded heuristics**
Implement `normalize_transcript_payload`, `build_transcript_windows`, `deduplicate_candidates`, and upgraded `extract_heuristic_highlights`. In `process_single_episode()`, remove the duplicate `time.sleep(1.0)` (lines 782–783), use a single bounded sleep or zero unnecessary sleep when only 1 window exists, and distribute `per_window_limit = max(2, math.ceil(limit / num_windows) + 1)` cleanly.

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "normalize_transcript or heuristic" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "fix(clipper): normalize ms/unsorted/inverted transcripts and budget windows/heuristics"`

---

### Task 4: Tolerant JSON & Candidate Validation, Shared HTTP Retry Policy, Health-Aware Dispatcher, Direct Gemini API Support, and Safe AGY Subprocess (`AI-01`–`AI-05`, `EH-02`, `SEC-02`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:127-214`, `304-581`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `extract_json_payload(raw_text: str) -> Any` (strips UTF-8 BOM, markdown code fences, and surrounding prose; uses `json.JSONDecoder().raw_decode` from first `{` or `[`; raises `ValueError` on unrecoverable input).
  - `parse_and_clean_clips(raw_clips: Any, min_clip_sec: float = 20.0, max_clip_sec: float = 90.0, media_duration_sec: Optional[float] = None, relaxed_short: bool = False, provider_name: str = "") -> tuple[list[dict[str, Any]], list[str]]`
    Validates each item independently (`math.isfinite`, `0 <= start < end`, duration within `[5.0 if relaxed_short else min_clip_sec, max_clip_sec]` or clamped against `media_duration_sec`, `viral_score` clamped `1..10`, `speakers` normalized to `list[str]`, attaches `provider` if non-empty), returning `(valid_clips, rejection_reasons)` so one bad item never drops valid siblings.
  - `ProviderHealth` tracker class: tracks per-provider failures (`permanent`, `quota`, `retryable`, `malformed`), trips circuit breaker for the run on `401`/`403`/missing-creds or after `>= 2` consecutive transient/malformed failures, tracks total `deadline_monotonic`.
  - `_http_post_json(url: str, headers: dict, payload: dict, connect_timeout: float, read_timeout: float, max_retries: int = 2) -> tuple[Optional[dict], str]`
    Retries `408`, `409`, `429`, `5xx`, and network errors with exponential backoff + jitter and honors `Retry-After` (clamped `<= 30s` per retry); returns `(json_data, status_tag)` where `status_tag` is `"ok"`, `"permanent"`, `"quota"`, or `"retryable"`.
  - `call_gemini_api_highlight_discovery(transcript_text, limit, category_filter, ...)`: uses `GEMINI_API_KEY` or `GOOGLE_API_KEY` via `generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:generateContent` (`requests` only, no extra packages) with `responseMimeType: "application/json"`.
  - `call_agy_highlight_discovery(...)`: pass prompt via **stdin** (never raw transcript on argv, `SEC-02`), pass `--print-timeout 110s`, run in a new process group (`CREATE_NEW_PROCESS_GROUP` on Windows / `start_new_session=True` on POSIX), kill entire process tree on timeout (`taskkill /T /F /PID` on Windows, `os.killpg` on POSIX, `AI-03`), cap stdout/stderr to 512 KB, and use `build_subprocess_env("agy")`. Treat whitespace/empty-string API keys as unset across all providers (`(os.environ.get(k) or "").strip()`).
  - `call_highlight_discovery(..., health: Optional[ProviderHealth] = None, media_duration_sec: Optional[float] = None) -> tuple[list[dict[str, Any]], str]`
    Supports `--provider auto|inception|mercury|cohere|gemini|gemini-api|agy|openrouter|heuristic` (removing dead unreachable `return []` in `call_gemini_highlight_discovery`, unifying prompt template across providers, honoring `CLIPPER_PROVIDER_ORDER`).

- [ ] **Step 1: Write failing tests for tolerant JSON parsing, candidate bounds, retry/`Retry-After`, circuit breaker, Gemini REST, and AGY timeout process-group kill**

```python
def test_extract_json_payload_handles_bom_prose_and_bad_sibling():
    raw = '\ufeffHere are the clips:\n```json\n{"clips": [{"start_seconds": 10, "end_seconds": 45, "title": "Good", "viral_score": 15, "speakers": "Logan, Angela"}, {"start_seconds": "NaN", "end_seconds": 20, "title": "Bad"}, {"start_seconds": 100, "end_seconds": 105, "title": "TooShort"}]}\n```\nHope this helps!'
    parsed = clipper.extract_json_payload(raw)
    valid, reasons = clipper.parse_and_clean_clips(parsed["clips"], min_clip_sec=20.0, max_clip_sec=90.0)
    assert len(valid) == 1
    assert valid[0]["title"] == "Good"
    assert valid[0]["viral_score"] == 10
    assert valid[0]["speakers"] == ["Logan", "Angela"]
    assert len(reasons) == 2

def test_http_post_json_retries_429_with_retry_after(monkeypatch):
    calls = []
    sleeps = []
    class FakeResp:
        def __init__(self, code, body, headers=None):
            self.status_code = code
            self._body = body
            self.headers = headers or {}
            self.text = json.dumps(body)
        def json(self):
            return self._body
    responses = [
        FakeResp(429, {"error": "rate"}, {"Retry-After": "2"}),
        FakeResp(200, {"choices": [{"message": {"content": "{}"}}]}),
    ]
    monkeypatch.setattr(clipper.requests, "post", lambda *a, **kw: (calls.append(1) or responses.pop(0)))
    monkeypatch.setattr(clipper.time, "sleep", lambda s: sleeps.append(s))
    data, status = clipper._http_post_json("https://example.test", {}, {}, 5.0, 10.0)
    assert status == "ok"
    assert len(calls) == 2
    assert sleeps and sleeps[0] >= 2.0

def test_provider_health_trips_on_permanent_auth_error():
    health = clipper.ProviderHealth(deadline_sec=60.0)
    health.record_failure("cohere", "permanent", "401 Unauthorized")
    assert health.is_available("cohere") is False
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "extract_json_payload or retries_429 or provider_health" -v`
Expected: FAIL.

- [ ] **Step 3: Implement shared prompt builder, `extract_json_payload`, `parse_and_clean_clips`, `_http_post_json`, `ProviderHealth`, `call_gemini_api_highlight_discovery`, and hardened `call_agy_highlight_discovery` + `call_highlight_discovery`**
Ensure prompt builder is shared (DRY—no 4 copies of the same prompt string), `call_openrouter_highlight_discovery` uses `parse_and_clean_clips`, `call_gemini_highlight_discovery` delegates cleanly without dead code, and `agy` invocation passes prompt via stdin (note: during implementation, run a quick `agy --help` / smoke check to confirm exact stdin invocation `-p` without positional arg vs `--input-format text` and document it in a short comment).

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "extract_json_payload or retries_429 or provider_health" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "feat(clipper): unify AI parser, HTTP retries, circuit breaker, Gemini REST, and safe AGY subprocess"`

---

### Task 5: `ffprobe`-Verified FFmpeg Slicing & Boundary Clamping (`AU-01`, `AU-02`, `AU-03`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:582-607`, `802-821`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `probe_audio_duration(audio_path: str) -> Optional[float]` (runs `ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 <path>` with `ffprobe_timeout`, parses finite positive float).
  - `slice_audio_clip(audio_path: str, start: float, end: float, out_path: str, pre_roll: float = 1.5, trailing_pad: float = 0.8, media_duration_sec: Optional[float] = None) -> tuple[bool, Optional[float], str]`
    Returns `(ok, actual_output_duration_sec, error_reason)`.
    - Rejects non-finite / negative / `end <= start` inputs before building FFmpeg args.
    - Probes `media_duration_sec` if not passed. If `media_duration_sec` is known: clamps `safe_start = max(0.0, start - pre_roll)` and `safe_end = min(media_duration_sec, end + trailing_pad)`; fails if `safe_start >= media_duration_sec` or `safe_end - safe_start < MIN_BUILDABLE_SECONDS`.
    - Uses hybrid accurate seek for VBR MP3 accuracy: if `safe_start > 30.0`, places `-ss {safe_start - 30.0:.3f}` before `-i` and `-ss 30.000` after `-i`; otherwise places `-ss {safe_start:.3f}` after `-i`.
    - Computes `fade_len = min(FADE_SECONDS, target_duration / 8.0)` and `afade=t=out:st={max(0.0, target_duration - fade_len):.2f}`.
    - Writes to a temp sibling file (`.tmp_<name>.mp3`) and atomically renames on success (with `PermissionError` retry); verifies output exists, `size > 0`, and if `ffprobe` is available, verifies `actual_dur >= max(2.0, min(target_duration - 0.5, 0.7 * target_duration))` (allowing ~0.5s MP3 frame padding tolerance while still catching real EOF truncation). Removes bad temp file on failure.

- [ ] **Step 1: Write failing tests for EOF clamping, non-finite rejection, hybrid seek args, and truncated output verification**

```python
def test_slice_audio_clip_rejects_nan_and_out_of_bounds(tmp_path):
    out = tmp_path / "out.mp3"
    ok, dur, err = clipper.slice_audio_clip("in.mp3", float("nan"), 30.0, str(out), media_duration_sec=100.0)
    assert not ok
    assert "finite" in err.lower()
    ok2, _, err2 = clipper.slice_audio_clip("in.mp3", 120.0, 140.0, str(out), media_duration_sec=100.0)
    assert not ok2
    assert "bounds" in err2.lower() or "short" in err2.lower()

def test_slice_audio_clip_clamps_eof_and_verifies_output_duration(tmp_path, monkeypatch):
    out = tmp_path / "cat" / "01m30s_eof.mp3"
    monkeypatch.setattr(clipper, "find_ffmpeg", lambda validate=False: "ffmpeg")
    monkeypatch.setattr(clipper, "find_ffprobe", lambda validate=False: "ffprobe")
    captured_cmds = []
    def fake_run(cmd, **kw):
        captured_cmds.append(cmd)
        # Create the temp output file ffmpeg writes to
        Path(cmd[-1]).write_bytes(b"ID3fake")
        return subprocess.CompletedProcess(cmd, 0, "", "")
    monkeypatch.setattr(clipper.subprocess, "run", fake_run)
    # Probe returns short truncated output (2.0s vs ~11.5s expected)
    monkeypatch.setattr(clipper, "probe_audio_duration", lambda p: 2.0 if "out" in str(p) or ".tmp_" in str(p) else 100.0)
    ok, actual_dur, err = clipper.slice_audio_clip("in.mp3", 90.0, 105.0, str(out), media_duration_sec=100.0)
    assert not ok
    assert "truncated" in err.lower() or "short" in err.lower()
    assert not out.exists()
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "slice_audio_clip" -v`
Expected: FAIL.

- [ ] **Step 3: Implement `probe_audio_duration` and hardened `slice_audio_clip`, and update `process_single_episode` to record `source_duration_sec` and actual `duration`**
In `process_single_episode`, probe `audio_path` duration once, pass `media_duration_sec` to `normalize_transcript_payload`, `parse_and_clean_clips`, and `slice_audio_clip`, set `h["source_duration_sec"] = round(media_duration_sec, 2)` when known, and `h["duration"] = round(actual_dur, 2)` when probed.

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "slice_audio_clip" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "fix(clipper): add ffprobe bounds checking, accurate seek, and output duration verification"`

---

### Task 6: Atomic Locked Catalog Writes, Composite-Key Deduplication, Non-Destructive `public/clips` Sync, and Escaped Markdown (`GH-06`, `GH-07`, `GH-08`, `EH-03`, `EH-05`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:609-704`, `996-1109`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `atomic_write_text(path: Path, content: str) -> None` and `atomic_write_json(path: Path, data: Any) -> None` (temp file in `path.parent`, `flush()`, `os.fsync()`, `os.replace()` wrapped in 5 retries with 50–150 ms backoff on `PermissionError`).
  - `catalog_file_lock(catalog_path: Path, timeout_sec: float = 15.0)` context manager using OS-level locking (`msvcrt.locking` on Windows, `fcntl.flock` on POSIX) plus PID/timestamp metadata so crashes never wedge subsequent runs.
  - `load_validated_catalog(catalog_path: Path) -> list[dict[str, Any]]` (returns `[]` on missing/corrupt JSON with a warning, filters out non-dict items or items missing `start_seconds`/`end_seconds`).
  - `merge_clip_catalogs(existing: list[dict[str, Any]], incoming: list[dict[str, Any]], replace_episodes: Optional[set[str]] = None) -> list[dict[str, Any]]`
    - When `replace_episodes` is provided (e.g. `--force` regeneration), removes prior entries matching those episode IDs before merging `incoming`.
    - Deduplicates using a two-tier identity: primary key `filename.lower()` (without losing entries that lack filenames, which use `f"{ep_norm}|{round(start,1)}|{round(end,1)}"`), plus overlap/same-episode check so `--force` or repeated runs never append duplicates.
  - `escape_markdown(text: str) -> str` (escapes `\` `` ` `` `*` `_` `[` `]` `<` `>` `|` `#` and collapses newlines inside single-line fields/blockquotes).
  - `sync_output_to_public_clips(output_dir: Path, public_clips_dir: Path, new_clips: list[dict[str, Any]], replace_episodes: Optional[set[str]] = None) -> None`
    - Copies individual `.mp3` and `*_clips.json` files into `public/clips/<category>/` without EVER calling `shutil.rmtree` on existing `public/clips` subdirectories.
    - Acquires `catalog_file_lock` around reading/merging/atomically writing `public/clips/clips_catalog.json` and `public/clips/CLIPS_CATALOG.md`.

- [ ] **Step 1: Write failing tests for non-destructive `public/clips` sync, atomic write, `--force` dedup, and Markdown escaping**

```python
def test_sync_output_to_public_clips_preserves_existing_files_and_angela(tmp_path):
    out_dir = tmp_path / "best_saved_clips"
    pub_dir = tmp_path / "public" / "clips"
    (out_dir / "Humor_&_Banter").mkdir(parents=True)
    (out_dir / "Humor_&_Banter" / "01m00s_new_abc123.mp3").write_bytes(b"new")

    (pub_dir / "Humor_&_Banter").mkdir(parents=True)
    (pub_dir / "Humor_&_Banter" / "00m30s_old_existing.mp3").write_bytes(b"keep-me")
    (pub_dir / "angela").mkdir(parents=True)
    (pub_dir / "angela" / "AQ-0001.wav").write_bytes(b"keep-angela")

    new_clips = [{
        "title": "New [link](https://evil.test)",
        "category": "Humor & Banter",
        "start_seconds": 60.0,
        "end_seconds": 90.0,
        "speakers": ["Alice", "Bob"],
        "viral_score": 9,
        "reason": "Funny *banter*",
        "transcript_snippet": "Line1\nLine2",
        "episode": "ep_2",
        "duration": 30.0,
        "file_path": "best_saved_clips/Humor_&_Banter/01m00s_new_abc123.mp3",
    }]
    clipper.sync_output_to_public_clips(out_dir, pub_dir, new_clips)
    assert (pub_dir / "Humor_&_Banter" / "00m30s_old_existing.mp3").exists()
    assert (pub_dir / "Humor_&_Banter" / "01m00s_new_abc123.mp3").exists()
    assert (pub_dir / "angela" / "AQ-0001.wav").exists()
    md = (pub_dir / "CLIPS_CATALOG.md").read_text(encoding="utf-8")
    assert "[link](https://evil.test)" not in md
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "sync_output_to_public_clips" -v`
Expected: FAIL.

- [ ] **Step 3: Implement atomic writes, lockfile, validated catalog load/merge, Markdown escaping, and non-destructive `sync_output_to_public_clips`**
Update `main()` to use `load_validated_catalog`, `merge_clip_catalogs`, `atomic_write_json`, `update_markdown_catalog`, and `sync_output_to_public_clips` (removing `shutil.rmtree(d)` completely).

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "sync_output_to_public_clips" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "fix(clipper): make catalog writes atomic/locked, escape Markdown, and remove destructive public dir delete"`

---

### Task 7: Release Asset Validation, SHA-256 Episode Manifest, Checked REST Upload, and Accurate Exit Status (`GH-01`–`GH-05`, `GH-09`, `EH-01`)

**Files:**
- Modify: `scripts/find_and_cut_best_clips.py:824-979`, `1008-1112`
- Test: `tests/test_find_and_cut_best_clips.py`

**Interfaces:**
- Produces:
  - `EpisodeResult` dataclass: `tag: str`, `status: str` (`"success" | "skipped" | "partial" | "failed"`), `clips: list[dict[str, Any]]`, `clips_attempted: int`, `clips_failed: int`, `upload_ok: bool`, `provider_used: str`, `error: str = ""`.
  - `select_and_download_transcript(assets: list[dict], tmp_path: Path, headers: dict) -> tuple[Optional[dict], Optional[Path]]` (`GH-09`): iterates sorted non-sidecar JSON candidates, downloads with `(connect_timeout, read_timeout)` + retry + `safe_path_under_root`, verifies downloaded size when `asset.get("size") > 0`, and validates transcript schema via `normalize_transcript_payload` before accepting—skipping sidecar JSONs that lack segments. Similarly selects primary MP3 deterministically (excluding clip-prefixed MP3s, preferring `(Part 1)` / lowest part or stem match) and streams download with timeout + byte-size verification.
  - `sha256_file(path: Path) -> str`.
  - `upload_release_assets(repo: str, release_tag: str, release_id: Any, files: list[Path], token: Optional[str]) -> tuple[bool, str]`
    - Runs `gh release upload ... --clobber` with `timeout=config.gh_upload_timeout` and `build_subprocess_env("gh", token)`.
    - On `gh` failure or missing `gh`, uses checked GitHub REST upload: queries `GET /repos/{repo}/releases/{release_id}/assets` (with timeout + `raise_for_status`), deletes any matching asset name via `DELETE /repos/{repo}/releases/assets/{asset_id}`, uploads each asset via `POST .../assets?name=...` with `timeout=(10, 180)` and `raise_for_status()`, and verifies all target asset names + byte sizes exist on the release afterward.
  - `process_release(...) -> EpisodeResult`
    - Validates `repo` & `release_tag` (`GH-01`) and URL-quotes `release_tag` in REST calls.
    - Adds `timeout` to `gh release view` and `requests.get` (`GH-01`), downloads using `safe_path_under_root(tmp_path, asset["name"])` (`GH-02`).
    - Copies sliced MP3s into persistent `output_dir/<category>/` and rewrites every clip's `file_path` to a **repo-relative POSIX path** (e.g. `best_saved_clips/Humor_&_Banter/07m19s_...mp3` via `os.path.relpath(..., Path.cwd()).replace("\\", "/")`, falling back to POSIX relative path) across ALL modes (`--json`, `--all`, `--release-tag`) **before** writing `<ep_stem>_clips.json` and returning `EpisodeResult` (fixes the deleted `TemporaryDirectory` path bug and keeps Windows/Linux CI parity).
    - Also deletes stale local/public MP3s belonging to that episode's prior `<ep_stem>.clips_manifest.json` on `--force` re-runs (without ever touching `public/clips/angela/`).
    - Writes `<ep_stem>.clips_manifest.json` (containing `release_tag`, `transcript_sha256`, `audio_sha256`, `provider_used`, `assets: [{name, size, sha256}]`) alongside `<ep_stem>_clips.json` (which stays a pure JSON `list`!) so skip logic only skips when matching manifest/clips exist for the current transcript+audio, and `--force` bypasses the manifest cleanly (`GH-05`).
  - `main()` validates CLI inputs (`--limit >= 1`, `--json`/`--audio` exist as files when passed, `--output-dir` is not an existing file), handles `output_dir == public/clips` without redundant file copies, persists successful episodes even if another episode in `--batch-missing` fails, imports `batch_transcribe_queue` cleanly whether run as `python scripts/find_and_cut_best_clips.py` or `python -m`, prints `run_id` + per-episode summary, exits `0` only when no requested episode/upload failed (and targeted episode produced clips cleanly), and never prints `"All clips processed successfully"` on partial/failed runs (`EH-01`, `SEC-03`).

- [ ] **Step 1: Write failing tests for REST upload failure detection, asset verification, URL-quoted tag, and nonzero exit on failed episode**

```python
def test_upload_release_assets_checks_rest_status_and_verifies_assets(tmp_path, monkeypatch):
    f1 = tmp_path / "ep_clips.json"
    f1.write_text("[]", encoding="utf-8")
    monkeypatch.setattr(clipper.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("no gh")))
    class FakeResp:
        def __init__(self, code, payload=None):
            self.status_code = code
            self._payload = payload or {}
            self.text = json.dumps(self._payload)
        def json(self):
            return self._payload
        def raise_for_status(self):
            if self.status_code >= 400:
                raise clipper.requests.HTTPError(f"HTTP {self.status_code}")
    monkeypatch.setattr(clipper.requests, "get", lambda *a, **kw: FakeResp(200, []))
    monkeypatch.setattr(clipper.requests, "post", lambda *a, **kw: FakeResp(500, {"message": "boom"}))
    ok, err = clipper.upload_release_assets("owner/repo", "tag+1", 42, [f1], token="tok")
    assert not ok
    assert "500" in err or "boom" in err

def test_process_release_rejects_traversal_asset_name(monkeypatch):
    class FakeResp:
        status_code = 200
        def json(self):
            return {
                "id": 99,
                "assets": [
                    {"name": "../../evil.json", "size": 100, "browser_download_url": "https://example.test/e.json"},
                    {"name": "episode.mp3", "size": 1000, "browser_download_url": "https://example.test/e.mp3"},
                ],
            }
    monkeypatch.setattr(clipper.subprocess, "run", lambda *a, **kw: (_ for _ in ()).throw(FileNotFoundError("no gh")))
    monkeypatch.setattr(clipper.requests, "get", lambda *a, **kw: FakeResp())
    res = clipper.process_release("20261023_abc", repo="owner/repo")
    assert res.status == "failed"
```

- [ ] **Step 2: Run test to verify it fails**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "upload_release_assets or process_release_rejects" -v`
Expected: FAIL.

- [ ] **Step 3: Implement `EpisodeResult`, `sha256_file`, `upload_release_assets`, hardened `process_release`, and structured `main()` exit handling**
Ensure `main()` imports `batch_transcribe_queue` cleanly whether invoked as `python scripts/find_and_cut_best_clips.py` or imported via `scripts.find_and_cut_best_clips`, prints `run_id` + per-episode summary, and never prints `"All clips processed successfully"` on partial/failed runs.

- [ ] **Step 4: Run test to verify it passes**
Run: `python -m pytest tests/test_find_and_cut_best_clips.py -k "upload_release_assets or process_release_rejects" -v`
Expected: PASS.

- [ ] **Step 5: Commit**
`git add scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "fix(clipper): verify release uploads, add episode manifests, and fix nonzero exit status"`

---

### Task 8: Unblock CI Highlight Discovery in `batch_transcribe.yml` & End-to-End Verification

**Files:**
- Modify: `.github/workflows/batch_transcribe.yml:83-93`
- Modify: `scripts/find_and_cut_best_clips.py:1-19`, `980-995` (align docstring & CLI `--help` with actual providers/models)
- Test: `tests/test_find_and_cut_best_clips.py`

- [ ] **Step 1: Add an end-to-end mocked CLI test for `--json` + `--audio` + `--output-dir` validating generated JSON against `ClipItemSchema` invariants**

```python
def test_end_to_end_local_episode_writes_valid_catalog_and_episode_json(tmp_path, monkeypatch):
    # Mock provider + ffprobe + ffmpeg, run main() with --json, --audio, --output-dir
    # Assert <stem>_clips.json is a list, clips_catalog.json exists, duration > 0, start < end, file_path starts with output_dir
```

- [ ] **Step 2: Update `.github/workflows/batch_transcribe.yml` (`Process Missing Highlight Clips`)**
Add `OPENROUTER_API_KEY: ${{ secrets.OPENROUTER_API_KEY }}`, `COHERE_API_KEY: ${{ secrets.COHERE_API_KEY }}`, and `INCEPTION_API_KEY: ${{ secrets.INCEPTION_API_KEY }}` to the step `env:` alongside `GH_TOKEN`, `GEMINI_API_KEY`, and `GOOGLE_API_KEY`.

- [ ] **Step 3: Strip trailing `_[0-9a-f]{6}` hash in `scripts/sync_clips_catalog.py:63-95` (`parse_clip_info`) and align `scripts/find_and_cut_best_clips.py` docstring / `--help`**

- [ ] **Step 4: Run full verification suite**
  - `python -m pytest tests/test_find_and_cut_best_clips.py -v` (expected: all PASS)
  - `python -m pytest tests/test_cloud_client.py tests/test_transcribe_core.py -v` (expected: existing pipeline tests PASS)
  - `python scripts/find_and_cut_best_clips.py --help` (expected: clean exit 0 with updated provider help)
  - `npm test` (or `npx vitest run utils/__tests__/contracts.test.ts utils/__tests__/clipMetadata.test.ts`) to confirm frontend catalog contract tests remain green.

- [ ] **Step 5: Commit**
`git add .github/workflows/batch_transcribe.yml scripts/find_and_cut_best_clips.py tests/test_find_and_cut_best_clips.py && git commit -m "ci(clipper): wire AI provider secrets for missing_clips and verify end-to-end suite"`
