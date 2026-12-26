# SpacePipe Pipeline Health — DEGRADED
_Updated: 2026-12-26 12:30:30 UTC_

## What Broke and Why
- **Speaker Labels (NEEDS ATTENTION):** 1 recent episode(s) have 0 named speakers where voice matching was expected; 13 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). Voice matching or diarization missed speakers on an enrolled-host recording. (2 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Clips missing (15 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Transcript Workbench Validation):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Tracking, Downloading, Transcribing.
**Speaker protection log:** 42763 automated turn change(s) logged, 202 human-corrected turn(s) protected from overwrite.
