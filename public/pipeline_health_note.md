# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-14 03:20:26 UTC_

## What Broke and Why
- **Tracking (NEEDS ATTENTION):** Auto-Detect has not finished in 14 hours. — _Scheduled GitHub cron may be delayed or paused._
- **Transcribing (BROKEN):** The scheduled Kaggle transcription batch failed or stalled in queue. — _Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered)._
- **Speaker Labels (NEEDS ATTENTION):** 3 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (2 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Fast Scan (Sav)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Transcript Workbench Validation):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Transcribe 20261211_1YReEoKWvZvABp via zerogpu):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Downloading.
**Speaker protection log:** 2306 automated turn change(s) logged, 0 human-corrected turn(s) protected from overwrite.
