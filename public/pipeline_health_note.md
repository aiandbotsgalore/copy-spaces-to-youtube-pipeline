# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-25 13:07:14 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** 1 episode(s) have a stuck 'in progress' claim: 20261205_1BlWJmpqLPWAKB (464.0h). — _A transcription job stopped without cleaning up its claim, so retries skip these episodes until the claim is removed or reaches 4 hours old._
- **Speaker Labels (NEEDS ATTENTION):** 8 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (3 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Kaggle GPU T4 x2 Batch (20261225_1KoEoEQOnQaoqv)):** Transient ZeroGPU Quota Exhausted — _Hugging Face ZeroGPU GPU quota was exceeded. Fallback to Kaggle/CPU queue or retry after quota resets._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 43289 automated turn change(s) logged, 20 human-corrected turn(s) protected from overwrite.
