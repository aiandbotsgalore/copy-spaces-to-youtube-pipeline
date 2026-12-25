import { EnhancedConfig } from '../types';
import { escapeYamlDoubleQuote, escapeYamlSingleQuote } from './escape';
import { buildPythonRSSScript } from './templates/pythonRss';
import { normalizeLineEndings } from './posixUtils';

export const generateIngestYaml = (config: EnhancedConfig): string => {
  const transcriptionStep = config.enableTranscription ? `
      - name: Trigger Cloud GPU Transcription (Modal)
        if: success() && steps.process.outputs.already_exists != 'true'
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          RELEASE_TAG: \${{ steps.process.outputs.release_tag }}
        run: |
          echo "Dispatching transcribe_episode.yml for release: $RELEASE_TAG"
          gh workflow run transcribe_episode.yml -f release_tag="$RELEASE_TAG" || echo "Workflow dispatch failed"
` : '';

  const slackStep = config.enableSlackWebhook ? `
      - name: Notify Slack
        if: always()
        env:
          SLACK_WEBHOOK_URL: \${{ secrets.SLACK_WEBHOOK_URL }}
          SPACE_TITLE: \${{ steps.process.outputs.space_title }}
          JOB_STATUS: \${{ job.status }}
        run: |
          if [[ -n "$SLACK_WEBHOOK_URL" ]]; then
            PAYLOAD=$(python3 -c 'import os, json; print(json.dumps({"text": f"SpacePipe | {os.environ.get(\\"JOB_STATUS\\")} | {os.environ.get(\\"SPACE_TITLE\\")}"}))')
            curl -s -X POST "$SLACK_WEBHOOK_URL" \\
              -H 'Content-type: application/json' \\
              -d "$PAYLOAD" || true
          fi
` : '';

  const discordStep = config.enableDiscordWebhook ? `
      - name: Notify Discord
        if: always()
        env:
          DISCORD_WEBHOOK_URL: \${{ secrets.DISCORD_WEBHOOK_URL }}
          SPACE_TITLE: \${{ steps.process.outputs.space_title }}
          JOB_STATUS: \${{ job.status }}
        run: |
          if [[ -n "$DISCORD_WEBHOOK_URL" ]]; then
            PAYLOAD=$(python3 -c 'import os, json; print(json.dumps({"content": f"SpacePipe | {os.environ.get(\\"JOB_STATUS\\")} | {os.environ.get(\\"SPACE_TITLE\\")}"}))')
            curl -s -X POST "$DISCORD_WEBHOOK_URL" \\
              -H 'Content-type: application/json' \\
              -d "$PAYLOAD" || true
          fi
` : '';

  const pythonScript = buildPythonRSSScript()
    .split('\n')
    .map(line => (line.length > 0 ? `          ${line}` : ''))
    .join('\n');

  return normalizeLineEndings(`name: Ingest Space
run-name: Ingest \${{ inputs.release_tag || inputs.space_url || 'Queue' }}

on:
  push:
    branches:
      - master
      - main
    paths:
      - 'batch_queue.txt'
      - 'space_queue.txt'
  workflow_dispatch:
    inputs:
      space_url:
        description: 'Space/Audio URL (Twitter, YouTube, Clubhouse, LinkedIn, etc.)'
        required: false
        type: string
      record_live:
        description: 'Record live stream (allow capturing in-progress Space)'
        required: false
        type: boolean
        default: false
      release_tag:
        description: 'Existing Release Tag for a pre-staged local audio upload (skips yt-dlp)'
        required: false
        type: string

permissions:
  contents: write
  pages: write
  id-token: write

jobs:
  ingest:
    runs-on: ubuntu-latest
    concurrency:
      group: ingest-\${{ inputs.release_tag || inputs.space_url || github.run_id }}
      cancel-in-progress: false
    outputs:
      mp3_path: \${{ steps.process.outputs.mp3_path }}
      release_tag: \${{ steps.process.outputs.release_tag }}
      space_title: \${{ steps.process.outputs.space_title }}
      space_id: \${{ steps.process.outputs.space_id }}
      episode_date: \${{ steps.process.outputs.episode_date }}
      duration: \${{ steps.duration.outputs.duration }}
      already_exists: \${{ steps.process.outputs.already_exists }}
    steps:
      - name: Checkout
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2

      - name: Install ffmpeg
        run: |
          sudo apt-get update -qq
          sudo apt-get install -y ffmpeg

      - name: Set up Python
        uses: actions/setup-python@42375524e23c412d93fb67b49958b491fce71c38 # v5.4.0
        with:
          python-version: '3.10'
          cache: 'pip'

      - name: Install Latest yt-dlp
        run: python3 -m pip install --upgrade --no-cache-dir yt-dlp -r requirements.txt

      - name: Run Ingest Script
        id: process
        env:
          CONCURRENT_FRAGMENTS: "64"
          MANUAL_URL: \${{ inputs.space_url }}
          MANUAL_RELEASE_TAG: \${{ inputs.release_tag }}
          RECORD_LIVE: \${{ inputs.record_live || 'false' }}
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          GITHUB_REPOSITORY: \${{ github.repository }}
          TWITTER_COOKIES: \${{ secrets.TWITTER_COOKIES }}
        run: bash ./scripts/ingest.sh

      - name: Extract MP3 Duration
        id: duration
        if: success() && steps.process.outputs.already_exists != 'true'
        env:
          MP3_PATH: \${{ steps.process.outputs.mp3_path }}
        run: |
          DURATION=$(ffprobe -v error -show_entries format=duration \\
            -of default=noprint_wrappers=1:nokey=1 "$MP3_PATH" \\
            | awk '{printf "%02d:%02d:%02d", ($1/3600), ($1%3600/60), ($1%60)}')
          echo "duration=$DURATION" >> "$GITHUB_OUTPUT"

      - name: Dequeue Processed Item
        if: success() && inputs.space_url == '' && inputs.release_tag == ''
        run: |
          git config --global user.name "github-actions[bot]"
          git config --global user.email "github-actions[bot]@users.noreply.github.com"
          if [ -f batch_queue.txt ]; then
            python3 -c "import sys; lines = [l for l in open('batch_queue.txt', 'r', encoding='utf-8') if l.strip()]; open('batch_queue.txt', 'w', encoding='utf-8').writelines(lines[1:]) if lines else None"
          fi
          if [ -f space_queue.txt ]; then
            echo "# SpacePipe: paste a URL here and commit to trigger the pipeline" > space_queue.txt
          fi
          git add batch_queue.txt space_queue.txt || true
          git commit -m "chore(queue): dequeue processed space [skip ci]" || echo "No changes to commit"
          git push || echo "Notice: Push skipped or no changes"

      - name: Create Release
        if: success() && steps.process.outputs.already_exists != 'true' && inputs.release_tag == ''
        uses: softprops/action-gh-release@c95fe1489396fe8a9eb87c0abf8aa5b2ef267fda # v2.2.1
        with:
          tag_name: \${{ steps.process.outputs.release_tag }}
          name: "\${{ steps.process.outputs.space_title }}"
          files: |
            \${{ steps.process.outputs.mp3_path }}
          fail_on_unmatched_files: false
          draft: false
          prerelease: false
          make_latest: true
          target_commitish: \${{ github.sha }}
          body: |
            - **Space Title:** \${{ steps.process.outputs.space_title }}
            - **Duration:** \${{ steps.duration.outputs.duration }}
            - **Processed:** \${{ steps.process.outputs.release_tag }}
            - **Source ID:** \${{ steps.process.outputs.space_id }}

            ---
            METADATA::DURATION::\${{ steps.duration.outputs.duration }}
            METADATA::SOURCE_ID::\${{ steps.process.outputs.space_id }}
            METADATA::EPISODE_DATE::\${{ steps.process.outputs.episode_date }}
            METADATA::HOST::\${{ steps.process.outputs.host_handle }}
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
${transcriptionStep}
${slackStep}${discordStep}

  rss:
    needs: ingest
    if: needs.ingest.result == 'success' && needs.ingest.outputs.already_exists != 'true'
    runs-on: ubuntu-latest
    concurrency:
      group: rss-update
      cancel-in-progress: false
    environment:
      name: github-pages
      url: \${{ steps.deployment.outputs.page_url }}
    steps:
      - name: Checkout
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2

      - name: Generate RSS Feed
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          REPO: \${{ github.repository }}
          PODCAST_TITLE: "${escapeYamlDoubleQuote(config.podcastTitle)}"
          PODCAST_DESC: "${escapeYamlDoubleQuote(config.podcastDescription)}"
          PODCAST_AUTHOR: "${escapeYamlDoubleQuote(config.authorName)}"
          PODCAST_EMAIL: "${escapeYamlDoubleQuote(config.email)}"
          PODCAST_IMAGE: "${escapeYamlDoubleQuote(config.imageUrl)}"
        run: |
          if [[ -f "scripts/generate_rss.py" ]]; then
            echo "Running repository scripts/generate_rss.py --all"
            python3 scripts/generate_rss.py --all
          else
            echo "Falling back to inline generate_rss.py"
            cat <<'PYEOF' > generate_rss.py
${pythonScript}
          PYEOF
            python3 generate_rss.py
          fi

      - name: Validate RSS
        run: |
          if ! grep -q '<rss version="2.0"' podcast.xml; then
            echo "Invalid RSS structure"
            exit 1
          fi
          echo "RSS validation passed"

      - name: Upload Pages Artifact
        uses: actions/upload-pages-artifact@v3
        with:
          path: .

      - name: Deploy to GitHub Pages
        id: deployment
        uses: actions/deploy-pages@v4
`);
};

export const generateMonitorYaml = (config: EnhancedConfig): string => normalizeLineEndings(`name: Monitor Batch Queue

on:
  schedule:
    - cron: '${escapeYamlSingleQuote(config.scheduledCron || "0 */2 * * *")}'
  workflow_dispatch:

permissions:
  contents: write
  actions: write

jobs:
  process-batch-queue:
    runs-on: ubuntu-latest
    steps:
      - name: Checkout
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2

      - name: Check and Promote from Batch Queue
        id: promote
        env:
          GH_TOKEN: \${{ secrets.GITHUB_TOKEN }}
        run: |
          if [[ ! -f batch_queue.txt ]] || [[ ! -s batch_queue.txt ]]; then
            echo "Batch queue is empty. Nothing to process."
            echo "promoted=false" >> "$GITHUB_OUTPUT"
            exit 0
          fi

          NEXT_URL=$(grep -v '^[[:space:]]*$' batch_queue.txt | grep -v '^[[:space:]]*#' | head -n 1 | tr -d '[:space:]')
          if [[ -z "$NEXT_URL" ]]; then
            echo "No valid URL in batch queue."
            echo "promoted=false" >> "$GITHUB_OUTPUT"
            exit 0
          fi

          echo "Promoting: $NEXT_URL"
          echo "$NEXT_URL" > space_queue.txt

          # Remove first non-empty line from batch queue
          grep -v '^[[:space:]]*$' batch_queue.txt | tail -n +2 > batch_queue.tmp || true
          mv batch_queue.tmp batch_queue.txt

          git config --global user.name "github-actions[bot]"
          git config --global user.email "github-actions[bot]@users.noreply.github.com"
          git add space_queue.txt batch_queue.txt
          git commit -m "chore: promote next URL from batch queue" || echo "No changes"
          git push || echo "Push skipped or no changes"
          echo "promoted=true" >> "$GITHUB_OUTPUT"
          echo "URL promoted: $NEXT_URL"

          # Explicitly trigger ingest workflow to avoid GITHUB_TOKEN push loop suppression
          gh workflow run ingest.yml -f space_url="$NEXT_URL" || echo "Direct workflow dispatch skipped"
`);

export const generateIngestScript = (_config: EnhancedConfig): string => normalizeLineEndings(`#!/bin/bash
set -euo pipefail

# ==============================================================================
# SPACEPIPE INGEST SCRIPT
# Supports: Twitter/X Spaces, YouTube, Clubhouse, LinkedIn Audio, and more
# Powered by yt-dlp
# Includes: duplicate detection against existing GitHub Releases
# ==============================================================================

WORK_DIR="work"
TARGET_URL=""

# 1. Determine Input Source
if [[ -n "\${MANUAL_RELEASE_TAG:-}" ]]; then
    echo "Using Manual Pre-Staged Release Tag: $MANUAL_RELEASE_TAG"
    RELEASE_TAG="$MANUAL_RELEASE_TAG"
    mkdir -p "$WORK_DIR"
    MP3_FILE=$(find "$WORK_DIR" \\( -name "*.m4a" -o -name "*.mp3" \\) 2>/dev/null | head -n 1 || true)
    if [[ -z "$MP3_FILE" && -n "\${GITHUB_TOKEN:-}" && -n "\${GITHUB_REPOSITORY:-}" ]]; then
        gh release download "$RELEASE_TAG" --pattern "*.m4a" --dir "$WORK_DIR" || gh release download "$RELEASE_TAG" --pattern "*.mp3" --dir "$WORK_DIR" || true
        MP3_FILE=$(find "$WORK_DIR" \\( -name "*.m4a" -o -name "*.mp3" \\) 2>/dev/null | head -n 1 || true)
    fi
    if [[ -n "$MP3_FILE" ]]; then
        SPACE_TITLE="$MANUAL_RELEASE_TAG"
        SPACE_ID="\${MANUAL_RELEASE_TAG#*_}"
        EPISODE_DATE="\${MANUAL_RELEASE_TAG:0:8}"
        if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
            DELIM="EOF_$(date +%s%N)"
            {
                echo "mp3_path=$MP3_FILE"
                echo "release_tag=$RELEASE_TAG"
                echo "space_title<<$DELIM"
                echo "$SPACE_TITLE"
                echo "$DELIM"
                echo "space_id=$SPACE_ID"
                echo "episode_date=$EPISODE_DATE"
                echo "already_exists=false"
            } >> "$GITHUB_OUTPUT"
        fi
        echo "Pre-staged release processed successfully."
        exit 0
    fi
fi

if [[ -n "\${MANUAL_URL:-}" ]]; then
    echo "Using Manual URL from Workflow Input"
    TARGET_URL="$MANUAL_URL"
else
    # Prioritize space_queue.txt if it contains a non-comment URL
    if [[ -f "space_queue.txt" ]] && grep -v '^[[:space:]]*#' space_queue.txt | grep -q '[^[:space:]]'; then
        QUEUE_FILE="space_queue.txt"
    else
        QUEUE_FILE="\${QUEUE_FILE:-batch_queue.txt}"
    fi

    if [[ ! -f "$QUEUE_FILE" ]]; then
        echo "::notice::Queue file $QUEUE_FILE not found — nothing to ingest."
        if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
            echo "already_exists=true" >> "$GITHUB_OUTPUT"
        fi
        exit 0
    fi
    TARGET_URL=$(grep -v '^[[:space:]]*$' "$QUEUE_FILE" | grep -v '^[[:space:]]*#' | head -n 1 | tr -d '[:space:]' || true)
    if [[ -z "$TARGET_URL" ]]; then
        echo "::notice::Queue file $QUEUE_FILE is empty — nothing to ingest."
        if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
            echo "already_exists=true" >> "$GITHUB_OUTPUT"
        fi
        exit 0
    fi
fi

# 2. Validate URL
if [[ -z "$TARGET_URL" ]]; then
    echo "::error::No URL found in input or queue file!"
    exit 1
fi

echo "Processing URL: $TARGET_URL"

# 3. Detect Platform
if echo "$TARGET_URL" | grep -qi "twitter.com\\|x.com"; then
    echo "Platform detected: Twitter/X Spaces"
elif echo "$TARGET_URL" | grep -qi "youtube.com\\|youtu.be"; then
    echo "Platform detected: YouTube"
elif echo "$TARGET_URL" | grep -qi "clubhouse.com"; then
    echo "Platform detected: Clubhouse"
elif echo "$TARGET_URL" | grep -qi "linkedin.com"; then
    echo "Platform detected: LinkedIn Audio"
else
    echo "Platform: Generic URL (yt-dlp will attempt download)"
fi

# 4. Duplicate & Quarantine Detection
echo "--- Duplicate check ---"

# Optional Cookie Authentication Support
COOKIE_ARGS=()
if [[ -f "cookies.txt" ]]; then
    COOKIE_ARGS=(--cookies "cookies.txt")
elif [[ -n "\${TWITTER_COOKIES:-}" ]]; then
    COOKIE_TMP=$(mktemp)
    echo "$TWITTER_COOKIES" > "$COOKIE_TMP"
    COOKIE_ARGS=(--cookies "$COOKIE_TMP")
elif [[ -n "\${COOKIES_DATA:-}" ]]; then
    COOKIE_TMP=$(mktemp)
    echo "$COOKIES_DATA" > "$COOKIE_TMP"
    COOKIE_ARGS=(--cookies "$COOKIE_TMP")
fi

SPACE_ID=$(yt-dlp "\${COOKIE_ARGS[@]}" --get-id "$TARGET_URL" 2>/dev/null | head -n 1 | tr -d '[:space:]' || echo "")
# Fallback to URL regex if yt-dlp query fails (e.g. rate limit, access control denial)
if [[ -z "$SPACE_ID" ]]; then
    if [[ "$TARGET_URL" =~ (twitter\.com|x\.com)/i/spaces/([a-zA-Z0-9]{12,14}) ]]; then
        SPACE_ID="\${BASH_REMATCH[2]}"
    elif [[ "$TARGET_URL" =~ (youtu\.be/|watch\?v=|shorts/)([a-zA-Z0-9_-]{11}) ]]; then
        SPACE_ID="\${BASH_REMATCH[2]}"
    fi
fi
# Host handle (yt-dlp uploader_id), stored in the release body so the transcript list can show who hosted
HOST_HANDLE=$(yt-dlp "\${COOKIE_ARGS[@]}" --print uploader_id --no-warnings "$TARGET_URL" 2>/dev/null | head -n 1 | tr -d '[:space:]' || echo "")

if [[ -n "$SPACE_ID" ]]; then
    echo "Source ID: $SPACE_ID"

    # Fast-check 0: Check config/quarantined_spaces.json
    if [[ -f "config/quarantined_spaces.json" ]]; then
        QUARANTINE_REASON=$(python3 -c "
import json, sys
sid = sys.argv[1]
try:
    with open('config/quarantined_spaces.json', 'r', encoding='utf-8') as f:
        data = json.load(f)
    items = data.get('quarantined_spaces', []) if isinstance(data, dict) else data
    match = next((item for item in items if item.get('space_id') == sid), None)
    if match:
        print(match.get('reason', 'Quarantined space'))
except Exception:
    pass
" "$SPACE_ID" 2>/dev/null || echo "")

        if [[ -n "$QUARANTINE_REASON" ]]; then
            echo "::warning::Source $SPACE_ID is quarantined ($QUARANTINE_REASON) — skipping ingest."
            if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
                echo "already_exists=true" >> "$GITHUB_OUTPUT"
                echo "space_id=$SPACE_ID" >> "$GITHUB_OUTPUT"
                echo "quarantined=true" >> "$GITHUB_OUTPUT"
            fi
            exit 0
        fi
    fi

    if [[ -n "\${GITHUB_TOKEN:-}" && -n "\${GITHUB_REPOSITORY:-}" ]]; then
        ALREADY_EXISTS=$(SPACE_ID="$SPACE_ID" GH_TOKEN="$GITHUB_TOKEN" REPO="$GITHUB_REPOSITORY" \\
            python3 - <<'PYEOF'
import os, urllib.request, json
token = os.environ.get("GH_TOKEN", "")
repo  = os.environ.get("REPO", "")
sid   = os.environ.get("SPACE_ID", "")
if not (token and repo and sid):
    print("no"); exit()
found = False
page = 1
while True:
    req = urllib.request.Request(
        f"https://api.github.com/repos/{repo}/releases?per_page=100&page={page}"
    )
    req.add_header("Authorization", f"token {token}")
    req.add_header("Accept", "application/vnd.github.v3+json")
    try:
        with urllib.request.urlopen(req) as r:
            releases = json.loads(r.read())
    except Exception:
        break
    if not releases:
        break
    if any(f"SOURCE_ID::{sid}" in (rel.get("body") or "") for rel in releases):
        found = True
        break
    if len(releases) < 100:
        break
    page += 1
print("yes" if found else "no")
PYEOF
        )
        if [[ "$ALREADY_EXISTS" == "yes" ]]; then
            echo "::warning::Source $SPACE_ID is already in GitHub Releases — skipping to avoid duplicate."
            if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
                echo "already_exists=true" >> "$GITHUB_OUTPUT"
                echo "space_id=$SPACE_ID" >> "$GITHUB_OUTPUT"
            fi
            exit 0
        fi
        echo "No duplicate found — proceeding with download."
    else
        echo "::notice::No GitHub context — skipping duplicate check."
    fi
else
    echo "::notice::Could not extract source ID — skipping duplicate check."
fi
echo "--- End duplicate check ---"

# 5. Live Broadcast Check
RECORD_LIVE="\${RECORD_LIVE:-false}"
echo "Checking live stream status..."
LIVE_STATUS=$(yt-dlp "\${COOKIE_ARGS[@]}" --print live_status --no-warnings "$TARGET_URL" 2>/dev/null | tail -n 1 | tr -d '[:space:]' || echo "unknown")
echo "Live status: $LIVE_STATUS (RECORD_LIVE=$RECORD_LIVE)"

if [[ "$LIVE_STATUS" == "is_live" && "$RECORD_LIVE" != "true" ]]; then
    echo "::warning::Space is currently broadcasting live. Automated live ingestion is disabled."
    echo "::notice::To record an in-progress Space, trigger this workflow manually with 'Record Live Stream' enabled."
    if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
        echo "already_exists=true" >> "$GITHUB_OUTPUT"
        echo "space_id=\${SPACE_ID:-}" >> "$GITHUB_OUTPUT"
    fi
    exit 0
fi

if [[ "$LIVE_STATUS" == "is_upcoming" && "$RECORD_LIVE" != "true" ]]; then
    echo "::warning::Space is scheduled/upcoming. Ingestion deferred until broadcast completes."
    if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
        echo "already_exists=true" >> "$GITHUB_OUTPUT"
        echo "space_id=\${SPACE_ID:-}" >> "$GITHUB_OUTPUT"
    fi
    exit 0
fi

if [[ "$LIVE_STATUS" == "is_live" && "$RECORD_LIVE" == "true" ]]; then
    echo "🔴 Manual live capture requested: proceeding to record live broadcast."
fi

# 6. Prepare Work Directory & Download
mkdir -p "$WORK_DIR"
echo "Starting download..."
DOWNLOAD_LOG=$(mktemp)
set +e
yt-dlp \\
    "\${COOKIE_ARGS[@]}" \\
    --concurrent-fragments "\${CONCURRENT_FRAGMENTS:-64}" \\
    --buffer-size 16M \\
    --retries 5 \\
    --fragment-retries 8 \\
    --no-playlist \\
    --restrict-filenames \\
    --extract-audio \\
    --audio-format m4a \\
    --audio-quality 0 \\
    --postprocessor-args "ExtractAudio:-threads 0 -movflags +faststart" \\
    --embed-metadata \\
    --embed-thumbnail \\
    --output "$WORK_DIR/%(release_date,upload_date)s_%(id)s_%(title)s.%(ext)s" \\
    "$TARGET_URL" 2>&1 | tee "$DOWNLOAD_LOG"
YTDLP_STATUS=\${PIPESTATUS[0]}
set -e

# 7. Verify Output & Auto-Quarantine Permanent Errors
MP3_FILE=$(find "$WORK_DIR" \\( -name "*.m4a" -o -name "*.mp3" \\) 2>/dev/null | head -n 1 || echo "")
if [[ -z "$MP3_FILE" || "$YTDLP_STATUS" -ne 0 ]]; then
    DL_ERROR=$(grep -i "ERROR:" "$DOWNLOAD_LOG" 2>/dev/null | head -n 2 | tr '\\n' ' ' || echo "Unknown download error")
    rm -f "$DOWNLOAD_LOG"

    # Detect permanently unavailable / access-restricted / deleted audio
    IS_PERMANENT=false
    if echo "$DL_ERROR" | grep -qi "Denied by access control\\|replay is disabled\\|not found\\|no longer available\\|Private video"; then
        IS_PERMANENT=true
    fi

    if [[ "$IS_PERMANENT" == "true" ]]; then
        CLEAN_ERR=$(echo "$DL_ERROR" | sed -E 's/.*ERROR: *(\\[[^\\]]+\\])? *//' | cut -c1-120)
        echo "::warning::Space $SPACE_ID is permanently unavailable: $CLEAN_ERR. Adding to quarantine."

        if [[ -n "$SPACE_ID" && -f "config/quarantined_spaces.json" ]]; then
            python3 -c "
import json, sys
from datetime import datetime, timezone
sid = sys.argv[1]
url = sys.argv[2]
reason = sys.argv[3]
try:
    with open('config/quarantined_spaces.json', 'r', encoding='utf-8') as f:
        data = json.load(f)
    items = data.get('quarantined_spaces', []) if isinstance(data, dict) else data
    if not any(item.get('space_id') == sid for item in items):
        items.append({
            'space_id': sid,
            'url': url,
            'reason': reason,
            'quarantined_at': datetime.now(timezone.utc).isoformat(),
            'permanent': True
        })
        with open('config/quarantined_spaces.json', 'w', encoding='utf-8') as f:
            json.dump({'quarantined_spaces': items}, f, indent=2, ensure_ascii=False)
except Exception:
    pass
" "$SPACE_ID" "$TARGET_URL" "$CLEAN_ERR"
            if [[ -n "\${GITHUB_TOKEN:-}" && -n "\${GITHUB_REPOSITORY:-}" ]]; then
                git config user.name "github-actions[bot]" 2>/dev/null || true
                git config user.email "github-actions[bot]@users.noreply.github.com" 2>/dev/null || true
                git add config/quarantined_spaces.json 2>/dev/null || true
                git commit -m "chore(dlq): auto-quarantine dead space $SPACE_ID [skip ci]" 2>/dev/null || true
                git push 2>/dev/null || true
            fi
        fi

        if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
            echo "already_exists=true" >> "$GITHUB_OUTPUT"
            echo "space_id=$SPACE_ID" >> "$GITHUB_OUTPUT"
            echo "quarantined=true" >> "$GITHUB_OUTPUT"
        fi
        exit 0
    fi

    echo "::error::Download failed and no audio file was generated: $DL_ERROR"
    exit 1
fi
rm -f "$DOWNLOAD_LOG"
echo "Successfully created: $MP3_FILE"

# 8. Extract Metadata
BASENAME=$(basename "$MP3_FILE")
BASENAME="\${BASENAME%.*}"
EPISODE_DATE="\${BASENAME:0:8}"
if [[ -n "$SPACE_ID" ]]; then
    RELEASE_TAG="\${BASENAME:0:8}_$SPACE_ID"
    DATE_ID_PREFIX="\${BASENAME:0:9}\${SPACE_ID}_"
    SPACE_TITLE="\${BASENAME#$DATE_ID_PREFIX}"
else
    RELEASE_TAG="\${BASENAME:0:8}_$(date +%s%N | cut -c1-13)"
    SPACE_TITLE="\${BASENAME:9}"
fi
if [[ -z "$SPACE_TITLE" ]] || [[ "$SPACE_TITLE" == "$BASENAME" ]]; then
    SPACE_TITLE="$BASENAME"
fi
# Strip carriage returns and collapse multiple spaces into clean single line
SPACE_TITLE=$(echo "$SPACE_TITLE" | tr -d '\r' | tr '\n' ' ' | sed 's/[[:space:]]\+/ /g' | sed 's/^ //;s/ $//')

# 9. Set GitHub Output Variables with Delimiter Guard
if [[ -n "\${GITHUB_OUTPUT:-}" ]]; then
    DELIM="EOF_$(date +%s%N)"
    {
        echo "mp3_path=$MP3_FILE"
        echo "release_tag=$RELEASE_TAG"
        echo "space_title<<$DELIM"
        echo "$SPACE_TITLE"
        echo "$DELIM"
        echo "space_id=$SPACE_ID"
        echo "host_handle=\${HOST_HANDLE:-}"
        echo "episode_date=$EPISODE_DATE"
        echo "already_exists=false"
    } >> "$GITHUB_OUTPUT"
fi

echo "Done."
`);

export const generateReadme = (config: EnhancedConfig): string => {
  const safeTitle = (config.podcastTitle || 'Spaces Archive').replace(/[\r\n]+/g, ' ').trim();
  const safeAuthor = (config.authorName || 'Spaces Host').replace(/[\r\n]+/g, ' ').trim();
  const safeEmail = (config.email || '').replace(/[\r\n]+/g, ' ').trim();

  return normalizeLineEndings(`# ${safeTitle} — SpacePipe

Automated audio ingestion pipeline powered by GitHub Actions. Supports Twitter/X Spaces, YouTube, Clubhouse, LinkedIn Audio, and any platform supported by yt-dlp.

## Quick Start

### Option A: Single URL (Recommended)
1. Go to the **Actions** tab → **Ingest Space** → **Run workflow**
2. Paste the audio URL
3. The episode publishes automatically

### Option B: Batch Queue
1. Add URLs to \`batch_queue.txt\` (one per line)
2. Commit and push
3. The monitor workflow promotes and processes them in order

### Option C: Queue File Trigger
1. Paste a URL into \`space_queue.txt\`
2. Commit and push — the ingest pipeline starts automatically

## RSS Feed

Your podcast feed:
\`\`\`
https://${config.ownerName}.github.io/${config.repoName}/podcast.xml
\`\`\`

Submit this URL to Apple Podcasts, YouTube Podcasts, Spotify, etc.

## Supported Platforms

| Platform | Status |
|----------|--------|
| Twitter/X Spaces | ✅ Full support |
| YouTube | ✅ Full support |
| Clubhouse | ✅ Full support |
| LinkedIn Audio | ✅ Full support |
| SoundCloud | ✅ Full support |
| Any yt-dlp source | ✅ Supported |

## Directory Structure

\`\`\`
/
├─ .github/workflows/
│  ├─ ingest.yml          # Main ingest pipeline
│  ├─ monitor.yml         # Batch queue monitor (scheduled)
│  └─ test_audio.yml      # Environment verification
├─ scripts/
│  └─ ingest.sh           # Download & process script
├─ space_queue.txt        # Single URL trigger
├─ batch_queue.txt        # Multi-URL queue
├─ requirements.txt       # Python dependencies (yt-dlp)
└─ artwork.jpg            # Podcast cover art
\`\`\`

## Configuration

### Required Secrets (auto-configured if using SpacePipe Gen deploy)
- \`GITHUB_TOKEN\` — Built-in, no setup needed

### Optional Secrets
| Secret | Purpose |
|--------|---------|
| \`SLACK_WEBHOOK_URL\` | Slack notifications on publish |
| \`DISCORD_WEBHOOK_URL\` | Discord notifications on publish |

## Author

${safeAuthor}${safeEmail ? ` · ${safeEmail}` : ''}
`);
};

export const generateQueueFile = (config: EnhancedConfig): string => {
  if (config.batchUrls && config.batchUrls.filter(u => u.trim()).length > 0) {
    return normalizeLineEndings(config.batchUrls.filter(u => u.trim()).join('\n') + '\n');
  }
  return '';
};

export const generateTestAudioYaml = (_config: EnhancedConfig): string => normalizeLineEndings(`name: Test Audio Tools

on: [workflow_dispatch]

permissions:
  contents: read

jobs:
  test-env:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2
      - name: Check ffmpeg
        run: ffmpeg -version
      - name: Check yt-dlp
        run: |
          python3 -m pip install yt-dlp
          yt-dlp --version
      - name: Check yt-dlp supports key platforms
        run: |
          yt-dlp --list-extractors | grep -E "twitter|youtube|clubhouse|linkedin" | head -10
`);

const VALID_HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;

export const extractPublicListId = (raw?: string): string => {
  const value = String(raw || '').trim();
  if (!value) return '';
  if (/^\d{5,25}$/.test(value)) return value;
  const match = value.match(/(?:x|twitter)\.com\/i\/lists\/(\d{5,25})/i);
  return match ? match[1] : '';
};

export const generateWatchedHostsJson = (config: EnhancedConfig): string => {
  const seen = new Set<string>();
  const profiles: Array<{
    id: string;
    handle: string;
    displayName: string;
    role: string;
    avatarEmoji: string;
    color: string;
    isCoreHost: boolean;
    priority: boolean;
    watchSources: string[];
    pollSchedule: string;
  }> = [];

  for (const raw of config.watchedHosts || []) {
    const clean = String(raw || '').trim().replace(/^@/, '');
    if (!clean || !VALID_HANDLE_RE.test(clean)) continue;
    const key = clean.toLowerCase();
    if (seen.has(key)) continue;
    seen.add(key);
    profiles.push({
      id: key,
      handle: clean,
      displayName: `@${clean}`,
      role: 'Watched Space Host',
      avatarEmoji: '🎙️',
      color: 'indigo',
      isCoreHost: true,
      priority: false,
      watchSources: ['x-timeline'],
      pollSchedule: `Scheduled (${config.autoWatchCron || '13 * * * *'})`,
    });
  }

  const publicListId = extractPublicListId(config.publicListId);
  const payload: Record<string, unknown> = publicListId
    ? {
        publicListId,
        publicListUrl: `https://x.com/i/lists/${publicListId}`,
        profiles,
      }
    : { profiles };

  return normalizeLineEndings(JSON.stringify(payload, null, 2) + '\n');
};

export const generateAutoDetectYaml = (config: EnhancedConfig): string => {
  const cron = (config.autoWatchCron || '13 * * * *').trim() || '13 * * * *';
  const publicListId = extractPublicListId(config.publicListId);
  return normalizeLineEndings(`name: Auto-Detect & Ingest Spaces

on:
  schedule:
    - cron: '${cron}'
  workflow_dispatch:
    inputs:
      public_list_id:
        description: 'Public X List URL or ID (zero X cookies needed). Defaults to config/watched_hosts.json'
        required: false
        default: '${publicListId}'
        type: string
      x_handles:
        description: 'Optional comma-separated X handles to scan (no @). Defaults to config/watched_hosts.json'
        required: false
        default: ''
        type: string
      limit:
        description: 'Number of recent posts to scan per handle (when using handle fallback)'
        required: false
        default: '20'
        type: string

permissions:
  contents: write
  actions: write

jobs:
  detect-and-ingest:
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - name: Checkout Repository
        uses: actions/checkout@11bd71901bbe5b1630ceea73d27597364c9af683 # v4.2.2

      - name: Setup Node.js
        uses: actions/setup-node@v4
        with:
          node-version: '22'

      - name: Install xactions CLI (optional handle fallback)
        env:
          X_AUTH_TOKEN: \${{ secrets.X_AUTH_TOKEN }}
        run: |
          if [ -n "$X_AUTH_TOKEN" ]; then
            npm install -g xactions
          else
            echo "Running in zero-cookie Public X List mode (skipping xactions install)."
          fi

      - name: Set up Python
        uses: actions/setup-python@v5
        with:
          python-version: '3.11'

      - name: Install Latest yt-dlp
        run: |
          python3 -m pip install --upgrade --no-cache-dir yt-dlp
          yt-dlp --version

      - name: Auto-Detect & Trigger Ingestion
        env:
          GITHUB_TOKEN: \${{ secrets.GITHUB_TOKEN }}
          X_AUTH_TOKEN: \${{ secrets.X_AUTH_TOKEN }}
          X_CT0: \${{ secrets.X_CT0 }}
          X_PUBLIC_LIST_ID: \${{ inputs.public_list_id || '${publicListId}' }}
          X_HANDLES: \${{ inputs.x_handles || '' }}
          TWEET_LIMIT: \${{ inputs.limit || '20' }}
          GITHUB_REPOSITORY: \${{ github.repository }}
        run: |
          node scripts/auto_detect_spaces.mjs
`);
};

export const generateAutoDetectScript = (_config: EnhancedConfig): string =>
  normalizeLineEndings(`#!/usr/bin/env node
/**
 * Standalone SpacePipe Auto-Detect & Ingest script.
 * Primary (zero-cookie): scans a Public X List via Twitter's public syndication
 * timeline and inspects Space status via guest-token AudioSpaceById.
 * Optional fallback: scans individual X handles via xactions when X_AUTH_TOKEN is set.
 * Skips live, scheduled, canceled, non-recorded, expired (>32d), or already archived Spaces,
 * and dispatches .github/workflows/ingest.yml automatically.
 */
import { execFileSync } from 'child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync, unlinkSync } from 'fs';
import { homedir, tmpdir } from 'os';
import { join } from 'path';

const HANDLE_RE = /^[A-Za-z0-9_]{1,15}$/;
const SPACE_URL_RE = /https?:\\/\\/(?:x|twitter)\\.com\\/i\\/spaces\\/([A-Za-z0-9]+)/gi;
const X_PUBLIC_BEARER = 'AAAAAAAAAAAAAAAAAAAAANRILgAAAAAAnNwIzUejRCOuH5E6I8xnZz4puTs%3D1Zv7ttfk8LF81IUq16cHjhLTvJu4FA33AGWWjCpTnA';
const X_AUDIO_SPACE_QUERY_ID = 'zm3JmUpYWDXIUsf_33-ZrA';
const X_USER_AGENT = 'Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36';
const MAX_REPLAY_AGE_MS = 32 * 24 * 60 * 60 * 1000;

function extractPublicListId(raw) {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/^\\d{5,25}$/.test(s)) return s;
  const m = s.match(/(?:x|twitter)\\.com\\/i\\/lists\\/(\\d{5,25})/i);
  return m ? m[1] : '';
}

function loadWatchConfig() {
  const cfgPath = join(process.cwd(), 'config', 'watched_hosts.json');
  let parsed = {};
  if (existsSync(cfgPath)) {
    try {
      parsed = JSON.parse(readFileSync(cfgPath, 'utf-8')) || {};
    } catch (err) {
      console.error('Failed to read config/watched_hosts.json:', err.message);
    }
  }

  const publicListId = extractPublicListId(
    process.env.X_PUBLIC_LIST_ID || parsed.publicListId || parsed.publicListUrl || ''
  );

  const fromEnv = (process.env.X_HANDLES || '').trim();
  const handles = fromEnv
    ? fromEnv.split(',').map(h => h.trim().replace(/^@/, '')).filter(h => HANDLE_RE.test(h))
    : (Array.isArray(parsed.profiles) ? parsed.profiles : [])
        .map(p => String(p?.handle || '').trim().replace(/^@/, ''))
        .filter(h => HANDLE_RE.test(h));

  return { publicListId, handles };
}

function configureXactions(authToken, ct0) {
  if (!authToken) return;
  const dir = join(homedir(), '.xactions');
  mkdirSync(dir, { recursive: true });
  const cfg = { authToken, ...(ct0 ? { ct0 } : {}) };
  writeFileSync(join(dir, 'config.json'), JSON.stringify(cfg, null, 2));
}

function writeCookiesFile(authToken, ct0) {
  if (!authToken) return null;
  const p = join(tmpdir(), 'spacepipe_x_cookies_' + Date.now() + '.txt');
  const lines = [
    '# Netscape HTTP Cookie File',
    '.x.com\tTRUE\t/\tTRUE\t2147483647\tauth_token\t' + authToken,
    '.twitter.com\tTRUE\t/\tTRUE\t2147483647\tauth_token\t' + authToken,
  ];
  if (ct0) {
    lines.push('.x.com\tTRUE\t/\tTRUE\t2147483647\tct0\t' + ct0);
    lines.push('.twitter.com\tTRUE\t/\tTRUE\t2147483647\tct0\t' + ct0);
  }
  writeFileSync(p, lines.join('\\n') + '\\n', { mode: 0o600 });
  return p;
}

function getArchivedSpaceIds() {
  const ids = new Set();
  try {
    const raw = execFileSync(
      'gh',
      ['release', 'list', '--limit', '200', '--json', 'tagName'],
      { encoding: 'utf-8', timeout: 20000 }
    );
    for (const rel of JSON.parse(raw || '[]')) {
      const m = String(rel?.tagName || '').match(/_([A-Za-z0-9]{10,})$/);
      if (m) ids.add(m[1]);
      if (rel?.tagName) ids.add(rel.tagName);
    }
  } catch {}
  return ids;
}

function getActiveRunTitles() {
  const titles = [];
  for (const status of ['in_progress', 'queued']) {
    try {
      const raw = execFileSync(
        'gh',
        ['run', 'list', '--workflow', 'ingest.yml', '--status', status, '--limit', '40', '--json', 'displayTitle'],
        { encoding: 'utf-8', timeout: 20000 }
      );
      for (const r of JSON.parse(raw || '[]')) {
        if (r?.displayTitle) titles.push(r.displayTitle);
      }
    } catch {}
  }
  return titles;
}

async function scanPublicXList(listId) {
  const found = new Map();
  const url = 'https://syndication.twitter.com/srv/timeline-list/list-id/' + encodeURIComponent(listId);
  let res = null;
  for (let attempt = 0; attempt < 2; attempt++) {
    res = await fetch(url, {
      headers: {
        'User-Agent': X_USER_AGENT,
        'Accept': 'text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8',
      },
    });
    if (res.status !== 429) break;
  }
  if (!res || !res.ok) {
    console.warn('Public X List fetch returned HTTP ' + (res ? res.status : 'unknown') + ' for list ' + listId);
    return found;
  }
  const html = await res.text();
  const nextDataMatch = html.match(/<script id="__NEXT_DATA__" type="application\\/json">([\\s\\S]*?)<\\/script>/);
  if (!nextDataMatch) return found;

  let entries = [];
  try {
    const data = JSON.parse(nextDataMatch[1]);
    entries = data?.props?.pageProps?.timeline?.entries || [];
  } catch {
    return found;
  }

  for (const entry of entries) {
    const t = entry?.content?.tweet;
    if (!t) continue;
    const nodes = [t, t.retweeted_status, t.quoted_status].filter(Boolean);
    for (const node of nodes) {
      const handle = String(node?.user?.screen_name || t?.user?.screen_name || 'list').trim();
      const cardName = String(node?.card?.name || '').toLowerCase();
      const cardSpaceId = cardName.includes('audiospace')
        ? String(node?.card?.binding_values?.id?.string_value || '').trim()
        : '';
      if (cardSpaceId && !found.has(cardSpaceId)) {
        found.set(cardSpaceId, { url: 'https://x.com/i/spaces/' + cardSpaceId, handle });
      }
      const urls = Array.isArray(node?.entities?.urls) ? node.entities.urls : [];
      for (const u of urls) {
        const expanded = String(u?.expanded_url || u?.url || '');
        for (const m of expanded.matchAll(SPACE_URL_RE)) {
          const id = m[1];
          if (id && !found.has(id)) {
            found.set(id, { url: 'https://x.com/i/spaces/' + id, handle });
          }
        }
      }
    }
  }

  return found;
}

let cachedGuestToken = null;
async function getGuestToken() {
  if (cachedGuestToken) return cachedGuestToken;
  try {
    const res = await fetch('https://api.x.com/1.1/guest/activate.json', {
      method: 'POST',
      headers: {
        'Authorization': 'Bearer ' + X_PUBLIC_BEARER,
        'User-Agent': X_USER_AGENT,
      },
      body: '',
    });
    if (!res.ok) return null;
    const json = await res.json();
    cachedGuestToken = json?.guest_token || null;
    return cachedGuestToken;
  } catch {
    return null;
  }
}

async function fetchAudioSpaceMeta(spaceId) {
  const guestToken = await getGuestToken();
  if (!guestToken) return null;
  const variables = JSON.stringify({
    id: spaceId,
    isMetatagsQuery: false,
    withReplays: true,
    withListeners: false,
  });
  const features = JSON.stringify({
    spaces_2022_h2_spaces_communities: true,
    spaces_2022_h2_clipping: true,
    creator_subscriptions_tweet_preview_api_enabled: true,
    responsive_web_graphql_skip_user_profile_image_extensions_enabled: false,
    responsive_web_graphql_timeline_navigation_enabled: true,
  });
  const apiUrl =
    'https://x.com/i/api/graphql/' + X_AUDIO_SPACE_QUERY_ID + '/AudioSpaceById' +
    '?variables=' + encodeURIComponent(variables) +
    '&features=' + encodeURIComponent(features);
  try {
    const res = await fetch(apiUrl, {
      headers: {
        'Authorization': 'Bearer ' + X_PUBLIC_BEARER,
        'x-guest-token': guestToken,
        'User-Agent': X_USER_AGENT,
      },
    });
    if (!res.ok) return null;
    const json = await res.json();
    return json?.data?.audioSpace?.metadata || null;
  } catch {
    return null;
  }
}

function scanHandle(handle, limit, hasAuth) {
  const found = new Map();
  const collectText = (raw) => {
    const text = typeof raw === 'string' ? raw : JSON.stringify(raw || '');
    for (const m of text.matchAll(SPACE_URL_RE)) {
      const id = m[1];
      if (id && !found.has(id)) {
        found.set(id, 'https://x.com/i/spaces/' + id);
      }
    }
  };

  try {
    const out = execFileSync(
      'xactions',
      ['tweets', handle, '--replies', '--limit', String(limit), '--json'],
      { encoding: 'utf-8', timeout: 60000, stdio: ['pipe', 'pipe', 'pipe'] }
    );
    collectText(out);
  } catch (err) {
    console.warn('Timeline fetch skipped for @' + handle + ':', err.message);
  }

  if (hasAuth) {
    try {
      const q = '(from:' + handle + ' OR @' + handle + ') (x.com/i/spaces OR twitter.com/i/spaces)';
      const out = execFileSync(
        'xactions',
        ['search', q, '--filter', 'latest', '--limit', String(limit), '--json'],
        { encoding: 'utf-8', timeout: 60000, stdio: ['pipe', 'pipe', 'pipe'] }
      );
      collectText(out);
    } catch (err) {
      console.warn('Search fetch skipped for @' + handle + ':', err.message);
    }
  }

  return found;
}

async function isEndedDownloadableSpace(spaceId, url, cookiesPath) {
  const meta = await fetchAudioSpaceMeta(spaceId);
  if (meta) {
    const state = String(meta.state || '').toLowerCase();
    if (state === 'running') {
      console.log('Skipping live Space (will archive once it ends):', url);
      return false;
    }
    if (state === 'notstarted') {
      console.log('Skipping scheduled Space (not started yet):', url);
      return false;
    }
    if (state === 'canceled' || state === 'cancelled') {
      console.log('Skipping canceled Space:', url);
      return false;
    }
    if (meta.is_space_available_for_replay === false) {
      console.log('Skipping unrecorded Space (replay unavailable):', url);
      return false;
    }
    const endedAt = Number(meta.ended_at || 0);
    if (endedAt > 0 && Date.now() - endedAt > MAX_REPLAY_AGE_MS) {
      console.log('Skipping expired Space replay (>32 days old):', url);
      return false;
    }
    return true;
  }

  const args = ['--dump-json', '--no-warnings', '--skip-download'];
  if (cookiesPath) args.push('--cookies', cookiesPath);
  args.push(url);
  try {
    const raw = execFileSync('yt-dlp', args, { encoding: 'utf-8', timeout: 30000, stdio: ['pipe', 'pipe', 'pipe'] });
    const info = JSON.parse(raw.trim().split('\\n')[0] || '{}');
    if (info.is_live === true || info.live_status === 'is_live') {
      console.log('Skipping live Space (will archive once it ends):', url);
      return false;
    }
    return true;
  } catch {
    return false;
  }
}

const { publicListId, handles } = loadWatchConfig();
if (!publicListId && !handles.length) {
  console.log('No Public X List or watched handles configured in config/watched_hosts.json yet. Nothing to scan.');
  process.exit(0);
}

const authToken = (process.env.X_AUTH_TOKEN || '').trim();
const ct0 = (process.env.X_CT0 || '').trim();
const limit = Math.max(1, parseInt(process.env.TWEET_LIMIT || '20', 10));

if (!publicListId && (!authToken || !ct0)) {
  console.warn('Tip: Add a Public X List in config/watched_hosts.json for zero-cookie Space discovery, or add X_AUTH_TOKEN / X_CT0 secrets.');
}

configureXactions(authToken, ct0);
const cookiesPath = writeCookiesFile(authToken, ct0);

try {
  const archived = getArchivedSpaceIds();
  const activeTitles = getActiveRunTitles();
  const discovered = new Map();

  if (publicListId) {
    console.log('Scanning Public X List #' + publicListId + ' (zero cookies)...');
    const listHits = await scanPublicXList(publicListId);
    for (const [id, entry] of listHits.entries()) {
      if (!discovered.has(id)) discovered.set(id, entry);
    }
  }

  if (handles.length > 0 && (authToken || !publicListId)) {
    console.log('Scanning ' + handles.length + ' watched account(s): ' + handles.map(h => '@' + h).join(', '));
    for (const h of handles) {
      const hits = scanHandle(h, limit, Boolean(authToken));
      for (const [id, url] of hits.entries()) {
        if (!discovered.has(id)) discovered.set(id, { url, handle: h });
      }
    }
  }

  let triggered = 0;
  for (const [id, { url, handle }] of discovered.entries()) {
    if (archived.has(id) || activeTitles.some(t => t.includes(id))) continue;
    if (!(await isEndedDownloadableSpace(id, url, cookiesPath))) continue;
    console.log('Dispatching ingest.yml for new Space ' + id + ' (@' + handle + ')...');
    execFileSync('gh', ['workflow', 'run', 'ingest.yml', '-f', 'space_url=' + url], { stdio: 'inherit', timeout: 20000 });
    triggered++;
  }

  console.log('Scan complete. Discovered ' + discovered.size + ' Space link(s), triggered ' + triggered + ' new ingest run(s).');
} finally {
  if (cookiesPath && existsSync(cookiesPath)) {
    try { unlinkSync(cookiesPath); } catch {}
  }
}
`);
