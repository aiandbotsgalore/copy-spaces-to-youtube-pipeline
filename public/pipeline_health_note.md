# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-28 15:40:46 UTC_

## What Broke and Why
- **Transcribing (BROKEN):** The scheduled Kaggle transcription batch failed or stalled in queue. — _Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered)._
- **Speaker Labels (NEEDS ATTENTION):** 1 recent episode(s) have 0 named speakers where voice matching was expected; 13 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). Voice matching or diarization missed speakers on an enrolled-host recording. (1 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Transcribe 20261227_1aWaMjlMWJVXnP via modal):** Worker Credit Limit Exhausted — _A cloud compute provider reported zero balance or reached its limit. Switch to Kaggle WhisperX worker or local CPU SpeechBrain/Whisper._
- **Workflow failed (Kaggle GPU T4 x2 Batch (All Queued)):** Worker Credit Limit Exhausted — _A cloud compute provider reported zero balance or reached its limit. Switch to Kaggle WhisperX worker or local CPU SpeechBrain/Whisper._
- **Workflow failed (Clips missing (15 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 42757 automated turn change(s) logged, 202 human-corrected turn(s) protected from overwrite.
