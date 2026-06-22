// Concurrent multi-avatar correctness (M2a). Proves the host + gateway isolate N roles driven by N
// independent ABP clients at once: each client only ever sees ITS role's events, and each decision
// is attributed back to the correct role with no cross-talk, drops, or duplicates. This is the
// load-bearing correctness check for "many avatars living in one world simultaneously".
import { test } from "node:test";
import assert from "node:assert/strict";
import { WssTransport, Keypair, pair, Driver } from "@agent-bridge/client";
import { ProfileLoader } from "@agent-bridge/validator";
import { Gateway } from "../src/index.ts";
import type { EngineAdapter, DecisionRequest, EngineAction } from "../src/index.ts";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function waitUntil(p: () => boolean, ms = 4000) {
  const start = Date.now();
  while (!p()) {
    if (Date.now() - start > ms) throw new Error("waitUntil timed out");
    await sleep(15);
  }
}

/** Mock engine with N drivable roles; records each submitted action with the role it was attributed to. */
class MultiMockEngine implements EngineAdapter {
  #cb?: (req: DecisionRequest) => void;
  readonly submitted: { roleId: string; action: EngineAction }[] = [];
  readonly ids: string[];
  constructor(ids: string[]) {
    this.ids = ids;
  }
  roles() {
    return this.ids.map((id) => ({ id, display_name: id }));
  }
  onRequest(cb: (req: DecisionRequest) => void) {
    this.#cb = cb;
  }
  submit(roleId: string, _requestId: string, action: EngineAction) {
    this.submitted.push({ roleId, action });
  }
  push(req: DecisionRequest) {
    this.#cb?.(req);
  }
}

test("N clients drive N roles concurrently with full isolation (no cross-talk)", { timeout: 15000 }, async () => {
  const ids = ["avatar-1", "avatar-2", "avatar-3", "avatar-4"];
  const engine = new MultiMockEngine(ids);
  const gw = new Gateway({ engine });
  const port = await gw.listen(0);

  // Each client records which role-targeted events it received, so we can assert isolation.
  const received: Record<string, string[]> = Object.fromEntries(ids.map((id) => [id, []]));
  const teardowns: (() => void)[] = [];

  // Connect all N clients concurrently, each bound to its own role.
  await Promise.all(
    ids.map(async (id) => {
      const t = new WssTransport(`ws://127.0.0.1:${port}`);
      t.on("error", () => {});
      await t.connect();
      const { session, profile } = await pair(t, Keypair.generate(), new ProfileLoader(), { target: id });
      // The avatar bound to `id` echoes back the conversation_id it was asked about (a per-request marker).
      const driver = new Driver(t, {
        session,
        profile,
        onTurn: (data: any) => {
          const conv = data.conversation_id ? String(data.conversation_id) : "(none)";
          received[id].push(conv);
          return { kind: "say", data: { conversation_id: conv === "(none)" ? "c-x" : conv, text: conv } };
        },
      });
      driver.start();
      teardowns.push(() => {
        driver.stop();
        t.close();
      });
    }),
  );

  try {
    // Fire one generate_message at EACH role, with a role-unique conversation_id marker, all at once.
    const marker = (id: string) => `conv-for-${id}`;
    for (const id of ids) {
      engine.push({
        id: `req-${id}`,
        roleId: id,
        kind: "generate_message",
        conversationId: marker(id),
        perception: { self: { position: { x: 0, y: 0 }, status: "talking" }, nearby: [] },
      });
    }

    // All N decisions must come back — exactly N, one per role.
    await waitUntil(() => engine.submitted.length === ids.length);

    // 1. Exactly N submits, no dups/drops.
    assert.equal(engine.submitted.length, ids.length);
    // 2. Each role's submitted say echoes ITS OWN marker → request reached the right client and back.
    for (const id of ids) {
      const mine = engine.submitted.filter((s) => s.roleId === id);
      assert.equal(mine.length, 1, `role ${id} should have exactly one decision`);
      const action = mine[0].action as Extract<EngineAction, { type: "say" }>;
      assert.equal(action.type, "say");
      assert.equal(action.text, marker(id), `role ${id} answered with another role's marker — cross-talk!`);
    }
    // 3. Each client only ever saw its own role's conversation_id (transport-level isolation).
    for (const id of ids) {
      assert.deepEqual(received[id], [marker(id)], `client ${id} received foreign events`);
    }
  } finally {
    teardowns.forEach((fn) => fn());
    gw.close();
  }
});

test("interleaved bursts to different roles stay correctly attributed", { timeout: 15000 }, async () => {
  const ids = ["a:1", "a:2", "a:3"];
  const engine = new MultiMockEngine(ids);
  const gw = new Gateway({ engine });
  const port = await gw.listen(0);
  const teardowns: (() => void)[] = [];

  await Promise.all(
    ids.map(async (id) => {
      const t = new WssTransport(`ws://127.0.0.1:${port}`);
      t.on("error", () => {});
      await t.connect();
      const { session, profile } = await pair(t, Keypair.generate(), new ProfileLoader(), { target: id });
      const driver = new Driver(t, {
        session,
        profile,
        // do_something -> interact_start a target derived from the role id (so we can attribute it back).
        onTurn: (data: any) => ({ kind: "interact_start", data: { target_role: `peer-of-${id}` } }),
      });
      driver.start();
      teardowns.push(() => {
        driver.stop();
        t.close();
      });
    }),
  );

  try {
    // 9 requests, 3 to each role, interleaved.
    for (let round = 0; round < 3; round++) {
      for (const id of ids) {
        engine.push({
          id: `r-${id}-${round}`,
          roleId: id,
          kind: "do_something",
          perception: { self: { position: { x: 0, y: 0 }, status: "idle" }, nearby: [] },
        });
        await waitUntil(() => engine.submitted.filter((s) => s.roleId === id).length === round + 1);
      }
    }
    assert.equal(engine.submitted.length, 9);
    for (const id of ids) {
      const mine = engine.submitted.filter((s) => s.roleId === id);
      assert.equal(mine.length, 3);
      for (const s of mine) {
        const a = s.action as Extract<EngineAction, { type: "invite" }>;
        assert.equal(a.type, "invite");
        assert.equal(a.target, `peer-of-${id}`, `role ${id} got a decision meant for another role`);
      }
    }
  } finally {
    teardowns.forEach((fn) => fn());
    gw.close();
  }
});
