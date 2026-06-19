/**
 * Live e2e (F7.2b): run the gateway against the real AI-Town Convex deployment and drive one
 * external character with a simple scripted brain (approach a nearby role, then chat). Watch the
 * character move + talk in the AI-Town UI, or inspect the messages table afterward.
 *
 * Usage: node run-e2e.ts <worldId> [roleId=a:1] [seconds=90]   (CONVEX_URL defaults to self-hosted)
 */
import { ConvexEngineAdapter } from "./src/convexEngine.ts";
import { Gateway } from "./src/gateway.ts";
import { WssTransport, Keypair, pair, Driver } from "@agent-bridge/client";
import { ProfileLoader } from "@agent-bridge/validator";
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";

const heartbeatRef = makeFunctionReference<"mutation">("world:heartbeatWorld");

const convexUrl = process.env.CONVEX_URL ?? "http://127.0.0.1:3210";
const worldId = process.argv[2] ?? process.env.WORLD_ID;
const target = process.argv[3] ?? "a:1";
const seconds = Number(process.argv[4] ?? 90);
if (!worldId) {
  console.error("usage: node run-e2e.ts <worldId> [roleId] [seconds]");
  process.exit(1);
}

process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e));

// One shared Convex client for both the engine subscription and the keep-alive heartbeat.
const client = new ConvexClient(convexUrl);
const beat = () => client.mutation(heartbeatRef, { worldId }).catch(() => {});
beat();
const hbTimer = setInterval(beat, 15000);

const engine = new ConvexEngineAdapter(client, worldId);
const gw = new Gateway({ engine });
engine.start();
const port = await gw.listen(0);
console.log(`[gateway] listening on ${port}; driving ${target} in world ${worldId} for ${seconds}s`);

await new Promise((r) => setTimeout(r, 1500)); // let the drivable-roles subscription populate

const t = new WssTransport(`ws://127.0.0.1:${port}`);
t.on("error", () => {});
await t.connect();
const { session, profile } = await pair(t, Keypair.generate(), new ProfileLoader(), { target });
console.log(`[client] paired as ${session.role.id}; capabilities: ${[...session.capabilities].join(",")}`);

let lastNearby: { role: { id: string; display_name?: string }; distance: number }[] = [];
const lines = [
  "Hi there! I'm Lucky — lovely to meet you!",
  "How are you finding the town today?",
  "I just got back from a space adventure. Ask me anything!",
  "It's been great chatting. Take care!",
];
let li = 0;

const driver = new Driver(t, {
  session,
  profile,
  onTurn: (data: any) => {
    if (data.conversation_id) {
      if (li >= lines.length) {
        console.log("  -> interact_leave");
        return { kind: "interact_leave", data: { conversation_id: String(data.conversation_id) } };
      }
      const text = lines[li++];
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
  },
});
driver.on("perception", (data: any) => {
  lastNearby = data.nearby ?? [];
});
driver.on("message", (data: any) => {
  console.log(`  <- message from ${data.from_role?.id}: ${String(data.content).slice(0, 70)}`);
});
driver.start();

await new Promise((r) => setTimeout(r, seconds * 1000));
console.log("[done] closing");
clearInterval(hbTimer);
driver.stop();
t.close();
gw.close();
await engine.close();
await client.close();
process.exit(0);
