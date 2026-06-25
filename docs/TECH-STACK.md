# AI Town — Technical Reference

A complete, code-grounded reference for how AI Town is built: the stack, the simulation engine,
the map pipeline, how characters are generated, how paths are planned, conversations, memory, the
LLM layer, and the frontend. Paths are relative to the repo root. Constants live in
`convex/constants.ts`; per-character tunables in `data/characters.ts`.

## Table of contents
1. [Stack at a glance](#1-stack-at-a-glance)
2. [Repository layout](#2-repository-layout)
3. [The simulation engine](#3-the-simulation-engine-tick--step--inputs)
4. [World & data model](#4-world--data-model)
5. [Maps — how the map is made](#5-maps--how-the-map-is-made)
6. [Characters — how they are generated](#6-characters--how-they-are-generated)
7. [Agent cognition loop](#7-agent-cognition-loop)
8. [Pathfinding & movement](#8-pathfinding--movement)
9. [Conversations](#9-conversations)
10. [Memory system](#10-memory-system)
11. [LLM layer](#11-llm-layer)
12. [Frontend rendering & historical-time replay](#12-frontend-rendering--historical-time-replay)
13. [Historical compression](#13-historical-compression)
14. [Runtime, scheduling & deploy](#14-runtime-scheduling--deploy)
15. [Avatar Bridge (external-controlled agents)](#15-avatar-bridge-external-controlled-agents)
16. [Key constants](#16-key-constants)

---

## 1. Stack at a glance

| Layer | Technology | Notes |
|---|---|---|
| Language | **TypeScript** (5.1) | Backend (Convex functions) + frontend share types. Map/sprite data is plain JS/TS modules. |
| Backend / DB / runtime | **Convex** (^1.41) | Serverless reactive DB + functions (queries/mutations/actions) + scheduler + vector search + crons. The simulation runs as scheduled Convex actions; the DB is the source of truth and the reactivity layer for the client. |
| Game engine | **Custom tick/step simulator** | `convex/engine/` (generic) + `convex/aiTown/` (the AI Town game). Not an off-the-shelf engine. |
| Frontend | **React 18** + **Pixi.js 7** (`@pixi/react`, `pixi-viewport`, `@pixi/sound`) | 2D pixel rendering of a tilemap + sprites; reactive to Convex queries. |
| Build / dev | **Vite 4** (frontend), `convex dev` (backend), **Tailwind** + PostCSS, **ESLint**/**Prettier**, **Jest** (ts-jest) | `npm run dev` runs `convex dev` + `vite` in parallel. |
| LLM | **Ollama** (default) / OpenAI / Together.ai / any OpenAI-compatible | Chat completions + embeddings, provider-agnostic wrapper (`convex/util/llm.ts`). |
| Auth (optional) | **Clerk** (`@clerk/clerk-react`) | For human players; optional. |
| Music (optional) | **Replicate** (MusicGen) | Background music generation. |
| Deploy | Convex (cloud or self-hosted via Docker), **Vercel** (frontend), **Fly.io** (`fly/`) | Self-hosted Convex backend image `ghcr.io/get-convex/convex-backend`. |

**Mental model:** the world is **one `worlds` document** holding all players/agents/conversations.
A Convex action repeatedly "steps" the world forward (`runStep`), each step simulates many 16 ms
ticks, applies queued inputs, and writes back a diff. The client subscribes to the world and
**replays** the recent past smoothly using compressed position-history buffers.

---

## 2. Repository layout

```
convex/                 # Backend (Convex functions + the simulation)
  engine/               # GENERIC tick/step engine, decoupled from AI Town
    abstractGame.ts     #   AbstractGame: the runStep/tick loop, input queue, generation numbers
    historicalObject.ts #   per-object numeric-field history + compression (smooth client replay)
  aiTown/               # THE GAME (AI Town rules on top of the engine)
    game.ts             #   Game extends AbstractGame: tick order, world (de)serialization, saveDiff
    world.ts            #   World aggregate (players/agents/conversations) packed into one doc
    main.ts             #   runStep action + self-scheduling loop; createEngine
    inputs.ts/inputHandler.ts/insertInput.ts  # the input (command) system
    player.ts / playerDescription.ts          # player entity + human-readable description
    agent.ts / agentDescription.ts / agentInputs.ts / agentOperations.ts  # agent brain
    conversation.ts / conversationMembership.ts # conversation lifecycle
    movement.ts / location.ts                  # A* pathfinding + movement integration
    worldMap.ts                                # tilemap representation
    avatarBridge.ts                            # external-controlled agents (ABP)
    schema.ts                                  # AI Town tables/validators
  agent/                # Agent "mind": LLM conversation + memory
    conversation.ts     #   start/continue/leave message generation (prompts)
    memory.ts           #   memory stream: embed, store, rank/retrieve, reflect
    embeddingsCache.ts  #   cache embeddings by text hash
  util/                 # llm.ts, geometry.ts, minheap.ts, compression.ts, FastIntegerCompression.ts, ...
  constants.ts          # all simulation tunables
  init.ts               # seed a default world + create agents
  crons.ts              # stop-inactive / restart-dead / vacuum jobs
  schema.ts             # top-level table registry

data/                   # Static content
  gentle.js             # the shipped map (generated; bg/object tile layers + dims + animated sprites)
  convertMap.js         # Tiled JSON -> gentle.js converter
  characters.ts         # agent personas (Descriptions) + sprite sheets (characters) + movementSpeed
  spritesheets/ f1..f8, p1, p2   # per-character sprite sheet definitions
  animations/           # animated tile JSONs (campfire, waterfall, windmill, ...)

src/                    # Frontend (React + Pixi)
  components/           # Game, PixiGame, PixiStaticMap, PixiViewport, Player, Character, Messages, ...
  hooks/                # serverGame, useHistoricalTime, useHistoricalValue, useWorldHeartbeat, sendInput
public/assets/          # tilesets + sprite PNGs (gentle-obj.png, 32x32folk.png, ...)
avatar-bridge/          # ABP host adapter + gateway (drive a character with an external agent)
```

---

## 3. The simulation engine (tick / step / inputs)

The engine is **generic** (`convex/engine/abstractGame.ts`) and AI Town subclasses it
(`convex/aiTown/game.ts`).

### Time model
- **Tick** = the smallest simulation increment. `tickDuration = 16 ms` (≈60 Hz).
- **Step** = one server commit. `stepDuration = 250 ms` → each step simulates ~16 ticks, then
  writes one diff to the DB. (Originally 1000 ms; lowered to 250 ms so player/agent inputs apply ~4×
  sooner — see the comment in `aiTown/game.ts:48`.)
- `maxTicksPerStep = 600`, `maxInputsPerStep = 32`.

### `runStep` (the loop) — `engine/abstractGame.ts:22`
1. Load unprocessed **inputs** since `engine.processedInputNumber` (up to `maxInputsPerStep`).
2. From `lastStepTs`, advance `currentTs` one `tickDuration` at a time:
   - drain all inputs whose `received <= currentTs` and feed them to `handleInput`,
   - call `tick(currentTs)`,
   - stop when `currentTs` reaches "now" or `maxTicksPerStep` is hit.
3. Commit: bump `generationNumber`, set `processedInputNumber`/`currentTime`, persist via `saveStep`.

### Inputs (event-sourced commands) — `engine/abstractGame.ts:133`, `aiTown/inputs.ts`
Every change to the world is an **input** appended to the `inputs` table (`engineInsertInput`), with a
monotonic `number`. Inputs are the only way to mutate the world; `handleInput` routes by name to a
handler (`aiTown/inputs.ts`, `aiTown/agentInputs.ts`). Examples: `join`, `leave`, `moveTo`,
`startConversation`, `sendMessage`, `createAgent`, `finishDoSomething`, `agentSendMessage`. Each input
records a `returnValue` (`ok`/`error`) when processed — that is how the client/agents learn the result.

### Optimistic concurrency
`engine.generationNumber` guards every commit (`loadEngine` checks it; `applyEngineUpdate` rejects a
stale or time-reversing update). This makes the self-scheduled step loop safe against overlap.

### `Game.tick` order — `aiTown/game.ts:180`
Per tick, in order: `player.tick` → `player.tickPathfinding` → `player.tickPosition` →
`conversation.tick` → `agent.tick`, then each player's location is appended to its
`HistoricalObject` buffer. `beginStep` snapshots all player locations at the start of a step.

### Saving — `aiTown/game.ts:209` (`takeDiff` / `saveDiff`)
`takeDiff` packs the per-player compressed history buffers + the serialized world + queued
`agentOperations`. `saveDiff` archives newly-deleted players/conversations/agents (into `archived*`
tables, plus a `participatedTogether` edge per conversation pair), replaces the world doc, updates the
description/map tables if changed, and finally **launches the queued agent operations** (async LLM work).

---

## 4. World & data model

The world is **one document** (`worlds`) that embeds the live entities, kept small so the whole world
is one reactive read. Heavy/append-only data lives in side tables.

`World` aggregate (`aiTown/world.ts`, packed into the `worlds` doc):
- `nextId` — monotonic allocator for `p:N` / `a:N` / `c:N` game ids (`aiTown/ids.ts`).
- `players[]`, `agents[]`, `conversations[]` — the live entities (see below).
- `historicalLocations?` — per-player compressed position buffers for the current step.

Main tables (`convex/schema.ts`, `aiTown/schema.ts`, `engine/schema.ts`):

| Table | Holds |
|---|---|
| `worlds` | the single world aggregate (players/agents/conversations) |
| `worldStatus` | `worldId`, `engineId`, `isDefault`, `status` (`running`/`stoppedByDeveloper`/`inactive`), `lastViewed` |
| `engines` | `currentTime`, `lastStepTs`, `processedInputNumber`, `running`, `generationNumber` |
| `inputs` | event log: `engineId`, `number`, `name`, `args`, `received`, `returnValue` (index `byInputNumber`) |
| `maps` | the tilemap (see §5): `width/height`, `tileSetUrl`, `tileSetDimX/Y`, `tileDim`, `bgTiles`, `objectTiles`, `animatedSprites` |
| `playerDescriptions` | `worldId`, `playerId`, `name`, `character` (sprite id), `description` |
| `agentDescriptions` | `worldId`, `agentId`, `identity`, `plan`, `controller` (`builtin`/`external`) |
| `memories` | `playerId`, `description`, `embeddingId`, `importance`, `lastAccess`, `data` (conversation/reflection/…) |
| `memoryEmbeddings` | `playerId`, `embedding` (vector index; dimension = provider's, e.g. 1024 for Ollama) |
| `messages` | conversation transcript: `worldId`, `conversationId`, `author`, `text`, `messageUuid` |
| `archivedPlayers` / `archivedConversations` / `archivedAgents` | snapshots of deleted entities |
| `participatedTogether` | conversation graph edges (`player1`, `player2`, `conversationId`, `ended`) — used for "last talked" |
| `actionRequests` | Avatar Bridge: pending decisions for external-controlled agents (see §15) |

Player entity (`aiTown/player.ts`): `id`, `human?`, `pathfinding?`, `activity?`, `lastInput`,
`position`, `facing`, `speed`. Agent entity (`aiTown/agent.ts`): `id`, `playerId`,
`inProgressOperation?`, `lastConversation`, `lastInviteAttempt`, `toRemember?`.

---

## 5. Maps — how the map is made

### Representation — `aiTown/worldMap.ts`
A map is a **multi-layer tilemap**:
- `width`, `height` — size in tiles.
- `tileSetUrl`, `tileSetDimX/Y` — the tileset PNG and its pixel size; `tileDim` — tile size in px (32).
- `bgTiles: number[][][]` — background **layers**; `bgTiles[layer][x][y]` = tile index into the tileset
  (or `-1` for empty).
- `objectTiles: number[][]` (per layer) — foreground/object tiles; **doubles as the collision layer**:
  a non-`-1` entry at `[x][y]` means that tile is blocked (see §8).
- `animatedSprites[]` — looping animated overlays (`{x,y,w,h,sheet,animation,layer}`), e.g. waterfall,
  windmill, campfire (defs in `data/animations/`).

### Authoring pipeline (Tiled → game)
1. Draw the map in **Tiled**, export to JSON.
2. `node data/convertMap.js <tiled.json> <tilesetAssetPath> <tilesetPxW> <tilesetPxH>`
   (`data/convertMap.js`): reads the Tiled JSON, and for each layer converts Tiled's 1-D **row-major**
   array into the engine's `[x][y]` arrays, subtracting 1 (Tiled `0` = empty → `-1`). Emits a JS module
   `converted-map.js` exporting `tilesetpath`, `tiledim`, `tilesetpxw/h`, one `const` per layer, and
   `mapwidth`/`mapheight`.
3. The shipped map is `data/gentle.js` (produced this way): **45 × 32 tiles**, `tiledim = 32`, tileset
   `/ai-town/assets/gentle-obj.png` (1440 × 1024). It exports `bgtiles`, `objmap`, `animatedsprites`,
   and dims (`mapwidth = bgtiles[0].length`, `mapheight = bgtiles[0][0].length`).
4. `convex/init.ts` inserts this into the `maps` table when seeding a world (mapping
   `bgtiles→bgTiles`, `objmap→objectTiles`, etc.).

> Note: `convertMap.js` currently emits an empty `animatedsprites` (a TODO); animated overlays in
> `gentle.js` were added by hand. A level editor exists: `npm run le` (`src/editor/`).

---

## 6. Characters — how they are generated

### Definitions — `data/characters.ts`
- `Descriptions[]` — the **personas**. Each: `{ name, character, identity, plan }`, where `character`
  is a sprite-sheet id and `identity`/`plan` are the personality + goal prompts fed to the LLM.
  Shipped (uncommented) set: **Lucky (f1), Bob (f4), Stella (f6), Alice (f3), Pete (f7)** — extra
  personas (Alex, Kurt, Kira) are commented out.
- `characters[]` — the **sprite sheets**: `{ name: 'f1'…'f8', textureUrl, spritesheetData, speed }`
  (animation `speed = 0.1`). Sprite data lives in `data/spritesheets/fN.ts`.
- `movementSpeed = 0.75` — world movement speed in **tiles per second** (distinct from sprite anim speed).

### Generation flow
1. `convex/init.ts` (`npm run dev` runs `convex dev --run init`): creates the default world + engine +
   map if absent, then enqueues one **`createAgent`** input per `Descriptions` entry
   (`init.ts:31`). `numAgents` can override the count.
2. `createAgent` handler (`aiTown/agentInputs.ts`): reads `Descriptions[descriptionIndex]`, calls
   `Player.join(...)` to instantiate the player (allocates `p:N`, picks a non-blocked spawn position,
   sets the sprite `character` + a `playerDescription`), allocates the agent `a:N`, and writes the
   `agentDescription` (`identity`, `plan`, `controller: 'builtin'`).
3. Humans join via the `join` input (`MAX_HUMAN_PLAYERS = 8`); a human player is the same `Player`
   entity with `human` set and no agent brain.

---

## 7. Agent cognition loop

The "brain" is a **state machine** (`Agent.tick`, `aiTown/agent.ts`) that fires **async operations**
(LLM work) and feeds results back as inputs. It never blocks the tick.

`Agent.tick(game, now)` decision order:
1. If an `inProgressOperation` is running and within `ACTION_TIMEOUT` (120 s) → wait. If it timed out →
   clear it.
2. If free (not conversing, not doing an activity, idle or done moving) → schedule **`agentDoSomething`**.
3. If `toRemember` is set (just left a conversation) → schedule **`agentRememberConversation`**.
4. If invited to a conversation → accept with `INVITE_ACCEPT_PROBABILITY` (0.8), else reject
   (humans are auto-accepted).
5. If `walkingOver` → walk toward the partner (to the **midpoint** if farther than `MIDPOINT_THRESHOLD`
   = 4 tiles, else directly); enter `participating` within `CONVERSATION_DISTANCE` (1.3).
6. If `participating` → drive the conversation: send the **start** message (initiator), or after
   cooldown a **continue** message, or a **leave** message when `MAX_CONVERSATION_DURATION` (10 min)
   or `MAX_CONVERSATION_MESSAGES` (8) is exceeded.

### Operations (async work) — `agentOperations.ts`, scheduled via `game.scheduleOperation`
Operations are launched by `saveDiff` (`runAgentOperation`) and run as Convex **actions** (can call
the LLM / do IO), then post their result back through an input (`finishDoSomething`,
`agentSendMessage`, …):
- **`agentDoSomething`** — pick the next thing: invite a nearby free player to talk, wander to a random
  destination, or do an `ACTIVITY` (reading/daydreaming/gardening). Returns `{invitee? | destination? |
  activity?}` → `finishDoSomething`.
- **`agentGenerateMessage`** — generate the next utterance (start/continue/leave) via the LLM (§11) →
  `agentSendMessage`.
- **`agentRememberConversation`** — summarize + score + embed the conversation into memory (§10).

> For agents marked `controller: 'external'`, steps 2–3 instead **enqueue an `actionRequest`** for an
> outside driver rather than calling the server LLM — see §15.

---

## 8. Pathfinding & movement

### A* — `aiTown/movement.ts:57` (`findRoute`)
Grid-based **A\*** over tile coordinates:
- **Frontier**: a binary `MinHeap` (`util/minheap.ts`) ordered by `cost = length + remaining`, where
  `length` = distance travelled (g) and `remaining = manhattanDistance(pos, destination)` (h).
- **Neighbors**: 4-directional grid moves; if the start isn't grid-aligned it first snaps horizontally/
  vertically to grid points (preserving `facing`).
- **`blocked(...)`** (`movement.ts:164`): a tile is blocked if out of bounds, any `objectTiles` layer is
  non-`-1` there, or another player is within `COLLISION_THRESHOLD` (0.75). `minDistances[y][x]` keeps
  the best cost seen per tile (closed-set pruning).
- If the destination is unreachable, it returns the **best partial** path (closest reachable tile) so
  agents still make progress.
- Output: a dense path of `{position, t, facing}` (where `t` is the projected arrival time at
  `movementSpeed = 0.75 tiles/s`), then **compressed** (`compressPath`, `util/geometry.ts`) into
  straight-line segments.

### Movement integration
- `movePlayer` (`movement.ts:25`) validates the destination is integral, refuses movement while
  `participating` in a conversation (unless `allowInConversation`), and sets
  `player.pathfinding = { destination, started, state: 'needsPath' }`.
- Each tick, `player.tickPathfinding` computes/refreshes the route (bounded by
  `MAX_PATHFINDS_PER_STEP` = 16 per step; retries after `PATHFINDING_BACKOFF`, gives up after
  `PATHFINDING_TIMEOUT` = 60 s) and `player.tickPosition` advances the player along it and updates
  `facing`/`speed`. The client mirrors `blocked()` for instant local prediction (§12).

---

## 9. Conversations

Lifecycle (`aiTown/conversation.ts`, `conversationMembership.ts`):
1. **Invite** — `Conversation.start`: creator → `walkingOver`, invitee → `invited`.
   `INVITE_TIMEOUT` = 60 s.
2. **Walk together** — both path toward the midpoint; on arrival within `CONVERSATION_DISTANCE` (1.3)
   they stop, snap to adjacent tiles, face each other, and both become `participating`.
3. **Participating** — members exchange `messages`; `isTyping` guards against double-talk
   (`TYPING_TIMEOUT` 15 s); `MESSAGE_COOLDOWN` 2 s between messages.
4. **Leave** — on `MAX_CONVERSATION_DURATION` (10 min) / `MAX_CONVERSATION_MESSAGES` (8) / an explicit
   leave, the conversation is deleted; both members get `lastConversation = now` and
   `toRemember = conversationId` (→ memory). Cooldowns: `CONVERSATION_COOLDOWN` 15 s (anyone),
   `PLAYER_CONVERSATION_COOLDOWN` 60 s (same pair).

Membership status union: `{kind:'invited'} | {kind:'walkingOver'} | {kind:'participating', started}`.
Conversation fields: `id`, `creator`, `created`, `isTyping?`, `lastMessage?`, `numMessages`,
`participants: Map<playerId, membership>`.

---

## 10. Memory system

A vector-backed **memory stream** per player (`convex/agent/memory.ts`, `agent/schema.ts`).

### Storage
- `memories`: `{ playerId, description, embeddingId, importance (0–9), lastAccess, data }` where `data`
  tags the kind: `conversation` (`{conversationId, playerIds}`), `reflection`
  (`{relatedMemoryIds}`), etc.
- `memoryEmbeddings`: `{ playerId, embedding }` with a Convex **vector index**; dimension matches the
  provider (1024 Ollama/mxbai, 1536 OpenAI, 768 Together).
- `embeddingsCache.ts` caches embeddings by text hash to avoid recomputing.

### Retrieval scoring — `searchMemories` / `rankAndTouchMemories`
1. Vector search by the query embedding, filtered to `playerId`, **over-fetched 10×**
   (`NUM_MEMORIES_TO_SEARCH` = 3 → fetch ~30).
2. Score each candidate on three axes, normalize each to [0,1], and sum:
   - **relevance** = vector similarity score,
   - **importance** = stored `importance` (0–9, LLM-assigned),
   - **recency** = `0.99 ^ floor((now − lastAccess) / 3.6e6)` (≈ exponential decay per hour).
3. Sort by the summed score, return the top `n`, and bump `lastAccess` (throttled to once per
   `MEMORY_ACCESS_THROTTLE` = 300 s).

This is the same recency + importance + relevance idea as the "Generative Agents" paper.

### Writing & reflection
- After a conversation, `rememberConversation` asks the LLM for a first-person summary, an
  **importance** score (0–9), embeds the summary, and inserts a `conversation` memory.
- **Reflection** (`reflectOnMemories`): when accumulated importance crosses a threshold, the agent
  retrieves its top memories, asks the LLM to infer a few **high-level insights**, and stores those as
  `reflection` memories (which link back to the source memory ids).

---

## 11. LLM layer

Provider-agnostic, OpenAI-compatible wrapper — `convex/util/llm.ts`.

### Providers & config (env-driven; set on the Convex deployment)
| Provider | Chat default | Embedding default (dim) | Base URL |
|---|---|---|---|
| **Ollama** (default) | `OLLAMA_MODEL` = `llama3` | `OLLAMA_EMBEDDING_MODEL` = `mxbai-embed-large` (1024) | `OLLAMA_HOST` = `http://127.0.0.1:11434` |
| OpenAI | `OPENAI_CHAT_MODEL` = `gpt-4o-mini` | `text-embedding-ada-002` (1536) | `https://api.openai.com` |
| Together.ai | `TOGETHER_CHAT_MODEL` = Llama-3-8b | m2-bert (768) | together API |
| Custom | `LLM_MODEL` | `LLM_EMBEDDING_MODEL` | `LLM_API_URL` (+ `LLM_API_KEY`) |

The active provider is chosen from env (`LLM_PROVIDER`/keys); `EMBEDDING_DIMENSION` must match the
embedding model (the schema's vector index is sized to it). `detectMismatchedLLMProvider()` warns on
mismatch at init.

### Calls
- `chatCompletion(...)` → `POST {url}/v1/chat/completions` with `{model, messages, temperature,
  max_tokens, stop}`; retries with backoff on 429/5xx; returns `choices[0].message.content`.
- `fetchEmbedding(text)` → `POST {url}/v1/embeddings` → `data[0].embedding`.

### Conversation prompts — `convex/agent/conversation.ts`
- **start** — system prompt = persona `identity` + `plan` + retrieved memories (relevance-ordered) +
  "last talked" context; embeds `"{name} is talking to {other}"` to fetch memories; `max_tokens` 300;
  stop words = the other speaker's prefix.
- **continue** — embeds `"What do you think about {other}?"`, includes the running transcript, instructs
  brevity ("≤ 200 chars, don't greet again").
- **leave** — a short, polite exit; no memory search.

---

## 12. Frontend rendering & historical-time replay

The simulation commits every 250 ms, but the world moves continuously. The client **buffers** server
updates and **replays the recent past** so motion is smooth (rather than teleporting per step).

### Reactive world — `src/hooks/serverGame.ts`
Subscribes to `world:worldState` (the world doc + entities) and `world:gameDescriptions`
(player/agent descriptions + map); parses them into `World` / `WorldMap` / descriptions, memoized.

### Time manager — `src/hooks/useHistoricalTime.ts`
- Tracks the engine's step **intervals** `{startTs, endTs}` as they arrive.
- `historicalServerTime(now)` returns a **delayed** playback clock, adjusting rate to keep a healthy
  buffer: slow to **0.8×** if buffer < `SOFT_MIN` (120 ms), speed to **1.2×** if > `SOFT_MAX` (400 ms),
  hard catch-up past `MAX_SERVER_BUFFER_AGE` (500 ms). Old intervals are trimmed.

### Value interpolation — `src/hooks/useHistoricalValue.ts`
Unpacks a player's compressed location history (§13) and, given the playback time, returns the field
values (`x`, `y`, `dx`, `dy`) **as of that time** — overlaying them on the current value. This is what
makes characters glide between tiles.

### Pixi — `PixiGame.tsx`, `PixiStaticMap.tsx`, `PixiViewport.tsx`, `Player.tsx`, `Character.tsx`
- `PixiStaticMap` draws the tile layers from the `WorldMap` (+ animated sprites); `PixiViewport`
  (pixi-viewport) gives zoom/pan and a "locate me" camera.
- `Player`/`Character` render a sprite at the interpolated `position`, flip by `facing.dx`, and play
  walk vs idle by `speed`. For the **local human**, `PixiGame` runs a `requestAnimationFrame`
  client-side **prediction** loop (mirroring the server's `blocked()` collision) so keyboard/click
  movement is instant, then reconciles to the authoritative server position. Dev hook: `window.__aitown`.
- `useWorldHeartbeat` periodically marks the world active (so it isn't reaped, see §14).

---

## 13. Historical compression

To replay smoothly without shipping a sample per tick, each player's numeric location fields are
delta/RLE/varint-compressed per step — `convex/engine/historicalObject.ts` +
`util/compression.ts` + `util/FastIntegerCompression.ts`.

- A `HistoricalObject` tracks a fixed set of numeric **fields** with a per-field `precision` (bits of
  fractional resolution); location fields are `x, y` and facing `dx, dy` (`aiTown/location.ts`).
- Each tick `update(now, data)` appends `{time, value}` samples (a sample holds the value up to its
  `time`).
- `pack()` per field: **quantize** (`× 2^precision`, floor) → **delta-encode** → **run-length encode**
  → **variable-byte integer compress** (zigzag for signed). Output is one `ArrayBuffer` stored on the
  world's `historicalLocations`.
- The client reverses this (`unpackSampleRecord`) and steps through samples by playback time.

This keeps each step's history payload to a few KiB even for many players.

---

## 14. Runtime, scheduling & deploy

### Self-scheduling loop — `aiTown/main.ts`
`runStep` is an internal **action** that loads the game, runs `AbstractGame.runStep` for up to
`ENGINE_ACTION_DURATION` (30 s), saves the diff, and **schedules the next `runStep`** (`scheduler.
runAfter(0, …)`), guarded by `generationNumber`. This is the heartbeat that keeps the world ticking
on the server with no client connected. `createEngine` sets up the engine doc.

### Crons — `convex/crons.ts`
- **stop inactive worlds** — if no one viewed/heartbeat'd within `IDLE_WORLD_TIMEOUT` (5 min), pause.
- **restart dead worlds** — every ~minute, resume a world whose step loop died.
- **vacuum** — delete memories/embeddings/inputs older than `VACUUM_MAX_AGE` (14 days), in
  `DELETE_BATCH_SIZE` (64) batches.

`useWorldHeartbeat` (client) and `world:heartbeatWorld` (mutation) keep an open world "alive".

### Deploy
- **Convex** backend: cloud (`convex dev`/`deploy`) or **self-hosted** via Docker
  (`docker-compose.yml` → `ghcr.io/get-convex/convex-backend`, ports 3210/3211; admin key via the
  container's `generate_admin_key.sh`).
- **Frontend**: Vite build → Vercel (`vercel.json`) or any static host; `VITE_CONVEX_URL` points at the
  backend.
- **Fly.io**: `fly/` + `Dockerfile`.

---

## 15. Avatar Bridge (external-controlled agents)

Lets a **local AI agent drive a character** as an avatar instead of the server LLM (built in
`avatar-bridge/`, protocol in the sibling `agent-bridge` repo). Summary:
- `agentDescriptions.controller = 'builtin' | 'external'`. For `external` agents, the agent state
  machine **enqueues an `actionRequest`** (`do_something` / `generate_message`) into the
  `actionRequests` table instead of calling the LLM.
- A **gateway** (`avatar-bridge/gateway`, embeds `@agent-bridge/host`) subscribes to pending
  `actionRequests`, maps them to the **abp.social/1** protocol (perception + turn events), relays the
  external agent's decision, and posts it back via `submitExternalAction` — which maps to the same
  engine inputs (`finishDoSomething` / `agentSendMessage`) the LLM path produces.
- The rest of the world (state machine, conversation mechanics, pathfinding) is reused unchanged; only
  the *source of the decision* differs. See `avatar-bridge/HOST-ADAPTER.md` and `RUNBOOK.md`.

---

## 16. Key constants

From `convex/constants.ts` (and `data/characters.ts`):

| Constant | Value | Meaning |
|---|---|---|
| `tickDuration` | 16 ms | simulation tick (in `aiTown/game.ts`) |
| `stepDuration` | 250 ms | server commit interval (`aiTown/game.ts`) |
| `maxTicksPerStep` / `maxInputsPerStep` | 600 / 32 | per-step bounds |
| `movementSpeed` | 0.75 tiles/s | character speed (`data/characters.ts`) |
| `COLLISION_THRESHOLD` | 0.75 | player–player collision radius |
| `CONVERSATION_DISTANCE` | 1.3 | distance to begin talking |
| `MIDPOINT_THRESHOLD` | 4 | walk-to-midpoint vs walk-direct |
| `MAX_PATHFINDS_PER_STEP` | 16 | pathfinding budget per step |
| `PATHFINDING_TIMEOUT` / `_BACKOFF` | 60 s / 1 s | give-up / retry |
| `INVITE_ACCEPT_PROBABILITY` | 0.8 | agent accepts an invite |
| `INVITE_TIMEOUT` | 60 s | wait for an invite |
| `AWKWARD_CONVERSATION_TIMEOUT` | 60 s | wait before jumping in |
| `MAX_CONVERSATION_DURATION` / `_MESSAGES` | 10 min / 8 | when to leave |
| `MESSAGE_COOLDOWN` / `TYPING_TIMEOUT` | 2 s / 15 s | message pacing |
| `CONVERSATION_COOLDOWN` / `PLAYER_CONVERSATION_COOLDOWN` | 15 s / 60 s | re-engage cooldowns |
| `ACTIVITY_COOLDOWN` | 10 s | between idle activities |
| `NUM_MEMORIES_TO_SEARCH` | 3 (10× over-fetch) | memories per decision |
| `ACTION_TIMEOUT` | 120 s (dev) / 60 s | async operation fallback |
| `ENGINE_ACTION_DURATION` | 30 s | per `runStep` action budget |
| `IDLE_WORLD_TIMEOUT` / `WORLD_HEARTBEAT_INTERVAL` | 5 min / 60 s | reap idle worlds |
| `VACUUM_MAX_AGE` | 14 days | memory/input retention |
| `MAX_HUMAN_PLAYERS` | 8 | humans per world |

---

*This document was generated from a direct read of the codebase (engine, aiTown, agent, util, data,
src). For the high-level pitch see `README.md` / `ARCHITECTURE.md`; for the avatar-bridge see
`avatar-bridge/`.*
