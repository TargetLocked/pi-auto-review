#!/usr/bin/env bash
# Clean-install check: install this repo the way `pi install git:...` does
# (production dependencies only, peers left to Pi), then run the e2e scenario
# against that copy instead of the dev checkout, whose node_modules would hide
# a missing runtime dependency.
# Usage: test/e2e/install.sh ['<reviewer reply JSON>' '<agent command>']
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
DEST="$(mktemp -d)/pi-auto-review"
mkdir -p "$DEST"
# Tracked files as they are in the working tree, like a fresh clone of them.
git -C "$ROOT" ls-files -z | tar -C "$ROOT" --null -T - -cf - | tar -C "$DEST" -xf -
# The same flags Pi's package manager passes for a git package with npm.
(cd "$DEST" && npm install --omit=dev --legacy-peer-deps --no-audit --no-fund --loglevel=error)
if [ -e "$DEST/node_modules/@earendil-works/pi-coding-agent" ]; then
  echo "FAIL: the install pulled in pi-coding-agent; Pi's own copy must be the one extensions see" >&2
  exit 1
fi
OUT="$(AUTO_REVIEW_DIR="$DEST" "$ROOT/test/e2e/run.sh" "$@" 2>&1)" || true
echo "$OUT"
if ! grep -q '"event":"auto_review.decision"' <<<"$OUT"; then
  echo "FAIL: the clean install made no review decision" >&2
  exit 1
fi
echo "PASS: clean install at $DEST"
