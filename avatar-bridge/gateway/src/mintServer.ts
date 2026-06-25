/**
 * Tiny HTTP endpoint so a UI [Connect] button can mint a connection invite (§4.2.1) without any
 * signing logic of its own — it just fetches a token. All invite machinery stays in agent-bridge /
 * the gateway (decoupled). CORS is permissive (local/self-hosted dev). Only enabled when the gateway
 * runs with an inviteSecret (i.e. `run-host.ts --require-invite`).
 *
 *   GET /mint?role=<id>   -> { token, role, url }     (the pasteable abp1.<...> credential)
 *   GET /healthz          -> { ok: true }
 */
import { createServer, type Server } from "node:http";
import type { Gateway } from "./gateway.ts";

const CORS = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET,OPTIONS",
  "Access-Control-Allow-Headers": "*",
};

export function startMintServer(gw: Gateway, opts: { port: number; wsUrl: string; ttlMs?: number }): Server {
  const server = createServer((req, res) => {
    if (req.method === "OPTIONS") {
      res.writeHead(204, CORS);
      return void res.end();
    }
    const url = new URL(req.url ?? "/", "http://localhost");
    const send = (code: number, body: unknown) => {
      res.writeHead(code, { ...CORS, "content-type": "application/json" });
      res.end(JSON.stringify(body));
    };
    if (req.method === "GET" && url.pathname === "/healthz") return send(200, { ok: true });
    if (req.method === "GET" && url.pathname === "/mint") {
      const role = url.searchParams.get("role");
      if (!role) return send(400, { error: "missing ?role=<id>" });
      try {
        const token = gw.mintInvite(role, { url: opts.wsUrl, ttlMs: opts.ttlMs });
        return send(200, { token, role, url: opts.wsUrl });
      } catch (e) {
        return send(500, { error: String((e as Error).message) });
      }
    }
    send(404, { error: "not found" });
  });
  server.listen(opts.port, "127.0.0.1");
  return server;
}
