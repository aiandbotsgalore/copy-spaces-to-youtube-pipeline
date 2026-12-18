# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-18 21:38:51 UTC_

## What Broke and Why
- **Transcribing (BROKEN):** The scheduled Kaggle transcription batch failed or stalled in queue. Also: 1 episode(s) have a stuck 'in progress' claim: 20261205_1BlWJmpqLPWAKB (304.6h). — _Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered). A transcription job stopped without cleaning up its claim, so retries skip these episodes until the claim is removed or reaches 4 hours old._
- **Speaker Labels (NEEDS ATTENTION):** 3 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (2 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Kaggle GPU T4 x2 Batch (22 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 2306 automated turn change(s) logged, 4 human-corrected turn(s) protected from overwrite.
