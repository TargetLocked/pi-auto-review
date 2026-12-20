#!/usr/bin/env bash
# Clean-install check: install the packed package the way `pi install npm:...`
# does, into one shared node_modules next to pi-permission-system, with no dev
# dependencies and no peers. Then run the e2e scenario against those installed
# copies instead of the dev checkout, whose node_modules would hide a missing
# runtime dependency or a file left out of "files".
# Usage: test/e2e/install.sh ['<reviewer reply JSON>' '<agent command>']
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
NAME="$(node -p 'require(process.argv[1]).name' "$ROOT/package.json")"
WORK="$(mktemp -d)"
NPM_ROOT="$WORK/npm"
mkdir -p "$WORK/packs" "$NPM_ROOT"
echo '{ "name": "pi-extensions", "private": true }' > "$NPM_ROOT/package.json"
SELF_TGZ="$WORK/packs/$(cd "$ROOT" && npm pack --silent --pack-destination "$WORK/packs")"
PERM_TGZ="$WORK/packs/$(npm pack --silent --pack-destination "$WORK/packs" "$ROOT/node_modules/@gotgenes/pi-permission-system")"
# The same flags Pi's package manager passes for an npm package with npm.
npm install "$PERM_TGZ" "$SELF_TGZ" --prefix "$NPM_ROOT" --legacy-peer-deps --no-audit --no-fund --loglevel=error
if [ -e "$NPM_ROOT/node_modules/@earendil-works/pi-coding-agent" ]; then
  echo "FAIL: the install pulled in pi-coding-agent; Pi's own copy must be the one extensions see" >&2
  exit 1
fi
OUT="$(AUTO_REVIEW_DIR="$NPM_ROOT/node_modules/$NAME" \
  PERMISSION_SYSTEM_DIR="$NPM_ROOT/node_modules/@gotgenes/pi-permission-system" \
  "$ROOT/test/e2e/run.sh" "$@" 2>&1)" || true
echo "$OUT"
if ! grep -q '"event":"auto_review.decision"' <<<"$OUT"; then
  echo "FAIL: the installed package made no review decision" >&2
  exit 1
fi
echo "PASS: npm-style install at $NPM_ROOT"
