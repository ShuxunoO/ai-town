/**
 * The real EngineAdapter (F7.2b): bridges the gateway to a live AI-Town Convex deployment.
 * Subscribes to pendingActionRequests, turns each into a DecisionRequest (fetching conversation
 * history for generate_message), and posts the avatar's decision via submitExternalAction.
 * Resolves `convex` from the ai-town checkout (node walks up to ai-town/node_modules).
 */
import { ConvexClient } from "convex/browser";
import { makeFunctionReference } from "convex/server";
import type { EngineAdapter, DecisionRequest, EngineAction } from "./engine.ts";

const pendingRef = makeFunctionReference<"query">("aiTown/avatarBridge:pendingActionRequests");
const drivableRef = makeFunctionReference<"query">("aiTown/avatarBridge:listDrivableAgents");
const messagesRef = makeFunctionReference<"query">("messages:listMessages");
const submitRef = makeFunctionReference<"mutation">("aiTown/avatarBridge:submitExternalAction");

type PendingRow = { requestId: string; agentId: string; kind: "do_something" | "generate_message"; context: any };

function toConvexAction(a: EngineAction): Record<string, unknown> {
  switch (a.type) {
    case "say":
      return { type: "say", text: a.text };
    case "leave":
      return { type: "leave" };
    case "invite":
      return { type: "invite", target: a.target };
    case "move":
      return "targetRole" in a.to ? { type: "move", to: { targetRole: a.to.targetRole } } : { type: "move", to: { x: a.to.x, y: a.to.y } };
    case "noop":
    default:
      return { type: "noop" };
  }
}

export class ConvexEngineAdapter implements EngineAdapter {
  readonly #client: ConvexClient;
  readonly #worldId: string;
  readonly #ownsClient: boolean;
  #cb?: (req: DecisionRequest) => void;
  #roles: { id: string; display_name?: string }[] = [];
  readonly #seen = new Set<string>();

  /** Pass a deployment URL (the adapter owns the client) or an existing ConvexClient (shared). */
  constructor(convexUrlOrClient: string | ConvexClient, worldId: string) {
    if (typeof convexUrlOrClient === "string") {
      this.#client = new ConvexClient(convexUrlOrClient);
      this.#ownsClient = true;
    } else {
      this.#client = convexUrlOrClient;
      this.#ownsClient = false;
    }
    this.#worldId = worldId;
  }

  get client(): ConvexClient {
    return this.#client;
  }

  /** Begin subscriptions. Call after onRequest() is registered. */
  start(): void {
    this.#client.onUpdate(drivableRef, { worldId: this.#worldId }, (rows: any) => {
      this.#roles = rows ?? [];
    });
    this.#client.onUpdate(pendingRef, { worldId: this.#worldId }, (rows: PendingRow[]) => {
      if (process.env.ABP_DEBUG) console.error(`[adapter] pending update: ${rows?.length ?? 0} rows`);
      for (const r of rows ?? []) {
        if (this.#seen.has(r.requestId)) continue;
        this.#seen.add(r.requestId);
        if (process.env.ABP_DEBUG) console.error(`[adapter] dispatch ${r.kind} for ${r.agentId} (${r.requestId})`);
        void this.#dispatch(r).catch((e) => console.error("[adapter] dispatch error:", (e as Error).message));
      }
    });
  }

  roles() {
    return this.#roles;
  }
  onRequest(cb: (req: DecisionRequest) => void) {
    this.#cb = cb;
  }
  async submit(_roleId: string, requestId: string, action: EngineAction): Promise<void> {
    await this.#client.mutation(submitRef, { worldId: this.#worldId, requestId, action: toConvexAction(action) });
  }

  async #dispatch(r: PendingRow): Promise<void> {
    let req: DecisionRequest;
    if (r.kind === "do_something") {
      req = { id: r.requestId, roleId: r.agentId, kind: "do_something", perception: r.context.perception };
    } else {
      const msgs: any[] = (await this.#client.query(messagesRef, { worldId: this.#worldId, conversationId: r.context.conversationId })) ?? [];
      const history = msgs.map((m, i) => ({ fromId: m.author, fromName: m.authorName, text: m.text, seq: i }));
      req = {
        id: r.requestId,
        roleId: r.agentId,
        kind: "generate_message",
        conversationId: r.context.conversationId,
        perception: { self: { position: { x: 0, y: 0 }, status: "talking" }, nearby: [] },
        history,
      };
    }
    this.#cb?.(req);
  }

  async close(): Promise<void> {
    if (this.#ownsClient) await this.#client.close();
  }
}
