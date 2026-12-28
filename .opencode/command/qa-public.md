---
description: Run SpacePipe public website E2E bug-hunting QA suite (desktop, mobile, privacy, cloud flows) with Gemini Neon
argument-hint: "[--fix] [--all-browsers] [--url https://spacepipe.app]"
model: google-ai-plan/gemini-4-neon
tools:
  read: true
  bash: true
  glob: true
  grep: true
  edit: true
  write: true
---
<objective>
Hunt for real-user bugs in SpacePipe Studio (`spacepipe.app`) before live users hit them.
Run the Playwright public E2E suite, TypeScript checks, and fast unit tests, inspect any failure reports/screenshots, and report everything in plain everyday English.
</objective>

<context>
Arguments: $ARGUMENTS
- If `--fix` is included: fix confirmed bugs with minimal surgical edits and re-run checks until green.
- If `--all-browsers` is included: pass `--all-browsers` to test Chromium, WebKit (Safari), and Firefox.
- If `--url <url>` is included: pass `--url <url>` to test a live or Cloudflare preview deployment directly.
- Never deploy live or push to git unless explicitly asked.
</context>

<process>
1. Run `node scripts/test_public_e2e.mjs` (passing through `--all-browsers`, `--skip-build`, or `--url <url>` if provided in `$ARGUMENTS`).
2. Run `npm run typecheck` and `npm run test:fast`.
3. Read `.cache/public_e2e_report.json` and inspect any failure screenshots in `.cache/public_e2e_screenshots/`.
4. If `--fix` was passed and failures exist, trace each root cause in the codebase, apply surgical fixes, and re-run `node scripts/test_public_e2e.mjs` and `npm run typecheck` until every check passes.
5. Finish with a clear plain-English summary of every bug caught (or confirmation that all checks passed) plus a short **Plain-English Recap**.
</process>
