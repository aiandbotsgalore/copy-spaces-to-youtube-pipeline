#!/usr/bin/env bash
# Push the current commit to master, retrying when another job pushed first.
# Usage: bash scripts/git_push_retry.sh [branch]
# Exits 0 when the push lands (or there is nothing to push), 1 after all attempts fail.
set -uo pipefail

BRANCH="${1:-master}"
MAX_ATTEMPTS=5

for attempt in $(seq 1 "$MAX_ATTEMPTS"); do
  if git push origin "HEAD:${BRANCH}"; then
    exit 0
  fi
  echo "Push rejected (attempt ${attempt}/${MAX_ATTEMPTS}); rebasing onto origin/${BRANCH} and retrying..."
  if ! git pull --rebase --autostash origin "${BRANCH}"; then
    if [ -d "$(git rev-parse --git-path rebase-merge)" ] || [ -d "$(git rev-parse --git-path rebase-apply)" ]; then
      git rebase --abort 2>/dev/null || true
      echo "Rebase conflict on attempt ${attempt}."
    else
      echo "Pull/rebase exited non-zero after rebase completed (autostash conflict?); retrying push."
    fi
  fi
  sleep $((attempt * 3))
done

echo "::error::Could not push to ${BRANCH} after ${MAX_ATTEMPTS} attempts"
exit 1
