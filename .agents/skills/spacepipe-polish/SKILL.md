---
name: spacepipe-polish
description: Polishes SpacePipe Studio TypeScript/React UI and Python transcription/ingest code to production quality with surgical edits, edge-case hardening, dead-code removal, and mandatory verification. Use when asked to polish, clean up, harden, or refine files or recent diffs in this repository.
---

# SpacePipe Studio Code Polish Procedure

Polish targeted files, modules, or recent diffs to production quality without changing intended external behavior or performing speculative redesigns.

## 1. Frontend Polish (React 19 + TypeScript + Vite + Tailwind v4)

- **Type Safety:** Replace loose `any`, unsafe casts, and ambiguous optional shapes with explicit types.
- **Clarity & Deduplication:** Remove dead code, unused imports/state/callbacks, stale comments, and debug logs; extract pure, testable helpers when logic is duplicated across render/export/save paths.
- **Performance:** Eliminate redundant work on large transcript/episode lists (avoid duplicate `O(n)` passes, repeated object allocations inside hot loops/virtualized rows, or missing memoization where deps are stable).
- **Persistence Compatibility:** Preserve `localStorage` schemas (`spk_names_*`, `spk_turn_names_*`, `spk_offset_*`, `spacepipe_saved_speakers`) and existing UI flows.

## 2. Backend & Pipeline Polish (Python)

- **Reliability:** Audit error handling, UTF-8 encoding safety on Windows/Linux, GPU VRAM/temp-file cleanup, and boundary inputs (empty segments, short turns, multi-part offsets, missing release assets).
- **Parity:** Keep `spaces/zerogpu-transcriber/spacepipe_transcribe_core.py`, `scripts/spacepipe_transcribe_core.py`, and `server/modal_transcribe_service.py` aligned.

## 3. Non-Negotiable Project Guardrails

- **YouTube 12h & Tri-Feed Isolation:** Never skip `(Part N)` chunking for >10h episodes, never emit >11h58m monoliths into `podcast.xml` (only `podcast_archive.xml`), and never mix highlight clips (`clip_` / timestamp-prefixed) into `podcast.xml` (only `clips.xml` and `public/clips/clips_catalog.json`).
- **Transcript & Audio Integrity:** Preserve full-episode MP3 vs. clip filtering, `.words.json` sidecar preservation, and `transcripts_summary_index.json` schema.
- **Cost Control:** Do not trigger paid Modal runs, paid APIs, or paid subagents unless explicitly approved; prefer free Kaggle `T4 x2` for batch/re-diarization.
- **Protected Scope:** Never touch *THE PAPER TRAIL* documentary script files, and never stage or commit `.agents/skills/elite-coding/`.

## 4. Constraints

- Keep edits surgical and strictly scoped to the requested target.
- Preserve public interfaces, GitHub Release asset formats, and JSON schemas unless fixing a real bug (call out any bug fix explicitly).
- Do not add speculative abstractions or new dependencies.

## 5. Required Verification

Run all applicable checks after the final edit and fix any failures before reporting completion:

- **Frontend:**
  ```bash
  npx tsc --noEmit
  npx vitest run <relevant test files>
  npm run build
  ```
- **Python:**
  ```bash
  python -m py_compile <modified .py files>
  python tests/test_cloud_pipeline_upgrades.py
  python tests/test_ingest.py
  ```

## 6. Report Format

Summarize concisely:
1. Changes per file (with clickable `file://` links) and why
2. Any bugs or edge cases caught and fixed
3. Exact verification commands run and their results
