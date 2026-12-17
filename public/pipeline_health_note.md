# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-17 04:45:56 UTC_

## What Broke and Why
- **Downloading (BROKEN):** The latest Space download (Ingest) failed. — _yt-dlp hit an error from X/Twitter or a dead Space; check if the Space expired or X cookies need refresh._
- **Transcribing (NEEDS ATTENTION):** 2 recent episode(s) are still waiting for a transcript. — _Episodes downloaded cleanly and are waiting for the next free GPU batch slot._
- **Speaker Labels (NEEDS ATTENTION):** 3 recent episode(s) split into >20 generic Speaker labels. — _Older multi-chunk recordings over-split voices across chunks (fixed for new runs; re-diarize to clean old ones). (1 other recent Spaces were hosted by unenrolled voices, which is normal.) Your manual corrections remain locked and protected._
- **Workflow failed (Ingest https://x.com/i/spaces/1OdNyrYYJNkRWq?s=20):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._

**Working fine:** Tracking.
**Speaker protection log:** 2306 automated turn change(s) logged, 4 human-corrected turn(s) protected from overwrite.
