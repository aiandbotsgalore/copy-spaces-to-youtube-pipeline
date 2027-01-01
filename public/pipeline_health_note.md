# SpacePipe Pipeline Health — DEGRADED
_Updated: 2027-01-01 23:17:34 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** 10 recent episode(s) are still waiting for a transcript. — _Episodes downloaded cleanly and are waiting for transcription (Kaggle weekly GPU queue is busy, so free ZeroGPU / Cloud CPU fallback is handling them)._
- **Speaker Labels (NEEDS ATTENTION):** 7 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (3 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Kaggle GPU T4 x2 Batch (20270101_1KoZjvXjVJpOZq_part4)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 42738 automated turn change(s) logged, 203 human-corrected turn(s) protected from overwrite.
