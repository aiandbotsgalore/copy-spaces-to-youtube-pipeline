# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-17 12:26:49 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** The latest single-episode transcription job failed. — _Cloud GPU worker timed out or hit a transient error._
- **Speaker Labels (NEEDS ATTENTION):** 3 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (1 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Transcribe 20261213_1XynAvyOKgWEnk via modal):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._
- **Workflow failed (Kaggle GPU T4 x2 Batch (22 episodes)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 2306 automated turn change(s) logged, 4 human-corrected turn(s) protected from overwrite.
