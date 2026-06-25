/**
 * Run the AI-Town ABP host (M1): start the gateway listening so an EXTERNAL avatar driver can
 * connect and drive a character. Unlike run-e2e.ts (which attaches a scripted client brain), this
 * attaches NO brain — the brain is a separate real agent (e.g. a headless Claude over the
 * agent-bridge MCP tools; see ../../../agent-bridge/packages/mcp/examples/drive-avatar.sh).
 *
 * Modes:
 *   --mock   (default)  offline: a scripted builtin peer "Stella" via MockWorldEngine. No Convex.
 *   --convex            live: ConvexEngineAdapter against a running AI-Town. Needs CONVEX_URL +
 *                       a worldId, and the target character marked controller=external.
 *
 * Usage:
 *   node run-host.ts --mock [port=19112] [seconds=120]
 *   node run-host.ts --convex <worldId> [roleId=a:1] [port=19112]   (CONVEX_URL defaults to self-hosted)
 *   add --require-invite to gate connection on a credential: drivable roles become claim_required and
 *   the host MINTS a pasteable invite for the target — send it to an agent, which runs
 *   abp_link({invite}). Set ABP_INVITE_SECRET to keep the signing secret stable across runs.
 *
 * Prints the line to give the avatar driver, e.g.:
 *   abp_link { "url": "ws://127.0.0.1:19112", "target": "a:1" }   (open mode)
 *   abp_link { "invite": "abp1...." }                              (--require-invite mode)
 */
import { randomBytes } from "node:crypto";
import { Gateway } from "./src/gateway.ts";
import { MockWorldEngine } from "./src/mockWorld.ts";
import { startMintServer } from "./src/mintServer.ts";

/** When gating on invites, also serve the HTTP mint endpoint a UI [Connect] button fetches. */
function maybeStartMintServer(gw: Gateway, wsPort: number) {
  if (!requireInvite) return undefined;
  const mintPort = Number(process.env.ABP_MINT_PORT ?? wsPort + 1);
  const srv = startMintServer(gw, { port: mintPort, wsUrl: `ws://127.0.0.1:${wsPort}` });
  console.log(`[host] mint endpoint (for the [Connect] button): http://127.0.0.1:${mintPort}/mint?role=<id>`);
  return srv;
}

process.on("unhandledRejection", (e) => console.error("[unhandledRejection]", e));
process.on("uncaughtException", (e) => console.error("[uncaughtException]", e));

const args = process.argv.slice(2);
const mode = args.includes("--convex") ? "convex" : "mock";
const requireInvite = args.includes("--require-invite");
const inviteSecret = requireInvite ? process.env.ABP_INVITE_SECRET ?? randomBytes(24).toString("base64url") : undefined;
const positional = args.filter((a) => !a.startsWith("--"));

function announce(port: number, target: string, extra = "") {
  console.log(`[host] gateway listening on ws://127.0.0.1:${port}${extra}`);
  if (requireInvite) {
    console.log(`[host] connection requires an invite (roles are claim_required).`);
  } else {
    console.log(`[host] drive it from an avatar agent with:`);
    console.log(`         abp_link { "url": "ws://127.0.0.1:${port}", "target": "${target}" }`);
  }
}

/** The "Connection" action: mint a one-link credential for `target` and print it. */
function printInvite(gw: Gateway, port: number, target: string) {
  const token = gw.mintInvite(target, { url: `ws://127.0.0.1:${port}` });
  console.log(`[host] === CONNECTION INVITE for ${target} (send to an agent; one paste = connect) ===`);
  console.log(`         ${token}`);
  console.log(`[host] the agent runs:  abp_link { "invite": "<the token above>" }`);
}

if (mode === "mock") {
  const port = Number(positional[0] ?? 19112);
  const seconds = Number(positional[1] ?? 120);
  const avatar = { id: "a:1", display_name: "Lucky" };
  const engine = new MockWorldEngine({ avatar });
  const gw = new Gateway({ engine, inviteSecret, requireInvite });
  const boundPort = await gw.listen(port);
  announce(boundPort, avatar.id, " (mock world — builtin peer: Stella)");
  if (requireInvite) printInvite(gw, boundPort, avatar.id);
  const mintSrv = maybeStartMintServer(gw, boundPort);
  engine.start();

  const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
  const deadline = seconds > 0 ? seconds * 1000 : Infinity;
  const start = Date.now();
  while (!engine.done && Date.now() - start < deadline) await sleep(200);
  console.log(engine.done ? "[host] conversation complete — shutting down." : "[host] timeout — shutting down.");
  mintSrv?.close();
  gw.close();
  process.exit(0);
} else {
  // Live Convex path. Imports are dynamic so the mock path needs no convex dep present at parse time.
  const { ConvexEngineAdapter } = await import("./src/convexEngine.ts");
  const { ConvexClient } = await import("convex/browser");
  const { makeFunctionReference } = await import("convex/server");

  const worldId = positional[0] ?? process.env.WORLD_ID;
  const target = positional[1] ?? "a:1";
  const port = Number(positional[2] ?? 19112);
  const convexUrl = process.env.CONVEX_URL ?? "http://127.0.0.1:3210";
  if (!worldId) {
    console.error("usage: node run-host.ts --convex <worldId> [roleId] [port]");
    process.exit(1);
  }

  const heartbeatRef = makeFunctionReference<"mutation">("world:heartbeatWorld");
  const client = new ConvexClient(convexUrl);
  const beat = () => client.mutation(heartbeatRef, { worldId }).catch(() => {});
  beat();
  const hb = setInterval(beat, 15000);

  const engine = new ConvexEngineAdapter(client, worldId);
  const gw = new Gateway({ engine, inviteSecret, requireInvite });
  engine.start();
  const boundPort = await gw.listen(port);
  announce(boundPort, target, ` (live Convex world ${worldId} @ ${convexUrl})`);
  console.log(`[host] ensure ${target} is controller=external (setAgentController). Ctrl-C to stop.`);
  if (requireInvite) printInvite(gw, boundPort, target);
  const mintSrv = maybeStartMintServer(gw, boundPort);

  const shutdown = async () => {
    clearInterval(hb);
    mintSrv?.close();
    gw.close();
    await engine.close?.().catch?.(() => {});
    await client.close().catch(() => {});
    process.exit(0);
  };
  process.on("SIGINT", shutdown);
  process.on("SIGTERM", shutdown);
}
