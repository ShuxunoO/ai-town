// Cross-repo contract gate (M0/M0d). Runs in `npm test`, so every gateway test run fails loudly
// the moment the sibling agent-bridge protocol repo drifts from ../abp-contract.json — package
// versions, the on-wire abp_core version, or the abp.social profile content hash.
import { test } from "node:test";
import assert from "node:assert/strict";
import { checkContract, loadPinnedContract } from "../check-contract.ts";

test("the live agent-bridge install satisfies the pinned cross-repo contract", () => {
  const r = checkContract();
  assert.equal(r.ok, true, `ABP contract drift:\n  - ${r.problems.join("\n  - ")}`);
});

test("contract gate fires on a profile-hash drift", () => {
  const c = loadPinnedContract();
  c.profile = { ...c.profile, hash: "sha256-TAMPERED______________________________" };
  const r = checkContract(c);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("profile hash drift")), r.problems.join("; "));
});

test("contract gate fires on an abp_core drift", () => {
  const c = loadPinnedContract();
  c.abp_core = "2.0.0";
  const r = checkContract(c);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("abp_core drift")), r.problems.join("; "));
});

test("contract gate fires on a package-version drift", () => {
  const c = loadPinnedContract();
  c.packages = { ...c.packages, "@agent-bridge/host": "^9.0.0" };
  const r = checkContract(c);
  assert.equal(r.ok, false);
  assert.ok(r.problems.some((p) => p.includes("@agent-bridge/host") && p.includes("does not satisfy")), r.problems.join("; "));
});
