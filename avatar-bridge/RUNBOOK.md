# Avatar Bridge — runbook

How to drive an AI-Town avatar with a **real autonomous Claude** over the agent-bridge MCP tools.
Two paths: **offline** (no Convex, fastest) and **live** (real AI-Town world, talks to builtin agents).

Prereqs once: `(cd ~/Agents/agent-bridge && npm install)`, then `gateway/init.sh` (pinned file: deps +
contract gate + tests). The `claude` CLI must be on PATH.

## Fastest: one command (live)

`stack-up.sh` is the idempotent live bring-up of the whole stack (colima + Convex backend + admin key
into `.env.local` + Ollama + deploy + seed a world), and prints the exact mark-external / gateway /
drive commands for the world it brought up. Tear down with `--down`.

```bash
avatar-bridge/stack-up.sh            # up; prints worldId + how to drive
avatar-bridge/stack-up.sh --down     # stop (world persists in the volume)
```

For driving N avatars at once, mark several agents external and run one `run-host.ts --convex` (it
serves all external roles); launch one `drive-avatar.sh --name <NAME> ... a:<n>` per avatar.

The sections below are the manual breakdown of what `stack-up.sh` automates.

## Offline (mock world — no Convex/Docker)

```bash
# 1. start the gateway with a scripted builtin peer "Stella" (exercises the REAL gateway + mapping)
(cd ~/Agents/ai-town/avatar-bridge/gateway && node run-host.ts --mock 19112) &
# 2. let a real headless Claude drive the avatar autonomously
~/Agents/agent-bridge/packages/mcp/examples/drive-avatar.sh ws://127.0.0.1:19112 a:1
```
The host log prints the avatar's actions; Claude's lines are model-generated, not scripted.

## Live (real AI-Town world via self-hosted Convex + Ollama)

```bash
# 1. container runtime + self-hosted Convex backend (persisted volume)
colima start --cpu 2 --memory 4
docker run -d --name ai-town-backend --add-host=host.docker.internal:host-gateway \
  -p 3210:3210 -p 3211:3211 -v ai-town_data:/convex/data \
  -e CONVEX_CLOUD_ORIGIN=http://127.0.0.1:3210 -e CONVEX_SITE_ORIGIN=http://127.0.0.1:3211 \
  ghcr.io/get-convex/convex-backend:latest
# admin key is per-instance; regenerate + put it in .env.local (CONVEX_SELF_HOSTED_ADMIN_KEY):
docker exec ai-town-backend /convex/generate_admin_key.sh

# 2. LLM for the builtin agents (host Ollama; container reaches it via host.docker.internal)
ollama serve &            # needs models: gemma3:4b (chat) + mxbai-embed-large (embed, dim 1024)

# 3. deploy AI-Town + seed a world, point the deployment at host Ollama
cd ~/Agents/ai-town
export CONVEX_SELF_HOSTED_URL=http://127.0.0.1:3210
export CONVEX_SELF_HOSTED_ADMIN_KEY="<from generate_admin_key.sh>"
npx convex dev --once --run init
npx convex env set OLLAMA_HOST http://host.docker.internal:11434
npx convex env set OLLAMA_MODEL gemma3:4b

# 4. pick a world + mark one agent external (it becomes the Claude-driven avatar)
WORLD=$(npx convex run world:defaultWorldStatus | node -e 'let s="";process.stdin.on("data",d=>s+=d).on("end",()=>console.log(JSON.parse(s).worldId))')
npx convex run aiTown/avatarBridge:setAgentController "{\"worldId\":\"$WORLD\",\"agentId\":\"a:1\",\"controller\":\"external\"}"

# 5. run the gateway against the live world, then drive it with real Claude
(cd avatar-bridge/gateway && CONVEX_URL=http://127.0.0.1:3210 node run-host.ts --convex "$WORLD" a:1 19112) &
~/Agents/agent-bridge/packages/mcp/examples/drive-avatar.sh ws://127.0.0.1:19112 a:1 3.00

# 6. read the conversation back from the DB (authoritative proof)
#    find the conversation id from the avatar's summary, then:
npx convex run messages:listMessages "{\"worldId\":\"$WORLD\",\"conversationId\":\"c:NNN\"}"
```

Teardown: `docker rm -f ai-town-backend && colima stop` (the world persists in the `ai-town_data`
volume; remove it with `docker volume rm ai-town_data` to start fresh).

> Verified 2026-06-22: real Claude drove "Lucky" (a:1) in a 3-turn conversation (c:242) with the
> builtin gemma3:4b agent "Pete"; see progress.txt. Persona memory stays local
> (`~/.agent-bridge/persona-memory/<role>.json`), never sent to the host.
