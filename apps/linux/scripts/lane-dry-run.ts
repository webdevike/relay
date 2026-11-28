#!/usr/bin/env bun
/**
 * Prints the exact launch a managed lane would make (Sol B4 / Astra 9): argv, child env names (never
 * values), profile, model/thinking, config path and sha256, extension inventory, seed and prime, auth
 * capability, and the preflight verdict. Without `--probe` it spawns nothing (no omp, no seed, no model
 * turn) and reports what is *configured*.
 *
 *   bun scripts/lane-dry-run.ts --child-env <child-env.json> --agent <id> --agent-home <dir>
 *       [--sessions-root <dir>] [--home <dir>]
 *       [--probe --expect-model <provider/id> --expect-effort <level> --expect-tools <name,name,...>]
 *
 * `--sessions-root` defaults to the host's own root (`src/main.ts`: `<dirname(defaultAssistantsDir())>/omp-sessions`).
 *
 * `--probe` (Sol B6; r8 Sol ledger 'effective runtime', Astra SF): once preflight passes, spawns the
 * exact argv and env of a launch, with the session dir in a fresh temp dir, and asks omp what it
 * actually runs: `get_state` (effective model, thinking level, top-level tool inventory `dumpTools`),
 * `get_available_commands`, and `get_available_models` for auth, then closes it with EOF and removes
 * the temp dir. It sends no prompt and no `login`, so no model call and no sign-in prompt. The
 * host-owned links in its env point nowhere (a socket path in the temp dir, a closed local port), so
 * its bridge extension reaches no Relay Host. Writes: the temp dir (removed), plus whatever omp itself
 * writes under the real `~/.omp` for any session (its session-owner lease, its logs); the probe
 * writes nothing else.
 *
 * The probe passes only on positive answers, each named in `probe.failed` when it is not: the model
 * equals `--expect-model`, the thinking level equals `--expect-effort`, a non-empty command list,
 * a top-level tool list holding every `--expect-tools` name, and auth: the effective model is in
 * `get_available_models`, which omp fills only with models whose provider has a configured
 * credential (stored, env or config key; omp://rpc.md *Model*, `ModelRegistry.getAvailable`: tokens
 * are not refreshed or checked, so an expired sign-in is not caught here). `dumpTools` lists only
 * top-level tools (omp://rpc.md, *get_state payload*): tools mounted as `xd://` devices (MCP and
 * discoverable tools) are not inventoried, so `--expect-tools` names the expected top-level set only.
 * An answer omp does not give without a prompt is a failure, never a pass.
 *
 * Exit 0 when preflight (and the probe, if asked) passes, 1 when it refuses, 2 on bad usage.
 */
import { accessSync, constants as fsConstants, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { parseArgs } from "node:util";
import { childArgv, composeEnv, OmpChild, parseChildEnv, preflightLane, primePath, sha256File, type PreflightDeps } from "../src/agents/omp-rpc";
import { LANE_NICE, LANE_PROC_ENV } from "../src/assistant/lane-procs";
import { loadRegistry } from "../src/assistant/registry";
import { defaultAssistantsDir } from "../src/assistant/store";

/** How long the probe waits for each omp answer (startup included). */
const PROBE_MS = 30_000;

const { values } = parseArgs({
  options: {
    "child-env": { type: "string" },
    agent: { type: "string" },
    "agent-home": { type: "string" },
    "sessions-root": { type: "string" },
    home: { type: "string" },
    probe: { type: "boolean" },
    "expect-model": { type: "string" },
    "expect-effort": { type: "string" },
    "expect-tools": { type: "string" },
  },
  strict: true,
});
const childEnvPath = values["child-env"];
const id = values.agent;
const agentHome = values["agent-home"];
const expectModel = values["expect-model"];
const expectEffort = values["expect-effort"];
const expectTools = values["expect-tools"]?.split(",").map((name) => name.trim()).filter((name) => name !== "");
if (
  childEnvPath === undefined ||
  id === undefined ||
  agentHome === undefined ||
  (values.probe === true && (expectModel === undefined || expectEffort === undefined || expectTools === undefined || expectTools.length === 0))
) {
  process.stderr.write(
    "usage: lane-dry-run.ts --child-env <file> --agent <id> --agent-home <dir> [--sessions-root <dir>] [--home <dir>] [--probe --expect-model <provider/id> --expect-effort <level> --expect-tools <name,...>]\n",
  );
  process.exit(2);
}
const home = values.home ?? process.env["HOME"] ?? "";
const sessionsRoot = values["sessions-root"] ?? join(dirname(defaultAssistantsDir()), "omp-sessions");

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
  sha256: (path, signal) => sha256File(path, undefined, signal),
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
const hostEnv = { HOME: home, USER: process.env["USER"], LOGNAME: process.env["LOGNAME"], SHELL: process.env["SHELL"], TMPDIR: process.env["TMPDIR"], LANG: process.env["LANG"] };
const launchArgs = {
  ...(agent.profile === undefined ? {} : { profile: agent.profile }),
  ...(agent.model === undefined ? {} : { model: agent.model }),
};

const prime = primePath(agentHome, id);
const verdict = await preflightLane(config, id, prime, deps, readText);
const argv = childArgv(config, { sessionDir: join(sessionsRoot, id, "<launch-id>"), ...launchArgs });
let envNames: string[];
try {
  const owned = { RELAY_ASSISTANT: id, RELAY_ASSISTANT_TITLE: agent.title, RELAY_LAUNCH_ID: "<launch-id>", RELAY_AGENTS_SOCKET: "<socket>", RELAY_HOST_URL: "<url>", RELAY_HOST_TOKEN: "<token>" };
  // The host adds the entry's process token (`lane-procs.ts`) to the composed env of every spawn it records.
  envNames = [...Object.keys(composeEnv(config, hostEnv, owned, readText)), LANE_PROC_ENV].sort();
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

/** What the launch's exact argv and env report about themselves, in a temp session dir (see the header). */
async function probe(): Promise<{ ok: boolean; report: Record<string, unknown> }> {
  const dir = mkdtempSync(join(tmpdir(), "lane-probe-"));
  const sessionDir = join(dir, "session");
  mkdirSync(sessionDir, { mode: 0o700 });
  const env = composeEnv(
    config,
    hostEnv,
    {
      RELAY_ASSISTANT: id as string,
      RELAY_ASSISTANT_TITLE: agent?.title ?? (id as string),
      RELAY_LAUNCH_ID: "probe",
      RELAY_AGENTS_SOCKET: join(dir, "no-host.sock"),
      RELAY_HOST_URL: "http://127.0.0.1:9",
      RELAY_HOST_TOKEN: "probe",
    },
    readText,
  );
  const probeArgv = childArgv(config, { sessionDir, ...launchArgs });
  const child = OmpChild.spawn({ argv: probeArgv, env, cwd: agentHome as string, launchId: "probe", stderrPath: join(dir, "stderr.log"), log: () => undefined });
  try {
    const state = await child.getState(PROBE_MS).catch(() => null);
    const listed = await child.request({ type: "get_available_commands" }, PROBE_MS).catch(() => null);
    const available = await child.request({ type: "get_available_models" }, PROBE_MS).catch(() => null);
    const data = listed?.["data"];
    const commands =
      typeof data === "object" && data !== null && "commands" in data && Array.isArray(data.commands)
        ? data.commands.flatMap((c: unknown) =>
            typeof c === "object" && c !== null && "name" in c && typeof c.name === "string" ? [`${c.name}${"source" in c && typeof c.source === "string" ? ` (${c.source})` : ""}`] : [],
          )
        : null;
    const tools = Array.isArray(state?.["dumpTools"])
      ? state["dumpTools"].flatMap((t: unknown) => (typeof t === "object" && t !== null && "name" in t && typeof t.name === "string" ? [t.name] : []))
      : null;
    const modelOf = (m: unknown): string | null =>
      typeof m === "object" && m !== null && "provider" in m && "id" in m && typeof m.provider === "string" && typeof m.id === "string" && m.id !== "" ? `${m.provider}/${m.id}` : null;
    const model = modelOf(state?.["model"]);
    const thinkingLevel = typeof state?.["thinkingLevel"] === "string" && state["thinkingLevel"] !== "" ? state["thinkingLevel"] : null;
    const models = available?.["data"];
    const authorized =
      typeof models === "object" && models !== null && "models" in models && Array.isArray(models.models) ? models.models.flatMap((m: unknown) => modelOf(m) ?? []) : null;
    const failed: string[] = [];
    if (state === null) failed.push("omp gave no get_state answer");
    if (model === null) failed.push("model not reported by get_state");
    else if (model !== expectModel) failed.push(`model is ${model}, expected ${String(expectModel)}`);
    if (thinkingLevel === null) failed.push("thinking level not reported by get_state");
    else if (thinkingLevel !== expectEffort) failed.push(`thinking level is ${thinkingLevel}, expected ${String(expectEffort)}`);
    if (commands === null || commands.length === 0) failed.push("command list not reported by get_available_commands");
    if (tools === null || tools.length === 0) failed.push("top-level tool list (dumpTools) not reported by get_state");
    else {
      const absent = (expectTools ?? []).filter((name) => !tools.includes(name));
      if (absent.length > 0) failed.push(`top-level tools missing: ${absent.join(", ")}`);
    }
    if (authorized === null) failed.push("auth not reported: no get_available_models answer");
    else if (model !== null && !authorized.includes(model)) failed.push(`auth: ${model} is not in get_available_models (no configured credential for its provider)`);
    return {
      ok: failed.length === 0,
      report: {
        argv: probeArgv,
        effective: {
          model: model ?? "(not reported)",
          thinkingLevel: thinkingLevel ?? "(not reported)",
          topLevelTools: tools ?? "(not reported)",
          commands: commands ?? "(not reported)",
        },
        expected: { model: expectModel, thinkingLevel: expectEffort, topLevelTools: expectTools },
        tools: "dumpTools lists top-level tools only (omp://rpc.md, get_state payload): tools mounted as xd:// devices are not inventoried",
        auth:
          authorized === null
            ? "(not reported)"
            : {
                via: "get_available_models (no prompt, no login, no model call)",
                effectiveModelAvailable: model !== null && authorized.includes(model),
                note: "a model is listed only when its provider has a configured credential; omp does not refresh or check tokens here",
              },
        ...(failed.length === 0 ? {} : { failed: failed.join("; ") }),
      },
    };
  } finally {
    const closed = await child.close("operator");
    rmSync(dir, { recursive: true, force: true });
    process.stderr.write(`probe: omp ${String(child.identity.pid)} closed ${closed.outcome}; ${dir} removed\n`);
  }
}

const probed = values.probe === true && verdict.ok ? await probe() : null;

const report = {
  agent: id,
  title: agent.title,
  enabled: config.lanes.includes(id),
  preflight: verdict.ok ? "ok" : `refused: ${verdict.reason}`,
  sessionsRoot,
  argv,
  cwd: agentHome,
  nice: `${String(LANE_NICE)} (started through /usr/bin/nice: the lane tag, r10 E3)`,
  env: envNames,
  configured: {
    profile: agent.profile ?? "(omp default)",
    model: agent.model ?? "(profile/config default)",
    thinking: "(not set by the host: config/profile default)",
  },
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
  framing: "RPC protocol v1 (no negotiate_protocol): omp caps each outbound frame at 1 MiB; inbound lines are bounded by the host (MAX_INPUT_FRAME_BYTES)",
  probe: probed === null ? (values.probe === true ? "not run: preflight refused" : "not asked (--probe)") : probed.report,
  spawned: probed === null ? "nothing (no omp, no seed, no model turn)" : "one omp for the probe (no prompt, no model turn), closed with EOF",
};
process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
process.exit(verdict.ok && (probed === null || probed.ok) ? 0 : 1);
