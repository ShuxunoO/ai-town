/**
 * AI-Town ABP gateway (F7.2). A Node sidecar that embeds the generic @agent-bridge/host Host SDK
 * and bridges it to AI-Town's engine via the EngineAdapter seam:
 *   - on an engine decision request -> emit perception + turn to the bound avatar's connector;
 *   - on the avatar's ABP action -> map it and submit it back to the engine.
 * The host enforces auth, capabilities, allowed_actions, and resume; the gateway is just the map.
 */
import { AbpHost } from "@agent-bridge/host";
import { loadBundledProfile, type JSONSchema } from "@agent-bridge/validator";
import { requestToEvents, actionToEngine } from "./mapping.ts";
import type { EngineAdapter, DecisionRequest } from "./engine.ts";

export type GatewayOptions = {
  engine: EngineAdapter;
  /** Override the World Profile document (default: the bundled abp.social/1). */
  profileDocument?: JSONSchema;
};

export class Gateway {
  readonly #host: AbpHost;
  readonly #engine: EngineAdapter;
  /** roleId -> the requestId currently awaiting the avatar's decision. */
  readonly #pending = new Map<string, string>();

  constructor(opts: GatewayOptions) {
    this.#engine = opts.engine;
    const document = opts.profileDocument ?? (loadBundledProfile("social/1.json") as JSONSchema);
    this.#host = new AbpHost({
      profile: { id: "abp.social", version: "1", document },
      roles: () => opts.engine.roles(),
      onAction: (s, a) => this.#onAction(s.roleId, a.kind, a.data),
    });
    opts.engine.onRequest((req) => this.#onRequest(req));
  }

  /** Start the ABP server (WSS). Resolves with the bound port. */
  listen(port = 0, host = "127.0.0.1"): Promise<number> {
    return this.#host.listen(port, host);
  }
  close(): void {
    this.#host.close();
  }

  #onRequest(req: DecisionRequest): void {
    this.#pending.set(req.roleId, req.id);
    for (const ev of requestToEvents(req)) this.#host.emit(req.roleId, ev);
  }

  #onAction(roleId: string, kind: string, data: Record<string, unknown>): void {
    const requestId = this.#pending.get(roleId);
    if (requestId === undefined) return; // no pending decision (e.g. a stray proactive action) — ignore for now
    this.#pending.delete(roleId);
    this.#engine.submit(roleId, requestId, actionToEngine(kind, data));
  }
}
