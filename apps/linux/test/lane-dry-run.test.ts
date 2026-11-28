// Sol B6 runtime / Astra SF: `scripts/lane-dry-run.ts` reports the host's own sessions root, and `--probe`
// asks the exact launch argv for its *effective* runtime (fake omp behind a wrapper), sending no prompt
// and leaving nothing behind but its removed temp dir.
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

function setup() {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-dry-")));
  roots.push(root);
  const bun = realpathSync(spawnSync("which", ["bun"], { encoding: "utf8" }).stdout.trim());
  const bin = join(root, "bin");
  mkdirSync(bin);
  const omp = join(bin, "omp");
  const state = JSON.stringify({ model: { provider: "anthropic", id: "claude-effective" }, thinkingLevel: "high", dumpTools: [{ name: "read" }, { name: "bash" }] });
  const commands = JSON.stringify([{ name: "compact", source: "builtin" }, { name: "skill:review", source: "skill" }]);
  const log = join(root, "probe.log");
  writeFileSync(omp, `#!/bin/sh\nexec '${bun}' '${FAKE}' '--log=${log}' '--state=${state}' '--commands=${commands}' "$@"\n`);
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

  it("--probe spawns the exact argv in a temp session dir, reports the effective model, thinking level, tools and commands, sends no prompt, and leaves nothing behind", () => {
    const s = setup();
    const before = { home: tree(s.home), agentHome: tree(s.agentHome) };
    const out = s.run("--probe");
    expect(out.status).toBe(0);
    const probe = out.report["probe"] as { argv: string[]; effective: Record<string, unknown> };
    expect(probe.effective).toEqual({
      model: { provider: "anthropic", id: "claude-effective" },
      thinkingLevel: "high",
      topLevelTools: ["read", "bash"],
      commands: ["compact (builtin)", "skill:review (skill)"],
    });
    // The exact launch argv, with only the session dir moved into the (removed) temp dir.
    const sessionDir = probe.argv[probe.argv.indexOf("--session-dir") + 1] as string;
    expect(probe.argv.slice(0, 3)).toEqual([(out.report["argv"] as string[])[0], "--mode", "rpc-ui"]);
    expect(probe.argv).toContain("--no-extensions");
    expect(probe.argv.slice(-2)).toEqual(["--profile", "personal"]);
    expect(existsSync(dirname(sessionDir))).toBe(false);
    // What omp was asked: state and commands only. No prompt (no model call), no login.
    const asked = readFileSync(s.log, "utf8")
      .trim()
      .split("\n")
      .map((line) => (JSON.parse(line) as { type: string }).type);
    expect(asked).toEqual(["get_state", "get_available_commands"]);
    expect({ home: tree(s.home), agentHome: tree(s.agentHome) }).toEqual(before);
  });
});
