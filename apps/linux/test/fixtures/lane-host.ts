// A Relay Host stand-in for the host-replacement proof (Sol SF failure-bound / Sol B6 runtime; r8 C2; r9 D1):
// the real `Lanes` with real children (the fake omp, refusing EOF) and a real seed process, in a temp root.
// Run with bun:
//   bun lane-host.ts <root> serve    iris runs an EOF-refusing child that is in the middle of an ordinary
//                                    tool call (`fake-omp-shell.ts`: a `/bin/sleep` external in its own
//                                    session and group, as omp's embedded shell runs one); polaris's launch
//                                    sits in its seed. SIGTERM runs `Lanes.shutdown` first, as `src/main.ts`
//                                    does, then exits (a SIGKILL, as a crash, runs nothing)
//   bun lane-host.ts <root> replace <pid,...>
//                                    the replacement host on the same root (no restart in between): iris takes a
//                                    turn on a fresh child, then iris and polaris are backed out to herdr. Each
//                                    answer carries `oldAlive`: whether each of <pid,...> (the first host's
//                                    processes) ran at the moment of that answer.
// Env: LANE_HOST_PS=<path> the `ps` the process record uses (a failing one: nothing can be verified; a shim may
// add rows); LANE_HOST_SIGNAL=record  every signal this host requests (`process.kill` with a signal, wherever the
// host's code calls it; r13: its only signal path) is printed (`{signal:[target,name]}`, a negative target is a
// group) and delivered only when the target is this host's own direct child itself (r14: never a group), so a request
// at anything else is visible and harmless; LANE_HOST_CHECK=1 (replace)  after the backouts, the operator's
// clearance of iris (`procsChecked`, printed as `early` while lane work runs, `checked` once the operator stopped it:
// the file `operator-stopped` exists) and a second iris backout (`after`), then the same for polaris.
// Prints one JSON object per line on stdout.
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { OmpChild } from "../../src/agents/omp-rpc";
import { type HelloFacts, Lanes } from "../../src/assistant/lane";
import { coalitionOf } from "../../src/assistant/lane-procs";
import { ownCoalition } from "./coalition";

const [root, mode, old] = process.argv.slice(2) as [string, string, string | undefined];
const FAKE = join(import.meta.dir, "fake-omp-rpc.ts");
const FAKE_SHELL = join(import.meta.dir, "fake-omp-shell.ts");
const SEED = join(import.meta.dir, "fake-seed.ts");
const BUN = process.execPath;
const SHA = "d".repeat(64);
const assistantsDir = join(root, "xdg", "relay", "assistants");
const sessionsRoot = join(root, "xdg", "relay", "omp-sessions");
const agentHome = join(root, "eva");
const childEnvPath = join(agentHome, ".omp", "assistant", "child-env.json");
const pidFile = join(root, "seed.pid");
const externalFile = join(root, "external.pid");
const say = (line: Record<string, unknown>): void => {
  process.stdout.write(`${JSON.stringify(line)}\n`);
};
const oldPids = (old ?? "").split(",").filter((pid) => pid !== "").map(Number);
/** This stand-in's own processes and the first host's (r11 coalition seam); its children join as they spawn. */
const own = new Set<number>(oldPids);
if (process.env["LANE_HOST_SIGNAL"] === "record") {
  const real = process.kill.bind(process);
  const ownChild = (pid: number): boolean => {
    try {
      return Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim()) === process.pid;
    } catch {
      return false;
    }
  };
  process.kill = ((target: number, signal?: string | number): true => {
    if (signal === 0) return real(target, 0);
    say({ signal: [target, signal ?? "SIGTERM"] });
    return target > 0 && ownChild(target) ? real(target, signal) : true;
  }) as typeof process.kill;
}
const oldAlive = (): boolean[] =>
  oldPids.map((pid) => {
    try {
      process.kill(pid, 0);
      return true;
    } catch {
      return false;
    }
  });
const childEnv = (seed: string[]): string =>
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
    seed,
    seedSha256: { [BUN]: SHA, [SEED]: SHA },
    lanes: ["polaris", "iris"],
  });
if (mode === "serve") {
  mkdirSync(assistantsDir, { recursive: true, mode: 0o700 });
  for (const id of ["polaris", "iris"]) {
    mkdirSync(join(agentHome, ".omp", "assistant", "agents", id), { recursive: true });
    writeFileSync(join(agentHome, ".omp", "assistant", "agents", id, "prime.md"), `PRIME ${id}\n`);
  }
  // Polaris has a turn to recap, so its launch runs the (never-finishing) seed; Iris has none.
  const transcript = join(root, "old.jsonl");
  writeFileSync(transcript, `${JSON.stringify({ type: "session", id: "old" })}\n${JSON.stringify({ type: "message", message: { role: "user" } })}\n`);
  writeFileSync(childEnvPath, childEnv([BUN, SEED, `--pidfile=${pidFile}`]));
  writeFileSync(join(assistantsDir, "polaris.lane.json"), JSON.stringify({ v: 1, history: [transcript] }));
  writeFileSync(join(assistantsDir, "iris.lane.json"), JSON.stringify({ v: 1, history: [] }));
} else {
  // The replacement's seed answers at once, so a hand-back's recap does not wait out `LANE_SEED_MS`.
  writeFileSync(childEnvPath, childEnv([BUN, SEED, "--quick"]));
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
  stopped: () => undefined,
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
  procs: {
    ...(process.env["LANE_HOST_PS"] === undefined ? {} : { ps: process.env["LANE_HOST_PS"] }),
    // How long a seen exit waits for what it left to leave the listing before the end goes unrecorded.
    settleMs: 500,
    // Its own lane tag, so lane work other test files leave meanwhile is never one of its strays (and the reverse).
    nice: 9,
    // r11: the kernel's coalition for its own processes (both hosts', the seed's, the external's), another for the rest.
    coalition: ownCoalition((pid) => own.has(pid) || [externalFile, pidFile].some((file) => existsSync(file) && Number(readFileSync(file, "utf8")) === pid), coalitionOf),
  },
  // Both of its lanes are canary lanes of this stand-in build (r10 E1; production: Polaris only).
  canary: ["polaris", "iris"],
  // The real seed path (`runSeed`: its own group, recorded before it is spawned) is used: no seam.
  spawnChild: (spawnOptions) => {
    const child = OmpChild.spawn({
      ...spawnOptions,
      argv: [BUN, ...(mode === "serve" ? [FAKE_SHELL, `--external-pid=${externalFile}`] : [FAKE]), "--ignore-eof", "--prompt-result", '--state={"isSettled":true,"queuedMessageCount":0,"isStreaming":false}'],
      // The lane's process token reaches the fake as omp passes it on (r9 beyond the tree).
      env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", RELAY_LANE_PROC: spawnOptions.env["RELAY_LANE_PROC"] ?? "" },
      timings: { eofMs: 5_000, termMs: 600, killMs: 600 },
    });
    own.add(child.identity.pid);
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
  while (!existsSync(externalFile)) await Bun.sleep(20);
  say({ external: Number(readFileSync(externalFile, "utf8")) });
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
  try {
    await lanes.submit("iris", "again", "user");
    say({ iris: irisPid(), oldAlive: oldAlive() });
  } catch (error) {
    say({ iris: null, refused: String(error), oldAlive: oldAlive() });
  }
  const iris = await lanes.backout("iris", true);
  say({ backout: iris.result, detail: iris.detail, oldAlive: oldAlive() });
  const polaris = await lanes.backout("polaris", true);
  say({ polaris: polaris.result, detail: polaris.detail, oldAlive: oldAlive() });
  if (process.env["LANE_HOST_CHECK"] === "1") {
    // r10 E3: the clearance is refused while lane work it can see still runs; the operator stops it, then checks again.
    const early = await lanes.procsChecked("iris");
    say({ early: early.result, detail: early.detail, oldAlive: oldAlive() });
    while (!existsSync(join(root, "operator-stopped"))) await Bun.sleep(20);
    const checked = await lanes.procsChecked("iris");
    say({ checked: checked.result, detail: checked.detail, oldAlive: oldAlive() });
    const after = await lanes.backout("iris", true);
    say({ after: after.result, detail: after.detail, oldAlive: oldAlive() });
    // A stray no lane can be told from holds every lane's proof: Polaris's reaped seed waits for the same clearance.
    const polarisChecked = await lanes.procsChecked("polaris");
    say({ polarisChecked: polarisChecked.result, detail: polarisChecked.detail, oldAlive: oldAlive() });
    const polarisAfter = await lanes.backout("polaris", true);
    say({ polarisAfter: polarisAfter.result, detail: polarisAfter.detail, oldAlive: oldAlive() });
  }
  process.exit(0);
}
