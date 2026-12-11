# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-11 08:55:33 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** 1 recent episode(s) are still waiting for a transcript. — _Episodes downloaded cleanly and are waiting for transcription (Kaggle weekly GPU queue is busy, so free ZeroGPU / Cloud CPU fallback is handling them)._
- **Speaker Labels (NEEDS ATTENTION):** 5 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (3 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Clips missing (15 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Kaggle GPU T4 x2 Batch (22 episodes)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
