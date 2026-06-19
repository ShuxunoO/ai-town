import { test } from "node:test";
import assert from "node:assert/strict";
import { WssTransport, Keypair, pair, Driver } from "@agent-bridge/client";
import { ProfileLoader } from "@agent-bridge/validator";
import { Gateway, requestToEvents, actionToEngine } from "../src/index.ts";
import type { EngineAdapter, DecisionRequest, EngineAction } from "../src/index.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(p: () => boolean, ms = 3000) {
  const start = Date.now();
  while (!p()) {
    if (Date.now() - start > ms) throw new Error("waitUntil timed out");
    await sleep(15);
  }
}

/** Mock AI-Town engine: lets the test push decision requests and records submitted actions. */
class MockEngine implements EngineAdapter {
  #cb?: (req: DecisionRequest) => void;
  readonly submitted: { roleId: string; requestId: string; action: EngineAction }[] = [];
  roles() {
    return [{ id: "avatar-1", display_name: "Avatar" }];
  }
  onRequest(cb: (req: DecisionRequest) => void) {
    this.#cb = cb;
  }
  submit(roleId: string, requestId: string, action: EngineAction) {
    this.submitted.push({ roleId, requestId, action });
  }
  push(req: DecisionRequest) {
    this.#cb?.(req);
  }
}

// --- pure mapping unit tests (no network) ---

test("requestToEvents maps do_something -> perception + turn(interact_start/move/emote/noop)", () => {
  const evs = requestToEvents({ id: "r", roleId: "a", kind: "do_something", perception: { self: { position: { x: 0, y: 0 }, status: "idle" }, nearby: [] } });
  assert.equal(evs[0].kind, "perception");
  assert.equal(evs[1].kind, "turn");
  assert.equal((evs[1].data as any).conversation_id, undefined);
  assert.deepEqual((evs[1].data as any).allowed_actions, ["interact_start", "move", "emote", "noop"]);
});

test("requestToEvents maps generate_message -> turn(say/interact_leave) with conversation_id", () => {
  const evs = requestToEvents({ id: "r", roleId: "a", kind: "generate_message", conversationId: "c9", perception: { self: { position: { x: 0, y: 0 }, status: "talking" }, nearby: [] } });
  assert.equal((evs[1].data as any).conversation_id, "c9");
  assert.deepEqual((evs[1].data as any).allowed_actions, ["say", "interact_leave"]);
});

test("actionToEngine maps each ABP action to an AI-Town engine action", () => {
  assert.deepEqual(actionToEngine("say", { conversation_id: "c", text: "hi" }), { type: "say", conversationId: "c", text: "hi" });
  assert.deepEqual(actionToEngine("interact_start", { target_role: "bob" }), { type: "invite", target: "bob" });
  assert.deepEqual(actionToEngine("interact_leave", { conversation_id: "c" }), { type: "leave", conversationId: "c" });
  assert.deepEqual(actionToEngine("move", { to: { x: 5, y: 6 } }), { type: "move", to: { x: 5, y: 6 } });
  assert.deepEqual(actionToEngine("move", { to: { target_role: "bob" } }), { type: "move", to: { targetRole: "bob" } });
  assert.deepEqual(actionToEngine("noop", {}), { type: "noop" });
});

// --- e2e: real client SDK <-> gateway <-> mock engine ---

async function driveGateway(onTurn: (data: any) => any) {
  const engine = new MockEngine();
  const gw = new Gateway({ engine });
  const port = await gw.listen(0);
  const t = new WssTransport(`ws://127.0.0.1:${port}`);
  t.on("error", () => {});
  await t.connect();
  const { session, profile } = await pair(t, Keypair.generate(), new ProfileLoader(), { target: "avatar-1" });
  const driver = new Driver(t, { session, profile, onTurn });
  driver.start();
  return { engine, teardown: () => { driver.stop(); t.close(); gw.close(); } };
}

test("full delegation: avatar's interact_start on do_something becomes an engine invite", { timeout: 10000 }, async () => {
  const { engine, teardown } = await driveGateway((data) =>
    data.conversation_id ? { kind: "say", data: { conversation_id: String(data.conversation_id), text: "hi" } } : { kind: "interact_start", data: { target_role: "bob" } },
  );
  try {
    engine.push({ id: "r1", roleId: "avatar-1", kind: "do_something", perception: { self: { position: { x: 1, y: 1 }, status: "idle" }, nearby: [{ role: { id: "bob", display_name: "Bob" }, distance: 3 }] } });
    await waitUntil(() => engine.submitted.length >= 1);
    assert.deepEqual(engine.submitted[0], { roleId: "avatar-1", requestId: "r1", action: { type: "invite", target: "bob" } });
  } finally {
    teardown();
  }
});

test("full delegation: avatar's say on generate_message becomes an engine say", { timeout: 10000 }, async () => {
  const { engine, teardown } = await driveGateway((data) =>
    data.conversation_id ? { kind: "say", data: { conversation_id: String(data.conversation_id), text: "hello bob" } } : { kind: "noop", data: {} },
  );
  try {
    engine.push({ id: "r2", roleId: "avatar-1", kind: "generate_message", conversationId: "c1", perception: { self: { position: { x: 1, y: 1 }, status: "talking" }, nearby: [] } });
    await waitUntil(() => engine.submitted.length >= 1);
    assert.deepEqual(engine.submitted[0], { roleId: "avatar-1", requestId: "r2", action: { type: "say", conversationId: "c1", text: "hello bob" } });
  } finally {
    teardown();
  }
});

test("full delegation: avatar can choose to leave a conversation", { timeout: 10000 }, async () => {
  const { engine, teardown } = await driveGateway((data) =>
    data.conversation_id ? { kind: "interact_leave", data: { conversation_id: String(data.conversation_id) } } : { kind: "noop", data: {} },
  );
  try {
    engine.push({ id: "r3", roleId: "avatar-1", kind: "generate_message", conversationId: "c2", perception: { self: { position: { x: 1, y: 1 }, status: "talking" }, nearby: [] } });
    await waitUntil(() => engine.submitted.length >= 1);
    assert.deepEqual(engine.submitted[0], { roleId: "avatar-1", requestId: "r3", action: { type: "leave", conversationId: "c2" } });
  } finally {
    teardown();
  }
});
