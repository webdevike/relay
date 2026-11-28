#!/usr/bin/env bun
/**
 * Prints the exact launch a managed lane would make, without spawning omp, the seed or any model turn
 * (Sol B4 / Astra 9): argv, child env names (never values), profile, model/thinking, config path and
 * sha256, extension inventory, seed and prime, auth capability, and the preflight verdict.
 *
 *   bun scripts/lane-dry-run.ts --child-env <child-env.json> --agent <id> --agent-home <dir> [--sessions-root <dir>] [--home <dir>]
 *
 * Reads files and hashes them; writes nothing. Exit 0 when preflight passes, 1 when it refuses, 2 on bad usage.
 */
import { accessSync, constants as fsConstants, existsSync, readFileSync, realpathSync, statSync } from "node:fs";
import { join } from "node:path";
import { parseArgs } from "node:util";
import { childArgv, composeEnv, parseChildEnv, preflightLane, primePath, sha256File, type PreflightDeps } from "../src/agents/omp-rpc";
import { loadRegistry } from "../src/assistant/registry";

const { values } = parseArgs({
  options: {
    "child-env": { type: "string" },
    agent: { type: "string" },
    "agent-home": { type: "string" },
    "sessions-root": { type: "string" },
    home: { type: "string" },
  },
  strict: true,
});
const childEnvPath = values["child-env"];
const id = values.agent;
const agentHome = values["agent-home"];
if (childEnvPath === undefined || id === undefined || agentHome === undefined) {
  process.stderr.write("usage: lane-dry-run.ts --child-env <file> --agent <id> --agent-home <dir> [--sessions-root <dir>] [--home <dir>]\n");
  process.exit(2);
}
const home = values.home ?? process.env["HOME"] ?? "";
const sessionsRoot = values["sessions-root"] ?? join(home, ".local", "state", "relay", "omp-lanes");

const parsed = parseChildEnv(JSON.parse(readFileSync(childEnvPath, "utf8")));
if (!parsed.ok) {
  process.stdout.write(`child-env ${childEnvPath}: ${parsed.reason}\n`);
  process.exit(1);
}
const config = parsed.config;
const agent = loadRegistry(agentHome).find((entry) => entry.id === id);
if (agent === undefined || agent.external === true) {
  process.stdout.write(`${id} is not a registry assistant the host can run\n`);
  process.exit(1);
}

const deps: PreflightDeps = {
  sha256: (path) => sha256File(path),
  realpath: (path) => realpathSync(path),
  exists: (path) => existsSync(path),
  isDir0700: (path) => {
    try {
      const st = statSync(path);
      return st.isDirectory() && (st.mode & 0o777) === 0o700;
    } catch {
      return false;
    }
  },
  which: (name, dirs) => {
    for (const dir of dirs) {
      try {
        accessSync(join(dir, name), fsConstants.X_OK);
        return join(dir, name);
      } catch {
        // not in this dir
      }
    }
    return null;
  },
  home,
};
const readText = (file: string) => readFileSync(file, "utf8");
const hashOf = async (path: string): Promise<string> => {
  try {
    return await sha256File(realpathSync(path));
  } catch (e) {
    return `unreadable (${e instanceof Error ? e.message : String(e)})`;
  }
};

const prime = primePath(agentHome, id);
const verdict = await preflightLane(config, id, prime, deps, readText);
const argv = childArgv(config, {
  sessionDir: join(sessionsRoot, id, "<launch-id>"),
  ...(agent.profile === undefined ? {} : { profile: agent.profile }),
  ...(agent.model === undefined ? {} : { model: agent.model }),
});
let envNames: string[];
try {
  const owned = { RELAY_ASSISTANT: id, RELAY_ASSISTANT_TITLE: agent.title, RELAY_LAUNCH_ID: "<launch-id>", RELAY_AGENTS_SOCKET: "<socket>", RELAY_HOST_URL: "<url>", RELAY_HOST_TOKEN: "<token>" };
  const hostEnv = { HOME: home, USER: process.env["USER"], LOGNAME: process.env["LOGNAME"], SHELL: process.env["SHELL"], TMPDIR: process.env["TMPDIR"], LANG: process.env["LANG"] };
  envNames = Object.keys(composeEnv(config, hostEnv, owned, readText)).sort();
} catch (e) {
  envNames = [`(env refused: ${e instanceof Error ? e.message : String(e)})`];
}
let primeBytes: number | null = null;
try {
  primeBytes = Buffer.byteLength(readText(prime).trim());
} catch {
  primeBytes = null;
}
// omp 18.22.2 `getAgentDbPath` (settings and auth): `<HOME>/.omp[/profiles/<p>]/agent/agent.db`; the child env sets no XDG_* override.
const authStore = join(home, ".omp", ...(agent.profile === undefined ? [] : ["profiles", agent.profile]), "agent", "agent.db");

const report = {
  agent: id,
  title: agent.title,
  enabled: config.lanes.includes(id),
  preflight: verdict.ok ? "ok" : `refused: ${verdict.reason}`,
  argv,
  cwd: agentHome,
  env: envNames,
  profile: agent.profile ?? "(omp default)",
  model: agent.model ?? "(profile/config default)",
  thinking: "(not set by the host: config/profile default)",
  config: { path: config.config, sha256: await hashOf(config.config), pinned: config.configSha256 },
  omp: { path: config.omp, sha256: await hashOf(config.omp), pinned: config.ompSha256 },
  extensions: {
    discovery: "off (--no-extensions)",
    loaded: [{ path: config.bridge, sha256: await hashOf(config.bridge), pinned: config.bridgeSha256 }],
  },
  seed: {
    argv: config.seed,
    pins: await Promise.all(Object.entries(config.seedSha256).map(async ([path, pinned]) => ({ path, sha256: await hashOf(path), pinned }))),
    note: "the lane appends per-launch arguments (agent, source transcript, output)",
  },
  prime: { path: prime, bytes: primeBytes },
  auth: {
    secretNames: config.fromSecrets,
    secretsFile: config.secretsFile,
    ompAuthStore: { path: authStore, present: existsSync(authStore) },
  },
  framing: "RPC protocol v1 (no negotiate_protocol): omp caps each frame at 1 MiB; the host's 8 MiB guard is local only",
  spawned: "nothing (no omp, no seed, no model turn)",
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(verdict.ok ? 0 : 1);
