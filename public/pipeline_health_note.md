# SpacePipe Pipeline Health — CRITICAL
_Updated: 2026-12-09 20:00:55 UTC_

## What Broke and Why
- **Transcribing (BROKEN):** The scheduled Kaggle transcription batch failed or stalled in queue. — _Kaggle weekly free GPU quota may be out or the cluster stayed queued >20 min (free ZeroGPU fallback was triggered)._
- **Speaker Labels (NEEDS ATTENTION):** 9 recent episode(s) have 0 named speakers (all generic Speaker N); 4 recent episode(s) split into >20 generic Speaker labels. — _Voice matching did not identify speakers or diarization over-split voices. Your manual corrections remain locked and protected._
- **Workflow failed (Clips missing (15 episodes)):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (Claude usage guard checks):** Transient Network / Rate Limit or Timeout — _Upstream service returned 429, 5xx, connection reset, or timeout. Auto-remediation with exponential backoff will resolve this on retry._
- **Workflow failed (.github/workflows/batch_transcribe_kaggle.yml):** Execution Error: Run 48284476359 failed in .github/workflows/batch_transcribe_kaggle.yml — _Review workflow execution log in GitHub Actions to determine root cause, then comment `/retry` on this issue._

**Working fine:** Tracking, Downloading.
