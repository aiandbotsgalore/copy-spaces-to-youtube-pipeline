# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-20 16:53:19 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** 1 episode(s) have a stuck 'in progress' claim: 20261205_1BlWJmpqLPWAKB (347.8h). — _A transcription job stopped without cleaning up its claim, so retries skip these episodes until the claim is removed or reaches 4 hours old._
- **Speaker Labels (NEEDS ATTENTION):** 1 recent episode(s) collapsed into a single generic speaker; 2 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). Voice matching or diarization missed speakers on an enrolled-host recording. (6 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Clips tags (20261220_1EmeBdAjPOazvX)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Kaggle GPU T4 x2 Batch (22 episodes)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 2306 automated turn change(s) logged, 4 human-corrected turn(s) protected from overwrite.
