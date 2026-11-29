#!/usr/bin/env bash
# Non-interactive verify-scam-bot smoke for CI (Ubuntu + Git Bash on Windows).
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
BIN="$ROOT/.cursor/skills/verify-scam-bot/bin"
cleanup_ran=0

cleanup_on_exit() {
  local status=$?
  if [ "$cleanup_ran" -eq 0 ]; then
    "$BIN/cleanup" || true
  fi
  exit "$status"
}
trap cleanup_on_exit EXIT

"$BIN/launch-stub"
"$BIN/doctor"
node "$BIN/drive-mask-before-llm"
node "$BIN/drive-agents-invariants"
node "$BIN/drive-malicious-host-block"
node "$BIN/drive-llm-review-cooldown"
node "$BIN/drive-guided-block-failure"
cleanup_ran=1
"$BIN/cleanup"

echo "ci-verify-smoke: all drives passed"
