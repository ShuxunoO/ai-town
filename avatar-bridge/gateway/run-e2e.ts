/**
 * Live runner (F7.2b) + resilient driver (R1). Runs the gateway against the real AI-Town Convex
 * deployment and drives one external character with a simple scripted brain. The avatar link goes
 * through @agent-bridge/client's ConnectionDaemon, so it auto-reconnects + resumes on any drop; a
 * keepalive heartbeat keeps the world active and global handlers keep the process alive through
 * transient errors. Runs until Ctrl-C (or the optional `seconds` arg).
 *
 * Usage: node run-e2e.ts <worldId> [roleId=a:1] [seconds=0=forever]   (CONVEX_URL defaults to self-hosted)
 */
import { ConvexEngineAdapter } from "./src/convexEngine.ts";
import { Gateway } from "./src/gateway.ts";
import { Keypair, ConnectionDaemon, type AbpEvent } from "@agent-bridge/client";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

const heartbeatRef = makeFunctionReference<"mutation">("world:heartbeatWorld");
const convexUrl = process.env.CONVEX_URL ?? "http://127.0.0.1:3210";
const worldId = process.argv[2] ?? process.env.WORLD_ID;
const target = process.argv[3] ?? "a:1";
const seconds = Number(process.argv[4] ?? 0); // 0 = run until killed
if (!worldId) {
  console.error("usage: node run-e2e.ts <worldId> [roleId] [seconds]");
  process.exit(1);
}

process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e));

// One shared Convex client for the engine subscription + the keep-alive heartbeat.
const client = new ConvexClient(convexUrl);
const beat = () => client.mutation(heartbeatRef, { worldId }).catch(() => {});
beat();
setInterval(beat, 15000);

const engine = new ConvexEngineAdapter(client, worldId);
const gw = new Gateway({ engine });
engine.start();
const port = await gw.listen(0);
console.log(`[gateway] listening on ${port}; driving ${target} in world ${worldId}${seconds ? ` for ${seconds}s` : " (until Ctrl-C)"}`);

// --- the avatar's scripted brain ---
let lastNearby: { role: { id: string; display_name?: string }; distance: number }[] = [];
const lines = [
  "Hi there! I'm Lucky — lovely to meet you!",
  "How are you finding the town today?",
  "I just got back from a space adventure. Ask me anything!",
  "It's been great chatting. Take care!",
];
let li = 0;
const onTurn = (data: any) => {
  if (data.conversation_id) {
    const text = lines[li++ % lines.length];
    console.log("  -> say:", text);
    return { kind: "say", data: { conversation_id: String(data.conversation_id), text } };
  }
  if (lastNearby.length) {
    const nearest = [...lastNearby].sort((a, b) => a.distance - b.distance)[0];
    console.log("  -> interact_start", nearest.role.id, `(${nearest.role.display_name})`);
    return { kind: "interact_start", data: { target_role: nearest.role.id } };
  }
  const to = { x: 5 + Math.floor(Math.random() * 30), y: 5 + Math.floor(Math.random() * 30) };
  console.log("  -> move", to);
  return { kind: "move", data: { to } };
};

// R1: drive through the ConnectionDaemon — auto-reconnect + resume on any link drop.
const daemon = new ConnectionDaemon({
  url: `ws://127.0.0.1:${port}`,
  keypair: Keypair.generate(),
  pairing: { target },
  driver: { onTurn },
  backoffMs: [500, 1000, 3000],
});
daemon.on("event", (ev: AbpEvent) => {
  if (ev.kind === "perception") lastNearby = (ev.data as any).nearby ?? [];
  if (ev.kind === "message") console.log(`  <- message from ${(ev.data as any).from_role?.id}: ${String((ev.data as any).content).slice(0, 70)}`);
});
daemon.on("connected", () => console.log("[daemon] connected"));
daemon.on("reconnecting", (i: any) => console.log("[daemon] reconnecting", i));
daemon.on("reconnected", () => console.log("[daemon] reconnected + resumed"));
daemon.on("error", () => {}); // transient; the daemon recovers

// Wait for the drivable-roles subscription to populate so the host can authorize the bind
// (otherwise pairing races and fails not_found). Then start with a small retry.
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
for (let i = 0; i < 60 && !engine.roles().some((r) => r.id === target); i++) await sleep(200);
if (!engine.roles().some((r) => r.id === target)) {
  console.error(`[fatal] role ${target} is not drivable (is it controller=external?)`);
  process.exit(1);
}
for (let attempt = 1; ; attempt++) {
  try {
    await daemon.start();
    break;
  } catch (e) {
    console.error(`[daemon] start failed (attempt ${attempt}): ${(e as Error).message}; retrying...`);
    await sleep(1000);
  }
}

const shutdown = async () => {
  console.log("[shutdown]");
  daemon.stop();
  gw.close();
  await engine.close().catch(() => {});
  await client.close().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
if (seconds > 0) setTimeout(shutdown, seconds * 1000);
