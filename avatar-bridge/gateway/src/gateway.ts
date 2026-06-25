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
  /** Secret for minting/verifying connection invites (§4.2.1). Enables `mintInvite`. */
  inviteSecret?: string;
  /** Gate connection on a credential: mark drivable roles `claim_required` (needs `inviteSecret`). */
  requireInvite?: boolean;
};

export class Gateway {
  readonly #host: AbpHost;
  readonly #engine: EngineAdapter;
  /** roleId -> the requestId currently awaiting the avatar's decision. */
  readonly #pending = new Map<string, string>();
  /** roleId -> the latest request not yet emitted-and-answered (re-emitted when the role binds). */
  readonly #pendingByRole = new Map<string, DecisionRequest>();

  constructor(opts: GatewayOptions) {
    this.#engine = opts.engine;
    const document = opts.profileDocument ?? (loadBundledProfile("social/1.json") as JSONSchema);
    const requireInvite = !!opts.requireInvite;
    this.#host = new AbpHost({
      profile: { id: "abp.social", version: "1", document },
      // When gating on a credential, advertise drivable roles as claim_required so an avatar can only
      // bind with a valid invite. Otherwise they stay open (the dev default).
      roles: () =>
        opts.engine.roles().map((r) => ({ ...r, bind_policy: requireInvite ? ("claim_required" as const) : ("open" as const) })),
      inviteSecret: opts.inviteSecret,
      onAction: (s, a) => this.#onAction(s.roleId, a.kind, a.data),
      // When a role binds (or resumes), flush any request that arrived before it connected.
      // Deferred a tick so the client has finished pairing and attached its event loop before
      // the events arrive (otherwise frames batched right after pair_result are dropped).
      onBind: (s) => setTimeout(() => this.#tryEmit(s.roleId), 150),
    });
    opts.engine.onRequest((req) => this.#onRequest(req));
  }

  /** Start the ABP server (WSS). Resolves with the bound port. */
  listen(port = 0, host = "127.0.0.1"): Promise<number> {
    return this.#host.listen(port, host);
  }

  /** Mint a pasteable connection invite for a drivable role (§4.2.1). Needs `inviteSecret`. */
  mintInvite(roleId: string, opts: { url: string; ttlMs?: number; caps?: string[] }): string {
    return this.#host.mintInvite(roleId, opts);
  }
  close(): void {
    this.#host.close();
  }

  #onRequest(req: DecisionRequest): void {
    this.#pending.set(req.roleId, req.id);
    this.#pendingByRole.set(req.roleId, req);
    this.#tryEmit(req.roleId);
  }

  /** Emit the role's pending request iff a connector is currently bound to it (else wait for onBind). */
  #tryEmit(roleId: string): void {
    const req = this.#pendingByRole.get(roleId);
    const bound = !!this.#host.sessionForRole(roleId);
    if (process.env.ABP_DEBUG) console.error(`[gateway] tryEmit ${roleId}: req=${!!req} bound=${bound}`);
    if (!req || !bound) return;
    for (const ev of requestToEvents(req)) this.#host.emit(roleId, ev);
  }

  #onAction(roleId: string, kind: string, data: Record<string, unknown>): void {
    const requestId = this.#pending.get(roleId);
    if (requestId === undefined) return; // no pending decision (e.g. a stray proactive action) — ignore
    this.#pending.delete(roleId);
    this.#pendingByRole.delete(roleId);
    void this.#engine.submit(roleId, requestId, actionToEngine(kind, data));
  }
}
