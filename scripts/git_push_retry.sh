#!/usr/bin/env bash
# Push the current commit to master, retrying when another job pushed first.
# Usage: bash scripts/git_push_retry.sh [branch]
# Exits 0 when the push lands (or there is nothing to push), 1 after all attempts fail.
set -u

BRANCH="${1:-master}"
MAX_ATTEMPTS=5

for attempt in $(seq 1 "$MAX_ATTEMPTS"); do
  if git push origin "HEAD:${BRANCH}"; then
    exit 0
  fi
  echo "Push rejected (attempt ${attempt}/${MAX_ATTEMPTS}); rebasing onto origin/${BRANCH} and retrying..."
  if ! git pull --rebase origin "${BRANCH}"; then
    git rebase --abort 2>/dev/null || true
    echo "Rebase conflict on attempt ${attempt}."
  fi
  sleep $((attempt * 3))
done

echo "::error::Could not push to ${BRANCH} after ${MAX_ATTEMPTS} attempts"
exit 1
