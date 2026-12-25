---
name: pipeline-validator
description: Validates and audits GitHub Actions workflows, Bash scripts, and yt-dlp commands. Use when users ask to check, fix, or optimize their CI/CD pipelines or download scripts.
---

# Pipeline Validator

## Overview
This skill provides authoritative validation for the "SpacePipe" project's output artifacts. It ensures generated code adheres to security best practices, strict mode standards, and optimal media extraction settings.

## Core Capabilities

### 1. GitHub Actions Audit
Validates `.yml` workflow files for security and performance.
*   **Key Checks:** Least privilege permissions, pinned actions (SHA), secret safety.
*   **Reference:** [github-actions-security.md](references/github-actions-security.md)

### 2. Audio Extraction Optimization
Validates `yt-dlp` commands for podcast-quality audio.
*   **Key Checks:** Codec selection (MP3/VBR), metadata embedding, thumbnail handling.
*   **Reference:** [yt-dlp-audio-ops.md](references/yt-dlp-audio-ops.md)

### 3. Script Hardening
Validates Bash scripts for strict mode compliance.
*   **Key Checks:** `set -euo pipefail` presence, safe variable expansion, error handling.
*   **Reference:** [bash-strict-mode.md](references/bash-strict-mode.md)

### 4. High-Throughput Download & Multi-GPU Transcription Standards
Validates cloud downloaders and Modal / Kaggle GPU transcription pipelines for maximum speed and free-credit efficiency:
*   **64-Stream `yt-dlp` Extraction:** Always use `--concurrent-fragments 64 --buffer-size 16M --fragment-retries 8` (and single-handshake `--match-filter "!is_live & live_status!=is_live"` when live broadcasts should be skipped) instead of slow double-probe downloads.
*   **Multi-Core Audio Prep:** Always pass `-threads 0` to `ffmpeg`, fast-path lossless `-c:a copy -movflags +faststart` when source AAC is already `<= 72 kbps`, or split long transcodes across CPU cores in parallel, and use 16-thread multipart S3/R2 transfers.
*   **Modal Parallel Multi-GPU Swarm:** Prefer `gpu=["L4", "A10G"]` (Ada Lovelace L4 first for 27% lower cost/sec and instant A10G overflow), `max_containers=32`, `scaledown_window=20..25`, baked image weights (`/opt/baked_models/...`), in-VRAM singleton model caching, TensorFloat-32 (`allow_tf32 = True`), `BatchedInferencePipeline(batch_size=24, beam_size=1)` with OOM step-down, PyAnnote batch size `32`, SpeechBrain ECAPA batch size `64`, and 15-minute chunk sharding with cross-chunk ECAPA cosine speaker unification.
*   **Kaggle Free Dual-T4 Saturation & Fast Failover:** Split even single episodes (`>= 120s`) across both `cuda:0` and `cuda:1` T4 GPUs concurrently, enable TF32 + `BatchedInferencePipeline(batch_size=24, beam_size=1)`, never route post-ingest transcription to throttled `zerogpu`, and escalate queued Kaggle kernels to Modal Multi-GPU after 3 minutes (`MAX_QUEUED_POLLS=12` @ 15s).

## Validation Workflow

When a user asks to validate or generate a file, follow this process:

1.  **Identify the File Type:**
    *   `*.yml` / `*.yaml` -> GitHub Actions
    *   `*.sh` -> Bash Script
    *   `yt-dlp` command -> Audio Extraction

2.  **Load Reference:** Read the specific reference file linked above.

3.  **Audit:** Compare the user's code against the "Recommended" patterns in the reference.

4.  **Report:**
    *   **Critical:** Security flaws (e.g., unpinned actions, `chmod 777`).
    *   **Warning:** Suboptimal settings (e.g., missing metadata flags).
    *   **Pass:** Compliant code.