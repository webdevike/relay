// Sol B6 runtime / Astra SF: `scripts/lane-dry-run.ts` reports the host's own sessions root, and `--probe`
// asks the exact launch argv for its *effective* runtime (fake omp behind a wrapper), sending no prompt
// and leaving nothing behind but its removed temp dir. r8 (Sol ledger 'effective runtime', Astra SF): the
// probe passes only on positive answers that match `--expect-*`; an unreported field fails it.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const SCRIPT = join(__dirname, "..", "scripts", "lane-dry-run.ts");
const FAKE = join(__dirname, "fixtures/fake-omp-rpc.ts");
const roots: string[] = [];

afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const sha = (file: string): string => createHash("sha256").update(readFileSync(file)).digest("hex");

const EFFECTIVE_STATE = { model: { provider: "anthropic", id: "claude-effective" }, thinkingLevel: "high", dumpTools: [{ name: "read" }, { name: "bash" }] };
const AVAILABLE = [{ provider: "anthropic", id: "claude-effective" }, { provider: "anthropic", id: "claude-other" }];
const EXPECT = ["--expect-model", "anthropic/claude-effective", "--expect-effort", "high", "--expect-tools", "read,bash"];

/** `state`: the fake's get_state fields; `models`: its get_available_models list, or null for a fake that does not answer it. */
function setup(fake: { state?: Record<string, unknown>; models?: unknown[] | null } = {}) {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-dry-")));
  roots.push(root);
  const bun = realpathSync(spawnSync("which", ["bun"], { encoding: "utf8" }).stdout.trim());
  const bin = join(root, "bin");
  mkdirSync(bin);
  const omp = join(bin, "omp");
  const state = JSON.stringify(fake.state ?? EFFECTIVE_STATE);
  const commands = JSON.stringify([{ name: "compact", source: "builtin" }, { name: "skill:review", source: "skill" }]);
  const models = fake.models === null ? "" : ` '--models=${JSON.stringify(fake.models ?? AVAILABLE)}'`;
  const log = join(root, "probe.log");
  writeFileSync(omp, `#!/bin/sh\nexec '${bun}' '${FAKE}' '--log=${log}' '--state=${state}' '--commands=${commands}'${models} "$@"\n`);
  chmodSync(omp, 0o755);
  const bridge = join(bin, "relay-bridge.ts");
  const config = join(bin, "config.yml");
  const seedExe = join(bin, "seed");
  const seedScript = join(bin, "recap.ts");
  for (const file of [bridge, config, seedExe, seedScript]) writeFileSync(file, `// ${file}\n`);
  const agentHome = join(root, "eva");
  mkdirSync(join(agentHome, ".omp", "assistant", "agents", "polaris"), { recursive: true });
  writeFileSync(join(agentHome, ".omp", "assistant", "agents.json"), JSON.stringify({ agents: [{ id: "polaris", title: "Polaris", profile: "personal" }] }));
  writeFileSync(join(agentHome, ".omp", "assistant", "agents", "polaris", "prime.md"), "You are Polaris.\n");
  const childEnv = join(agentHome, ".omp", "assistant", "child-env.json");
  writeFileSync(
    childEnv,
    JSON.stringify({
      v: 1,
      omp,
      ompSha256: sha(omp),
      bridge,
      bridgeSha256: sha(bridge),
      config,
      configSha256: sha(config),
      path: [dirname(bun), "/usr/bin", "/bin"],
      // The fake omp is a bun script: its runtime cache would land in the child's HOME (omp itself has none).
      set: { BUN_RUNTIME_TRANSPILER_CACHE_PATH: "0" },
      fromSecrets: [],
      secretsFile: join(root, "secrets.env"),
      seed: [seedExe, seedScript],
      seedSha256: { [seedExe]: sha(seedExe), [seedScript]: sha(seedScript) },
      lanes: ["polaris"],
    }),
  );
  const home = join(root, "home");
  mkdirSync(join(home, ".omp", "run", "session-owners"), { recursive: true, mode: 0o700 });
  chmodSync(join(home, ".omp", "run", "session-owners"), 0o700);
  const run = (...extra: string[]) => {
    const out = spawnSync(bun, [SCRIPT, "--child-env", childEnv, "--agent", "polaris", "--agent-home", agentHome, "--home", home, ...extra], {
      encoding: "utf8",
      env: { ...process.env, XDG_CONFIG_HOME: join(root, "xdg") },
      timeout: 60_000,
    });
    return { status: out.status, report: JSON.parse(out.stdout) as Record<string, unknown>, stderr: out.stderr };
  };
  return { root, home, agentHome, log, run };
}

const tree = (dir: string): string[] => readdirSync(dir, { recursive: true }).map(String).sort();

describe("lane-dry-run (Sol B6 runtime / Astra SF)", { timeout: 60_000 }, () => {
  it("defaults to the host's own sessions root (src/main.ts: <dirname(assistantsDir)>/omp-sessions) and spawns nothing without --probe", () => {
    const s = setup();
    const out = s.run();
    expect(out.status).toBe(0);
    expect(out.report["sessionsRoot"]).toBe(join(s.root, "xdg", "relay", "omp-sessions"));
    expect(out.report["argv"]).toContain(join(s.root, "xdg", "relay", "omp-sessions", "polaris", "<launch-id>"));
    expect(out.report["probe"]).toBe("not asked (--probe)");
    expect(existsSync(s.log)).toBe(false);
  });

  it("lists the launch's env names as the host spawns it, RELAY_LANE_PROC included (the token every recorded spawn carries, lane-procs.ts)", () => {
    const env = setup().run().report["env"];
    expect(env).toContain("RELAY_LANE_PROC");
    expect(env).toContain("RELAY_LAUNCH_ID");
  });

  it("--probe spawns the exact argv in a temp session dir, reports the effective model, thinking level, tools, commands and auth, sends no prompt, and leaves nothing behind", () => {
    const s = setup();
    const before = { home: tree(s.home), agentHome: tree(s.agentHome) };
    const out = s.run("--probe", ...EXPECT);
    expect(out.status).toBe(0);
    const probe = out.report["probe"] as { argv: string[]; effective: Record<string, unknown>; auth: Record<string, unknown>; tools: string; failed?: string };
    expect(probe.effective).toEqual({
      model: "anthropic/claude-effective",
      thinkingLevel: "high",
      topLevelTools: ["read", "bash"],
      commands: ["compact (builtin)", "skill:review (skill)"],
    });
    expect(probe.auth).toMatchObject({ effectiveModelAvailable: true });
    expect(probe.tools).toContain("xd://");
    expect(probe.failed).toBeUndefined();
    // The exact launch argv, with only the session dir moved into the (removed) temp dir.
    const sessionDir = probe.argv[probe.argv.indexOf("--session-dir") + 1] as string;
    expect(probe.argv.slice(0, 3)).toEqual([(out.report["argv"] as string[])[0], "--mode", "rpc-ui"]);
    expect(probe.argv).toContain("--no-extensions");
    expect(probe.argv.slice(-2)).toEqual(["--profile", "personal"]);
    expect(existsSync(dirname(sessionDir))).toBe(false);
    // What omp was asked: state, commands and the authenticated model list only. No prompt (no model call), no login.
    const asked = readFileSync(s.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(asked).toEqual(["get_state", "get_available_commands", "get_available_models"]);
    expect({ home: tree(s.home), agentHome: tree(s.agentHome) }).toEqual(before);
  });

  // Astra r8 SF: `S3/lane-dry-run-probe.json` passed with `thinkingLevel: "(not reported)"`.
  it("--probe fails, naming it, when omp reports no thinking level", () => {
    const { thinkingLevel: _omitted, ...noEffort } = EFFECTIVE_STATE;
    const out = setup({ state: noEffort }).run("--probe", ...EXPECT);
    expect(out.status).toBe(1);
    expect((out.report["probe"] as { failed?: string }).failed).toBe("thinking level not reported by get_state");
  });

  it("--probe fails on every unreported field it names: model, tool list and auth", () => {
    const out = setup({ state: { thinkingLevel: "high" }, models: null }).run("--probe", ...EXPECT);
    expect(out.status).toBe(1);
    expect((out.report["probe"] as { failed?: string }).failed).toBe(
      "model not reported by get_state; top-level tool list (dumpTools) not reported by get_state; auth not reported: no get_available_models answer",
    );
  });

  it("--probe fails when the effective runtime differs from --expect-model, --expect-effort or --expect-tools, or the model has no credential", () => {
    const s = setup({ models: [{ provider: "anthropic", id: "claude-other" }] });
    const out = s.run("--probe", "--expect-model", "anthropic/claude-intended", "--expect-effort", "xhigh", "--expect-tools", "read,bash,todo");
    expect(out.status).toBe(1);
    expect((out.report["probe"] as { failed?: string }).failed).toBe(
      "model is anthropic/claude-effective, expected anthropic/claude-intended; thinking level is high, expected xhigh; top-level tools missing: todo; auth: anthropic/claude-effective is not in get_available_models (no configured credential for its provider)",
    );
  });

  it("--probe without the expected model, effort and tools is a usage error and spawns nothing", () => {
    const s = setup();
    const out = spawnSync("bun", [SCRIPT, "--child-env", join(s.agentHome, ".omp", "assistant", "child-env.json"), "--agent", "polaris", "--agent-home", s.agentHome, "--home", s.home, "--probe"], { encoding: "utf8", timeout: 60_000 });
    expect(out.status).toBe(2);
    expect(out.stderr).toContain("--expect-model");
    expect(existsSync(s.log)).toBe(false);
  });
});
