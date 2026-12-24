# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-24 13:18:47 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** The latest single-episode transcription job failed. Also: 1 episode(s) have a stuck 'in progress' claim: 20261205_1BlWJmpqLPWAKB (440.2h). — _Cloud GPU worker timed out or hit a transient error. A transcription job stopped without cleaning up its claim, so retries skip these episodes until the claim is removed or reaches 4 hours old._
- **Speaker Labels (NEEDS ATTENTION):** 1 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (5 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Clips missing (10 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Transcribe 20261223_1lgRmenPJNYEzN via zerogpu):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 4612 automated turn change(s) logged, 8 human-corrected turn(s) protected from overwrite.
