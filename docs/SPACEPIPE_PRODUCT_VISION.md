# SpacePipe (`spacepipe.app`) — Master Product Vision & Autonomous Roadmap

> **Source of Truth:** Locked via Logan's product alignment session on `2026-12-31`.
> **For `SpacePipe Autonomous Engineer`:** Read this file at the start of EVERY hourly cycle. After checking live health (`https://spacepipe.app/api/health`) and unresolved Sentry issues, pick the **next unchecked `- [ ]` item in strict phase order**, build it cleanly, verify it (`typecheck`, tests, `build:public` + zero-leak scan), deploy to `spacepipe.app`, check off `- [x]` with the commit SHA, and log your summary in `reports/autonomous_engineer_log.md`. **DO NOT add any user quotas, audio-hour caps, or `@username` caps** (beta is 100% free and uncapped for everyone right now).

---

## 1. Core Product Identity
- **What `spacepipe.app` is:** A **Hosted SaaS for X Spaces hosts, podcasters, and clip creators**. Users sign in with Google, paste any X Space (or supported URL) or auto-watch X `@usernames`, and automatically get reliable audio archives, searchable speaker-labeled transcripts, AI summaries/chapters, standout highlight clips, and YouTube/Podcast-ready RSS feeds.
- **Secondary / Advanced Feature:** Keep the self-hosted GitHub Actions pipeline generator (`Deploy Wizard` / `SpacePipe Gen`) tucked away cleanly under an **Advanced / Self-Host** section so it never confuses everyday hosted SaaS users.
- **Visual Direction:** Preserve SpacePipe's **dark broadcast-studio vibe** — refine spacing, typography, contrast, and mobile ergonomics without wild visual redesigns. Follow zero AI-slop principles (no decorative fluff badges, redundant helper text, or generic card clutter).

## 2. Pricing & Beta Guardrails
- **Current Stage:** **100% Free & Uncapped Beta** — NO paywall, NO audio-hour caps, NO `@username` caps, and NO artificial usage restrictions for anyone right now.
- Keep internal usage logging clean so we can measure real usage, without blocking or throttling users.

## 3. Strict Scope Boundaries (Hard Guardrails)
- **100% Public `spacepipe.app` Only:** The hourly autonomous engineer works **exclusively** on the public hosted SaaS (`spacepipe.app` frontend/public build, `functions/`, `cloudflare/public-*`, `cloudflare/migrations/`, `scripts/modal_public_ingest.py`, public tests/docs).
- **Strictly Hands-Off (Never Modify in Autonomous Runs):**
  - Local-only Studio panels (`ScriptStudio`, `VoxStudio`, `AvatarStudio`, `InvestigativeRadar`, `LoganMentionsPanel`, `SiteAnalyticsPanel`, `AICopilotPanel`).
  - Personal archive & personal GitHub Actions pipeline scripts (`scripts/find_and_cut_best_clips.py`, `scripts/batch_transcribe_queue.py`, `.github/workflows/batch_transcribe_kaggle.yml`, etc.).
  - All *THE PAPER TRAIL* documentary files and manuscripts.
  - Unrelated unstaged local working-tree edits.
- **Explicit Product Non-Goals (Do Not Build for v1.0):**
  - No Stripe paywall/checkout screens or artificial usage caps yet (100% free & uncapped beta).
  - No MP4 / captioned video-short / audiogram rendering yet.
  - No live recording on `spacepipe.app` for non-replay Spaces yet (keep public auto-watch strictly to **finished replays only** for reliability and low cost; live recording stays in the personal/self-hosted pipeline).
  - No public shareable episode/clip pages yet (each user's library stays private to their account + RSS feeds).
- **Cost & Privacy Non-Negotiables:**
  - Never trigger paid GPU bursts or spend new money; `spacepipe.app` Modal deploys use `MODAL_PROFILE=spacepipe-public` only.
  - Every public deploy MUST pass `npm run typecheck`, relevant Vitest tests, and `npm run build:public` with `[leak-scan] PASS` (`0` personal leaks, `0` excluded studio chunks).
  - Maintain YouTube 12-hour compliance (`>10h` chunked into sequential `(Part 1)`, `(Part 2)`, …) and strict tri-feed RSS isolation (`podcast.xml`, `podcast_archive.xml`, `clips.xml`).

---

## 4. Prioritized Completion Roadmap (Work Strictly in Order)

### Phase 1 — Reliability & Bulletproof Ingest / Auto-Watch (Finished Replays Only)
- [x] Harden `PATCH /api/cloud/watchers/:id` so managed `@username` watchers reject unverified handle injections (`fa62c29e9`).
- [x] **Bulletproof Ingest & Live Progress UX** (`3a0bdee12`):
  - Audit `SubmitSpacePanel.tsx`, `CloudWatchersPanel.tsx`, `functions/api/cloud/spaces/ingest.ts`, `functions/_shared/cloudRetry.ts`, and `functions/api/cloud/watchers/index.ts`.
  - Ensure partial-batch `@username` submissions handle mixed valid/invalid/private handles gracefully (report exactly which succeeded and why any failed instead of failing silently).
  - Surface clear, plain-English live stage labels (`Queued → Downloading → Splitting → Transcribing → Ready`, plus *"Space is still live — auto-retrying automatically when it ends"* for `live_wait_until`) and 1-click manual Retry on transient failures.
- [x] **Modal/Cloud Callback Resilience Audit** (`46c446968`):
  - Verify `functions/api/cloud/internal/job-callback.ts` and `functions/api/cloud/jobs.ts` handle duplicate callbacks, stalled jobs, and clean Sentry error tagging (with `spaceId`/`jobId`, never raw user PII).

### Phase 2 — Pro Transcript, Speaker & AI Workspace
- [x] **Fast Cross-Space Transcript Search** (`5e902a490`):
  - Audit cloud transcript search across all of a signed-in user's ready Spaces (`TranscriptPanel` / search overlay in public mode) so users can search keywords across their entire cloud library, jump straight to the exact timestamp, and play audio immediately.
- [x] **Effortless Speaker Renaming & Per-User Voice Memory** (`54b97b72b`):
  - Verify 1-click inline speaker renaming saves cleanly to the user's cloud transcript in R2/D1 and persists across reloads.
  - Add lightweight per-user speaker name suggestions/memory (scoped strictly per signed-in `user_id` in D1 — zero cross-user leakage!) so recurring hosts/co-hosts auto-suggest cleanly on new Spaces.
- [x] **1-Click Transcript Exports** (`3cc21c314`):
  - Ensure every ready cloud transcript offers clean 1-click downloads in **`.txt`** (speaker-labeled with timestamps), **`.srt`**, **`.vtt`**, and **`.md`** (Markdown), verified with unit tests.
- [x] **AI Episode Summaries, Titles & Chapter Markers** (`a7b01e81b`):
  - Generate concise, accurate episode summaries, suggested titles, and timestamped chapter markers from each ready cloud transcript (cached per Space in R2/D1; zero cross-user leakage; gracefully skipped if no free AI provider key is configured).
  - Surface summaries & chapters cleanly inside the Library, Transcript view, and generated RSS episode descriptions.
- [x] **One-Click AI "Best Clips" Auto-Finder** (`192349e0e`):
  - Add a 1-click action on ready cloud Spaces that identifies standout moments directly from the speaker-labeled transcript with timestamp ranges, hooks, and quick audio preview—letting users cut selected moments straight into their `clips.xml` feed without manual scrubbing.

### Phase 3 — Effortless Podcast & YouTube RSS Distribution
- [x] **Streamlined Tri-Feed RSS Distribution Panel** (`0cdc946f5`):
  - Make copying `podcast.xml` (YouTube-safe), `clips.xml` (highlight clips), and `podcast_archive.xml` (full archive) effortless with 1-click copy + live feed health check.
  - Include concise, plain-English 3-step connection guides for **YouTube Studio (Podcasts via RSS)**, **Spotify for Creators**, and **Apple Podcasts**, clearly explaining automatic `10`-hour splitting (`Part 1`, `Part 2`, …) for YouTube's 12-hour cap.
- [x] **Tuck Self-Hosted Generator Under Advanced** (`4c21f351c`):
  - Move or label the GitHub Actions Pipeline Generator (`Deploy Wizard` / config templates) cleanly under an **Advanced / Self-Host** area in public mode so primary navigation stays 100% focused on the hosted SaaS workflow (**Library, Ingest & Auto-Watch, Transcripts, Clips & Montage, Podcast Feeds**).

### Phase 4 — Polished Dark Landing Page & Mobile Experience
- [x] **Signed-Out Dark Broadcast-Studio Landing Page** (`a3b0bb66c`):
  - Build a focused, high-contrast dark Landing Page shown exclusively to **signed-out** visitors on `spacepipe.app` (signed-in users go straight to their workspace):
    - Punchy value prop for X Spaces hosts, podcasters, and clip creators.
    - Interactive live demo preview (letting visitors explore a sample Space, play audio, search a speaker-labeled transcript, and inspect an RSS feed before signing in).
    - Clear **Free & Uncapped Beta** card (no credit card required, no usage caps during beta) + 1-click **Start Free with Google** CTA.
- [x] **Full Mobile (`390×844`) & Desktop (`1440×900`) QA Polish** (`b87bffe4c`):
  - Audit every core public screen (Landing Page, Submit Space, Auto-Watch, Library, Audio Player, Transcript Search & Export, AI Summaries/Chapters, Best Clips Auto-Finder, Podcast Feeds) for overflow, clipping, touch targets, and contrast on both desktop and mobile viewports.
  - Verify zero console errors, zero broken states, and fast initial load.

---

## 5. Definition of "Fully Completed & Realized" (v1.0 Public Launch Ready)
`spacepipe.app` reaches **v1.0 Complete** when every checkbox in Phases 1–4 is checked off, live `https://spacepipe.app/api/health` is green, Sentry shows `0` unresolved production errors, `npm run typecheck` + `npm run test:fast` + `npm run build:public` (`0` leaks) all pass, and a brand-new user can go from the Landing Page → Sign in with Google → Paste an X Space or track `@username` → Search/rename/export the transcript → View AI summary/chapters & cut an AI-suggested clip → Paste their `podcast.xml` into YouTube Studio with zero friction on desktop or phone.
