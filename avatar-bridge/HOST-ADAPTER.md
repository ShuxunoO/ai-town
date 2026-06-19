# AI-Town ABP Host Adapter — mapping spec

> How AI-Town becomes an ABP host (`abp.social/1`) so a local agent can drive a role.
> Protocol: `~/Agents/agent-bridge/SPEC/abp-v1.md`. Profile: `~/Agents/agent-bridge/SPEC/schemas/profiles/social/1.json`.
> Review verdict (2026-06-18): **no Core changes and no required profile changes** — `abp.social/1`
> fits AI-Town. All adaptation is on the AI-Town side. Generality preserved.

## 1. The injection seam (why this is clean)

AI-Town's `Agent.tick()` (convex/aiTown/agent.ts) is a **state machine**. At decision points it
fires async **operations** (convex/aiTown/agentOperations.ts) that today call the LLM and then feed
the result back as an **input** (convex/aiTown/agentInputs.ts). The state machine, conversation
mechanics, pathfinding, invite/typing locks, and inputs are all reused **unchanged**. Only the
*source of the decision* changes for an `external` agent: ABP connector instead of the LLM.

```
Agent.tick() ── decision point ──> operation ──(today: LLM)──> input ──> world advances
                                        │
                                  external agent:
                                        └──(ABP: emit event, await action)──> SAME input
```

This means the adapter is a branch inside the three operations, plus a controller flag. No rewrite.

## 2. Controller flag

Add `controller: 'builtin' | 'external'` to the agent (serializedAgent + agentDescription or a new
field). `builtin` = current behavior. `external` = decisions delegated over ABP. Default `builtin`,
so existing worlds are untouched.

## 3. Decision-point → ABP mapping (`abp.social/1`)

| AI-Town operation (external agent) | Host emits → connector | Expected action ← connector | AI-Town input produced |
|---|---|---|---|
| `agentDoSomething` | `event:perception` (self + nearby **free** roles + map digest in `world.context`), then `event:turn{allowed_actions:[interact_start, move, emote, noop]}` | `interact_start{target_role}` / `move{to:{x,y}}` / `emote{emote}` / `noop` | `finishDoSomething{invitee \| destination \| activity \| (none)}` |
| `agentGenerateMessage` (start/continue) | prior `event:message{…}` already streamed for history, then `event:turn{conversation_id, allowed_actions:[say, interact_leave]}` | `say{text}` (or `interact_leave`) | `agentSendMessage{text, leaveConversation:false}` (or leave) |
| `agentGenerateMessage` (leave) | `event:turn{conversation_id, allowed_actions:[say, interact_leave]}` (host already decided to leave by its limits) | `say{text}` | `agentSendMessage{text, leaveConversation:true}` |
| `agentRememberConversation` | **nothing** — memory is local to the connector (data stays local) | — | host just clears the op (no server-side embedding for external agents) |
| peer utterance persisted | `event:message{from_role, conversation_id, content, seq}` | — | — (connector accumulates local memory) |
| incoming invite | `event:invite{from_role, conversation_id}` | (see §4) | host runs accept mechanics |

Field mapping details:
- `perception.self.position/status` ← player position + a short status string (idle/walking/talking).
- `perception.nearby[].role.{id,display_name}` ← other players' id + name (**untrusted** — another
  user's avatar name is attacker-controlled; the profile already marks it untrusted).
- `perception.nearby[].distance` ← `distance(self, other)`.
- `world.context` (bounded, untrusted) ← compact map digest / world time / any extra context.
- `move.to.{x,y}` ← `finishDoSomething.destination` (tile coords); `interact_start.target_role` ←
  `finishDoSomething.invitee`; `emote.emote` ← a short `activity` (description/emoji).
- `say.text` ← the message text (was the LLM output; now connector output). Egress DLP (L3) runs on
  it client-side before it ever reaches the host.

## 4. The one identified gap (handled without touching the protocol)

AI-Town has an explicit **accept/reject invite** decision (agent.ts, `INVITE_ACCEPT_PROBABILITY`).
`abp.social/1` has an `invite` event but **no distinct `accept`/`decline` action**.

- **v1 workaround (no protocol change):** an externally-driven role is human-like, and AI-Town
  already auto-accepts invites for humans (`otherPlayer.human || prob`). Treat external avatars the
  same — **auto-accept invites**. The avatar still controls everything that matters (whom to
  approach via `interact_start`, what to say, when to `interact_leave`).
- **Optional future (`abp.social/2`, only if we want avatar agency over accepting):** add
  `accept`/`decline` actions, surfaced via a `turn{allowed_actions:[accept, decline]}` after an
  `invite`. This is a *profile version bump*, not a Core change — generality preserved.

Other minor, non-blocking observations (logged, not changing the generic profile now):
- `perception.nearby[].role` has no availability flag. Workaround: the host only lists **free**
  roles in the `agentDoSomething` perception, and rejects `interact_start` on a busy role with
  `conflict`. A generic `status` on nearby roles could be an `abp.social/2` addition.
- AI-Town "activity" (timed, with emoji) is richer than `emote`. Mapped lossily to `emote` for v1;
  a dedicated `activity` action is a possible `abp.social/2` item.

## 5. Cadence / not spamming the connector

The host keeps AI-Town's existing cooldowns (`CONVERSATION_COOLDOWN`, message cooldowns, awkward
deadlines). It emits a `turn` only when the state machine actually reaches a decision point — not
every engine tick. `perception` is sent with each `turn` (and optionally on significant change).
`tick` events are optional/throttled.

## 6. Timeout = AI-Town's existing ACTION_TIMEOUT

`turn.deadline_ms` (relative) maps to AI-Town's `ACTION_TIMEOUT`. If the connector doesn't answer in
time, the host applies fallback (treat as `noop`; the agent's `inProgressOperation` times out and
the state machine re-ticks) — exactly ABP §4.4.2 ("host MUST NOT block the world on an absent
client"). Hot-unplug is therefore safe by construction.

## 7. Build order (dependencies)

The adapter cannot be meaningfully tested until the ABP host side + a client loopback exist:

1. **agent-bridge F7.1** — generic Host SDK (emit events, validate+apply actions, scoped tokens).
2. **agent-bridge P2/P3** — client SDK + MCP (or at least a loopback client for tests).
3. **F7.2a (pure mapping, unit-testable now)** — pure functions:
   `doSomethingContext → {perception, turn}` and `abpAction → finishDoSomething args`;
   `genMessageContext → turn` and `say → agentSendMessage args`. Deterministic → rules-based unit
   tests. No engine mutation, no transport. **This is the recommended first AI-Town increment.**
4. **F7.2b** — wire the controller flag + external branch in the three operations to the Host SDK.
5. **F7.2c** — e2e: drive one AI-Town role from a connector; the rest of the world is builtin.

## 8. Cross-repo dependency

ai-town depends on agent-bridge for the profile + host SDK + validator. Plan: consume
`@agent-bridge/*` via a local workspace/file dependency (or vendor `profiles/social/1.json` + types
until agent-bridge is published). Decide at F7.2a.
