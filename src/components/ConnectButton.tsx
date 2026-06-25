import { useState } from 'react';

// Where the avatar gateway serves its mint endpoint (run-host.ts --require-invite). Override with
// VITE_ABP_MINT_URL. The frontend never signs anything — it just fetches the credential.
const MINT_URL = (import.meta.env.VITE_ABP_MINT_URL as string | undefined) ?? 'http://127.0.0.1:19120/mint';
const DEFAULT_ROLE = (import.meta.env.VITE_ABP_DEFAULT_ROLE as string | undefined) ?? 'a:1';

/**
 * "Connect" — generate a one-link connection credential for a character and hand it to someone's
 * local AI agent. The agent pastes it into `abp_link({invite})` and drives the character. All the
 * crypto/verification lives in the agent-bridge gateway (decoupled); this button only fetches.
 */
export default function ConnectButton() {
  const [open, setOpen] = useState(false);
  const [role, setRole] = useState(DEFAULT_ROLE);
  const [token, setToken] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [copied, setCopied] = useState(false);

  const mint = async () => {
    setLoading(true);
    setError(null);
    setToken(null);
    setCopied(false);
    try {
      const r = await fetch(`${MINT_URL}?role=${encodeURIComponent(role)}`);
      const j = await r.json().catch(() => ({}));
      if (!r.ok || !j.token) throw new Error(j.error || `gateway responded ${r.status}`);
      setToken(j.token as string);
    } catch {
      setError(
        `Couldn't reach the avatar gateway at ${MINT_URL}. Start it on the server with: ` +
          `run-host.ts --convex <worldId> ${role} --require-invite`,
      );
    } finally {
      setLoading(false);
    }
  };

  const copy = async () => {
    if (!token) return;
    try {
      await navigator.clipboard.writeText(token);
      setCopied(true);
    } catch {
      setCopied(false);
    }
  };

  return (
    <div className="absolute bottom-3 left-3 z-20 select-none">
      <button
        onClick={() => {
          const next = !open;
          setOpen(next);
          if (next && !token) void mint();
        }}
        title="Generate a credential to let a local AI agent drive a character"
        className="cursor-pointer rounded bg-brown-700/90 px-3 py-2 text-sm text-white shadow-lg ring-1 ring-black/30 hover:bg-brown-500"
      >
        🔗 Connect
      </button>
      {open && (
        <div className="mt-2 w-80 rounded bg-brown-800/95 p-3 text-xs text-brown-100 shadow-xl ring-1 ring-black/40">
          <p className="mb-2">
            Send this credential to a local AI agent — it pastes it into <code>abp_link</code> and
            drives this character via the agent-bridge protocol.
          </p>
          <div className="mb-2 flex items-center gap-2">
            <label className="whitespace-nowrap">Role</label>
            <input
              value={role}
              onChange={(e) => setRole(e.target.value)}
              className="w-20 rounded bg-brown-900 px-2 py-1 text-white ring-1 ring-black/30"
            />
            <button
              onClick={() => void mint()}
              className="rounded bg-clay-700 px-2 py-1 text-white hover:bg-clay-500"
            >
              Generate
            </button>
          </div>
          {loading && <p className="opacity-80">minting…</p>}
          {error && <p className="text-red-300">{error}</p>}
          {token && (
            <>
              <textarea
                readOnly
                value={token}
                onFocus={(e) => e.currentTarget.select()}
                className="h-20 w-full resize-none break-all rounded bg-brown-900 p-2 font-mono text-[10px] text-green-200 ring-1 ring-black/30"
              />
              <div className="mt-1 flex items-center justify-between">
                <span className="opacity-70">the agent runs: abp_link {'{'} invite {'}'}</span>
                <button onClick={() => void copy()} className="rounded bg-brown-700 px-2 py-1 hover:bg-brown-500">
                  {copied ? 'Copied!' : 'Copy'}
                </button>
              </div>
            </>
          )}
        </div>
      )}
    </div>
  );
}
