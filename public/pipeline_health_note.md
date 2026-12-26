# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-26 04:43:32 UTC_

## What Broke and Why
- **Transcribing (NEEDS ATTENTION):** 1 episode(s) have a stuck 'in progress' claim: 20261205_1BlWJmpqLPWAKB (479.6h). — _A transcription job stopped without cleaning up its claim, so retries skip these episodes until the claim is removed or reaches 4 hours old._
- **Speaker Labels (NEEDS ATTENTION):** 1 recent episode(s) have 0 named speakers where voice matching was expected; 11 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). Voice matching or diarization missed speakers on an enrolled-host recording. (2 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Transcript Workbench Validation):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Clips missing (15 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Tracking, Downloading.
**Speaker protection log:** 43289 automated turn change(s) logged, 20 human-corrected turn(s) protected from overwrite.
