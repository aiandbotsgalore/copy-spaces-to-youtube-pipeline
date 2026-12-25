# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-25 04:46:09 UTC_

## What Broke and Why
- **Transcribing (BROKEN):** The scheduled Kaggle transcription batch failed or stalled in queue. Also: 1 episode(s) have a stuck 'in progress' claim: 20261205_1BlWJmpqLPWAKB (455.7h). — _Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered). A transcription job stopped without cleaning up its claim, so retries skip these episodes until the claim is removed or reaches 4 hours old._
- **Speaker Labels (NEEDS ATTENTION):** 1 recent episode(s) have 0 named speakers where voice matching was expected; 1 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). Voice matching or diarization missed speakers on an enrolled-host recording. (3 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Kaggle GPU T4 x2 Batch (20261225_1jPvoZbdOpYjdg)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._
- **Workflow failed (Transcript Workbench Validation):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 43289 automated turn change(s) logged, 20 human-corrected turn(s) protected from overwrite.
