# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-13 11:49:19 UTC_

## What Broke and Why
- **Transcribing (BROKEN):** The scheduled Kaggle transcription batch failed or stalled in queue. — _Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered)._
- **Speaker Labels (NEEDS ATTENTION):** 3 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (2 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Transcribe 20261211_1YReEoKWvZvABp via zerogpu):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._
- **Workflow failed (Transcript Workbench Validation):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Kaggle GPU T4 x2 Batch (22 episodes)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 1108 automated turn change(s) logged, 0 human-corrected turn(s) protected from overwrite.
