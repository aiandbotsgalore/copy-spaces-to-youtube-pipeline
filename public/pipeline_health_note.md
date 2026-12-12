# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-12 21:38:06 UTC_

## What Broke and Why
- **Tracking (NEEDS ATTENTION):** Auto-Detect has not finished in 14 hours. — _Scheduled GitHub cron may be delayed or paused._
- **Transcribing (NEEDS ATTENTION):** 1 recent episode(s) are still waiting for a transcript. — _Episodes downloaded cleanly and are waiting for transcription (Kaggle weekly GPU queue is busy, so free ZeroGPU / Cloud CPU fallback is handling them)._
- **Speaker Labels (NEEDS ATTENTION):** 3 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (2 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Update RSS Feed & Deploy Web App):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Fast Scan (VC Smart)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Approved transcript UI checks):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Downloading.
