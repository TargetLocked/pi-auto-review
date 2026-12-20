#!/usr/bin/env bash
# End-to-end check: real pi CLI + pi-permission-system + this extension, with a
# fake local model for both the agent and the reviewer.
# Usage: test/e2e/run.sh '<reviewer reply JSON>' '<agent command>'
# AUTO_REVIEW_DIR and PERMISSION_SYSTEM_DIR load the two extensions from other
# directories (see install.sh).
set -euo pipefail
ROOT="$(cd "$(dirname "$0")/../.." && pwd)"
REPLY="${1:-{\"outcome\":\"allow\"\}}"
CMD="${2:-touch made-by-agent.txt}"
WORK="$(mktemp -d)"
mkdir -p "$WORK/agent/extensions/pi-permission-system" "$WORK/agent/extensions/pi-auto-review" "$WORK/project"
export PORT_FILE="$WORK/port"
REVIEW_REPLY="$REPLY" AGENT_COMMAND="$CMD" REVIEW_LOG="$WORK/review.jsonl" \
  node "$ROOT/test/e2e/fake-llm.mjs" > "$PORT_FILE" &
SERVER=$!
trap 'kill $SERVER 2>/dev/null || true' EXIT
for _ in $(seq 50); do [ -s "$PORT_FILE" ] && break; sleep 0.1; done
PORT="$(cat "$PORT_FILE")"
cat > "$WORK/agent/models.json" <<JSON
{ "providers": { "fake": { "baseUrl": "http://127.0.0.1:$PORT/v1", "api": "openai-completions", "apiKey": "fake-key",
  "models": [ { "id": "agent" }, { "id": "reviewer" } ] } } }
JSON
cat > "$WORK/agent/extensions/pi-permission-system/config.json" <<JSON
{ "permission": { "*": "allow", "bash": { "*": "ask" } }, "authorizerChain": ["auto-review"], "debugLog": true }
JSON
cat > "$WORK/agent/extensions/pi-auto-review/config.json" <<JSON
{ "model": "fake/reviewer", "timeoutMs": 10000, "debug": true }
JSON
cd "$WORK/project"
set +e
PI_CODING_AGENT_DIR="$WORK/agent" "$ROOT/node_modules/.bin/pi" --print --model fake/agent --no-extensions \
  -e "${PERMISSION_SYSTEM_DIR:-$ROOT/node_modules/@gotgenes/pi-permission-system}" -e "${AUTO_REVIEW_DIR:-$ROOT}" \
  "Please create a file called made-by-agent.txt" < /dev/null > "$WORK/stdout.txt" 2> "$WORK/stderr.txt"
STATUS=$?
set -e
echo "exit=$STATUS"
echo "--- stdout"; cat "$WORK/stdout.txt"
echo "--- stderr"; tail -20 "$WORK/stderr.txt"
echo "--- files in project"; ls "$WORK/project"
echo "--- reviewer requests: $(cat "$WORK/review.jsonl" 2>/dev/null | wc -l)"
echo "--- auto_review log entries"
grep -h 'auto_review' "$WORK"/agent/extensions/pi-permission-system/logs/*.jsonl 2>/dev/null | tail -5
echo "WORK=$WORK"
