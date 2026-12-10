# Dedicated "Logan" Mentions Timeline (`#logan`) — Approved Design

**Date:** 2026-12-10  
**Status:** Approved by Logan  
**Scope:** Standalone SpacePipe Studio panel (`#logan`), local chronological indexer (`scripts/build_logan_mentions.py`), resumable `$0` AI tagger (`scripts/tag_logan_mentions.py`), and `TranscriptPanel` jump-to-timestamp fix.

## 1. Intent & Goals
Provide a dedicated **Logan** section in SpacePipe Studio listing **100% of every mention of "Logan"** across all transcripts in strict chronological order (Oldest → Newest by default, flippable to Newest → Oldest), with instant audio playback, surrounding context on demand, speaker/room/tone filtering, local bookmarks/notes, and free `$0` background AI tagging.

## 2. Guardrails & Non-Goals
- **Zero false-positive deletion:** Track every mention matching `\blogan(?:'s|s)?\b` verbatim; never drop "Logan Paul", "Logan Airport", etc.
- **100% Read-Only on source transcripts:** Never mutate `public/transcripts/episodes/*.json`.
- **Strict THE PAPER TRAIL isolation:** Zero reads/writes to `THE_PAPER_TRAIL*`, `public/clips/angela/`, `investigative_knowledge_graph.json`, or `claim_evolution_matrix.json`.
- **Zero paid compute:** Layer 2 AI tagging uses only free `$0` `gemini-decision-1` and free Mercury-3 credits (expiring Dec 28, 2026).

## 3. Approaches Considered
1. **Approach 1 — Complete Chronological Index Only:** Fast local index with thread grouping, filters, and audio playback, no AI tagging. Rejected because tone/topic tags and 1-line summaries dramatically speed up reviewing 24,700+ threads.
2. **Approach 2 — Two-Layer Hybrid (Selected):** Instant complete local chronological index (`public/logan_mentions/` monthly shards + manifest) + resumable `$0` background AI tagger (`public/logan_mentions/ai_tags.json`) running in priority waves (1. Absent-from-named-room threads, 2. Named-speaker threads, 3. Remaining non-self threads).
3. **Approach 3 — Curated Highlights Only:** Rejected because Logan wants the complete chronological archive of all mentions.

## 4. Verified Contracts & Architecture
- **Sharded Storage (`public/logan_mentions/`):**
  - `manifest.json`: totals, monthly stats for activity bar, speaker leaderboard, and per-episode metadata (`title`, `published_at`, `audio_url`, `audio_parts`, `room_status`) stored once per episode.
  - `YYYY-MM.json`: monthly thread shards (~0.8–1.5 MB each) containing grouped threads (`45s` gap) and every individual verbatim hit (`{ key: "{tag}:{start_ms}", idx, start, end, speaker, text, is_self }`). Context (±2 lines) loads lazily from `/transcripts/episodes/{tag}.json`.
  - `ai_tags.json`: separate resumable cache keyed by `{tag}:{start_ms}` + member hit keys so re-indexing or speaker edits never orphan tags. Written atomically (`tempfile` + `os.replace`).
- **Speaker Hydration & 3-Bucket Room Presence:**
  - Hydrates effective speaker labels read-only via `CandidateOverlay` (`speaker_candidates.json`) + `load_protected_overrides` (`speaker_overrides.json`).
  - Clamps malformed timestamps (`start >= 0`, `end >= start`).
  - Classifies episodes into `absent_named_roster`, `unidentified_roster` (0 named speakers or `diarization_status == "not_performed"`), and `logan_present`.
- **Audio & Transcript Jump Contracts:**
  - Explicit snake_case → camelCase mapper (`audio_parts` → `StitchedAudioPart[]`) passed into `PlayerContext.play(episode, Math.max(0, startSec - 2))` for frame-accurate multi-part marathon playback.
  - `App.tsx` passes a monotonic `jumpNonce` to `TranscriptPanel`, and `TranscriptPanel` updates `targetScrollRef.current` in a `useEffect` so `<Activity>` pre-rendering never drops timestamp jumps.
- **Dev & Static Deploy Safety:**
  - Add `'**/logan_mentions/**'` to `vite.config.ts` `server.watch.ignored` so background tagging never triggers dev reloads.
  - Copy `public/logan_mentions` into `site/logan_mentions` in `.github/workflows/update_rss.yml` and support raw GitHub fallback in `fetchJsonCandidates`.
  - Browser stars & personal notes keyed by individual hit key (`{tag}:{start_ms}`) in `localStorage` with Markdown/JSON export.
