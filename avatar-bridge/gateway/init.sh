#!/usr/bin/env bash
# AI-Town gateway dev bootstrap. Links the generic @agent-bridge SDKs from the protocol repo
# (sibling checkout) and runs the mock-Convex integration tests. Idempotent.
set -euo pipefail
cd "$(dirname "$0")"

AGENT_BRIDGE="${AGENT_BRIDGE_DIR:-$HOME/Agents/agent-bridge}"
LINK_SRC="$AGENT_BRIDGE/node_modules/@agent-bridge"

echo "== ai-town avatar-gateway init =="
if [ ! -d "$LINK_SRC" ]; then
  echo "ERROR: $LINK_SRC not found. Build the protocol repo first: (cd $AGENT_BRIDGE && npm install)"
  exit 1
fi
mkdir -p node_modules
# point @agent-bridge at the protocol repo's workspace packages (resolved by realpath)
ln -sfn "$LINK_SRC" node_modules/@agent-bridge
echo "linked node_modules/@agent-bridge -> $LINK_SRC"

if command -v node >/dev/null 2>&1; then echo "node: $(node -v)"; else echo "WARN: node not found"; fi

echo "== npm test =="
npm test
echo "== init done =="
