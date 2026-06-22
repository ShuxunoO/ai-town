#!/usr/bin/env bash
# AI-Town gateway dev bootstrap. Installs the generic @agent-bridge SDKs from the protocol repo
# (sibling checkout) via pinned file: deps, verifies the cross-repo contract, and runs the
# mock-Convex integration tests. Idempotent.
set -euo pipefail
cd "$(dirname "$0")"

AGENT_BRIDGE="${AGENT_BRIDGE_DIR:-$HOME/Agents/agent-bridge}"

echo "== ai-town avatar-gateway init =="

# The protocol repo must be installed first: its packages resolve their own transitive deps
# (ws/ajv) through $AGENT_BRIDGE/node_modules, reached via the file: symlink's realpath.
if [ ! -d "$AGENT_BRIDGE/node_modules/@agent-bridge" ]; then
  echo "ERROR: $AGENT_BRIDGE not built. Build the protocol repo first: (cd $AGENT_BRIDGE && npm install)"
  exit 1
fi

# Drop any legacy monolithic symlink (pre-M0 wiring) so npm can manage per-package file: deps.
if [ -L node_modules/@agent-bridge ]; then
  echo "removing legacy node_modules/@agent-bridge symlink (replaced by file: deps)"
  rm -f node_modules/@agent-bridge
fi

if command -v node >/dev/null 2>&1; then echo "node: $(node -v)"; else echo "WARN: node not found"; fi

echo "== npm install (pinned file: @agent-bridge/* -> $AGENT_BRIDGE/packages/*) =="
npm install

echo "== cross-repo contract check (versions + abp_core + abp.social profile hash) =="
node check-contract.ts

echo "== npm test =="
npm test
echo "== init done =="
