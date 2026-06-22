/**
 * Cross-repo contract gate (M0). The ai-town avatar-bridge consumes the sibling agent-bridge
 * protocol repo via pinned file: deps; this asserts the *live* agent-bridge install still matches
 * ../abp-contract.json and FAILS LOUDLY on any drift — package versions, the on-wire abp_core
 * version, or the abp.social profile content hash. A protocol/profile/version change in
 * agent-bridge therefore can never silently break this host adapter.
 *
 * Runs from gateway/ so the bare `@agent-bridge/*` specifiers resolve via gateway/node_modules.
 * Used three ways: `npm run check:contract`, in `init.sh`, and as a node:test (test/contract.test.ts).
 */
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { loadBundledProfile, profileHash, ABP_CORE_VERSION } from "@agent-bridge/validator";

const here = dirname(fileURLToPath(import.meta.url)); // .../avatar-bridge/gateway
const CONTRACT_PATH = join(here, "..", "abp-contract.json");
const NODE_MODULES = join(here, "node_modules"); // file: deps land here as symlinks into agent-bridge

export type Contract = {
  abp_core: string;
  profile: { id: string; version: string; relPath: string; hash: string };
  packages: Record<string, string>;
};

/** The pinned contract on disk (../abp-contract.json). */
export function loadPinnedContract(): Contract {
  return JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as Contract;
}

export type ContractResult = {
  ok: boolean;
  problems: string[];
  observed: {
    abp_core: string;
    profileHash: string;
    packages: Record<string, string>;
  };
};

/** Caret-range satisfaction (`^X.Y.Z`) without an external semver dep; exact match otherwise. */
function caretSatisfies(version: string, range: string): boolean {
  const m = range.match(/^\^(\d+)\.(\d+)\.(\d+)$/);
  if (!m) return version === range;
  const a = +m[1], b = +m[2], c = +m[3];
  const vm = version.match(/^(\d+)\.(\d+)\.(\d+)/);
  if (!vm) return false;
  const va = +vm[1], vb = +vm[2], vc = +vm[3];
  const atOrAbove = va > a || (va === a && (vb > b || (vb === b && vc >= c)));
  if (!atOrAbove) return false;
  if (a > 0) return va === a; // <(a+1).0.0
  if (b > 0) return va === 0 && vb === b; // <0.(b+1).0
  return va === 0 && vb === 0 && vc === c; // ^0.0.c => exactly 0.0.c
}

/**
 * Validate the live agent-bridge install against the pinned contract. Never throws.
 * Pass `contractOverride` to test drift detection against a tampered contract.
 */
export function checkContract(contractOverride?: Contract): ContractResult {
  const contract = contractOverride ?? (JSON.parse(readFileSync(CONTRACT_PATH, "utf8")) as Contract);
  const problems: string[] = [];

  // 1. Installed @agent-bridge package versions satisfy their pinned ranges.
  const observedPackages: Record<string, string> = {};
  for (const [name, range] of Object.entries(contract.packages)) {
    let version = "<not installed>";
    try {
      // Read the installed package.json directly (readFileSync follows the file: symlink).
      // The exports field encapsulates the package, so a bare require of package.json is blocked.
      const pj = JSON.parse(readFileSync(join(NODE_MODULES, name, "package.json"), "utf8")) as { version: string };
      version = pj.version;
    } catch {
      problems.push(`package ${name} is not resolvable — run the gateway init.sh (file: deps).`);
      observedPackages[name] = version;
      continue;
    }
    observedPackages[name] = version;
    if (!caretSatisfies(version, range)) {
      problems.push(`package ${name} is ${version}, which does not satisfy the pinned ${range}.`);
    }
  }

  // 2. On-wire Core version matches the constant the host/client actually advertise.
  if (ABP_CORE_VERSION !== contract.abp_core) {
    problems.push(`abp_core drift: agent-bridge advertises ${ABP_CORE_VERSION}, contract pins ${contract.abp_core}.`);
  }

  // 3. The abp.social profile this gateway maps against is byte-for-byte what we pinned.
  let liveHash = "<unloadable>";
  try {
    const doc = loadBundledProfile(contract.profile.relPath) as { abp_profile?: string; version?: string };
    liveHash = profileHash(doc as Record<string, unknown>);
    if (doc.abp_profile !== contract.profile.id) {
      problems.push(`profile id drift: loaded ${doc.abp_profile}, contract pins ${contract.profile.id}.`);
    }
    if (String(doc.version) !== contract.profile.version) {
      problems.push(`profile version drift: loaded ${doc.version}, contract pins ${contract.profile.version}.`);
    }
    if (liveHash !== contract.profile.hash) {
      problems.push(
        `profile hash drift: ${contract.profile.id}/${contract.profile.version} is now ${liveHash}, ` +
          `contract pins ${contract.profile.hash}. The gateway mapping (src/mapping.ts) is written ` +
          `against the pinned document — bump the profile version in agent-bridge AND update both the ` +
          `pin and the mapping before changing it.`,
      );
    }
  } catch (e) {
    problems.push(`could not load profile ${contract.profile.relPath}: ${(e as Error).message}`);
  }

  return {
    ok: problems.length === 0,
    problems,
    observed: { abp_core: ABP_CORE_VERSION, profileHash: liveHash, packages: observedPackages },
  };
}

// CLI: print a verdict and set the exit code (so init.sh / CI gate on it).
if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  const r = checkContract();
  if (r.ok) {
    console.log("✔ ABP cross-repo contract OK");
    console.log(`  abp_core=${r.observed.abp_core}  profileHash=${r.observed.profileHash}`);
    for (const [n, v] of Object.entries(r.observed.packages)) console.log(`  ${n}@${v}`);
  } else {
    console.error("✗ ABP cross-repo contract DRIFT:");
    for (const p of r.problems) console.error(`  - ${p}`);
    process.exit(1);
  }
}
