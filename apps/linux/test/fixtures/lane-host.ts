// A Relay Host stand-in for the host-replacement proof (Sol SF failure-bound / Sol B6 runtime): the real
// `Lanes` with real children (the fake omp, refusing EOF) and a real seed process, in a temp root. Run with bun:
//   bun lane-host.ts <root> serve    iris runs an EOF-refusing child, polaris's launch sits in its seed;
//                                    SIGTERM runs `Lanes.shutdown` first, as `src/main.ts` does, then exits
//   bun lane-host.ts <root> replace  the replacement host on the same root: iris takes a turn on a fresh
//                                    child, then is backed out to herdr on this running host (no restart)
// Prints one JSON object per line on stdout.
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OmpChild } from "../../src/agents/omp-rpc";
import { type HelloFacts, Lanes } from "../../src/assistant/lane";

const [root, mode] = process.argv.slice(2) as [string, string];
const FAKE = join(import.meta.dir, "fake-omp-rpc.ts");
const SEED = join(import.meta.dir, "fake-seed.ts");
const BUN = process.execPath;
const SHA = "d".repeat(64);
const assistantsDir = join(root, "xdg", "relay", "assistants");
const sessionsRoot = join(root, "xdg", "relay", "omp-sessions");
const agentHome = join(root, "eva");
const childEnvPath = join(agentHome, ".omp", "assistant", "child-env.json");
const pidFile = join(root, "seed.pid");
const say = (line: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};

if (mode === "serve") {
  mkdirSync(assistantsDir, { recursive: true, mode: 0o700 });
  for (const id of ["polaris", "iris"]) {
    mkdirSync(join(agentHome, ".omp", "assistant", "agents", id), { recursive: true });
    writeFileSync(join(agentHome, ".omp", "assistant", "agents", id, "prime.md"), `PRIME ${id}\n`);
  }
  // Polaris has a turn to recap, so its launch runs the (never-finishing) seed; Iris has none.
  const transcript = join(root, "old.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "old" })}\n${JSON.stringify({ type: "message", message: { role: "user" } })}\n`);
  writeFileSync(
    childEnvPath,
    JSON.stringify({
      v: 1,
      omp: "/opt/omp/bin/omp",
      ompSha256: SHA,
      bridge: "/opt/omp/relay-bridge.ts",
      bridgeSha256: SHA,
      config: "/opt/omp/config.yml",
      configSha256: SHA,
      path: ["/usr/bin", "/bin"],
      set: {},
      fromSecrets: [],
      secretsFile: "/opt/omp/secrets.env",
      seed: [BUN, SEED, `--pidfile=${pidFile}`],
      seedSha256: { [BUN]: SHA, [SEED]: SHA },
      lanes: ["polaris", "iris"],
    }),
  );
  writeFileSync(join(assistantsDir, "polaris.lane.json"), JSON.stringify({ v: 1, history: [transcript] }));
  writeFileSync(join(assistantsDir, "iris.lane.json"), JSON.stringify({ v: 1, history: [] }));
}

const agents = [
  { id: "polaris", title: "Polaris" },
  { id: "iris", title: "Iris" },
];
const lanes: Lanes = new Lanes({
  assistantsDir,
  sessionsRoot,
  agentHome,
  childEnvPath,
  logDir: join(root, "logs"),
  agent: (id) => agents.find((agent) => agent.id === id),
  sessions: () => [],
  paneOf: () => null,
  paneProcesses: () => Promise.resolve([]),
  sessionHolders: () => Promise.resolve([]),
  closePane: () => Promise.resolve("closed"),
  herdrPanes: () => Promise.resolve([]),
  reconnected: () => Promise.resolve(),
  legacyBusy: () => false,
  blocked: () => false,
  row: (id, row) => say({ row: id, text: row.text }),
  changed: () => undefined,
  providerChange: () => undefined,
  hostEnv: { HOME: join(root, "home"), USER: "rig", LOGNAME: "rig", SHELL: "/bin/zsh", TMPDIR: join(root, "tmp"), LANG: "en_US.UTF-8" },
  hostOwnedEnv: () => ({ RELAY_AGENTS_SOCKET: join(root, "agents.sock") }),
  preflightDeps: {
    sha256: () => Promise.resolve(SHA),
    realpath: (path) => path,
    exists: (path) => !path.endsWith(".local/state/omp"),
    isDir0700: () => true,
    which: (name, dirs) => `${dirs[0] ?? "/usr/bin"}/${name}`,
    home: join(root, "home"),
  },
  readSecrets: (file) => (file.endsWith("prime.md") ? readFileSync(file, "utf8") : ""),
  log: () => undefined,
  now: Date.now,
  // The real seed path (`runSeed`, Bun.spawn) is used: no seam.
  spawnChild: (spawnOptions) => {
    const child = OmpChild.spawn({
      ...spawnOptions,
      argv: [BUN, FAKE, "--ignore-eof", "--prompt-result", '--state={"isSettled":true,"queuedMessageCount":0,"isStreaming":false}'],
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
      timings: { eofMs: 5_000, termMs: 600, killMs: 600 },
    });
    const launchDir = spawnOptions.argv[spawnOptions.argv.indexOf("--session-dir") + 1] as string;
    const facts: HelloFacts = {
      sessionId: `sess-${spawnOptions.launchId}`,
      pid: child.identity.pid,
      launchId: spawnOptions.launchId,
      kind: "assistant",
      assistant: spawnOptions.env["RELAY_ASSISTANT"] as string,
      sessionFile: join(launchDir, "t.jsonl"),
    };
    setTimeout(() => {
      if (lanes.helloGate(facts) === "own") lanes.bound(facts);
    }, 30);
    return child;
  },
});
const irisPid = (): number | undefined => lanes.listing().find((lane) => lane.agent === "iris")?.owner?.pid;

if (mode === "serve") {
  await lanes.submit("iris", "hi", "user");
  say({ iris: irisPid() });
  void lanes.submit("polaris", "hi", "user").catch((error: unknown) => say({ polaris: String(error) }));
  while (!existsSync(pidFile)) await Bun.sleep(20);
  say({ seed: Number(readFileSync(pidFile, "utf8")) });
  process.on("SIGTERM", () => {
    void lanes.shutdown().then(() => {
      say({ shutdown: "done" });
      process.exit(0);
    });
  });
  say({ ready: true });
  setInterval(() => undefined, 1 << 30);
} else {
  await lanes.submit("iris", "again", "user");
  say({ iris: irisPid() });
  const back = await lanes.backout("iris", true);
  say({ backout: back.result, detail: back.detail });
  process.exit(0);
}
