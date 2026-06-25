// Connection-invite flow through the REAL gateway (C3/C4). Proves the host-adapter level: the
// gateway mints a one-link credential, a real ABP client redeems it with abp_link({invite}) and
// binds the role, and binding WITHOUT the invite is rejected (connection is gated on the credential).
// All invite logic lives in @agent-bridge (decoupled); the gateway just wires it.
import { test } from "node:test";
import assert from "node:assert/strict";
import { WssTransport, Keypair, pair, parseInvite, PairingError } from "@agent-bridge/client";
import { ProfileLoader } from "@agent-bridge/validator";
import { Gateway } from "../src/index.ts";
import type { EngineAdapter, DecisionRequest, EngineAction } from "../src/index.ts";

class StubEngine implements EngineAdapter {
  roles() {
    return [{ id: "a:1", display_name: "Lucky" }];
  }
  onRequest(_cb: (req: DecisionRequest) => void) {}
  submit(_roleId: string, _requestId: string, _action: EngineAction) {}
}
async function connect(port: number): Promise<WssTransport> {
  const t = new WssTransport(`ws://127.0.0.1:${port}`);
  t.on("error", () => {});
  await t.connect();
  return t;
}

test("gateway --require-invite: mint -> redeem binds; without an invite -> rejected", { timeout: 10000 }, async () => {
  const gw = new Gateway({ engine: new StubEngine(), inviteSecret: "gateway-test-secret", requireInvite: true });
  const port = await gw.listen(0);
  try {
    // No invite -> the role is claim_required -> rejected.
    const t0 = await connect(port);
    await assert.rejects(
      pair(t0, Keypair.generate(), new ProfileLoader(), { target: "a:1" }),
      (e: unknown) => e instanceof PairingError,
    );
    t0.close();

    // Mint a connection invite, decode it, redeem it -> binds.
    const token = gw.mintInvite("a:1", { url: `ws://127.0.0.1:${port}` });
    const inv = parseInvite(token);
    assert.ok(inv, "invite should parse");
    assert.equal(inv!.target, "a:1");
    const t1 = await connect(port);
    const { session } = await pair(t1, Keypair.generate(), new ProfileLoader(), { target: inv!.target, claim: inv!.claim });
    assert.equal(session.role.id, "a:1");
    assert.ok([...session.capabilities].length > 0);
    t1.close();
  } finally {
    gw.close();
  }
});

test("gateway default (no require-invite): open bind still works (regression)", { timeout: 10000 }, async () => {
  const gw = new Gateway({ engine: new StubEngine() });
  const port = await gw.listen(0);
  try {
    const t = await connect(port);
    const { session } = await pair(t, Keypair.generate(), new ProfileLoader(), { target: "a:1" });
    assert.equal(session.role.id, "a:1");
    t.close();
  } finally {
    gw.close();
  }
});
