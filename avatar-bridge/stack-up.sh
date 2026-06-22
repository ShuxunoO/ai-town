#!/usr/bin/env bash
# One-command AI-Town avatar-bridge stack (M3). Idempotent: brings up everything needed to drive a
# real avatar against a LIVE AI-Town world, then prints the next steps. Re-running is safe (each
# step is skipped if already satisfied). Use `--down` to tear the stack down.
#
#   avatar-bridge/stack-up.sh           # bring the stack up, print worldId + how to drive
#   avatar-bridge/stack-up.sh --down    # stop the backend container + colima (world persists in the volume)
#
# What it does: colima -> convex-backend container (persisted volume, host.docker.internal) ->
# admin key into .env.local -> ollama serve (chat + embedding models) -> deploy + seed a world ->
# point the deployment at host Ollama. See RUNBOOK.md for the manual breakdown.
set -euo pipefail

AITOWN="$(cd "$(dirname "$0")/.." && pwd)"   # ai-town repo root
GATEWAY="$AITOWN/avatar-bridge/gateway"
CONTAINER=ai-town-backend
VOLUME=ai-town_data
CONVEX_URL=http://127.0.0.1:3210
CHAT_MODEL="${OLLAMA_MODEL:-gemma3:4b}"
EMBED_MODEL="${OLLAMA_EMBEDDING_MODEL:-mxbai-embed-large}"

step() { echo "== $* =="; }

if [ "${1:-}" = "--down" ]; then
  step "tearing down"
  docker rm -f "$CONTAINER" >/dev/null 2>&1 && echo "removed $CONTAINER" || echo "$CONTAINER not running"
  colima stop >/dev/null 2>&1 && echo "colima stopped" || true
  echo "done (world persists in volume $VOLUME; 'docker volume rm $VOLUME' to wipe)."
  exit 0
fi

# 1. container runtime
step "colima"
if colima status >/dev/null 2>&1; then echo "colima already running"; else colima start --cpu 2 --memory 4; fi

# 2. convex backend container
step "convex backend"
if [ -n "$(docker ps -q -f name="^${CONTAINER}$")" ]; then
  echo "$CONTAINER already running"
elif [ -n "$(docker ps -aq -f name="^${CONTAINER}$")" ]; then
  docker start "$CONTAINER" >/dev/null && echo "started existing $CONTAINER"
else
  docker run -d --name "$CONTAINER" --add-host=host.docker.internal:host-gateway \
    -p 3210:3210 -p 3211:3211 -v "$VOLUME":/convex/data \
    -e CONVEX_CLOUD_ORIGIN=$CONVEX_URL -e CONVEX_SITE_ORIGIN=http://127.0.0.1:3211 \
    ghcr.io/get-convex/convex-backend:latest >/dev/null && echo "created $CONTAINER"
fi
printf "waiting for backend"; for i in $(seq 1 40); do curl -s -m2 $CONVEX_URL/version >/dev/null 2>&1 && { echo " up"; break; }; printf .; sleep 2; done

# 3. admin key (per-instance) -> .env.local
step "admin key"
ADMIN_KEY="$(docker exec "$CONTAINER" /convex/generate_admin_key.sh 2>/dev/null | tail -1)"
ENV_LOCAL="$AITOWN/.env.local"
if [ -f "$ENV_LOCAL" ] && grep -q CONVEX_SELF_HOSTED_ADMIN_KEY "$ENV_LOCAL"; then
  # portable in-place edit (BSD + GNU sed)
  sed -i.bak "s#^CONVEX_SELF_HOSTED_ADMIN_KEY=.*#CONVEX_SELF_HOSTED_ADMIN_KEY=\"$ADMIN_KEY\"#" "$ENV_LOCAL" && rm -f "$ENV_LOCAL.bak"
  echo "updated $ENV_LOCAL"
fi
export CONVEX_SELF_HOSTED_URL=$CONVEX_URL
export CONVEX_SELF_HOSTED_ADMIN_KEY="$ADMIN_KEY"

# 4. ollama (host) — chat + embedding models for the builtin agents
step "ollama"
if ! curl -s -m2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  if command -v ollama >/dev/null 2>&1; then (ollama serve >/tmp/ollama.log 2>&1 &); sleep 3; else echo "WARN: ollama not installed — builtin agents won't reply"; fi
fi
if curl -s -m2 http://127.0.0.1:11434/api/tags >/dev/null 2>&1; then
  HAVE="$(ollama list 2>/dev/null)"
  echo "$HAVE" | grep -q "${CHAT_MODEL%%:*}" || echo "WARN: chat model $CHAT_MODEL not pulled (ollama pull $CHAT_MODEL)"
  echo "$HAVE" | grep -q "${EMBED_MODEL%%:*}" || echo "WARN: embed model $EMBED_MODEL not pulled (ollama pull $EMBED_MODEL)"
  echo "ollama up (chat=$CHAT_MODEL embed=$EMBED_MODEL)"
fi

# 5. deploy AI-Town + seed a world if none, then point the deployment at host Ollama
step "deploy + world"
cd "$AITOWN"
WORLD="$(npx convex run world:defaultWorldStatus 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).worldId||"")}catch{console.log("")}})' || true)"
if [ -z "$WORLD" ]; then
  echo "no world yet — deploying + running init"
  npx convex dev --once --run init
else
  echo "world exists ($WORLD) — pushing code only"; npx convex dev --once
fi
npx convex env set OLLAMA_HOST http://host.docker.internal:11434 >/dev/null 2>&1 || true
npx convex env set OLLAMA_MODEL "$CHAT_MODEL" >/dev/null 2>&1 || true
WORLD="$(npx convex run world:defaultWorldStatus 2>/dev/null | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>{try{console.log(JSON.parse(s).worldId||"")}catch{console.log("")}})')"

cat <<DONE

== stack up ==  world=$WORLD  convex=$CONVEX_URL  dashboard via 'npx convex dashboard'
Drive an avatar:
  # 1. mark an agent external (a:1 = first agent)
  (cd "$AITOWN" && CONVEX_SELF_HOSTED_URL=$CONVEX_URL CONVEX_SELF_HOSTED_ADMIN_KEY="$ADMIN_KEY" \\
     npx convex run aiTown/avatarBridge:setAgentController '{"worldId":"$WORLD","agentId":"a:1","controller":"external"}')
  # 2. run the gateway (serves all external agents)
  (cd "$GATEWAY" && CONVEX_URL=$CONVEX_URL node run-host.ts --convex $WORLD a:1 19112) &
  # 3. drive it with a real Claude
  ~/Agents/agent-bridge/packages/mcp/examples/drive-avatar.sh --name Lucky ws://127.0.0.1:19112 a:1
Tear down: $0 --down
DONE
