#!/usr/bin/env bash
set -euo pipefail

# ==============================================================================
# SpacePipe 24/7 Live Space Recorder Worker
# Executed by live_recorder_daemon.mjs when a monitored Space goes live.
# ==============================================================================

SPACE_URL="${1:-}"
SPACE_ID="${2:-}"
HOST_HANDLE="${3:-}"
FALLBACK_TITLE="${4:-}"

if [[ -z "$SPACE_URL" || -z "$SPACE_ID" ]]; then
    echo "::error::Usage: record_live_space.sh <space_url> <space_id> [host_handle] [fallback_title]"
    exit 1
fi

PID_FILE="/tmp/spacepipe_recording_${SPACE_ID}.pid"
echo "$$" > "$PID_FILE"

cleanup() {
    rm -f "$PID_FILE" || true
}
trap cleanup EXIT

echo "======================================================================"
echo "🔴 Starting Live Capture for Space: $SPACE_ID"
echo "URL: $SPACE_URL | Host: @${HOST_HANDLE:-unknown}"
echo "Started at: $(date -u +"%Y-%m-%dT%H:%M:%SZ")"
echo "======================================================================"

WORK_DIR="work"
mkdir -p "$WORK_DIR" logs

# 1. Execute ingest.sh with live capture enabled
export RECORD_LIVE="true"
export MANUAL_URL="$SPACE_URL"

# We run ingest.sh to stream the live audio
bash ./scripts/ingest.sh

# 2. Check the recorded audio file(s) (.m4a preferred, .mp3 fallback), including multi-part marathon chunks
shopt -s nullglob
PART_FILES=( "$WORK_DIR"/*"${SPACE_ID}"*_Part*.m4a )
if [[ ${#PART_FILES[@]} -eq 0 ]]; then
    PART_FILES=( "$WORK_DIR"/*"${SPACE_ID}"*_Part*.mp3 )
fi
if [[ ${#PART_FILES[@]} -eq 0 ]]; then
    PART_FILES=( "$WORK_DIR"/*_Part*.m4a )
fi
if [[ ${#PART_FILES[@]} -eq 0 ]]; then
    PART_FILES=( "$WORK_DIR"/*_Part*.mp3 )
fi
shopt -u nullglob

if [[ ${#PART_FILES[@]} -gt 0 ]]; then
    UPLOAD_FILES=("${PART_FILES[@]}")
    MP3_FILE="${PART_FILES[0]}"
else
    MP3_FILE=$(find "$WORK_DIR" -maxdepth 1 \( -name "*${SPACE_ID}*.m4a" -o -name "*${SPACE_ID}*.mp3" \) 2>/dev/null | head -n 1 || find "$WORK_DIR" -maxdepth 1 \( -name "*.m4a" -o -name "*.mp3" \) 2>/dev/null | head -n 1 || echo "")
    UPLOAD_FILES=("$MP3_FILE")
fi

if [[ -z "$MP3_FILE" || ! -f "$MP3_FILE" ]]; then
    echo "::warning::No audio file (.m4a/.mp3) was found after stream ended. It may have been aborted before any chunks arrived."
    exit 0
fi

# 3. Sum duration across all parts & guard against short false starts / mic-checks (< 90 seconds)
DURATION_SECS="0"
if command -v ffprobe >/dev/null 2>&1; then
    TOTAL_FLOAT="0"
    for f in "${UPLOAD_FILES[@]}"; do
        PART_DUR=$(ffprobe -v error -show_entries format=duration -of default=noprint_wrappers=1:nokey=1 "$f" 2>/dev/null || echo "0")
        TOTAL_FLOAT=$(awk -v a="$TOTAL_FLOAT" -v b="${PART_DUR:-0}" 'BEGIN {printf "%.3f", a + b}')
    done
    DURATION_SECS=$(awk -v s="$TOTAL_FLOAT" 'BEGIN {printf "%d", int(s + 0.5)}')
fi

echo "Recorded Audio Duration (${#UPLOAD_FILES[@]} file(s)): ${DURATION_SECS}s"

if [[ -n "$DURATION_SECS" && "$DURATION_SECS" -gt 0 && "$DURATION_SECS" -lt 90 ]]; then
    echo "::notice::Space duration was only ${DURATION_SECS}s (< 90s). Discarding false-start/mic-check recording."
    rm -f "${UPLOAD_FILES[@]}"
    exit 0
fi

# Format duration as HH:MM:SS
FORMATTED_DUR=$(awk -v s="${DURATION_SECS:-0}" 'BEGIN {printf "%02d:%02d:%02d", int(s/3600), int((s%3600)/60), int(s%60)}')

# 4. Extract Title and Release Tag (strip extension and trailing _PartN so Part1 never bakes into release title)
BASENAME=$(basename "$MP3_FILE")
BASENAME="${BASENAME%.*}"
BASENAME=$(echo "$BASENAME" | sed -E 's/[-_][Pp][Aa][Rr][Tt][0-9]+$//')
EPISODE_DATE="${BASENAME:0:8}"
if [[ ! "$EPISODE_DATE" =~ ^[0-9]{8}$ ]]; then
    EPISODE_DATE=$(date -u +"%Y%m%d")
fi

RELEASE_TAG="${EPISODE_DATE}_${SPACE_ID}"

DATE_ID_PREFIX="${BASENAME:0:9}${SPACE_ID}_"
SPACE_TITLE="${BASENAME#$DATE_ID_PREFIX}"
if [[ -z "$SPACE_TITLE" || "$SPACE_TITLE" == "$BASENAME" ]]; then
    SPACE_TITLE="${FALLBACK_TITLE:-Twitter Space $SPACE_ID}"
fi
SPACE_TITLE=$(echo "$SPACE_TITLE" | tr '_' ' ')

echo "Creating GitHub Release: $RELEASE_TAG ($SPACE_TITLE)..."

RELEASE_NOTES=$(cat <<EOF
- **Space Title:** ${SPACE_TITLE}
- **Duration:** ${FORMATTED_DUR}
- **Processed:** ${RELEASE_TAG}
- **Source ID:** ${SPACE_ID}

---
METADATA::DURATION::${FORMATTED_DUR}
METADATA::SOURCE_ID::${SPACE_ID}
METADATA::EPISODE_DATE::${EPISODE_DATE}
METADATA::HOST::${HOST_HANDLE:-}
METADATA::YOUTUBE_STATUS::UNLISTED
EOF
)

# 6. Publish to GitHub Releases
if command -v gh >/dev/null 2>&1; then
    gh release create "$RELEASE_TAG" "${UPLOAD_FILES[@]}" \
        --title "$SPACE_TITLE" \
        --notes "$RELEASE_NOTES" \
        --make-latest || {
            echo "::warning::Release create failed, attempting asset upload to existing release..."
            gh release upload "$RELEASE_TAG" "${UPLOAD_FILES[@]}" --clobber || true
        }

    echo "✅ Published Release $RELEASE_TAG to GitHub!"

    # 7. Dispatch downstream free Kaggle GPU transcription & RSS update
    echo "[*] Triggering free Kaggle GPU transcription..."
    gh workflow run transcribe_episode.yml -f release_tag="$RELEASE_TAG" -f engine=kaggle || echo "Notice: Transcription dispatch note"

    echo "[*] Triggering RSS feed update..."
    gh workflow run update_rss.yml --ref master || echo "Notice: RSS update dispatch note"

    # 8. Clean up local audio files to preserve disk space
    echo "[*] Cleaning up local audio files from VPS disk..."
    rm -f "${UPLOAD_FILES[@]}"
    rm -f "$WORK_DIR"/*.mp3 || true
    echo "✅ Disk cleanup complete."
else
    echo "::warning::GitHub CLI (gh) not found; audio preserved at: ${UPLOAD_FILES[*]}"
fi

echo "🎉 Live recording completed successfully for $SPACE_ID."
