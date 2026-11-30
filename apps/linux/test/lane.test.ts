// Managed lanes (`src/assistant/lane.ts`) against a fake `omp --mode rpc-ui` child: launch, hello gate,
// one unobserved input, slash commands, exits, rollover, flip and backout from every lane state.
import { appendFileSync, chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, symlinkSync, unlinkSync, utimesSync, writeFileSync } from "node:fs";
import { execFileSync, spawn, type ChildProcess } from "node:child_process";
import { once } from "node:events";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { dirname, join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage, AgentSession, AssistantMessage } from "@relay/protocol";
import { OmpChild } from "../src/agents/omp-rpc";
import {
  grewPast,
  hasMessages,
  type HelloFacts,
  LANE_ADMIT_MIN_MS,
  LANE_DELIVER_MS,
  LANE_TURN_MS,
  type LaneAgent,
  Lanes,
  LATE_TAIL_BYTES,
  lastActivityMs,
  SCAN_BYTES,
  WALK_DEPTH,
} from "../src/assistant/lane";
import { LANE_PROC_ENV } from "../src/assistant/lane-procs";
import { ManagedProvider, type BridgeProvider } from "../src/assistant/managed-provider";
import { readOwnedLedger } from "../src/assistant/lane-store";
import type { SessionHolder } from "../src/assistant/session-lease";
import { AckFailure, type AgentProviderChange, IndeterminateAck } from "../src/seams";
import { holdTransferLock, tryTransferLock } from "./fixtures/transfer-lock-holder";
import { kernelBirth, kernelCoalition, ownCoalition } from "./fixtures/coalition";
import { recordSignals, type Signals } from "./fixtures/signals";

/** A real process's instance as the check prints it (r15): `<pid>@<kernel birth>`. */
const instance = (pid: number): string => `${String(pid)}@${kernelBirth(pid) ?? "unreadable"}`;

const FAKE = join(__dirname, "fixtures/fake-omp-rpc.ts");
const SHA_OMP = "a".repeat(64);
const SHA_BRIDGE = "b".repeat(64);
const SHA_CONFIG = "c".repeat(64);
const SHA_SEED = "d".repeat(64);
const SEED_EXE = "/opt/bun/bin/bun";
const SEED_SCRIPT = "/eva/jobs/eva-rollover/scripts/recap.ts";
const SETTLED = '--state={"isSettled":true,"queuedMessageCount":0,"isStreaming":false}';

const AGENTS: LaneAgent[] = [
  { id: "polaris", title: "Polaris", profile: "personal" },
  { id: "iris", title: "Iris", profile: "personal" },
  { id: "nova", title: "Nova", profile: "personal" },
  { id: "dot", title: "Dot", external: true },
];

interface Spawned {
  readonly argv: string[];
  readonly env: Record<string, string>;
  readonly launchId: string;
  readonly child: OmpChild;
  readonly log: string;
  readonly launchDir: string;
}

interface Rig {
  readonly lanes: Lanes;
  readonly root: string;
  readonly assistantsDir: string;
  readonly agentHome: string;
  readonly spawns: Spawned[];
  readonly seeds: string[][];
  readonly rows: { id: string; text: string }[];
  /** Herdr pane ids the lanes asked herdr to close (`closePane`). */
  readonly closed: string[];
  /** What the bridge knows of each live connection (`paneOf`), by session id; tests edit it. */
  readonly panes: Map<string, PaneFacts>;
  readonly sessions: AgentSession[];
  readonly logs: string[];
  /** The registry the lanes read (a copy of `AGENTS`); tests edit it, then call `lanes.reconcile()`. */
  readonly registry: LaneAgent[];
  readonly sessionsRoot: string;
  /** Dialog cards (and other provider changes) the lanes emitted, oldest first. */
  readonly providerChanges: AgentProviderChange[];
  /** `LanesDeps.stopped` calls (Isaac's abort, `/exit`, `/new`), in order. */
  readonly stops: { id: string; why: string }[];
  /** Commands the fake omp of spawn `i` received. */
  commands(i: number): Record<string, unknown>[];
  /** A hello as the bridge handles it: the gate decides, and an `own` connection is announced once bound. */
  hello(facts: HelloFacts): "own" | "quarantine" | null;
  /** The operator alerts written to `<assistantsDir>/../omp-lanes/alerts.jsonl`. */
  alerts(): { agent: string; kind: string; detail: string }[];
}

interface PaneFacts {
  pid: number | null;
  herdrPane: string | null;
  sessionFile: string | null;
}

const roots: string[] = [];
const procs: ChildProcess[] = [];
const rigs: Rig[] = [];
const recorders: Signals[] = [];
/** Pids of processes a test started outside a `ChildProcess` (adopted by launchd), killed after it. */
const loose: number[] = [];

/**
 * Every signal this test process sends from now on (r13, `fixtures/signals.ts`): delivered only to a rig's own
 * omp child itself (r14: what the host's spawn handles may signal; never its group), recorded and dropped
 * otherwise. The test's own hand (cleanup, the operator) uses `kill`.
 */
function recorder(): Signals {
  const signals = recordSignals((target) => rigs.some((one) => one.spawns.some((spawned) => spawned.child.identity.pid === target)));
  recorders.push(signals);
  return signals;
}

/** Recorded requests whose target is none of `r`'s own omp children (r14: a group target, `-pid`, is foreign too). */
const foreign = (signals: Signals, r: Rig): string[] => signals.sent.filter((line) => !r.spawns.some((spawned) => spawned.child.identity.pid === Number(line.split(" ")[1])));

afterEach(async () => {
  for (const signals of recorders.splice(0)) signals.restore();
  for (const pid of loose.splice(0))
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  for (const rig of rigs.splice(0)) {
    for (const s of rig.spawns) {
      try {
        process.kill(-s.child.identity.pgid, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  for (const proc of procs.splice(0)) proc.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const until = async (cond: () => boolean, ms = 8000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** A live process standing in for another omp (a successor, a bystander, a job), killed after the test. */
const anotherPid = (): number => {
  const proc = spawn("sleep", ["30"]);
  procs.push(proc);
  return proc.pid as number;
};

function transcript(path: string): string {
  writeFileSync(path, `${JSON.stringify({ type: "session" })}\n${JSON.stringify({ type: "message", message: { role: "user" } })}\n`);
  return path;
}

/**
 * The seed as recap.ts behaves: `--out <file>` (C4) gets the launch's recap; the hand-back's
 * `--append <thread.md> --id <id>` (contract 3, r8 C3) appends one section to the thread, nothing else,
 * and nothing at all when that id's section is already there (eva-stage `recap.test.ts` proves the real one).
 */
function fakeSeed(argv: string[]): { code: number | null; out: string } {
  const agent = argv[argv.indexOf("--agent") + 1] ?? "?";
  const appendAt = argv.indexOf("--append");
  const thread = appendAt === -1 ? undefined : argv[appendAt + 1];
  if (thread !== undefined) {
    const idAt = argv.indexOf("--id");
    const id = idAt === -1 ? "test" : argv[idAt + 1];
    if (idAt !== -1 && existsSync(thread) && readFileSync(thread, "utf8").includes(`## Handback recap (${id ?? ""}, `)) return { code: 0, out: '{"ok":true,"already":true}\n' };
    mkdirSync(dirname(thread), { recursive: true });
    appendFileSync(thread, `\n## Handback recap (${id ?? "test"}, ${new Date().toISOString()})\n\nRECAP ${agent}\n`);
    return { code: 0, out: '{"ok":true,"appended":true}\n' };
  }
  const at = argv.indexOf("--out");
  const out = at === -1 ? undefined : argv[at + 1];
  if (out === undefined) return { code: 0, out: "" };
  mkdirSync(dirname(out), { recursive: true });
  writeFileSync(out, `RECAP ${agent}\n`);
  return { code: 0, out: '{"ok":true,"turns":1,"wrote":true}\n' };
}

/** child-env.json with `lanes` enabled (the canary list), as the host and the job parse it. */
function writeChildEnv(path: string, lanes: readonly string[]): void {
  writeFileSync(
    path,
    JSON.stringify({
      v: 1,
      omp: "/opt/omp/bin/omp",
      ompSha256: SHA_OMP,
      bridge: "/opt/omp/relay-bridge.ts",
      bridgeSha256: SHA_BRIDGE,
      config: "/opt/omp/config.yml",
      configSha256: SHA_CONFIG,
      path: ["/usr/bin", "/bin"],
      set: { OMP_LANE_TEST: "1" },
      fromSecrets: [],
      secretsFile: "/opt/omp/secrets.env",
      seed: [SEED_EXE, SEED_SCRIPT],
      seedSha256: { [SEED_EXE]: SHA_SEED, [SEED_SCRIPT]: SHA_SEED },
      lanes,
    }).replace('"OMP_LANE_TEST"', '"LANE_TEST"'),
  );
}

function rig(o: {
  lanes?: Record<string, object | string>;
  herdr?: Record<string, object>;
  flags?: string[] | ((n: number) => string[]);
  seed?: (argv: string[]) => { code: number | null; out: string } | Promise<{ code: number | null; out: string }>;
  hello?: (s: { launchId: string; pid: number; launchDir: string; id: string }) => HelloFacts | null;
  ompSha?: string;
  sessions?: AgentSession[];
  childEnv?: boolean;
  /** Called on every lane change, as the host's listeners are: they read the lanes back at once. */
  changed?: (lanes: Lanes, id: string) => void;
  paneProcesses?: (paneId: string) => Promise<readonly number[]>;
  /** Each preflight hash: answers `pin` (the matching sha) when it likes, or never; `signal` aborts with the turn's deadline or a cancel. */
  hash?: (path: string, pin: string, signal?: AbortSignal) => Promise<string>;
  /** Herdr's close of a pane (after the rig records it in `closed`); `unknown`: herdr never answered. */
  closePane?: (paneId: string) => Promise<"closed" | "unknown" | undefined>;
  /** Every agent pane herdr lists (`herdr agent list`); default none. */
  herdrPanes?: () => Promise<readonly { paneId: string; agent: string }[]>;
  legacyBusy?: (id: string) => boolean;
  now?: () => number;
  /** The first n closes of every spawned child end `stuck` and leave it running (a child that outlives its ladder). */
  stuckCloses?: number;
  admitMs?: number;
  /** child-env.json `lanes` (default polaris and iris). */
  allowed?: string[];
  /** Runs before `Lanes` is built (files a restart would find). */
  setup?: (paths: { assistantsDir: string; sessionsRoot: string }) => void;
  /** Monotonic ms for lane deadlines (`LanesDeps.clock`). */
  clock?: () => number;
  /** The child's close ladder (default 600 ms each step; production is 5 s EOF, 3 s SIGTERM, 2 s SIGKILL). */
  timings?: { eofMs: number; termMs: number; killMs: number };
  /** Who holds the recorded transcript's omp session lease or writes it (`sessionHolders`), by session id and transcript; default none. */
  sessionHolders?: (sessionId: string, transcript: string) => Promise<readonly SessionHolder[]>;
  /** More registry assistants besides `AGENTS` (present when `Lanes` is built). */
  agents?: LaneAgent[];
  /** Reuse this root (a host restart on the same files); default a fresh temp dir. */
  root?: string;
  /** How long a backout's answer waits before it says pending. */
  backoutAnswerMs?: number;
  /** Awaited inside every preflight hash (a slow launch preflight). */
  preflightGate?: () => Promise<void>;
  /** The lanes' process-record seams (`LanesDeps.procs`), e.g. a signal recorder; the lane tag defaults to this file's own (5). */
  procs?: ConstructorParameters<typeof Lanes>[0]["procs"];
  /** The canary set of this rig's build (`LanesDeps.canary`); default polaris and iris (production: polaris). */
  canary?: readonly string[];
  /** A Seatbelt profile every spawned child runs under, applied before its launcher (`sandbox-exec -p`): a sandbox that refuses `setpriority`. */
  sandbox?: string;
}): Rig {
  const root = o.root ?? realpathSync(mkdtempSync(join(tmpdir(), "lane-")));
  roots.push(root);
  const assistantsDir = join(root, "xdg", "relay", "assistants");
  const agentHome = join(root, "eva");
  mkdirSync(assistantsDir, { recursive: true, mode: 0o700 });
  for (const id of ["polaris", "iris"]) {
    mkdirSync(join(agentHome, ".omp", "assistant", "agents", id), { recursive: true });
    writeFileSync(join(agentHome, ".omp", "assistant", "agents", id, "prime.md"), `PRIME ${id}\n`);
  }
  const childEnvPath = join(agentHome, ".omp", "assistant", "child-env.json");
  if (o.childEnv !== false) writeChildEnv(childEnvPath, o.allowed ?? ["polaris", "iris"]);
  for (const [id, body] of Object.entries(o.lanes ?? {}))
    writeFileSync(join(assistantsDir, `${id}.lane.json`), typeof body === "string" ? body : JSON.stringify(body));
  for (const [id, body] of Object.entries(o.herdr ?? {})) writeFileSync(join(assistantsDir, `${id}.json`), JSON.stringify(body));
  const spawns: Spawned[] = [];
  const seeds: string[][] = [];
  const rows: { id: string; text: string }[] = [];
  const closed: string[] = [];
  const panes = new Map<string, PaneFacts>();
  const logs: string[] = [];
  const sessions: AgentSession[] = o.sessions ?? [];
  const registry: LaneAgent[] = [...AGENTS, ...(o.agents ?? [])];
  const sessionsRoot = join(root, "xdg", "relay", "omp-sessions");
  const providerChanges: AgentProviderChange[] = [];
  const stops: { id: string; why: string }[] = [];
  o.setup?.({ assistantsDir, sessionsRoot });
  let lanes: Lanes | null = null;
  const created: Rig = {
    get lanes(): Lanes {
      return lanes as Lanes;
    },
    root,
    assistantsDir,
    agentHome,
    spawns,
    seeds,
    rows,
    closed,
    panes,
    sessions,
    logs,
    registry,
    providerChanges,
    stops,
    sessionsRoot,
    commands: (i) => {
      const s = spawns[i];
      if (s === undefined || !existsSync(s.log)) return [];
      return readFileSync(s.log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
    hello: (facts) => {
      const verdict = (lanes as Lanes).helloGate(facts);
      if (verdict === "own") (lanes as Lanes).bound(facts);
      return verdict;
    },
    alerts: () => {
      const file = join(root, "xdg", "relay", "omp-lanes", "alerts.jsonl");
      if (!existsSync(file)) return [];
      return readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as { agent: string; kind: string; detail: string });
    },
  };
  lanes = new Lanes({
    assistantsDir,
    sessionsRoot,
    agentHome,
    childEnvPath,
    logDir: join(root, "logs"),
    agent: (id) => registry.find((agent) => agent.id === id),
    sessions: () => sessions,
    paneOf: (sessionId) => panes.get(sessionId) ?? null,
    paneProcesses: o.paneProcesses ?? (() => Promise.resolve([])),
    closePane: async (paneId) => {
      closed.push(paneId);
      return (await o.closePane?.(paneId)) ?? "closed";
    },
    herdrPanes: o.herdrPanes ?? (() => Promise.resolve([])),
    sessionHolders: o.sessionHolders ?? (() => Promise.resolve([])),
    reconnected: () => Promise.resolve(),
    legacyBusy: o.legacyBusy ?? (() => false),
    blocked: () => false,
    row: (id, row: AssistantMessage) => rows.push({ id, text: row.text }),
    // As in the host, listeners attach after construction: changes while `Lanes` loads its lanes reach nobody.
    changed: (id) => {
      if (lanes !== null) o.changed?.(lanes, id);
    },
    providerChange: (change) => providerChanges.push(change),
    stopped: (id, why) => stops.push({ id, why }),
    hostEnv: { HOME: join(root, "home"), USER: "rig", LOGNAME: "rig", SHELL: "/bin/zsh", TMPDIR: join(root, "tmp"), LANG: "en_US.UTF-8" },
    hostOwnedEnv: () => ({ RELAY_AGENTS_SOCKET: join(root, "agents.sock") }),
    preflightDeps: {
      sha256: async (path, signal) => {
        await o.preflightGate?.();
        const pin = path.includes("relay-bridge") ? SHA_BRIDGE : path.endsWith("config.yml") ? SHA_CONFIG : path === SEED_EXE || path === SEED_SCRIPT ? SHA_SEED : (o.ompSha ?? SHA_OMP);
        return o.hash === undefined ? pin : o.hash(path, pin, signal);
      },
      realpath: (path) => path,
      exists: (path) => !path.endsWith(".local/state/omp"),
      isDir0700: () => true,
      which: (name, dirs) => `${dirs[0] ?? "/usr/bin"}/${name}`,
      home: join(root, "home"),
    },
    // Secrets are empty; the prime is read for real (flip's `preflightLane` checks it is not blank).
    readSecrets: (file) => (file.endsWith("prime.md") ? readFileSync(file, "utf8") : ""),
    log: (line) => logs.push(line),
    now: o.now ?? Date.now,
    ...(o.clock === undefined ? {} : { clock: o.clock }),
    ...(o.admitMs === undefined ? {} : { admitMs: o.admitMs }),
    ...(o.backoutAnswerMs === undefined ? {} : { backoutAnswerMs: o.backoutAnswerMs }),
    // Its own lane tag, so lane work other test files leave meanwhile is never one of its strays (and the reverse);
    // r11: only its own children are in the host's coalition (`fixtures/coalition.ts`).
    // r15: kernel births are the kernel's (the spawn's recorded one, a candidate's instance).
    procs: { nice: 5, settleMs: 300, coalition: ownCoalition((pid) => spawns.some((spawned) => spawned.child.identity.pid === pid)), kernelBirth, ...o.procs },
    canary: o.canary ?? ["polaris", "iris"],
    runSeed: async (argv) => {
      seeds.push(argv);
      return o.seed === undefined ? fakeSeed(argv) : o.seed(argv);
    },
    spawnChild: (spawnOptions) => {
      const n = spawns.length;
      const log = join(root, `fake-${String(n)}.log`);
      const flags = typeof o.flags === "function" ? o.flags(n) : (o.flags ?? []);
      const child = OmpChild.spawn({
        ...spawnOptions,
        ...(o.sandbox === undefined ? {} : { launcher: ["/usr/bin/sandbox-exec", "-p", o.sandbox, ...(spawnOptions.launcher ?? [])] }),
        argv: ["bun", FAKE, `--log=${log}`, ...flags],
        // The lane's process token reaches the fake as omp passes it on to its externals (r9 beyond the tree).
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin", ...(spawnOptions.env[LANE_PROC_ENV] === undefined ? {} : { [LANE_PROC_ENV]: spawnOptions.env[LANE_PROC_ENV] }) },
        timings: o.timings ?? { eofMs: 600, termMs: 600, killMs: 600 },
      });
      let stuck = o.stuckCloses ?? 0;
      if (stuck > 0) {
        const real = child.close.bind(child);
        child.close = (mode) => {
          if (stuck <= 0 || !child.alive()) return real(mode);
          stuck -= 1;
          return Promise.resolve({ outcome: "stuck", code: null, signal: null, ms: 0 });
        };
      }
      const dirAt = spawnOptions.argv.indexOf("--session-dir");
      const launchDir = spawnOptions.argv[dirAt + 1] as string;
      const id = spawnOptions.env["RELAY_ASSISTANT"] as string;
      spawns.push({ argv: spawnOptions.argv, env: spawnOptions.env, launchId: spawnOptions.launchId, child, log, launchDir });
      const facts =
        o.hello === undefined
          ? { sessionId: `sess-${spawnOptions.launchId}`, pid: child.identity.pid, launchId: spawnOptions.launchId, kind: "assistant", assistant: id, sessionFile: join(launchDir, "t.jsonl") }
          : o.hello({ launchId: spawnOptions.launchId, pid: child.identity.pid, launchDir, id });
      if (facts !== null) setTimeout(() => created.hello(facts), 30);
      return child;
    },
  });
  rigs.push(created);
  return created;
}

/** A bridge row for `sessionId` (role user, text `text`): what the phone sees, not a durable receipt on its own. */
const userRow = (sessionId: string, text = "x"): { kind: "conversation"; sessionId: string; appended: AgentMessage[] } => ({
  kind: "conversation",
  sessionId,
  appended: [{ id: `u-${String(Math.random())}`, role: "user", text, at: Date.now() } as unknown as AgentMessage],
});

/** omp persisted a user row `text` in spawn `i`'s transcript (`<launchDir>/t.jsonl`), and the bridge reported it. Returns the file. */
function land(r: Rig, i: number, text: string): string {
  const s = r.spawns[i] as Spawned;
  const file = join(s.launchDir, "t.jsonl");
  appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text }] } })}\n`);
  r.lanes.observe(userRow(r.lanes.sessionOf(s.env["RELAY_ASSISTANT"] as string) as string, text));
  return file;
}

/** The transcript last written an hour ago: past the rollover job's busy window. */
function aged(file: string): void {
  const hourAgo = new Date(Date.now() - 3_600_000);
  utimesSync(file, hourAgo, hourAgo);
}

const refusal = async (promise: Promise<unknown>): Promise<{ code: string; message: string }> => {
  try {
    await promise;
  } catch (error) {
    if (error instanceof AckFailure) return { code: error.error.code, message: error.error.message };
    throw error;
  }
  throw new Error("expected a refusal");
};

const laneFile = (r: Rig, id: string): Record<string, unknown> =>
  JSON.parse(readFileSync(join(r.assistantsDir, `${id}.lane.json`), "utf8")) as Record<string, unknown>;

/** A bridge session with only the fields lanes read (id, status, kind, assistant, pane). */
const fixtureSession = (fields: { id: string; status: string; kind?: string; assistant?: string; herdrPane?: string }): AgentSession =>
  fields as unknown as AgentSession;

describe("managed launch", { timeout: 20_000 }, () => {
  it("holds a wrong assigned profile before recap or child launch", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    r.registry[0] = { id: "polaris", title: "Polaris", profile: "work" };
    expect((await refusal(r.lanes.submit("polaris", "fixture", "user"))).message).toContain("requires the personal profile");
    expect(r.seeds).toEqual([]);
    expect(r.spawns).toEqual([]);
  });

  it.each(["managed", "herdr"])("holds %s model changes on drift or a busy owner before either transport writes", async (kind) => {
    const managed = kind === "managed";
    const r = rig({ lanes: managed ? { polaris: { v: 1, history: [] } } : {} });
    if (managed) await r.lanes.submit("polaris", "fixture", "user");
    const sessionId = managed ? r.lanes.sessionOf("polaris")! : "fixture-pane";
    if (managed) r.panes.set(sessionId, { pid: r.spawns[0]!.child.identity.pid, herdrPane: null, sessionFile: null });
    const session = { ...fixtureSession({ id: sessionId, assistant: "polaris", kind: "assistant", status: "idle" }), account: { profile: "work" } };
    r.sessions.push(session);
    const applied: string[] = [];
    const provider = new ManagedProvider({ configure: () => { applied.push(sessionId); return Promise.resolve(); } } as unknown as BridgeProvider, r.lanes);
    const select = () => provider.configure({ sessionId, model: { provider: "openai-codex", id: "gpt-6.2-astra" } });
    const modelWrites = () => managed ? r.commands(0).filter(frame => frame["type"] === "set_model") : applied;
    expect((await refusal(select())).message).toContain("must both be personal");
    session.account.profile = "personal";
    session.status = "working";
    expect((await refusal(select())).message).toContain("not at an idle boundary");
    expect(modelWrites()).toHaveLength(0);
    session.status = "idle";
    await select();
    expect(modelWrites()).toHaveLength(1);
  });

  it("seeds from the lane's last file, spawns a fresh --session-dir child, records once, primes, then delivers the turn", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    const r = rig({ lanes: { polaris: { v: 1, history: [old] } } });
    await r.lanes.submit("polaris", "hello there", "user");

    expect(r.seeds).toHaveLength(1);
    const seed = r.seeds[0] as string[];
    expect(seed.slice(0, 2)).toEqual([SEED_EXE, SEED_SCRIPT]);
    expect(seed[seed.indexOf("--from") + 1]).toBe(old);
    // C4: the managed seed writes the host-owned recap file of this launch (outside the lane dir), never thread.md, and carries no stamp.
    const recapFile = join(r.sessionsRoot, ".recaps", `polaris-${(r.spawns[0] as Spawned).launchId}.md`);
    expect(seed[seed.indexOf("--out") + 1]).toBe(recapFile);
    expect(existsSync(recapFile)).toBe(false);
    expect(seed).not.toContain("--thread");
    expect(seed).not.toContain("--stamp");

    const s = r.spawns[0] as Spawned;
    expect(s.argv.slice(0, 4)).toEqual(["/opt/omp/bin/omp", "--mode", "rpc-ui", "--session-dir"]);
    expect(s.launchDir).toBe(join(r.root, "xdg", "relay", "omp-sessions", "polaris", s.launchId));
    for (const flag of ["--resume", "--continue", "--restore"]) expect(s.argv).not.toContain(flag);
    expect(s.env).toMatchObject({ RELAY_ASSISTANT: "polaris", RELAY_LAUNCH_ID: s.launchId, LANE_TEST: "1", PATH: "/usr/bin:/bin" });
    expect(Object.keys(s.env).some((key) => key.startsWith("VITEST"))).toBe(false);

    const record = laneFile(r, "polaris");
    expect(record["sessionFile"]).toBe(join(s.launchDir, "t.jsonl"));
    expect(record["history"]).toEqual([old]);

    await until(() => r.commands(0).filter((c) => c["type"] === "prompt").length === 2);
    const sent = r.commands(0).map((c) => [c["type"], c["message"], c["streamingBehavior"]]);
    expect(sent).toEqual([
      ["set_event_filter", undefined, undefined],
      ["set_ask_dialog", undefined, undefined],
      ["prompt", "PRIME polaris\n\n## Recap of your last conversation\n\nRECAP polaris", undefined],
      // omp's command list, for classifying phone slash commands (lane-slash.ts).
      ["get_available_commands", undefined, undefined],
      ["prompt", "hello there", "steer"],
    ]);
    // omp admitted the turn: the lane takes the next input (its admission is its receipt).
    expect(r.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "ready.open", owner: { pid: s.child.identity.pid, launchId: s.launchId } });
  });

  it("refuses the turn before spawning when the seed fails, and stays launchable", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    let fail = true;
    const r = rig({ lanes: { polaris: { v: 1, history: [old] } }, seed: () => (fail ? { code: 3, out: "contended" } : { code: 0, out: "nothing to recap\n" }) });
    const refused = await refusal(r.lanes.submit("polaris", "hi", "user"));
    expect(refused.code).toBe("agent_launch_failed");
    expect(refused.message).toContain("couldn't refresh its notes");
    expect(r.spawns).toHaveLength(0);
    expect(laneFile(r, "polaris")["sessionFile"]).toBeUndefined();
    fail = false;
    await r.lanes.submit("polaris", "hi", "user");
    expect(r.spawns).toHaveLength(1);
  });

  it("refuses a launch whose pinned omp hash does not match; nothing is spawned", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, ompSha: "c".repeat(64) });
    const refused = await refusal(r.lanes.submit("polaris", "hi", "user"));
    expect(refused.message).toContain("omp sha256 does not match");
    expect(r.spawns).toHaveLength(0);
  });

  it("contract 2 / C1: a loaded lane whose child-env.json stops enabling it keeps its authority, held (config_withdrawn): no launch, never herdr; backout still returns it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    expect(r.lanes.managed("polaris")).toBe(true);
    writeChildEnv(join(r.agentHome, ".omp", "assistant", "child-env.json"), []);
    expect(r.lanes.managed("polaris")).toBe(true);
    const refused = await refusal(r.lanes.submit("polaris", "hi", "user"));
    expect(refused.message).toContain("config_withdrawn");
    expect(r.spawns).toHaveLength(0);
    expect(r.seeds).toHaveLength(0);
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(false);
  });

  it("fails the launch visibly when the child never says hello, and stops it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, hello: () => null });
    // The register deadline is 30 s; the test shortens nothing, so it only checks the child is gone once refused.
    const pending = refusal(r.lanes.submit("polaris", "hi", "user"));
    await until(() => r.spawns.length === 1);
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    // Simulate the deadline by stopping the lane from the outside the same way: backout from `starting`.
    const back = await r.lanes.backout("polaris", false);
    expect(back.result).toBe("returned");
    expect((await pending).message).toContain("switching back");
    await until(() => !alive(pid));
  });
});

describe("lane changes", { timeout: 20_000 }, () => {
  it("lets a change listener read the lanes while a lane loads (no re-entrant load)", async () => {
    const seen: string[] = [];
    const r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      changed: (lanes, id) => {
        seen.push(`${id} ${String(lanes.managed(id))} ${String(lanes.listing().length)}`);
      },
    });
    expect(r.lanes.managed("polaris")).toBe(true);
    await r.lanes.submit("polaris", "hi", "user");
    expect(seen.length).toBeGreaterThan(0);
    expect(seen.every((line) => line === "polaris true 1")).toBe(true);
    expect(r.logs.filter((line) => line.includes("managed lane"))).toHaveLength(1);
  });

  it("answers a backout as returned even when a change listener reads the lanes as the lane finishes", async () => {
    const r = rig({ lanes: { polaris: "{corrupt" }, changed: (lanes, id) => void lanes.managed(id) });
    expect(await r.lanes.backout("polaris", false)).toMatchObject({ result: "returned" });
    expect(r.lanes.managed("polaris")).toBe(false);
  });
});

describe("hello gate", { timeout: 20_000 }, () => {
  it("accepts only the spawned pid as the lane's child and quarantines every other hello naming the lane, without closing anything", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const s = r.spawns[0] as Spawned;
    const own = `sess-${s.launchId}`;
    const bystander = spawn("sleep", ["30"]);
    procs.push(bystander);
    const otherPid = bystander.pid as number;

    expect(r.lanes.helloGate({ sessionId: "foreign-1", pid: otherPid, kind: "assistant", assistant: "polaris" })).toBe("quarantine");
    expect(r.lanes.helloGate({ sessionId: own, pid: otherPid, kind: "assistant" })).toBe("quarantine");
    expect(r.lanes.helloGate({ sessionId: "x", pid: s.child.identity.pid, launchId: "another-launch", kind: "assistant", assistant: "polaris" })).toBe("quarantine");
    // Same pid, our launch id, reconnecting: own (replaces the socket in the bridge).
    expect(r.hello({ sessionId: own, pid: s.child.identity.pid, launchId: s.launchId, kind: "assistant", assistant: "polaris" })).toBe("own");
    // In-process new session (F33): no launch id, file under the launch dir: own, and the lane file follows it.
    const next = join(s.launchDir, "t2.jsonl");
    writeFileSync(join(s.launchDir, "t.jsonl"), "{}\n");
    expect(r.hello({ sessionId: "sess-2", pid: s.child.identity.pid, kind: "assistant", assistant: "polaris", sessionFile: next })).toBe("own");
    expect(r.lanes.sessionOf("polaris")).toBe("sess-2");
    expect(laneFile(r, "polaris")).toMatchObject({ sessionFile: next, history: [join(s.launchDir, "t.jsonl")] });
    // Own pid with a file outside the launch dir is not the lane's session.
    expect(r.lanes.helloGate({ sessionId: "sess-3", pid: s.child.identity.pid, kind: "assistant", assistant: "polaris", sessionFile: "/elsewhere/t.jsonl" })).toBe("quarantine");

    // Unmanaged and external lanes keep the bridge's own path.
    expect(r.lanes.helloGate({ sessionId: "n1", pid: otherPid, kind: "assistant", assistant: "nova" })).toBeNull();
    expect(r.lanes.helloGate({ sessionId: "d1", kind: "assistant", assistant: "dot" })).toBeNull();
    expect(r.lanes.helloGate({ sessionId: "g1", pid: otherPid })).toBeNull();

    expect(r.closed).toEqual([]);
    expect(alive(otherPid)).toBe(true);
    expect(r.lanes.listing()[0]?.quarantined.map((q) => q.sessionId).sort()).toEqual(["foreign-1", own, "sess-3", "x"].sort());
  });

  it("quarantines a hello naming a lane whose file exists even before the lane has a child", () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    expect(r.lanes.helloGate({ sessionId: "early", pid: 999_999, kind: "assistant", assistant: "polaris" })).toBe("quarantine");
    expect(r.spawns).toHaveLength(0);
  });

  it("registers the launch only on the spawned pid's hello with its launch id and a transcript of its own session", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, hello: () => null });
    const launching = r.lanes.submit("polaris", "hi", "user");
    await until(() => r.spawns.length === 1);
    const s = r.spawns[0] as Spawned;
    const pid = s.child.identity.pid;
    const file = join(s.launchDir, "t.jsonl");
    // First hello without the launch id: not proof it is this launch.
    expect(r.lanes.helloGate({ sessionId: "a", pid, kind: "assistant", assistant: "polaris", sessionFile: file })).toBe("quarantine");
    // A transcript already on disk whose header names another session.
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "someone-else" })}\n`);
    expect(r.lanes.helloGate({ sessionId: "b", pid, launchId: s.launchId, kind: "assistant", assistant: "polaris", sessionFile: file })).toBe("quarantine");
    expect(r.lanes.listing()[0]?.state).toBe("starting");
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "c" })}\n`);
    expect(r.hello({ sessionId: "c", pid, launchId: s.launchId, kind: "assistant", assistant: "polaris", sessionFile: file })).toBe("own");
    await launching;
    expect(r.lanes.sessionOf("polaris")).toBe("c");
  });

  it("Sol B1 bind-before-publish: the gate's verdict alone gives the lane no session; only the bridge's bind does", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, hello: () => null });
    const launching = r.lanes.submit("polaris", "hi", "user");
    await until(() => r.spawns.length === 1);
    const s = r.spawns[0] as Spawned;
    const facts = { sessionId: "bound-1", pid: s.child.identity.pid, launchId: s.launchId, kind: "assistant", assistant: "polaris" };
    expect(r.lanes.helloGate(facts)).toBe("own");
    // Decided, not yet bound: the lane has no session to route to and the launch has not gone on to its prime.
    await new Promise((res) => setTimeout(res, 50));
    expect(r.lanes.sessionOf("polaris")).toBeNull();
    expect(r.lanes.owns("bound-1")).toBe(false);
    expect(r.lanes.listing()[0]?.state).toBe("starting");
    r.lanes.bound(facts);
    await launching;
    expect(r.lanes.sessionOf("polaris")).toBe("bound-1");
  });

  it("Sol B1 / Astra B4: an own-pid hello whose existing transcript has no readable session header is parked, not taken", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, hello: () => null });
    const pending = r.lanes.submit("polaris", "hi", "user").catch(() => undefined);
    await until(() => r.spawns.length === 1);
    const s = r.spawns[0] as Spawned;
    const file = join(s.launchDir, "t.jsonl");
    writeFileSync(file, '{"type":"title","title":"x"}\n{"type":"session","id":\n');
    expect(r.hello({ sessionId: "h1", pid: s.child.identity.pid, launchId: s.launchId, kind: "assistant", assistant: "polaris", sessionFile: file })).toBe("quarantine");
    expect(r.lanes.sessionOf("polaris")).toBeNull();
    expect(r.lanes.listing()[0]?.state).toBe("starting");
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    await pending;
  });

  it("Sol B1 late status file: a transcript the own child reports later is recorded only once its header names its session; a foreign one is alerted, never recorded", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const s = r.spawns[0] as Spawned;
    const own = r.lanes.sessionOf("polaris") as string;
    const recorded = laneFile(r, "polaris")["sessionFile"];
    const foreign = join(s.launchDir, "other.jsonl");
    writeFileSync(foreign, `${JSON.stringify({ type: "session", id: "someone-else" })}\n`);
    r.sessions.push({ ...fixtureSession({ id: own, status: "idle", kind: "assistant", assistant: "polaris" }), sessionFile: foreign });
    r.lanes.observe({ kind: "sessions" });
    expect(laneFile(r, "polaris")["sessionFile"]).toBe(recorded);
    expect(r.alerts()).toEqual([expect.objectContaining({ agent: "polaris", kind: "quarantine", detail: expect.stringContaining("someone-else") })]);
    // Its own file, header and all: followed.
    const mine = join(s.launchDir, "mine.jsonl");
    writeFileSync(mine, `${JSON.stringify({ type: "session", id: own })}\n`);
    r.sessions.splice(0, 1, { ...fixtureSession({ id: own, status: "idle", kind: "assistant", assistant: "polaris" }), sessionFile: mine } as AgentSession);
    r.lanes.observe({ kind: "sessions" });
    expect(laneFile(r, "polaris")["sessionFile"]).toBe(mine);
  });

  it("Sol B1 / Astra 4 containment: an unreadable transcript in a hello or an unwritable lane file in a bridge change stays that lane's; nothing throws into the bridge", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] }, iris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const s = r.spawns[0] as Spawned;
    const own = r.lanes.sessionOf("polaris") as string;
    // A hello naming a transcript the host cannot read: parked, not thrown.
    const locked = join(s.launchDir, "locked.jsonl");
    writeFileSync(locked, `${JSON.stringify({ type: "session", id: "sess-z" })}\n`, { mode: 0o000 });
    expect(() => r.hello({ sessionId: "sess-z", pid: s.child.identity.pid, kind: "assistant", assistant: "polaris", sessionFile: locked })).not.toThrow();
    expect(r.lanes.listing().find((l) => l.agent === "polaris")?.quarantined.map((q) => q.sessionId)).toContain("sess-z");
    // A lane file the host cannot write while following a new transcript: contained to that lane and alerted.
    const next = join(s.launchDir, "next.jsonl");
    writeFileSync(next, `${JSON.stringify({ type: "session", id: own })}\n`);
    r.sessions.push({ ...fixtureSession({ id: own, status: "idle", kind: "assistant", assistant: "polaris" }), sessionFile: next });
    chmodSync(r.assistantsDir, 0o500);
    try {
      expect(() => {
        r.lanes.observe({ kind: "sessions" });
        r.lanes.observe({ kind: "sessions" });
      }).not.toThrow();
    } finally {
      chmodSync(r.assistantsDir, 0o700);
    }
    expect(r.alerts().filter((a) => a.kind === "persist_failed").length).toBeGreaterThanOrEqual(1);
    // Every other lane carries on.
    await r.lanes.submit("iris", "fine", "user");
  });

  it("never loads, gates or flips an external or unknown assistant, whatever lane file exists for it", async () => {
    const r = rig({ lanes: { dot: { v: 1, history: [] }, ghost: { v: 1, history: [] } } });
    expect(r.lanes.managed("dot")).toBe(false);
    expect(r.lanes.managed("ghost")).toBe(false);
    expect(r.lanes.listing()).toEqual([]);
    expect(r.lanes.helloGate({ sessionId: "d1", pid: 5151, kind: "assistant", assistant: "dot" })).toBeNull();
    expect(r.lanes.helloGate({ sessionId: "g1", pid: 5152, kind: "assistant", assistant: "ghost" })).toBeNull();
    expect((await refusal(r.lanes.flip("dot"))).code).toBe("invalid_command");
    expect(r.logs.some((line) => line.includes("dot.lane.json ignored"))).toBe(true);
  });

  it("keeps at most the newest 32 quarantined connections per lane", () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    for (let n = 0; n < 40; n += 1) r.lanes.helloGate({ sessionId: `stray-${String(n)}`, pid: 900_000 + n, kind: "assistant", assistant: "polaris" });
    const kept = r.lanes.listing()[0]?.quarantined.map((q) => q.sessionId) ?? [];
    expect(kept).toHaveLength(32);
    expect(kept[0]).toBe("stray-8");
    expect(kept.at(-1)).toBe("stray-39");
  });
});

/** The request id of the `prompt` spawn `i` received with `message`. */
const requestOf = (r: Rig, i: number, message: string): string => String(r.commands(i).find((c) => c["type"] === "prompt" && c["message"] === message)?.["id"]);
/** The fake omp of spawn `i` writes `frames` to its stdout, as omp would on its own (a late answer). */
const emit = (r: Rig, i: number, ...frames: Record<string, unknown>[]): void => {
  (r.spawns[i] as Spawned).child.send({ type: "fake_frames", frames });
};
const prompts = (r: Rig, i: number): unknown[] => r.commands(i).filter((c) => c["type"] === "prompt").map((c) => c["message"]);
const PNG = { mimeType: "image/png", data: "iVBORw0KGgo=" };
const WORKING = '--state={"isSettled":false,"isStreaming":true,"queuedMessageCount":0}';
const ROLLOVER_LINE = "[From Polaris's background jobs] Rollover: fresh context. Your recap of the last conversation is above; your notes are in work/eva/agents/polaris/thread.md";
const enospc = (): Error => Object.assign(new Error("ENOSPC: no space left on device, write"), { code: "ENOSPC" });
const JPG = { mimeType: "image/jpeg", data: "/9j/4AAQSkZJRgABAQ==" };
const STILL_WORKING = "Polaris is still working on your last message; send this once it replies.";
/** Waits until the lane has read every frame spawn `i` wrote so far: a later answer of the same pipe is a barrier. */
const drain = async (r: Rig, i: number): Promise<void> => {
  await (r.spawns[i] as Spawned).child.request({ type: "get_available_thinking_levels" }, 5_000);
};
/** omp completes the prompt `message` of spawn `i` (`prompt_result` with `status`), and the lane has read it. */
const finish = async (r: Rig, i: number, message: string, status = "completed"): Promise<void> => {
  emit(r, i, { type: "prompt_result", id: requestOf(r, i, message), agentInvoked: true, status, ...(status === "error" ? { error: { message: "rate limited" } } : {}) });
  await drain(r, i);
};

describe("one unconfirmed input (Sol B2 / Astra 6)", { timeout: 20_000 }, () => {
  it("Sol B2 / Astra 3c contract 5: while omp has not completed a user input, the next is refused with nothing written (never steered); its prompt_result frees the lane", async () => {
    // The turn runs on: no prompt_result yet.
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [WORKING] });
    await r.lanes.submit("polaris", "start the long job", "user");
    for (const [text, images] of [
      ["also check the logs", undefined],
      ["and this photo", [PNG]],
      ["/compact", undefined],
    ] as const) {
      const refused = await refusal(r.lanes.submit("polaris", text, "user", images));
      expect(refused).toEqual({ code: "agent_cannot_respond", message: STILL_WORKING });
    }
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "start the long job"]);
    expect(r.commands(0).some((c) => c["type"] === "compact")).toBe(false);
    await finish(r, 0, "start the long job");
    await r.lanes.submit("polaris", "also check the logs", "user");
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "start the long job", "also check the logs"]);
    expect(r.lanes.listing()[0]).toMatchObject({ state: "ready.open", unobserved: null });
  });

  it("Astra 3c: a success, a late error and the result coalesced in one read: the error is shown once and the lane is free (phases moved before the next frame)", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--coalesce=risky"] });
    await r.lanes.submit("polaris", "risky", "user");
    await drain(r, 0);
    const errors = r.rows.filter((row) => row.text.includes("“risky”"));
    expect(errors.map((row) => row.text)).toEqual(["Polaris took “risky” but then reported an error (provider failed after queueing). Check what completed before sending it again."]);
    await r.lanes.submit("polaris", "next", "user");
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "risky", "next"]);
  });

  it("Sol B2: a correlated prompt_result abort or error is not a delivered turn: it is said so, once, and the lane is free", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "first", "user");
    await finish(r, 0, "first", "aborted");
    expect(r.rows.at(-1)?.text).toBe("Polaris stopped working on “first” before finishing it (aborted). Check what completed before sending it again.");
    await r.lanes.submit("polaris", "second", "user");
    await finish(r, 0, "second", "error");
    expect(r.rows.at(-1)?.text).toBe("Polaris could not finish “second” (rate limited). Check what completed before sending it again.");
    await finish(r, 0, "second", "error");
    expect(r.rows.filter((row) => row.text.includes("“second”"))).toHaveLength(1);
    await r.lanes.submit("polaris", "third", "user");
  });

  it("a written input omp did not confirm in time stays the one unconfirmed input until omp's own answer for that request id", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result", "--slow=first:1500"], admitMs: 400 });
    await expect(r.lanes.submit("polaris", "first", "user")).rejects.toBeInstanceOf(IndeterminateAck);
    expect(r.lanes.listing()[0]).toMatchObject({ state: "ready.unconfirmed", unobserved: "first" });
    // Nothing else is written meanwhile: a second turn and a job line are refused.
    expect((await refusal(r.lanes.submit("polaris", "second", "user"))).message).toBe(STILL_WORKING);
    expect((await refusal(r.lanes.submit("polaris", "job line", "background"))).message).toContain("busy");
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "first"]);
    await until(() => r.lanes.listing()[0]?.state === "ready.open", 4000);
    await drain(r, 0);
    await r.lanes.submit("polaris", "second", "user");
  });

  it("Sol SF one deadline: a cold turn is written only if the time left after the launch still covers its admission (photos need more); past the edge nothing is sent", async () => {
    // The clock jumps once the turn's launch begins, as a slow seed/spawn/prime would spend it: `left` is what
    // the turn has after the jump (its deadline was set at arrival, LANE_TURN_MS ahead).
    const coldTurn = async (left: number, images: (typeof PNG)[]) => {
      let offset = 0;
      let armed = false;
      const r = rig({
        lanes: { polaris: { v: 1, history: [] } },
        clock: () => performance.now() + offset,
        changed: () => {
          if (!armed) return;
          armed = false;
          offset += LANE_TURN_MS - left;
        },
      });
      armed = true;
      const outcome = await r.lanes.submit("polaris", "the report", "user", images).then(
        () => "sent",
        (error: unknown) => (error instanceof AckFailure ? error.error.message : String(error)),
      );
      return { outcome, prompts: prompts(r, 0) };
    };
    // Just before the edge: 4 s spare over what each needs (text 5 s, photos 20 s).
    expect(await coldTurn(LANE_ADMIT_MIN_MS + 4_000, [])).toEqual({ outcome: "sent", prompts: ["PRIME polaris", "the report"] });
    expect(await coldTurn(LANE_DELIVER_MS + 4_000, [PNG])).toEqual({ outcome: "sent", prompts: ["PRIME polaris", "the report"] });
    // Just past it: the same turn with photos is refused before anything is written; text alone still fits.
    const late = await coldTurn(LANE_DELIVER_MS - 1_000, [PNG]);
    expect(late.outcome).toContain("nothing was sent");
    expect(late.prompts).toEqual(["PRIME polaris"]);
    expect((await coldTurn(LANE_DELIVER_MS - 1_000, [])).outcome).toBe("sent");
  });

  it("Sol B2 / Astra 6a: the same words on disk are no receipt: repeated text with other photos, a delayed identical prime row, a retained transcript under a moved pointer", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result", "--slow=look at this:60000"], admitMs: 300 });
    await r.lanes.submit("polaris", "warm up", "user");
    await drain(r, 0);
    await expect(r.lanes.submit("polaris", "look at this", "user", [PNG])).rejects.toBeInstanceOf(IndeterminateAck);
    // An earlier "look at this" (other photos) persisted late, the prime's own row persisted late.
    land(r, 0, "look at this");
    land(r, 0, "PRIME polaris");
    // The pointer moved to a retained transcript holding the same words.
    const retained = join(root, "retained.jsonl");
    writeFileSync(retained, `${JSON.stringify({ type: "message", message: { role: "user", content: [{ type: "text", text: "look at this" }] } })}\n`);
    r.lanes.store.write("polaris", { ...(r.lanes.record("polaris") ?? { v: 1, history: [] }), sessionFile: retained });
    r.lanes.observe({ kind: "sessions" });
    await new Promise((res) => setTimeout(res, 700));
    expect(r.lanes.listing()[0]).toMatchObject({ state: "ready.unconfirmed", unobserved: "look at this" });
    expect((await refusal(r.lanes.submit("polaris", "next", "user"))).message).toBe(STILL_WORKING);
    // omp's own answer for that request id is the receipt.
    emit(r, 0, { type: "response", id: requestOf(r, 0, "look at this"), command: "prompt", success: true });
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
  });

  it("Astra 6b: a builtin's late local completion (agentInvoked:false, no prompt_result) settles it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result", "--builtin=/dirs", "--slow=/dirs:1200"], admitMs: 300 });
    await r.lanes.submit("polaris", "warm up", "user");
    await drain(r, 0);
    await expect(r.lanes.submit("polaris", "/dirs", "user")).rejects.toBeInstanceOf(IndeterminateAck);
    expect(r.lanes.listing()[0]?.state).toBe("ready.unconfirmed");
    await until(() => r.lanes.listing()[0]?.state === "ready.open", 4000);
    expect(r.rows.some((row) => row.text === "ran /dirs")).toBe(true);
  });

  it("Astra 6b: a late refusal (its first answer) says it was not delivered; a failure after admission says check what completed, never to send it again", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--slow=risky:60000"], admitMs: 300 });
    await r.lanes.submit("polaris", "warm up", "user");
    await finish(r, 0, "warm up");
    await expect(r.lanes.submit("polaris", "risky", "user")).rejects.toBeInstanceOf(IndeterminateAck);
    emit(r, 0, { type: "response", id: requestOf(r, 0, "risky"), command: "prompt", success: false, error: "image too large" });
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
    expect(r.rows.at(-1)?.text).toBe("Polaris refused “risky” before taking it (image too large). It was not delivered.");
    await r.lanes.submit("polaris", "second", "user");
    emit(r, 0, { type: "response", id: requestOf(r, 0, "second"), command: "prompt", success: false, error: "provider failed after queueing" });
    await until(() => r.rows.some((row) => row.text.includes("took “second” but then reported an error (provider failed after queueing). Check what completed before sending it again.")));
    expect(r.rows.some((row) => /send it again\./i.test(row.text) && !row.text.includes("before sending it again"))).toBe(false);
  });

  it("Sol B2: a cold job line (/say) never steers behind the prime; nothing is sent while the prime's turn runs", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [WORKING] });
    const refused = await refusal(r.lanes.submit("polaris", "job line", "background"));
    expect(refused.message).toContain("busy; nothing was sent");
    expect(prompts(r, 0)).toEqual(["PRIME polaris"]);
  });

  it("refuses a job line while omp says it is working, and Isaac's next turn while his last is unfinished (contract 5)", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [WORKING] });
    await r.lanes.submit("polaris", "first", "user");
    const line = await refusal(r.lanes.submit("polaris", "job line", "background"));
    expect(line.message).toContain("busy");
    expect((await refusal(r.lanes.submit("polaris", "steer this", "user"))).message).toBe(STILL_WORKING);
    expect(r.commands(0).some((c) => c["message"] === "steer this" || c["message"] === "job line")).toBe(false);
  });

  it("runs a slash command through the same RPC prompt and shows its output as a row", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result", "--builtin=/dirs"] });
    await r.lanes.submit("polaris", "warm up", "user");
    await drain(r, 0);
    await r.lanes.submit("polaris", "/dirs", "user");
    await until(() => r.rows.some((row) => row.text === "ran /dirs"));
    expect(r.lanes.listing()[0]?.state).toBe("ready.open");
    const sent = r.commands(0).filter((c) => c["type"] === "prompt");
    expect(sent.at(-1)).toMatchObject({ message: "/dirs", streamingBehavior: "steer" });
  });

  it("refuses a job line while a question is open, and a new turn while the asking one is unfinished: the card is the answer path, nothing is written", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--ui-on=start"] });
    await r.lanes.submit("polaris", "start", "user");
    await until(() => r.lanes.listing()[0]?.openDialogs === 1);
    const line = await refusal(r.lanes.submit("polaris", "job", "background"));
    expect(line.message).toContain("waiting on Isaac");
    expect((await refusal(r.lanes.submit("polaris", "never mind, do this", "user"))).message).toBe(STILL_WORKING);
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "start"]);
    expect(r.commands(0).some((c) => c["type"] === "extension_ui_response")).toBe(false);
    expect(r.lanes.listing()[0]?.openDialogs).toBe(1);
  });
});

// Stacking (PLAN §2.13): the thread queues Isaac's turn exactly where contract 5 would refuse it, and sends it once the lane is free.
describe("stacking hooks", { timeout: 20_000 }, () => {
  it("wouldWait exactly while Isaac's last turn is unfinished or turns are queued (never /new, /exit or a refused slash), free otherwise; his prompt_result is a change", async () => {
    const changes: string[] = [];
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, changed: (_lanes, id) => changes.push(id) });
    // Idle: a turn launches the lane, so it is free; only turns already queued make one wait.
    expect(r.lanes.free("polaris")).toBe(true);
    expect(r.lanes.wouldWait("polaris", "hi", undefined, false)).toBe(false);
    expect(r.lanes.wouldWait("polaris", "hi", undefined, true)).toBe(true);
    await r.lanes.submit("polaris", "start", "user");
    expect(r.lanes.free("polaris")).toBe(false);
    expect(r.lanes.wouldWait("polaris", "more", [PNG], false)).toBe(true);
    expect(r.lanes.wouldWait("polaris", "/compact", undefined, false)).toBe(true);
    expect(r.lanes.wouldWait("polaris", "/exit", undefined, true)).toBe(false);
    expect(r.lanes.wouldWait("polaris", "/new", undefined, false)).toBe(false);
    // The same moment contract 5 refuses it.
    expect((await refusal(r.lanes.submit("polaris", "more", "user"))).message).toBe(STILL_WORKING);
    changes.length = 0;
    await finish(r, 0, "start");
    expect(changes).toContain("polaris");
    expect(r.lanes.free("polaris")).toBe(true);
    expect(r.lanes.wouldWait("polaris", "more", undefined, false)).toBe(false);
    expect(r.lanes.wouldWait("nova", "not a lane", undefined, true)).toBe(false);
    expect(r.lanes.free("nova")).toBe(false);
  });

  it("a held lane is not free; Isaac's abort and /exit announce the stop (stopped) before they reach omp", async () => {
    const held = rig({ lanes: { polaris: { v: 1, history: [], held: { reason: "orphan_unverified", at: "2026-11-28T00:00:00.000Z" } } } });
    expect(held.lanes.free("polaris")).toBe(false);
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "start", "user");
    const session = r.lanes.sessionOf("polaris");
    if (session === null) throw new Error("no own session");
    await r.lanes.rpcTo(session, { type: "abort" });
    expect(r.stops).toEqual([{ id: "polaris", why: "you stopped Polaris" }]);
    expect(r.commands(0).some((c) => c["type"] === "abort")).toBe(true);
    await finish(r, 0, "start", "aborted");
    await r.lanes.submit("polaris", "/exit", "user");
    expect(r.stops.at(-1)).toEqual({ id: "polaris", why: "you closed it with /exit" });
  });
});

describe("child exit", { timeout: 20_000 }, () => {
  it("names the turn it was still working on; r9 D1: a child that exited on its own is not ended, so the next turn is refused (orphan_unverified, held) until the operator's procs-checked and release, then launches a fresh child in a new dir", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "do the thing", "user");
    const first = r.spawns[0] as Spawned;
    process.kill(first.child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "idle");
    expect(r.rows.at(-1)?.text).toContain("stopped while working on your message “do the thing”. Check what completed before sending it again");
    expect((await refusal(r.lanes.submit("polaris", "again", "user"))).message).toContain("could not be proven stopped");
    expect(r.spawns).toHaveLength(1);
    expect(r.alerts().some((alert) => alert.kind === "orphan_unverified" && alert.detail.includes("lane-procs-checked"))).toBe(true);
    expect((await r.lanes.procsChecked("polaris")).result).toBe("checked");
    expect((await r.lanes.release("polaris")).result).toBe("released");
    await r.lanes.submit("polaris", "again", "user");
    const second = r.spawns[1] as Spawned;
    expect(second.launchId).not.toBe(first.launchId);
    expect(second.launchDir).not.toBe(first.launchDir);
  });

  it("r9 D1: an orderly close records the child ended (its own handle saw the exit), so the next launch needs no clearance", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    const first = r.spawns[0] as Spawned;
    expect((await r.lanes.close("polaris"))?.ok).toBe(true);
    expect(alive(first.child.identity.pid)).toBe(false);
    const record = JSON.parse(readFileSync(join(r.sessionsRoot, ".procs", "polaris.json"), "utf8")) as { procs: unknown };
    expect(record.procs).toEqual([expect.objectContaining({ launchId: first.launchId, role: "child", ended: expect.any(String) })]);
    await r.lanes.submit("polaris", "again", "user");
    expect(r.spawns).toHaveLength(2);
    expect(r.alerts().filter((alert) => alert.kind === "orphan_unverified")).toEqual([]);
  });

  it("r9 beyond the tree → r13: background work an ordinary tool call left (`sh -c 'cmd &'`, adopted by launchd outside omp's group, at the lane tag, carrying the lane's token) is never signalled: the backout's close records no end and the backout fails holding Polaris, naming it; once the operator stopped it, procs-checked and the backout return", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane-orphans-")));
    roots.push(dir);
    const pidFile = join(dir, "node.pid");
    const orphanPid = (): number => (existsSync(pidFile) ? Number(readFileSync(pidFile, "utf8")) : -1);
    let r: Rig | undefined;
    r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      flags: [`--orphans=${dir}`, "--prompt-result"],
      // The orphan is in the host's coalition, as the kernel has it (the fake's `sh` started it).
      procs: { coalition: ownCoalition((pid) => pid === orphanPid() || (r?.spawns.some((spawned) => spawned.child.identity.pid === pid) ?? false)) },
    });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    await until(() => existsSync(pidFile));
    const orphan = orphanPid();
    loose.push(orphan);
    await until(() => execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(orphan)], { encoding: "utf8" }).trim() === "1");
    const first = r.spawns[0] as Spawned;
    const signals = recorder();
    expect(await r.lanes.backout("polaris", true)).toMatchObject({ result: "failed", detail: expect.stringContaining(String(orphan)) });
    expect(alive(first.child.identity.pid)).toBe(false);
    expect(alive(orphan)).toBe(true);
    expect(foreign(signals, r)).toEqual([]);
    signals.kill(orphan, "SIGKILL");
    await until(() => !alive(orphan));
    expect((await r.lanes.procsChecked("polaris")).result).toBe("checked");
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    expect(foreign(signals, r)).toEqual([]);
    expect(first.env[LANE_PROC_ENV]).toMatch(/^[0-9a-f]{32}$/);
  });

  it("r13 → r14 (Astra r14 2: a Polaris-only backout beside a persistent bystander): an adopted process of this uid in the host's coalition at the lane tag holds Polaris whenever it started: the backout fails naming it and never signals it; procs-checked refuses while it runs unkept; the operator keeps it with a reason: procs-checked passes and the backout returns while it runs on, never signalled", async () => {
    const sh = spawn("/usr/bin/nice", ["-n", "5", "/bin/sh", "-c", "/bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let out = "";
    sh.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
    await once(sh, "close");
    const bystander = Number(out.trim());
    loose.push(bystander);
    await until(() => execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(bystander)], { encoding: "utf8" }).trim() === "1");
    let r: Rig | undefined;
    r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      flags: ["--prompt-result"],
      procs: { coalition: ownCoalition((pid) => pid === bystander || (r?.spawns.some((spawned) => spawned.child.identity.pid === pid) ?? false)) },
    });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    expect(kernelCoalition(bystander)).toBe(kernelCoalition(process.pid));
    const signals = recorder();
    expect(await r.lanes.backout("polaris", true)).toMatchObject({ result: "failed", detail: expect.stringContaining(String(bystander)) });
    expect(alive(bystander)).toBe(true);
    expect(foreign(signals, r)).toEqual([]);
    expect(await r.lanes.procsChecked("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining(`${String(bystander)} (`) });
    expect(await r.lanes.procsChecked("polaris", { keep: [instance(bystander)], stale: [], reason: "an unrelated loop the operator started" })).toMatchObject({ result: "checked", detail: expect.stringContaining(`kept running, recorded as not its work: ${String(bystander)} (`) });
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    expect(alive(bystander)).toBe(true);
    expect(foreign(signals, r)).toEqual([]);
  });

  it("Astra r15 (a reused leader slot, real processes, through the real backout): Polaris's record names a gone leader by a pid and start second that an unrelated program now holds (nice 0, its own session, a helper in its group), with no kernel birth recorded (its host died before writing it): the backout fails naming both as unresolved, never to be stopped on this match; procs-checked refuses without a recovery and with another instance; the operator's stale recovery (that instance, the evidence) passes and the backout returns while both run on, never signalled", async () => {
    const app = spawn("/bin/sh", ["-c", "/bin/sleep 60 & exec /bin/sleep 60"], { detached: true, stdio: "ignore" });
    procs.push(app);
    const pid = app.pid as number;
    await until(() => execFileSync("/usr/bin/pgrep", ["-g", String(pid)], { encoding: "utf8" }).trim().split("\n").length === 2);
    const helper = Number(execFileSync("/usr/bin/pgrep", ["-g", String(pid)], { encoding: "utf8" }).trim().split("\n").find((one) => Number(one) !== pid));
    loose.push(helper);
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" } }).toString().trim().split(/\s+/).join(" ");
    const signals = recorder();
    const r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      setup: ({ sessionsRoot }) => {
        mkdirSync(join(sessionsRoot, ".procs"), { recursive: true });
        writeFileSync(join(sessionsRoot, ".procs", "polaris.json"), JSON.stringify({ v: 1, procs: [{ launchId: "l1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid, born: start, coalition: String(kernelCoalition(process.pid)) }] }));
      },
    });
    const failed = await r.lanes.backout("polaris", true);
    expect(failed).toMatchObject({ result: "failed", detail: expect.stringContaining("identity unresolved; do not signal on this match") });
    expect(failed.detail).toContain(`${String(helper)} (`);
    const plain = await r.lanes.procsChecked("polaris");
    expect(plain).toMatchObject({ result: "refused", detail: expect.stringContaining("--stale <pid>@<kernel birth>") });
    expect(plain.detail).not.toContain("stop it, then check again");
    expect(await r.lanes.procsChecked("polaris", { keep: [], stale: [`${String(pid)}@1.000000`], reason: "another program" })).toMatchObject({ result: "refused", detail: expect.stringContaining("not the process you inspected") });
    expect(await r.lanes.procsChecked("polaris", { keep: [], stale: [instance(pid)], reason: "/bin/sleep the test started: no RELAY_LANE_PROC in its environment" })).toMatchObject({
      result: "checked",
      detail: expect.stringContaining(`taken as not its recorded process (--stale), left running: ${String(pid)} (`),
    });
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    expect([alive(pid), alive(helper)]).toEqual([true, true]);
    expect(signals.sent).toEqual([]);
  });

  it("r14 Astra 1 + 2 (a daemon in omp's group serving another client, through the real backout): Polaris's omp started a server in its own group (as it starts an MCP server); an independent client gets it to run a worker there. A forced backout sends SIGTERM to omp alone: the server and the worker are never signalled, the backout fails naming both, the worker finishes and the other client gets its answer; procs-checked refuses while the server runs unkept; the operator keeps it with a reason and the backout returns while it runs on", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane-group-")));
    roots.push(dir);
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [`--group-daemon=${dir}`, "--prompt-result"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    const omp = (r.spawns[0] as Spawned).child.identity.pid;
    await until(() => existsSync(join(dir, "server.pid")));
    const server = Number(readFileSync(join(dir, "server.pid"), "utf8"));
    loose.push(server);
    const client = spawn("bun", [join(__dirname, "fixtures/group-daemon.ts"), "client", dir], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    procs.push(client);
    let answer = "";
    client.stdout?.on("data", (chunk: Buffer) => (answer += chunk.toString()));
    const closed = Promise.withResolvers<number | null>();
    client.once("close", closed.resolve);
    await until(() => existsSync(join(dir, "worker.pid")) && readFileSync(join(dir, "worker.pid"), "utf8").endsWith("\n"));
    const worker = Number(readFileSync(join(dir, "worker.pid"), "utf8"));
    loose.push(worker);
    const pgid = (pid: number): number => Number(execFileSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).trim());
    expect([pgid(server), pgid(worker)]).toEqual([omp, omp]);
    const signals = recorder();
    const failed = await r.lanes.backout("polaris", true);
    expect(failed).toMatchObject({ result: "failed", detail: expect.stringContaining(`${String(server)} (`) });
    expect(String(failed.detail)).toContain(`${String(worker)} (`);
    expect(signals.sent).toEqual([`SIGTERM ${String(omp)}`]);
    expect([alive(omp), alive(server), alive(worker)]).toEqual([false, true, true]);
    writeFileSync(join(dir, "release"), "go\n");
    expect(await closed.promise).toBe(0);
    expect(answer.trim()).toBe("done");
    expect(await r.lanes.procsChecked("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining(`${String(server)} (`) });
    expect(await r.lanes.procsChecked("polaris", { keep: [instance(server)], stale: [], reason: "a shared daemon serving another client" })).toMatchObject({ result: "checked" });
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    expect(alive(server)).toBe(true);
    expect(foreign(signals, r)).toEqual([]);
  });

  it("r13 Sol B1 row 5 / Astra 2 (an own child's close, modeled): while Polaris's omp is closed the listing shows another program's process under its pid (a reused slot, or anything the host never started): the close signals only its own child through the spawn handle and nothing to that process; the backout returns", async () => {
    const shadow = realpathSync(mkdtempSync(join(tmpdir(), "lane-shadow-")));
    roots.push(shadow);
    const ps = join(shadow, "ps");
    // The real listing, plus pid 71002 as a child of whatever pid `leader` names (a process the host never started).
    writeFileSync(
      ps,
      `#!/bin/sh\n/bin/ps "$@" || exit $?\ncase " $* " in *" -A "*lstart=*) [ -s '${shadow}/leader' ] && printf '71002 %s 71002 ${String(process.getuid?.() ?? 0)} 0 S Sat Nov 28 12:00:00 2026 /Applications/Other.app/helper\\n' "$(cat '${shadow}/leader')" ;; esac\nexit 0\n`,
    );
    chmodSync(ps, 0o755);
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result"], procs: { ps } });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    writeFileSync(join(shadow, "leader"), String(pid));
    const signals = recorder();
    expect(await r.lanes.backout("polaris", true)).toMatchObject({ result: "returned" });
    expect(signals.to([71002])).toEqual([]);
    expect(foreign(signals, r)).toEqual([]);
    expect(signals.sent).not.toContain(`SIGSTOP ${String(pid)}`);
    expect(alive(pid)).toBe(false);
  });

  it("r12 (Sol r12, omp's side): under a sandbox that refuses setpriority the child refuses itself before omp runs (exit LAUNCH_REFUSED, nothing of omp started, no birth record): the turn fails with nothing sent; nothing is signalled but its own child; Polaris is held orphan_unverified, the backout fails and procs-checked refuses, both naming the missing birth record", async () => {
    const signals = recorder();
    const r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      flags: ["--prompt-result"],
      sandbox: '(version 1)(allow default)(deny system-sched)(allow process-exec (literal "/bin/ps") (with no-sandbox))',
    });
    await expect(r.lanes.submit("polaris", "hi", "user")).rejects.toBeInstanceOf(AckFailure);
    const first = r.spawns[0] as Spawned;
    await until(() => !first.child.alive());
    expect(existsSync(first.log)).toBe(false);
    expect(r.commands(0)).toEqual([]);
    expect(readFileSync(join(r.root, "logs", `omp-polaris-${first.launchId}.stderr`), "utf8")).toContain("below the lane tag");
    expect(await r.lanes.backout("polaris", true)).toMatchObject({ result: "failed", detail: expect.stringContaining("no birth record") });
    expect(await r.lanes.procsChecked("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("no birth record") });
    expect(r.alerts().some((alert) => alert.kind === "orphan_unverified")).toBe(true);
    expect(foreign(signals, r)).toEqual([]);
  });

  it("Sol B2 / Astra 6b: a forced backout over an unconfirmed input shows its recovery row, quoting it and naming its picture, never advising a blind resend", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result", "--slow=send the report:60000"], admitMs: 300 });
    await r.lanes.submit("polaris", "warm up", "user");
    await drain(r, 0);
    await expect(r.lanes.submit("polaris", "send the report", "user", [PNG])).rejects.toBeInstanceOf(IndeterminateAck);
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    const row = r.rows.map((entry) => entry.text).find((text) => text.startsWith("Polaris stopped before your message was confirmed: “send the report” with 1 picture (image/png)"));
    expect(row).toMatch(/kept for review in .+\. Check what completed before sending it again\.$/);
  });

  it("Sol B2 / Astra 3c: a kill with an admitted, unfinished turn with photos keeps the exact turn (full text, every photo) for review, never replayed; the refused second one is not in it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    const text = `${"the whole report, every word of it ".repeat(12)}end`;
    await r.lanes.submit("polaris", text, "user", [PNG, JPG]);
    expect((await refusal(r.lanes.submit("polaris", "and this other photo", "user", [JPG]))).message).toBe(STILL_WORKING);
    process.kill((r.spawns[0] as Spawned).child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "idle");
    const rows = r.rows.filter((row) => row.text.startsWith("Polaris stopped"));
    expect(rows).toHaveLength(1);
    const row = rows[0]?.text ?? "";
    expect(row).toContain(`stopped while working on your message “${text}” with 2 pictures (image/png, image/jpeg)`);
    const dir = /kept for review in (\S+)\. Check what completed before sending it again;/.exec(row)?.[1] ?? "";
    expect(dir.startsWith(join(r.root, "logs", "recovery", "polaris"))).toBe(true);
    expect(readFileSync(join(dir, "message.txt"), "utf8")).toBe(text);
    expect(readFileSync(join(dir, "photo-1.png"))).toEqual(Buffer.from(PNG.data, "base64"));
    expect(readFileSync(join(dir, "photo-2.jpeg"))).toEqual(Buffer.from(JPG.data, "base64"));
    expect(readdirSync(dir).sort()).toEqual(["message.txt", "photo-1.png", "photo-2.jpeg"]);
    // Nothing was replayed: once the operator cleared the unaccounted exit (D1), the next turn launches fresh with only its own text.
    expect((await refusal(r.lanes.submit("polaris", "next", "user"))).message).toContain("could not be proven stopped");
    expect((await r.lanes.procsChecked("polaris")).result).toBe("checked");
    expect((await r.lanes.release("polaris")).result).toBe("released");
    await r.lanes.submit("polaris", "next", "user");
    expect(prompts(r, 1)).toEqual(["PRIME polaris", "next"]);
  });

  it("Sol B2: open asks settle under the old session id when the child exits (the phone's card is closed, not left dead)", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--ui-on=start"] });
    await r.lanes.submit("polaris", "start", "user");
    await until(() => r.lanes.listing()[0]?.openDialogs === 1);
    const sessionId = r.lanes.sessionOf("polaris");
    const before = r.providerChanges.length;
    process.kill((r.spawns[0] as Spawned).child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "idle");
    const after = r.providerChanges.slice(before);
    expect(after.length).toBeGreaterThan(0);
    expect(after.every((change) => "sessionId" in change && change.sessionId === sessionId)).toBe(true);
  });
});

describe("rollover (C2)", { timeout: 20_000 }, () => {
  it("Sol B3 / Astra 8: rolled only once the new child's prime (with the recap, C4) and the line were admitted; lastRollover recorded; the same window is then fresh", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED, "--prompt-result"] });
    expect(await r.lanes.rollover("nova", 0)).toEqual({ result: "not_managed" });
    const since = Date.now();
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    const sessionId = r.lanes.sessionOf("polaris") as string;
    // A child that started inside the window is not `fresh`: only this window's admitted line is.
    const file = land(r, 0, "hi");
    aged(file);
    r.sessions.push(fixtureSession({ id: sessionId, status: "working" }));
    expect((await r.lanes.rollover("polaris", since, 5_000)).result).toBe("busy");
    expect(alive((r.spawns[0] as Spawned).child.identity.pid)).toBe(true);
    r.sessions.splice(0, 1, fixtureSession({ id: sessionId, status: "idle" }));
    expect(await r.lanes.rollover("polaris", since, 5_000)).toMatchObject({ result: "rolled" });
    // By the answer, both are already admitted.
    expect(prompts(r, 1)).toEqual(["PRIME polaris\n\n## Recap of your last conversation\n\nRECAP polaris", ROLLOVER_LINE]);
    const seed = r.seeds.at(-1) as string[];
    expect(seed[seed.indexOf("--from") + 1]).toBe(file);
    expect(seed).not.toContain("--thread");
    expect(laneFile(r, "polaris")["lastRollover"]).toMatchObject({ window: new Date(since).toISOString(), result: "rolled", line: "admitted" });
    expect(await r.lanes.rollover("polaris", since, 5_000)).toMatchObject({ result: "fresh" });
    expect(r.spawns).toHaveLength(2);
    await until(() => !alive((r.spawns[0] as Spawned).child.identity.pid));
  });

  it("C2 / Sol SF: answers pending by its deadline while the op runs, pending again in the same window, and fresh only once omp admitted the line late", async () => {
    // Every omp answer takes 400 ms; the line's own wait is 300 ms, so its admission is first unknown.
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--delay=400"], admitMs: 300 });
    const since = Date.now();
    const t0 = performance.now();
    expect(await r.lanes.rollover("polaris", since, 300)).toMatchObject({ result: "pending" });
    expect(performance.now() - t0).toBeLessThan(1_000);
    expect((await r.lanes.rollover("polaris", since, 100)).result).toBe("pending");
    await until(() => (laneFile(r, "polaris")["lastRollover"] as { line?: string } | undefined)?.line === "admitted", 8_000);
    expect(await r.lanes.rollover("polaris", since, 100)).toMatchObject({ result: "fresh" });
    expect(r.spawns).toHaveLength(1);
    expect(prompts(r, 0)).toEqual(["PRIME polaris", ROLLOVER_LINE]);
    expect(r.alerts().some((alert) => alert.agent === "polaris" && alert.kind === "rollover_pending")).toBe(true);
  });

  it("C2 / Astra 8: a seed failure answers failed (never rolled), holds the lane and alerts; the next tick in the window answers failed, nothing launched", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    const r = rig({ lanes: { polaris: { v: 1, history: [old] } }, seed: () => ({ code: 3, out: "contended" }) });
    const since = Date.now();
    const out = await r.lanes.rollover("polaris", since, 5_000);
    expect(out).toMatchObject({ result: "failed", detail: expect.stringContaining("couldn't refresh its notes") });
    expect(laneFile(r, "polaris")).toMatchObject({ held: { reason: expect.stringContaining("rollover launch failed") }, lastRollover: { result: "failed", line: "failed" } });
    expect((await r.lanes.rollover("polaris", since, 5_000)).result).toBe("failed");
    expect(r.spawns).toHaveLength(0);
    expect(r.alerts().map((alert) => alert.kind)).toEqual(expect.arrayContaining(["held", "rollover_failed"]));
  });

  it("C2: a prime omp refuses answers failed, with the child stopped", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--refuse-prompt"] });
    expect((await r.lanes.rollover("polaris", Date.now(), 5_000)).result).toBe("failed");
    await until(() => !alive((r.spawns[0] as Spawned).child.identity.pid));
    expect(laneFile(r, "polaris")["lastRollover"]).toMatchObject({ result: "failed" });
  });

  it("holds only the lane whose close was not clean; another managed lane keeps taking turns", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] }, iris: { v: 1, history: [] } }, flags: [SETTLED, "--prompt-result", "--exit-on-eof=1"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    aged(land(r, 0, "hi"));
    const out = await r.lanes.rollover("polaris", Date.now() + 1, 5_000);
    expect(out.result).toBe("held");
    expect(laneFile(r, "polaris")["held"]).toMatchObject({ reason: "close exit_error" });
    expect((await refusal(r.lanes.submit("polaris", "more", "user"))).message).toContain("paused");
    await r.lanes.submit("iris", "iris turn", "user");
    expect(r.lanes.listing().find((lane) => lane.agent === "iris")?.state).toBe("ready.open");
    expect(existsSync(join(r.assistantsDir, "iris.lane.json"))).toBe(true);
    expect(laneFile(r, "iris")["held"]).toBeUndefined();
  });

  it("holds a lane whose file is corrupt at start, and leaves other lanes alone", async () => {
    const r = rig({ lanes: { polaris: "{not json", iris: { v: 1, history: [] } } });
    expect((await r.lanes.rollover("polaris", 0)).result).toBe("held");
    expect((await refusal(r.lanes.submit("polaris", "hi", "user"))).message).toContain("lane file unreadable");
    await r.lanes.submit("iris", "fine", "user");
  });

  /** Polaris with one finished turn on an aged transcript, its child quiet: ready for a rollover. `flags(n)`: spawn n's fake. */
  const rollable = async (flags: (n: number) => string[], o: Partial<Parameters<typeof rig>[0]> = {}) => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags, timings: { eofMs: 5_000, termMs: 600, killMs: 600 }, ...o });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    aged(land(r, 0, "hi"));
    return r;
  };
  /** The bridge reaches `sessionId` through spawn `i`'s own pid (the gate's bound-identity check). */
  const bind = (r: Rig, i: number): string => {
    const sessionId = `sess-${(r.spawns[i] as Spawned).launchId}`;
    r.panes.set(sessionId, { pid: (r.spawns[i] as Spawned).child.identity.pid, herdrPane: null, sessionFile: null });
    return sessionId;
  };
  const lastRollover = (r: Rig): Record<string, unknown> | undefined => laneFile(r, "polaris")["lastRollover"] as Record<string, unknown> | undefined;
  const quiet = [SETTLED, "--prompt-result"];

  it("Sol B3 / Astra 5 contract 6: after `pending` while the old child still closes, the fence holds (no control, no turn); a same-window call only reads; the fence lifts once the op is over", async () => {
    const r = await rollable((n) => (n === 0 ? [...quiet, "--eof-delay=1500"] : quiet));
    const old = bind(r, 0);
    const since = Date.now();
    expect(await r.lanes.rollover("polaris", since, 300)).toMatchObject({ result: "pending" });
    expect(r.lanes.listing()[0]?.state).toBe("closing");
    // Recorded as started before EOF: a host that died now would never start a second rollover that night.
    expect(lastRollover(r)).toMatchObject({ window: new Date(since).toISOString(), result: "pending", line: "unknown" });
    expect(() => r.lanes.admit(old, "a settings change")).toThrow(/rolling over/);
    expect((await refusal(r.lanes.submit("polaris", "late turn", "user"))).message).toContain("switching over");
    expect((await r.lanes.rollover("polaris", since, 50)).result).toBe("pending");
    expect(r.spawns).toHaveLength(1);
    await until(() => lastRollover(r)?.["line"] === "admitted", 8_000);
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
    r.lanes.admit(bind(r, 1), "a settings change")();
    expect(await r.lanes.rollover("polaris", since, 100)).toMatchObject({ result: "fresh" });
    expect(r.spawns).toHaveLength(2);
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "hi"]);
  });

  it("Sol B3 contract 6: after `pending` while the new child is bound but not primed, nothing reaches it until its prime and line are admitted", async () => {
    const r = await rollable((n) => (n === 0 ? quiet : [...quiet, "--delay=600"]));
    const since = Date.now();
    expect(await r.lanes.rollover("polaris", since, 300)).toMatchObject({ result: "pending" });
    await until(() => r.spawns.length === 2 && r.lanes.sessionOf("polaris") === `sess-${(r.spawns[1] as Spawned).launchId}`);
    expect(r.lanes.listing()[0]?.state).toBe("starting");
    const fresh = bind(r, 1);
    expect(r.lanes.owns(fresh)).toBe(true);
    expect(() => r.lanes.admit(fresh, "a note")).toThrow(/rolling over/);
    await until(() => lastRollover(r)?.["line"] === "admitted", 8_000);
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
    r.lanes.admit(fresh, "a note")();
    expect(r.commands(1).map((c) => c["type"])).not.toContain("extension_ui_response");
  });

  it("contract 6: a session-addressed control to a bound but unprimed child is refused by its phase alone (a cold turn, no fence)", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--delay=600"] });
    const turn = r.lanes.submit("polaris", "hi", "user");
    await until(() => r.lanes.sessionOf("polaris") !== null);
    const session = bind(r, 0);
    expect(r.lanes.listing()[0]?.state).toBe("starting");
    expect(() => r.lanes.admit(session, "a settings change")).toThrow(/is starting, not ready for it; nothing was sent/);
    await turn;
    r.lanes.admit(session, "a settings change")();
  });

  it("contract 6 / C2: a line whose admission was unknown and then refused late: the fence holds until then; failed is recorded and alerted, never fresh", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [`--slow=${ROLLOVER_LINE}:60000`], admitMs: 300 });
    const since = Date.now();
    expect(await r.lanes.rollover("polaris", since, 5_000)).toMatchObject({ result: "pending" });
    const session = bind(r, 0);
    expect(r.lanes.listing()[0]?.state).toBe("ready.unconfirmed");
    expect(() => r.lanes.admit(session, "a note")).toThrow(/rolling over/);
    expect((await r.lanes.rollover("polaris", since, 50)).result).toBe("pending");
    emit(r, 0, { type: "response", id: requestOf(r, 0, ROLLOVER_LINE), command: "prompt", success: false, error: "line refused" });
    await until(() => lastRollover(r)?.["result"] === "failed");
    expect(lastRollover(r)).toMatchObject({ result: "failed", line: "failed" });
    expect((await r.lanes.rollover("polaris", since, 50)).result).toBe("failed");
    expect(r.alerts().map((alert) => alert.kind)).toContain("rollover_failed");
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
    r.lanes.admit(session, "a note")();
    expect(r.spawns).toHaveLength(1);
  });

  it("Sol B3 crash/retry: busy before EOF records nothing; once EOF is near the window is recorded as started, and a replacement host answers pending and starts nothing; later fresh", async () => {
    const r = await rollable((n) => (n === 0 ? [...quiet, "--eof-delay=1500"] : quiet));
    const sessionId = r.lanes.sessionOf("polaris") as string;
    const since = Date.now();
    r.sessions.push(fixtureSession({ id: sessionId, status: "working" }));
    expect((await r.lanes.rollover("polaris", since, 2_000)).result).toBe("busy");
    expect(lastRollover(r)).toBeUndefined();
    r.sessions.splice(0, 1, fixtureSession({ id: sessionId, status: "idle" }));
    expect(await r.lanes.rollover("polaris", since, 300)).toMatchObject({ result: "pending" });
    // The host dies here (old child closing). Its replacement reads only the lane file; its process record is kept
    // apart, since this "dead" host goes on in the same test process (a real replacement would reap its child, C2).
    const replacement = new Lanes({ ...r.lanes.deps, sessionsRoot: join(r.root, "replacement-sessions") });
    expect(await replacement.rollover("polaris", since, 200)).toMatchObject({ result: "pending", detail: expect.stringContaining("started") });
    expect(r.spawns).toHaveLength(1);
    await until(() => lastRollover(r)?.["line"] === "admitted", 8_000);
    expect(await replacement.rollover("polaris", since, 200)).toMatchObject({ result: "fresh" });
    expect(r.spawns).toHaveLength(2);
  });

  it("Astra SF: a rollover whose result the lane file cannot record is never answered rolled: held, the window stays started (pending), no second op", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: quiet });
    const write = r.lanes.store.write.bind(r.lanes.store);
    r.lanes.store.write = (id, record) => {
      if (record.lastRollover?.result === "rolled") throw enospc();
      write(id, record);
    };
    const since = Date.now();
    expect(await r.lanes.rollover("polaris", since, 5_000)).toMatchObject({ result: "held", detail: expect.stringContaining("could not record this window") });
    expect(lastRollover(r)).toMatchObject({ window: new Date(since).toISOString(), result: "pending", line: "unknown" });
    expect((await r.lanes.rollover("polaris", since, 1_000)).result).toBe("pending");
    expect(r.spawns).toHaveLength(1);
    expect(r.alerts().map((alert) => alert.kind)).toContain("persist_failed");
  });

  it("Sol SF failure-bound: a quiet check whose get_state never answers is busy inside the run's deadline: nothing closed or recorded, the fence lifts", async () => {
    const r = await rollable(() => [...quiet, "--silent-state"]);
    const t0 = performance.now();
    expect(await r.lanes.rollover("polaris", Date.now(), 800)).toMatchObject({ result: "busy", detail: "no get_state answer" });
    expect(performance.now() - t0).toBeLessThan(2_500);
    expect(alive((r.spawns[0] as Spawned).child.identity.pid)).toBe(true);
    expect(lastRollover(r)).toBeUndefined();
    r.lanes.admit(bind(r, 0), "a note")();
  });
});

describe("lane file writes fail lane-locally (Astra 4)", { timeout: 20_000 }, () => {
  it("Astra 4: ENOSPC while recording a hold stays that lane's: nothing escapes the actor, another lane still answers, the lane cannot relaunch, the rollover is never done", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    const r = rig({
      lanes: { polaris: { v: 1, history: [old] }, iris: { v: 1, history: [] } },
      seed: (argv) => (argv.includes("polaris") ? { code: 3, out: "contended" } : { code: 0, out: "nothing to recap\n" }),
    });
    const write = r.lanes.store.write.bind(r.lanes.store);
    r.lanes.store.write = (id, record) => {
      if (id === "polaris") throw enospc();
      write(id, record);
    };
    const since = Date.now();
    expect((await r.lanes.rollover("polaris", since, 5_000)).result).toBe("failed");
    expect(r.lanes.listing().find((lane) => lane.agent === "polaris")?.state).toBe("held");
    expect((await refusal(r.lanes.submit("polaris", "hi", "user"))).message).toContain("paused");
    expect(r.spawns).toHaveLength(0);
    await r.lanes.submit("iris", "still here", "user");
    expect(r.spawns).toHaveLength(1);
    expect((await r.lanes.rollover("polaris", since, 1_000)).result).toBe("held");
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);
    expect(r.alerts().filter((alert) => alert.agent === "polaris").map((alert) => alert.kind)).toEqual(expect.arrayContaining(["held", "persist_failed", "rollover_failed"]));
  });

  it("Astra 4 / Sol SF: a backout whose herdr record and hold both fail to write fails that lane's backout only; the host keeps serving", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] }, iris: { v: 1, history: [] } } });
    // The herdr record's path is a directory: its write fails.
    mkdirSync(join(r.assistantsDir, "polaris.json"));
    const write = r.lanes.store.write.bind(r.lanes.store);
    r.lanes.store.write = (id, record) => {
      if (id === "polaris") throw enospc();
      write(id, record);
    };
    expect((await r.lanes.backout("polaris", false)).result).toBe("failed");
    expect(r.lanes.listing().find((lane) => lane.agent === "polaris")?.state).toBe("held");
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);
    await r.lanes.submit("iris", "fine", "user");
    expect(r.alerts().map((alert) => alert.kind)).toContain("persist_failed");
  });

  it("Astra 4: a transcript pointer the lane file cannot record leaves the running child alone, and holds the lane once it exits", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    const s = r.spawns[0] as Spawned;
    const write = r.lanes.store.write.bind(r.lanes.store);
    r.lanes.store.write = (id, record) => {
      if (id === "polaris") throw enospc();
      write(id, record);
    };
    writeFileSync(join(s.launchDir, "t.jsonl"), "{}\n");
    r.hello({ sessionId: "sess-2", pid: s.child.identity.pid, kind: "assistant", assistant: "polaris", sessionFile: join(s.launchDir, "t2.jsonl") });
    await r.lanes.submit("polaris", "still served", "user");
    process.kill(s.child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "held");
    expect((await refusal(r.lanes.submit("polaris", "relaunch?", "user"))).message).toContain("paused");
    expect(r.spawns).toHaveLength(1);
  });
});

describe("phone slash commands on the managed path (lane-slash.ts)", { timeout: 20_000 }, () => {
  it("/compact is RPC compact, a TUI-only builtin is refused with nothing sent, /new starts a fresh seeded child, /exit closes it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    await r.lanes.submit("polaris", "/compact keep the decisions", "user");
    expect(r.commands(0).some((c) => c["type"] === "compact" && c["customInstructions"] === "keep the decisions")).toBe(true);
    await until(() => r.rows.some((row) => row.text === "Compacted the conversation."));
    expect((await refusal(r.lanes.submit("polaris", "/plan", "user"))).message).toContain("/plan only works in the omp terminal");
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "hi"]);
    await r.lanes.submit("polaris", "/new", "user");
    expect(r.spawns).toHaveLength(2);
    await until(() => !alive((r.spawns[0] as Spawned).child.identity.pid));
    expect(prompts(r, 1)).toEqual(["PRIME polaris"]);
    await r.lanes.submit("polaris", "/exit", "user");
    await until(() => r.lanes.listing()[0]?.state === "idle");
    await until(() => !alive((r.spawns[1] as Spawned).child.identity.pid));
    expect(r.spawns).toHaveLength(2);
  });

  it("Sol SF slash: /goal <obj> while a goal exists is one goal create omp refuses: the old goal is kept (never dropped first) and Isaac is told to /goal drop", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result", "--goal-exists"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    const refused = await refusal(r.lanes.submit("polaris", "/goal ship the beta", "user"));
    expect(refused.message).toBe(
      "Polaris did not start that goal (A goal is already active; drop it first); any goal it already had is unchanged. To replace it, send /goal drop first, then /goal <objective>.",
    );
    const goals = r.commands(0).filter((c) => c["type"] === "goal");
    expect(goals.map((c) => c["op"])).toEqual(["create"]);
    await r.lanes.submit("polaris", "/goal", "user");
    await until(() => r.rows.some((row) => row.text === "Goal: keep the old goal (active)"));
  });

  it("Sol SF slash / Astra 7: /constructor and other inherited names never close the lane; a skill caption on photos goes literally with the photos", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result"] });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    for (const text of ["/constructor", "/toString", "/__proto__"]) {
      await r.lanes.submit("polaris", text, "user");
      await drain(r, 0);
    }
    await r.lanes.submit("polaris", "/skill:review this", "user", [PNG]);
    expect(r.lanes.listing()[0]?.state).toBe("ready.open");
    expect(alive((r.spawns[0] as Spawned).child.identity.pid)).toBe(true);
    expect(r.spawns).toHaveLength(1);
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "hi", "/constructor", "/toString", "/__proto__", " /skill:review this"]);
    expect(r.commands(0).at(-1)?.["images"]).toEqual([{ type: "image", data: PNG.data, mimeType: PNG.mimeType }]);
  });
});

describe("backout", { timeout: 20_000 }, () => {
  const herdrRecord = (r: Rig, id: string): Record<string, unknown> =>
    JSON.parse(readFileSync(join(r.assistantsDir, `${id}.json`), "utf8")) as Record<string, unknown>;
  const returned = (r: Rig, id: string): string[] => readdirSync(r.assistantsDir).filter((name) => name.startsWith(`${id}.lane.returned-`));

  it("returns a lane that never started: herdr record without sessionFile, lane file renamed", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    const r = rig({ lanes: { polaris: { v: 1, history: [old] } } });
    const out = await r.lanes.backout("polaris", false);
    expect(out.result).toBe("returned");
    expect(herdrRecord(r, "polaris")).toEqual({ history: [old] });
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(false);
    expect(returned(r, "polaris")).toHaveLength(1);
    expect(r.seeds.at(-1)?.[r.seeds.at(-1)?.indexOf("--from") as number + 1]).toBe(old);
    expect(r.lanes.managed("polaris")).toBe(false);
  });

  it("returns a lane whose child died, once the operator cleared its unaccounted exit (r9 D1)", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    process.kill((r.spawns[0] as Spawned).child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "idle");
    expect((await r.lanes.backout("polaris", false)).result).toBe("failed");
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);
    expect((await r.lanes.procsChecked("polaris")).result).toBe("checked");
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
  });

  it("returns a lane whose launch failed (pin mismatch), without needing a working omp", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, ompSha: "c".repeat(64) });
    await refusal(r.lanes.submit("polaris", "hi", "user"));
    const out = await r.lanes.backout("polaris", false);
    expect(out.result).toBe("returned");
  });

  it("returns a corrupt (held) lane from the herdr record it had", async () => {
    const r = rig({ lanes: { polaris: "{broken" }, herdr: { polaris: { history: ["/gone/a.jsonl"] } } });
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
    expect(herdrRecord(r, "polaris")).toEqual({ history: [] });
    expect(returned(r, "polaris")).toHaveLength(1);
  });

  it("refuses a busy, wedged child without --force; with --force kills only that child and returns", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--ui-on=wedge", "--ignore-eof", SETTLED] });
    await r.lanes.submit("polaris", "wedge", "user");
    await until(() => r.lanes.listing()[0]?.openDialogs === 1);
    const bystander = spawn("sleep", ["30"]);
    procs.push(bystander);
    expect(r.lanes.helloGate({ sessionId: "stray", pid: bystander.pid as number, kind: "assistant", assistant: "polaris" })).toBe("quarantine");
    const pid = (r.spawns[0] as Spawned).child.identity.pid;

    const soft = await r.lanes.backout("polaris", false);
    expect(soft.result).toBe("busy");
    expect(alive(pid)).toBe(true);
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);

    const hard = await r.lanes.backout("polaris", true);
    expect(hard.result).toBe("returned");
    // `returned` only once the child's exit was seen: it is gone at the answer, not later.
    expect(alive(pid)).toBe(false);
    expect(alive(bystander.pid as number)).toBe(true);
    expect(r.closed).toEqual([]);
    expect(herdrRecord(r, "polaris")["sessionFile"]).toBeUndefined();
  });

  it("fails a backout whose child outlives its close: lane file kept, held with the child, nothing handed to herdr; a later backout returns once it is gone", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--ignore-eof", SETTLED, "--prompt-result"], stuckCloses: 1 });
    await r.lanes.submit("polaris", "hi", "user");
    await drain(r, 0);
    land(r, 0, "hi");
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    const out = await r.lanes.backout("polaris", false);
    expect(out.result).toBe("failed");
    expect(alive(pid)).toBe(true);
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);
    expect(existsSync(join(r.assistantsDir, "polaris.json"))).toBe(false);
    expect(returned(r, "polaris")).toHaveLength(0);
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(r.lanes.listing()[0]).toMatchObject({ state: "held", owner: { pid } });
    // Nothing treats the lane as free while its child runs: no release, no install seal, no new turn.
    expect((await r.lanes.release("polaris")).result).toBe("refused");
    expect((await r.lanes.quiesce()).result).toBe("refused");
    expect((await refusal(r.lanes.submit("polaris", "more", "user"))).message).toContain("paused");
    expect(r.spawns).toHaveLength(1);

    // Sol SF: without --force the retry stops nothing (the stop ladder is destructive): busy, child and lane file kept.
    const soft = await r.lanes.backout("polaris", false);
    expect(soft.result).toBe("busy");
    expect(alive(pid)).toBe(true);
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);
    const again = await r.lanes.backout("polaris", true);
    expect(again.result).toBe("returned");
    expect(alive(pid)).toBe(false);
    expect(returned(r, "polaris")).toHaveLength(1);
  });

  it("holds a lane whose launch failed with a child that did not stop: no second spawn over it, no install seal; backout returns once it is gone", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--refuse-prompt", "--ignore-eof"], stuckCloses: 1 });
    const refused = await refusal(r.lanes.submit("polaris", "hi", "user"));
    expect(refused.message).toContain("did not stop");
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    expect(alive(pid)).toBe(true);
    expect(r.lanes.listing()[0]).toMatchObject({ state: "held", owner: { pid } });
    expect((await refusal(r.lanes.submit("polaris", "again", "user"))).message).toContain("paused");
    expect((await r.lanes.release("polaris")).result).toBe("refused");
    expect((await r.lanes.quiesce()).result).toBe("refused");
    expect(r.spawns).toHaveLength(1);
    expect((await r.lanes.backout("polaris", false)).result).toBe("busy");
    expect(alive(pid)).toBe(true);
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    expect(alive(pid)).toBe(false);
  });

  it("says 'nothing to recap' when no transcript has a turn, never 'recapped'", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
    expect(r.seeds).toHaveLength(0);
    expect(r.rows.at(-1)?.text).toBe("Polaris switched back to its terminal; there was nothing to recap, so its next reply starts from its notes as they were.");
  });

  const threadOf = (r: Rig): string => join(r.agentHome, "work", "eva", "agents", "polaris", "thread.md");
  /** Two real launches of polaris (a turn, then /new), each with a transcript on disk: [first, second]. */
  async function twoLaunches(r: Rig): Promise<[string, string]> {
    await r.lanes.submit("polaris", "hi", "user");
    const first = land(r, 0, "hi");
    await r.lanes.submit("polaris", "/new", "user");
    await until(() => r.spawns.length === 2 && r.lanes.sessionOf("polaris") !== null);
    const second = land(r, 1, "again");
    return [first, second];
  }
  const oldTranscript = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(dir);
    return transcript(join(dir, "old.jsonl"));
  };

  it("Sol B4 / Astra 6 contract 3: the hand-back recap is one section appended to thread.md (--append, never --thread); notes written before it stay byte for byte", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
    await r.lanes.submit("polaris", "hi", "user");
    const file = land(r, 0, "hi");
    await finish(r, 0, "hi");
    const notes = "# Polaris\n\n## Promised\n- call the dentist\n";
    mkdirSync(dirname(threadOf(r)), { recursive: true });
    writeFileSync(threadOf(r), notes);
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
    const seed = r.seeds.at(-1) as string[];
    expect(seed[seed.indexOf("--append") + 1]).toBe(threadOf(r));
    expect(seed[seed.indexOf("--from") + 1]).toBe(file);
    expect(seed).not.toContain("--thread");
    const thread = readFileSync(threadOf(r), "utf8");
    expect(thread.startsWith(notes)).toBe(true);
    expect(thread.match(/## Handback recap/g)).toHaveLength(1);
    expect(herdrRecord(r, "polaris")).toEqual({ history: [file] });
    expect(returned(r, "polaris")).toHaveLength(1);
  });

  for (const damage of ["deleted", "corrupt"] as const)
    it(`Sol B4 / Astra 6: a marker ${damage} after the fence, two real launches: history from the host's copy and the launch dirs (never the old herdr record), a durable tombstone; a restart chooses herdr`, async () => {
      const old = oldTranscript();
      const stale = oldTranscript();
      const r = rig({ lanes: { polaris: { v: 1, history: [old] } }, herdr: { polaris: { sessionFile: stale, history: [] } }, flags: [SETTLED] });
      const [first, second] = await twoLaunches(r);
      const marker = join(r.assistantsDir, "polaris.lane.json");
      // The backout seals and takes the lock synchronously: the marker goes after the fence.
      const back = r.lanes.backout("polaris", false);
      if (damage === "deleted") unlinkSync(marker);
      else writeFileSync(marker, "{corrupt");
      expect((await back).result).toBe("returned");
      expect(herdrRecord(r, "polaris")).toEqual({ history: [old, first, second] });
      const tombstones = returned(r, "polaris");
      expect(tombstones).toHaveLength(1);
      expect(existsSync(marker)).toBe(false);
      if (damage === "deleted") {
        expect(JSON.parse(readFileSync(join(r.assistantsDir, tombstones[0] as string), "utf8"))).toMatchObject({ sessionFile: second });
        expect(r.alerts().map((a) => a.kind)).toContain("marker_restored");
      } else expect(readFileSync(join(r.assistantsDir, tombstones[0] as string), "utf8")).toBe("{corrupt");
      await r.lanes.shutdown();
      const restarted = rig({ root: r.root });
      expect(restarted.lanes.managed("polaris")).toBe(false);
      expect(restarted.lanes.listing()).toEqual([]);
      expect(existsSync(marker)).toBe(false);
    });

  it("Astra 6: a marker corrupt since boot (no host copy) after two real launches: the hand-back lists both launch transcripts from the launch dirs", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
    const [first, second] = await twoLaunches(r);
    await r.lanes.shutdown();
    writeFileSync(join(r.assistantsDir, "polaris.lane.json"), "{corrupt");
    const after = rig({ root: r.root });
    expect(after.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held" });
    expect((await after.lanes.backout("polaris", false)).result).toBe("returned");
    expect(herdrRecord(after, "polaris")).toEqual({ history: [first, second] });
    expect(rig({ root: r.root }).lanes.managed("polaris")).toBe(false);
  });

  it("Sol B4 / Astra 6: a hand-back whose herdr record write fails is not returned (held, marker kept); the next backout resumes and returns, with one recap section", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
    await r.lanes.submit("polaris", "hi", "user");
    const file = land(r, 0, "hi");
    await finish(r, 0, "hi");
    mkdirSync(join(r.assistantsDir, "polaris.json"));
    expect((await r.lanes.backout("polaris", false)).result).toBe("failed");
    expect(r.lanes.listing()[0]).toMatchObject({ state: "held" });
    expect(laneFile(r, "polaris")).toMatchObject({ held: { reason: expect.stringContaining("backout failed") } });
    expect(returned(r, "polaris")).toHaveLength(0);
    rmSync(join(r.assistantsDir, "polaris.json"), { recursive: true });
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
    expect(herdrRecord(r, "polaris")).toEqual({ history: [file] });
    expect(readFileSync(threadOf(r), "utf8").match(/## Handback recap/g)).toHaveLength(1);
    // The retry ran the seed again; recap.ts (C3) found the hand-back's own section by its id and appended nothing.
    expect(r.seeds.filter((argv) => argv.includes("--append"))).toHaveLength(2);
    expect(rig({ root: r.root }).lanes.managed("polaris")).toBe(false);
  });

  it("Sol B3 / Astra (b)4, C3: a hand-back that stopped after its recap append and before its tombstone, retried by a NEW host on the same files, leaves exactly one recap section", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
    await r.lanes.submit("polaris", "hi", "user");
    const file = land(r, 0, "hi");
    await finish(r, 0, "hi");
    // The durable herdr record cannot be written: the hand-back stops after the append, before the tombstone.
    mkdirSync(join(r.assistantsDir, "polaris.json"));
    expect((await r.lanes.backout("polaris", false)).result).toBe("failed");
    expect(readFileSync(threadOf(r), "utf8").match(/## Handback recap/g)).toHaveLength(1);
    expect(returned(r, "polaris")).toHaveLength(0);
    rmSync(join(r.assistantsDir, "polaris.json"), { recursive: true });
    // A replacement host: a new `Lanes` on the same files, with no memory of the first append.
    const replacement = rig({ root: r.root, flags: [SETTLED] });
    expect((await replacement.lanes.backout("polaris", false)).result).toBe("returned");
    expect(herdrRecord(replacement, "polaris")).toEqual({ history: [file] });
    expect(readFileSync(threadOf(r), "utf8").match(/## Handback recap/g)).toHaveLength(1);
    // The id is the launch the recap is of: the same on both hosts.
    const ids = [...r.seeds, ...replacement.seeds].filter((argv) => argv.includes("--append")).map((argv) => argv[argv.indexOf("--id") + 1]);
    expect(ids).toEqual([(r.spawns[0] as Spawned).launchId, (r.spawns[0] as Spawned).launchId]);
  });

  it("contract 6 / Astra 5: a backout whose answer times out (pending) keeps the transfer lock and the seal until its last write", async () => {
    const gate = Promise.withResolvers<undefined>();
    const r = rig({
      lanes: { polaris: { v: 1, history: [oldTranscript()] } },
      backoutAnswerMs: 50,
      seed: async (argv) => {
        if (argv.includes("--append")) await gate.promise;
        return fakeSeed(argv);
      },
    });
    const lock = join(r.assistantsDir, "polaris.transfer.lock");
    expect(await r.lanes.backout("polaris", false)).toMatchObject({ result: "pending", detail: expect.stringContaining("keeps the transfer lock") });
    expect(await tryTransferLock(lock)).toBe("busy");
    expect(await r.lanes.backout("polaris", false)).toMatchObject({ result: "busy", detail: expect.stringContaining("already switching") });
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(returned(r, "polaris")).toHaveLength(0);
    gate.resolve(undefined);
    await until(() => returned(r, "polaris").length === 1 && !r.lanes.managed("polaris"));
    // The seal (and with it the lock) is lifted in the same step: once the hand-back no longer reads as switching, both are free.
    await until(() => !r.lanes.flipping("polaris"));
    expect(await tryTransferLock(lock)).toBe("locked");
  });

  it("Sol B4 seed: a launch cancelled before its seed ran never starts that seed (an already aborted signal); the backout joins it and returns", async () => {
    const gate = Promise.withResolvers<undefined>();
    let reached = false;
    const r = rig({
      lanes: { polaris: { v: 1, history: [oldTranscript()] } },
      preflightGate: async () => {
        reached = true;
        await gate.promise;
      },
    });
    const turn = refusal(r.lanes.submit("polaris", "hi", "user"));
    await until(() => reached);
    const back = r.lanes.backout("polaris", false);
    await until(() => r.lanes.listing()[0]?.state === "returning");
    gate.resolve(undefined);
    expect((await back).result).toBe("returned");
    await turn;
    expect(r.seeds.filter((argv) => argv.includes("--out"))).toEqual([]);
    expect(r.seeds.filter((argv) => argv.includes("--append"))).toHaveLength(1);
    expect(r.spawns).toHaveLength(0);
  });
});

describe("flip", { timeout: 20_000 }, () => {
  it("refuses external, unknown and already-managed ids", async () => {
    const r = rig({ lanes: { iris: { v: 1, history: [] } } });
    expect((await refusal(r.lanes.flip("dot"))).code).toBe("invalid_command");
    expect((await refusal(r.lanes.flip("ghost"))).code).toBe("invalid_command");
    expect((await refusal(r.lanes.flip("iris"))).message).toContain("already runs on omp");
  });

  it("refuses an assistant child-env.json does not enable before sealing anything (off by default)", async () => {
    const r = rig({ allowed: ["iris"], sessions: [fixtureSession({ id: "pane-1", kind: "assistant", assistant: "polaris", status: "idle", herdrPane: "p1" })] });
    const refused = await refusal(r.lanes.flip("polaris"));
    expect(refused.code).toBe("invalid_command");
    expect(refused.message).toContain("not enabled for omp lanes");
    expect(r.lanes.flipping("polaris")).toBe(false);
    expect(r.closed).toEqual([]);
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(false);
  });

  const pane = (status: string, id = "pane-1"): AgentSession => fixtureSession({ id, kind: "assistant", assistant: "polaris", status, herdrPane: "p1" });
  const HERDR = { polaris: { sessionFile: "/s/live.jsonl", history: ["/s/a.jsonl"] } };

  /**
   * The pre-flip omp: a real process in pane p1 on the recorded transcript, which herdr's close ends. By
   * default the transcript is real and that omp holds its session lease (and writes it) while it lives.
   */
  function preFlip(
    o: {
      closes?: boolean;
      refuses?: boolean;
      unanswered?: boolean;
      now?: () => number;
      processes?: (r: Rig) => readonly number[] | Promise<readonly number[]>;
      legacyBusy?: () => boolean;
      herdrPanes?: () => Promise<readonly { paneId: string; agent: string }[]>;
      /** The recorded transcript (default: a real one whose header names `herdr-sess-0`). */
      file?: string;
      sessionHolders?: (sessionId: string, transcript: string) => Promise<readonly SessionHolder[]>;
    } = {},
  ) {
    const omp = spawn("sleep", ["30"]);
    procs.push(omp);
    const pid = omp.pid as number;
    const sessions = [pane("idle")];
    const sealed: boolean[] = [];
    const file = o.file ?? herdrTranscript("herdr-sess-0");
    const r: Rig = rig({
      sessions,
      herdr: { polaris: { ...HERDR.polaris, sessionFile: file } },
      sessionHolders: o.sessionHolders ?? (() => Promise.resolve(alive(pid) ? [{ pid, lease: true, writer: true }] : [])),
      ...(o.now === undefined ? {} : { now: o.now }),
      ...(o.legacyBusy === undefined ? {} : { legacyBusy: o.legacyBusy }),
      ...(o.herdrPanes === undefined ? {} : { herdrPanes: o.herdrPanes }),
      paneProcesses: () => (o.processes === undefined ? Promise.resolve([4, pid]) : Promise.resolve(o.processes(r))),
      closePane: async () => {
        // Sealed: the herdr path is flipping, and a write to the pane is refused at the gate.
        let refused = false;
        try {
          r.lanes.admit("pane-1", "a test write")();
        } catch {
          refused = true;
        }
        sealed.push(r.lanes.flipping("polaris"), refused);
        if (o.refuses === true) throw new Error("no such pane");
        if (o.closes === false) return o.unanswered === true ? "unknown" : undefined;
        omp.kill("SIGKILL");
        await new Promise((res) => omp.once("exit", res));
        r.panes.delete("pane-1");
        // The bridge unlists a session whose connection dropped.
        sessions.splice(sessions.findIndex((s) => s.id === "pane-1"), 1);
        return o.unanswered === true ? "unknown" : undefined;
      },
    });
    r.panes.set("pane-1", { pid, herdrPane: "p1", sessionFile: file });
    return { r, pid, omp, sessions, sealed, file };
  }
  const noLaneFile = (r: Rig): boolean => !existsSync(join(r.assistantsDir, "polaris.lane.json"));

  it("refuses with nothing done while the herdr thread has a start or delivery in flight, or its pane is busy", async () => {
    let busy = true;
    const { r, pid, sessions } = preFlip({ legacyBusy: () => busy });
    expect((await r.lanes.flip("polaris")).result).toBe("busy");
    busy = false;
    sessions.splice(0, 1, pane("working"));
    expect((await r.lanes.flip("polaris")).result).toBe("busy");
    expect(r.closed).toEqual([]);
    expect(alive(pid)).toBe(true);
    expect(noLaneFile(r)).toBe(true);
    expect(r.lanes.flipping("polaris")).toBe(false);
  });

  it("closes nothing unless the pane is exactly the thread's: one claimant, the recorded transcript, an omp pid herdr lists in that pane", async () => {
    const two = preFlip();
    two.sessions.push(pane("idle", "pane-2"));
    expect((await two.r.lanes.flip("polaris")).result).toBe("refused");

    const other = preFlip();
    other.r.panes.set("pane-1", { pid: other.pid, herdrPane: "p1", sessionFile: "/s/other.jsonl" });
    expect(await other.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("/s/other.jsonl") });

    const notInPane = preFlip({ processes: () => Promise.resolve([4, 5]) });
    expect(await notInPane.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("does not run omp") });

    const herdrSilent = preFlip({ processes: () => Promise.reject(new Error("herdr: no server")) });
    expect((await herdrSilent.r.lanes.flip("polaris")).result).toBe("refused");

    for (const h of [two, other, notInPane, herdrSilent]) {
      expect(h.r.closed).toEqual([]);
      expect(alive(h.pid)).toBe(true);
      expect(noLaneFile(h.r)).toBe(true);
    }
  });

  it("closes exactly that pane through herdr with the herdr path sealed, and writes the lane file only once its omp is disconnected and gone", async () => {
    const { r, pid, sealed, file } = preFlip();
    expect(await r.lanes.flip("polaris")).toMatchObject({ result: "flipped", detail: expect.stringContaining(`omp ${String(pid)}`) });
    expect(r.closed).toEqual(["p1"]);
    expect(sealed).toEqual([true, true]);
    expect(alive(pid)).toBe(false);
    expect(laneFile(r, "polaris")).toEqual({ v: 1, history: ["/s/a.jsonl", file] });
    // C1: the flip made it host-owned.
    expect(readOwnedLedger(r.assistantsDir)).toEqual({ kind: "ok", owned: new Set(["polaris"]), since: new Map([["polaris", expect.any(Number)]]) });
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(r.lanes.flipping("polaris")).toBe(false);
  });

  it("answers failed when herdr refuses the close and unknown when the omp outlives it; neither flips, and the seal lifts", async () => {
    const refused = preFlip({ refuses: true });
    expect((await refused.r.lanes.flip("polaris")).result).toBe("failed");

    // The clock runs 10 s per look once the close was asked for: the wait for the omp to go ends.
    let asked = 0;
    const lingering = preFlip({ closes: false, now: () => Date.now() + (lingering?.r.closed.length === 1 ? (asked += 10_000) : 0) });
    const out = await lingering.r.lanes.flip("polaris");
    expect(out).toMatchObject({ result: "unknown", detail: expect.stringContaining("still runs") });

    for (const h of [refused, lingering]) {
      expect(h.r.closed).toEqual(["p1"]);
      expect(noLaneFile(h.r)).toBe(true);
      expect(h.r.lanes.managed("polaris")).toBe(false);
      expect(h.r.lanes.flipping("polaris")).toBe(false);
    }
  });

  it("Sol B1 / Astra 5 reconnect gap: zero listed claimants is not absence while the thread's last omp still runs; nothing closed, no lane file", async () => {
    const { r, pid, omp, sessions } = preFlip();
    // The bridge saw it, then its socket dropped (reconnecting every 3 s) while the process lives on.
    r.lanes.observe({ kind: "sessions" });
    sessions.splice(0);
    r.panes.delete("pane-1");
    expect(await r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("reconnect gap") });
    expect(r.closed).toEqual([]);
    expect(alive(pid)).toBe(true);
    expect(noLaneFile(r)).toBe(true);
    // Once that omp is really gone (and herdr lists no unconnected omp pane), no listed pane is seen holding the recorded
    // transcript's lease: no positive holder, still refused (r8 §8 lease row); nothing closed, no lane file.
    omp.kill("SIGKILL");
    await until(() => !alive(pid));
    expect(await r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("no live pane of Polaris") });
    expect(noLaneFile(r)).toBe(true);
    // A herdr record naming no transcript has nothing a writer could hold: absence of claimants is enough.
    writeFileSync(join(r.assistantsDir, "polaris.json"), JSON.stringify({ history: [] }));
    expect(await r.lanes.flip("polaris")).toMatchObject({ result: "flipped", detail: expect.stringContaining("none disconnected") });
    expect(r.closed).toEqual([]);
  });

  it("Sol B1 / Astra 5 after a restart: an omp pane herdr lists that no Relay connection accounts for blocks a flip with no claimant; herdr silent blocks it too", async () => {
    const r = rig({ herdr: HERDR, herdrPanes: () => Promise.resolve([{ paneId: "p9", agent: "omp" }, { paneId: "p3", agent: "claude" }]) });
    expect(await r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("p9") });
    const silent = rig({ herdr: HERDR, herdrPanes: () => Promise.reject(new Error("herdr: server_not_running")) });
    expect(await silent.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("could not list its panes") });
    for (const h of [r, silent]) {
      expect(h.closed).toEqual([]);
      expect(noLaneFile(h)).toBe(true);
    }
  });

  it("Astra 5 successor arriving while awaiting process-info: refused with nothing closed; the successor and a bystander stay listed and live", async () => {
    const successor = anotherPid();
    const bystander = anotherPid();
    const h = preFlip({
      processes: (r) => {
        // While herdr answers: a second omp registers on the thread, and an unrelated assistant's pane is around.
        h.sessions.push(pane("idle", "pane-2"), fixtureSession({ id: "nova-1", kind: "assistant", assistant: "nova", status: "idle", herdrPane: "p7" }));
        r.panes.set("pane-2", { pid: successor, herdrPane: "p2", sessionFile: "/s/live.jsonl" });
        r.panes.set("nova-1", { pid: bystander, herdrPane: "p7", sessionFile: "/s/nova.jsonl" });
        return [4, h.pid];
      },
    });
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("changed while the host was checking") });
    expect(h.r.closed).toEqual([]);
    for (const pid of [h.pid, successor, bystander]) expect(alive(pid)).toBe(true);
    expect(h.sessions.map((s) => s.id)).toEqual(["pane-1", "pane-2", "nova-1"]);
    expect(noLaneFile(h.r)).toBe(true);
    expect(h.r.lanes.flipping("polaris")).toBe(false);
  });

  it("Astra 5: the claimant's own state is read again after process-info: a turn that started, or the registry dropping it, refuses with nothing closed", async () => {
    const started = preFlip({
      processes: () => {
        started.sessions.splice(0, 1, pane("working"));
        return [4, started.pid];
      },
    });
    expect((await started.r.lanes.flip("polaris")).result).toBe("busy");
    const removed = preFlip({
      processes: (r) => {
        r.registry.splice(r.registry.findIndex((a) => a.id === "polaris"), 1);
        return [4, removed.pid];
      },
    });
    expect(await removed.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("left the registry") });
    for (const h of [started, removed]) {
      expect(h.r.closed).toEqual([]);
      expect(alive(h.pid)).toBe(true);
      expect(noLaneFile(h.r)).toBe(true);
    }
  });

  it("Sol B1 outstanding write: a reply/note already admitted to the pane makes the flip busy with nothing done; one arriving during the flip is refused, nothing sent", async () => {
    const h = preFlip();
    const release = h.r.lanes.admit("pane-1", "a message");
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "busy", detail: expect.stringContaining("still being written") });
    expect(h.r.closed).toEqual([]);
    expect(alive(h.pid)).toBe(true);
    release();
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "flipped" });
    // During the close the gate refused the write (`sealed[1]`).
    expect(h.sealed).toEqual([true, true]);
  });

  it("Sol B1 legacy accounting: a herdr-lane host close or delivery in flight (legacyBusy) makes the flip busy with nothing done", async () => {
    let busy = true;
    const h = preFlip({ legacyBusy: () => busy });
    expect((await h.r.lanes.flip("polaris")).result).toBe("busy");
    busy = false;
    expect((await h.r.lanes.flip("polaris")).result).toBe("flipped");
  });

  it("Astra 5 herdr close unanswered: `unknown` when the omp lingers (alerted), and the exit clock starts at the request", async () => {
    let asked = 0;
    const lingering = preFlip({ closes: false, unanswered: true, now: () => Date.now() + (lingering?.r.closed.length === 1 ? (asked += 10_000) : 0) });
    expect(await lingering.r.lanes.flip("polaris")).toMatchObject({ result: "unknown", detail: expect.stringContaining("herdr never answered") });
    expect(noLaneFile(lingering.r)).toBe(true);
    expect(lingering.r.alerts().map((a) => a.kind)).toEqual(["stuck"]);
    // herdr never answered, but the omp did go: positively gone, so flipped.
    const gone = preFlip({ unanswered: true });
    expect(await gone.r.lanes.flip("polaris")).toMatchObject({ result: "flipped", detail: expect.stringContaining("never answered") });
  });

  it("contract 1: the kernel transfer lock held by a live job makes flip and backout busy with nothing done; a killed holder frees it; the file is never unlinked", async () => {
    const h = preFlip();
    const lock = join(h.r.assistantsDir, "polaris.transfer.lock");
    // A file an older holder left (naming a live pid) is simply opened and locked by the next one.
    writeFileSync(lock, `${String(anotherPid())} 2026-11-28T05:30:00.000Z job\n`);
    const job = await holdTransferLock(lock, procs);
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "busy", detail: expect.stringContaining("job") });
    expect(h.r.closed).toEqual([]);
    expect(alive(h.pid)).toBe(true);
    expect(noLaneFile(h.r)).toBe(true);
    expect(h.r.lanes.flipping("polaris")).toBe(false);
    // The job dies holding it: the kernel dropped it, nobody reclaims anything.
    job.kill("SIGKILL");
    await new Promise((res) => job.once("exit", res));
    expect((await h.r.lanes.flip("polaris")).result).toBe("flipped");
    expect(existsSync(lock)).toBe(true);
    expect(readFileSync(lock, "utf8")).toContain(" host-flip");
    // Backout honours it the same way.
    const again = await holdTransferLock(lock, procs);
    expect((await h.r.lanes.backout("polaris", false)).result).toBe("busy");
    expect(h.r.lanes.managed("polaris")).toBe(true);
    again.kill("SIGKILL");
    await new Promise((res) => again.once("exit", res));
    expect((await h.r.lanes.backout("polaris", false)).result).toBe("returned");
    // Released by the host: another process takes it at once.
    (await holdTransferLock(lock, procs)).kill("SIGKILL");
  });

  it("Sol B1 / Astra 5 quiesce race: an install cannot answer sealed while a flip awaits herdr; the flip still lands, then the install can seal", async () => {
    const herdrAnswer = Promise.withResolvers<undefined>();
    const h = preFlip({
      processes: async () => {
        await herdrAnswer.promise;
        return [4, h.pid];
      },
    });
    const flipping = h.r.lanes.flip("polaris");
    await until(() => h.r.lanes.flipping("polaris"));
    expect(await h.r.lanes.quiesce()).toMatchObject({ result: "refused", lanes: { polaris: expect.stringContaining("busy") } });
    herdrAnswer.resolve(undefined);
    expect((await flipping).result).toBe("flipped");
    expect((await h.r.lanes.quiesce()).result).toBe("sealed");
    await h.r.lanes.unquiesce();
  });

  /** A real herdr-era transcript whose header names omp session `id` (what the lease is keyed by). */
  const herdrTranscript = (id: string): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane-herdr-")));
    roots.push(dir);
    const file = join(dir, "live.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", id })}\n${JSON.stringify({ type: "message", message: { role: "user" } })}\n`);
    return file;
  };

  it("Sol B3 / Astra 2 already-admitted generic reply: a write admitted on an unlabelled omp on the thread's file before the flip makes it busy; nothing closed until it settles", async () => {
    const h = preFlip();
    // A generic (unlabelled) omp in pane p1 on the recorded transcript: admitted while no flip ran, so no assistant was charged.
    h.sessions.splice(0, 1, fixtureSession({ id: "pane-1", kind: "manual", status: "idle", herdrPane: "p1" }));
    const release = h.r.lanes.admit("pane-1", "a reply");
    expect(h.r.lanes.inFlight("polaris")).toBe(0);
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "busy", detail: expect.stringContaining("omp session pane-1") });
    expect(h.r.closed).toEqual([]);
    expect(alive(h.pid)).toBe(true);
    expect(noLaneFile(h.r)).toBe(true);
    release();
    expect((await h.r.lanes.flip("polaris")).result).toBe("flipped");
    expect(h.r.closed).toEqual(["p1"]);
  });

  it("Sol B3 / Astra 2 record replacement: the herdr record is read again before the close; a replaced transcript refuses with nothing closed or published", async () => {
    const h = preFlip({
      processes: (r) => {
        writeFileSync(join(r.assistantsDir, "polaris.json"), JSON.stringify({ sessionFile: "/s/replaced.jsonl", history: [] }));
        return [4, h.pid];
      },
    });
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("herdr record changed") });
    expect(h.r.closed).toEqual([]);
    expect(alive(h.pid)).toBe(true);
    expect(noLaneFile(h.r)).toBe(true);
  });

  it("Sol B3 / Astra 2 unlisted live owner: an omp no session lists holding the transcript's session lease refuses the flip; no close, no publication, bystander untouched", async () => {
    const file = herdrTranscript("herdr-sess-1");
    const generic = anotherPid();
    const bystander = anotherPid();
    const asked: string[][] = [];
    const h = preFlip({
      file,
      sessionHolders: (id, transcript) => {
        asked.push([id, transcript]);
        return Promise.resolve([
          { pid: h.pid, lease: true, writer: true },
          { pid: generic, lease: true, writer: false },
        ]);
      },
    });
    h.sessions.push(fixtureSession({ id: "nova-1", kind: "assistant", assistant: "nova", status: "idle", herdrPane: "p7" }));
    h.r.panes.set("nova-1", { pid: bystander, herdrPane: "p7", sessionFile: "/s/nova.jsonl" });
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining(`omp ${String(generic)} holds the session lease`) });
    expect(asked).toEqual([["herdr-sess-1", file]]);
    // With no claimant listed at all, the same lease refuses too; a lease that cannot be checked refuses.
    const none = rig({ herdr: { polaris: { sessionFile: file, history: [] } }, sessionHolders: () => Promise.resolve([{ pid: generic, lease: true, writer: false }]) });
    expect(await none.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("session lease") });
    const unknown = rig({ herdr: { polaris: { sessionFile: file, history: [] } }, sessionHolders: () => Promise.reject(new Error("lsof timed out")) });
    expect(await unknown.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("could not be checked") });
    for (const r of [h.r, none, unknown]) {
      expect(r.closed).toEqual([]);
      expect(noLaneFile(r)).toBe(true);
    }
    for (const pid of [h.pid, generic, bystander]) expect(alive(pid)).toBe(true);
    expect(h.sessions.map((s) => s.id)).toEqual(["pane-1", "nova-1"]);
  });

  it("Sol B3 / Astra 2: a lease still held once the closed pane's omp is gone is no absence: not published, alerted", async () => {
    const file = herdrTranscript("herdr-sess-2");
    const generic = anotherPid();
    const h = preFlip({ file, sessionHolders: () => Promise.resolve([{ pid: h.r.closed.length === 0 ? h.pid : generic, lease: true, writer: false }]) });
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "failed", detail: expect.stringContaining(`omp ${String(generic)}`) });
    expect(h.r.closed).toEqual(["p1"]);
    expect(noLaneFile(h.r)).toBe(true);
    expect(h.r.lanes.managed("polaris")).toBe(false);
    expect(h.r.alerts().map((a) => a.kind)).toEqual(["held"]);
    // Only the pane's own omp held it: flipped.
    const ok = preFlip({ file, sessionHolders: () => Promise.resolve(ok.r.closed.length === 0 ? [{ pid: ok.pid, lease: true, writer: true }] : []) });
    expect((await ok.r.lanes.flip("polaris")).result).toBe("flipped");
  });

  it("r8 §8 lease row (Sol, Astra): no positive holder is no proof: the pane's omp must be seen holding the lease, no other process may hold it or write the transcript; nothing closed otherwise", async () => {
    // The pane's omp is not seen holding the lease (an older omp, or one leasing under another HOME): refused before anything closes.
    const unseen = preFlip({ sessionHolders: () => Promise.resolve([]) });
    expect(await unseen.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("is not seen holding the session lease") });
    // It writes the transcript but holds no lease in this host's state root: no common lease domain, refused.
    const noLease = preFlip({ sessionHolders: () => Promise.resolve([{ pid: noLease.pid, lease: false, writer: true }]) });
    expect(await noLease.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("is not seen holding the session lease") });
    // Another process has the transcript open for writing (no lease at all): refused, named.
    const writer = anotherPid();
    const extra = preFlip({
      sessionHolders: () =>
        Promise.resolve([
          { pid: extra.pid, lease: true, writer: true },
          { pid: writer, lease: false, writer: true },
        ]),
    });
    expect(await extra.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining(`omp ${String(writer)} has open for writing`) });
    // A recorded transcript that does not exist cannot be shown held.
    const goneDir = realpathSync(mkdtempSync(join(tmpdir(), "lane-gone-")));
    roots.push(goneDir);
    const missing = preFlip({ file: join(goneDir, "gone.jsonl") });
    expect(await missing.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("does not exist") });
    for (const h of [unseen, noLease, extra, missing]) {
      expect(h.r.closed).toEqual([]);
      expect(alive(h.pid)).toBe(true);
      expect(noLaneFile(h.r)).toBe(true);
    }
  });

  it("r8 §8 lease row (Astra): a recorded transcript that cannot be inspected (behind a directory the host cannot enter) refuses before anything closes; the lease is never asked", async () => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane-locked-")));
    roots.push(dir);
    const file = join(dir, "live.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "herdr-sess-3" })}\n`);
    const asked: string[] = [];
    const h = preFlip({
      file,
      sessionHolders: (id) => {
        asked.push(id);
        return Promise.resolve([{ pid: h.pid, lease: true, writer: true }]);
      },
    });
    chmodSync(dir, 0o000);
    try {
      expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("could not be checked") });
    } finally {
      chmodSync(dir, 0o700);
    }
    expect(asked).toEqual([]);
    expect(h.r.closed).toEqual([]);
    expect(alive(h.pid)).toBe(true);
    expect(noLaneFile(h.r)).toBe(true);
  });

  it("r8 §8 lease row: the check runs again after the close: an inspection that fails then is no absence (failed, not published, alerted)", async () => {
    const h = preFlip({ sessionHolders: () => (h.r.closed.length === 0 ? Promise.resolve([{ pid: h.pid, lease: true, writer: true }]) : Promise.reject(new Error("lsof: status error"))) });
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "failed", detail: expect.stringContaining("could not be checked") });
    expect(h.r.closed).toEqual(["p1"]);
    expect(noLaneFile(h.r)).toBe(true);
    expect(h.r.alerts().map((a) => a.kind)).toEqual(["held"]);
  });

  it("Sol B3 / Astra 2: a claimant labelled as another assistant on the recorded transcript is refused, never closed", async () => {
    const h = preFlip();
    h.sessions.splice(0, 1, fixtureSession({ id: "pane-1", kind: "assistant", assistant: "nova", status: "idle", herdrPane: "p1" }));
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("is nova's") });
    expect(h.r.closed).toEqual([]);
    expect(alive(h.pid)).toBe(true);
    expect(noLaneFile(h.r)).toBe(true);
  });

  it("Sol SF publication_failed: a lane file that cannot be written after the pane is gone is alerted; the lane stays herdr (C1: listed in the ledger before the write, taken back after it failed)", async () => {
    const h = preFlip();
    const write = h.r.lanes.store.write.bind(h.r.lanes.store);
    const atWrite: unknown[] = [];
    h.r.lanes.store.write = (id, record) => {
      atWrite.push(readOwnedLedger(h.r.assistantsDir));
      if (id === "polaris") throw enospc();
      write(id, record);
    };
    expect(await h.r.lanes.flip("polaris")).toMatchObject({ result: "failed", detail: expect.stringContaining("could not be written") });
    expect(h.r.closed).toEqual(["p1"]);
    expect(noLaneFile(h.r)).toBe(true);
    expect(h.r.lanes.managed("polaris")).toBe(false);
    expect(h.r.lanes.flipping("polaris")).toBe(false);
    expect(h.r.alerts()).toEqual([expect.objectContaining({ agent: "polaris", kind: "publication_failed" })]);
    expect(atWrite).toEqual([{ kind: "ok", owned: new Set(["polaris"]), since: new Map([["polaris", expect.any(Number)]]) }]);
    expect(readOwnedLedger(h.r.assistantsDir)).toEqual({ kind: "ok", owned: new Set(), since: new Map() });
  });
});

describe("lane authority: marker, restart, registry", { timeout: 20_000 }, () => {
  it("C5: a lane file deleted while its child runs is rewritten from the host's copy and alerted; the lane stays managed and listed", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const before = laneFile(r, "polaris");
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    unlinkSync(join(r.assistantsDir, "polaris.lane.json"));
    // What the job asks when the marker is gone (`GET /assistant/lanes`): still listed, file back.
    expect(r.lanes.listing().map((lane) => lane.agent)).toEqual(["polaris"]);
    expect(laneFile(r, "polaris")).toEqual(before);
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(alive(pid)).toBe(true);
    expect(r.alerts()).toEqual([expect.objectContaining({ agent: "polaris", kind: "marker_restored" })]);
    expect(r.rows.some((row) => row.id === "polaris" && row.text.includes("vanished"))).toBe(true);
  });

  it("C5 after a restart: a lane dir with no lane file and no newer hand-back is held (file rewritten, alert), never herdr; one handed back later is left alone", async () => {
    const r = rig({
      setup: ({ sessionsRoot }) => {
        mkdirSync(join(sessionsRoot, "polaris", "launch-1"), { recursive: true });
        writeFileSync(join(sessionsRoot, "polaris", "launch-1", "t.jsonl"), `${JSON.stringify({ type: "session", id: "s" })}\n`);
      },
    });
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(r.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held" });
    expect(laneFile(r, "polaris")).toMatchObject({ history: [join(r.sessionsRoot, "polaris", "launch-1", "t.jsonl")], held: { reason: expect.stringContaining("missing") } });
    expect(r.alerts().map((a) => [a.agent, a.kind])).toEqual([["polaris", "held"]]);
    expect((await refusal(r.lanes.submit("polaris", "hi", "user"))).message).toContain("paused");
    expect(r.spawns).toHaveLength(0);

    const back = rig({
      setup: ({ assistantsDir, sessionsRoot }) => {
        mkdirSync(join(sessionsRoot, "polaris", "launch-1"), { recursive: true });
        writeFileSync(join(assistantsDir, "polaris.lane.returned-2099-01-01T00-00-00-000Z.json"), "{}");
      },
    });
    expect(back.lanes.managed("polaris")).toBe(false);
    expect(back.alerts()).toEqual([]);
  });

  it("registry change while a managed actor exists: the removed assistant's lane takes nothing, quarantines no one, parks its own child's reconnect, closes it and is dropped; re-adding reloads it from its file", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const s = r.spawns[0] as Spawned;
    const own = r.lanes.sessionOf("polaris") as string;
    const foreign = anotherPid();
    r.registry.splice(r.registry.findIndex((a) => a.id === "polaris"), 1);
    r.lanes.reconcile();
    // No authority over other connections: a foreign hello naming it, or its session, takes the bridge's own path.
    expect(r.lanes.helloGate({ sessionId: "f1", pid: foreign, kind: "assistant", assistant: "polaris" })).toBeNull();
    expect(r.lanes.helloGate({ sessionId: own, pid: foreign, kind: "assistant" })).toBeNull();
    // Its own child reconnecting is parked, never routed to the stale lane.
    expect(r.hello({ sessionId: own, pid: s.child.identity.pid, launchId: s.launchId, kind: "assistant", assistant: "polaris" })).toBe("quarantine");
    expect((await refusal(r.lanes.submit("polaris", "more", "user"))).code).toBe("agent_not_found");
    await until(() => !alive(s.child.identity.pid));
    await until(() => !r.lanes.managed("polaris"));
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(true);
    expect(alive(foreign)).toBe(true);
    expect(r.closed).toEqual([]);
    r.registry.push({ id: "polaris", title: "Polaris", profile: "personal" });
    r.lanes.reconcile();
    expect(r.lanes.managed("polaris")).toBe(true);
  });

  it("registry change to external: the lane is closed and dropped the same way, and an external hello is never quarantined into it", async () => {
    const r = rig({ lanes: { iris: { v: 1, history: [] } } });
    await r.lanes.submit("iris", "hi", "user");
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    r.registry.splice(r.registry.findIndex((a) => a.id === "iris"), 1, { id: "iris", title: "Iris", external: true });
    r.lanes.reconcile();
    expect(r.lanes.helloGate({ sessionId: "ext-1", kind: "assistant", assistant: "iris" })).toBeNull();
    await until(() => !alive(pid));
    await until(() => !r.lanes.managed("iris"));
    expect(r.lanes.listing()).toEqual([]);
  });

  it("quiesce race with a lane-ending operation: an install cannot seal while a close of a lane is still running", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const closing = r.lanes.close("polaris");
    expect(await r.lanes.quiesce()).toMatchObject({ result: "refused", lanes: { polaris: expect.stringContaining("busy") } });
    await closing;
  });

  it("Sol B1 one gate on an own child: a write reaches it only through its bound connection, and a phone /exit fences it (no note, answer or control while it closes)", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const s = r.spawns[0] as Spawned;
    const own = r.lanes.sessionOf("polaris") as string;
    // The bridge connection this session id reaches is some other pid: nothing is admitted.
    r.panes.set(own, { pid: 4242, herdrPane: null, sessionFile: null });
    expect(() => r.lanes.admit(own, "a note")).toThrow(AckFailure);
    r.panes.set(own, { pid: s.child.identity.pid, herdrPane: null, sessionFile: null });
    r.lanes.admit(own, "a note")();
    const exiting = r.lanes.submit("polaris", "/exit", "user").catch((error: unknown) => error);
    expect(() => r.lanes.admit(own, "an answer")).toThrow(/closing/);
    await exiting;
    await until(() => !alive(s.child.identity.pid));
  });

  it("Sol B1 / Astra 1 contract 2: with a Polaris-only config, a valid or corrupt stray marker or a launch dir for another assistant never routes, holds, parks or renames it, before or after boot or across a restart; one stray_marker alert each", async () => {
    const r = rig({
      allowed: ["polaris"],
      lanes: { polaris: { v: 1, history: [] }, nova: { v: 1, history: [] } },
      setup: ({ sessionsRoot }) => {
        // An orphan launch dir (no marker, no tombstone) for Iris.
        mkdirSync(join(sessionsRoot, "iris", "launch-1"), { recursive: true });
        writeFileSync(join(sessionsRoot, "iris", "launch-1", "t.jsonl"), `${JSON.stringify({ type: "session", id: "s" })}\n`);
      },
    });
    // After boot: a corrupt Iris marker appears.
    writeFileSync(join(r.assistantsDir, "iris.lane.json"), "{corrupt");
    const files = (): string[] => readdirSync(r.assistantsDir).sort();
    const before = files();
    const check = async (h: Rig): Promise<void> => {
      for (const id of ["nova", "iris"]) {
        for (let n = 0; n < 3; n += 1) expect(h.lanes.managed(id)).toBe(false);
        // The bridge's own path for its hellos (never quarantined), and the host routes its turns to herdr (not a managed lane).
        expect(h.lanes.helloGate({ sessionId: `${id}-1`, pid: 4100, kind: "assistant", assistant: id })).toBeNull();
        expect((await refusal(h.lanes.submit(id, "hi", "user"))).code).toBe("agent_not_found");
        expect(h.lanes.sessionOf(id)).toBeNull();
      }
      expect(h.lanes.helloGate({ sessionId: "d1", kind: "assistant", assistant: "dot" })).toBeNull();
      expect(h.lanes.listing().map((lane) => lane.agent)).toEqual(["polaris"]);
      expect(h.rows.filter((row) => row.id !== "polaris")).toEqual([]);
    };
    await check(r);
    await r.lanes.submit("polaris", "still served", "user");
    // Nothing renamed, deleted, held or written for them.
    expect(files()).toEqual(before);
    expect(readFileSync(join(r.assistantsDir, "iris.lane.json"), "utf8")).toBe("{corrupt");
    expect(laneFile(r, "nova")).toEqual({ v: 1, history: [] });
    const strays = (): string[] =>
      r
        .alerts()
        .filter((a) => a.kind === "stray_marker")
        .map((a) => `${a.agent}: ${a.detail.split(" exists")[0] ?? ""}`)
        .sort();
    const once = [`iris: iris.lane.json`, `iris: launch dir ${join(r.sessionsRoot, "iris")}`, `nova: nova.lane.json`];
    expect(strays()).toEqual(once);
    expect(r.alerts().filter((a) => a.kind !== "stray_marker")).toEqual([]);
    // A restart on the same files: the same verdicts (and the new host says so once).
    await r.lanes.shutdown();
    const restarted = rig({ root: r.root, allowed: ["polaris"] });
    await check(restarted);
    expect(files()).toEqual(before);
    // The new host says so once per stray (Iris's launch dir now has its marker beside it, so that one is the marker's).
    expect(strays()).toEqual([...once, `iris: iris.lane.json`, `nova: nova.lane.json`].sort());
  });

  it("contract 2: with child-env.json missing or unparseable, a Polaris marker holds Polaris (recovery authority, never herdr); assistants without one are untouched", async () => {
    const r = rig({ childEnv: false, lanes: { polaris: { v: 1, history: [] } } });
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(r.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held", held: expect.stringContaining("child-env.json is missing") });
    expect((await refusal(r.lanes.submit("polaris", "hi", "user"))).message).toContain("paused");
    expect(r.spawns).toHaveLength(0);
    expect(r.lanes.managed("nova")).toBe(false);
    expect(r.lanes.helloGate({ sessionId: "n1", pid: 4100, kind: "assistant", assistant: "nova" })).toBeNull();
    expect(r.alerts().map((a) => [a.agent, a.kind])).toEqual([["polaris", "held"]]);
    writeFileSync(join(r.agentHome, ".omp", "assistant", "child-env.json"), "{not json");
    await r.lanes.shutdown();
    const restarted = rig({ root: r.root, childEnv: false });
    expect(restarted.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held", held: expect.stringContaining("child-env.json is unreadable") });
    // Still the operator's to hand back.
    expect((await restarted.lanes.backout("polaris", false)).result).toBe("returned");
  });

  it("Sol SF / Astra 1: every parking raises the quarantine alert, one per reason (a flood is one signal), reverse collisions included", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    const own = r.lanes.sessionOf("polaris") as string;
    for (let n = 0; n < 5; n += 1) expect(r.lanes.helloGate({ sessionId: `stray-${String(n)}`, pid: 900_000 + n, kind: "assistant", assistant: "polaris" })).toBe("quarantine");
    // Reverse collision: another omp claims the own child's session.
    expect(r.lanes.helloGate({ sessionId: own, pid: 900_100, kind: "manual" })).toBe("quarantine");
    const parked = r.alerts().filter((a) => a.kind === "quarantine");
    expect(parked.map((a) => a.detail)).toEqual([expect.stringContaining("claims a managed assistant"), expect.stringContaining("claims the own child's session")]);
    expect(parked.every((a) => a.agent === "polaris")).toBe(true);
    expect(r.lanes.listing()[0]?.quarantined).toHaveLength(6);
  });

  it("Astra SF: a marker that vanished and cannot be rewritten latches a hold (state held, alert); writable again it is rewritten, and stays held until a release writes it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    expect(r.lanes.managed("polaris")).toBe(true);
    const write = r.lanes.store.write.bind(r.lanes.store);
    let fail = true;
    r.lanes.store.write = (id, record) => {
      if (fail && id === "polaris") throw enospc();
      write(id, record);
    };
    unlinkSync(join(r.assistantsDir, "polaris.lane.json"));
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(r.lanes.listing()[0]?.state).toBe("held");
    expect((await refusal(r.lanes.submit("polaris", "hi", "user"))).message).toContain("paused");
    expect(r.spawns).toHaveLength(0);
    expect(r.alerts().map((a) => a.kind)).toEqual(["persist_failed"]);
    fail = false;
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(laneFile(r, "polaris")).toEqual({ v: 1, history: [] });
    expect(r.lanes.listing()[0]?.state).toBe("held");
    expect((await r.lanes.release("polaris")).result).toBe("released");
    await r.lanes.submit("polaris", "back", "user");
    expect(r.spawns).toHaveLength(1);
  });

  it("Astra SF: a lane file that does not parse is never taken as updated: its release is refused and it stays held, file untouched", async () => {
    const r = rig({ lanes: { polaris: "{corrupt" } });
    expect((await r.lanes.release("polaris")).result).toBe("refused");
    expect(r.lanes.listing()[0]?.state).toBe("held");
    expect(readFileSync(join(r.assistantsDir, "polaris.lane.json"), "utf8")).toBe("{corrupt");
    expect(r.alerts().map((a) => a.kind)).toContain("persist_failed");
  });

  /** The ids lanes-owned.json lists (C1), sorted; none when it does not exist or does not parse. */
  const owned = (r: Rig): string[] => {
    const read = readOwnedLedger(r.assistantsDir);
    return read.kind === "ok" ? [...read.owned].sort() : [];
  };
  const EXCLUDED = ["nova", "iris", "astra", "penny"];
  const MORE: LaneAgent[] = [
    { id: "astra", title: "Astra", profile: "personal" },
    { id: "penny", title: "Penny", profile: "personal" },
  ];

  it("r8 Astra (b)1 / Sol B2: an excluded assistant's launch dir that cannot be read (mode 000) or loops gets no marker, no hold and no thread row, before or after a restart; one stray_marker at most; all four excluded (Nova, Iris, Astra, Penny)", async () => {
    const locked: string[] = [];
    const r = rig({
      allowed: ["polaris"],
      agents: MORE,
      lanes: { polaris: { v: 1, history: [] } },
      setup: ({ sessionsRoot }) => {
        for (const id of ["nova", "iris", "penny"]) {
          const dir = join(sessionsRoot, id);
          mkdirSync(join(dir, "launch-1"), { recursive: true });
          chmodSync(dir, 0o000);
          locked.push(dir);
        }
        // Sol's variant: a looping entry (ELOOP on stat).
        symlinkSync(join(sessionsRoot, "astra"), join(sessionsRoot, "astra"));
      },
    });
    try {
      const check = async (h: Rig): Promise<void> => {
        for (const id of EXCLUDED) {
          expect(existsSync(join(h.assistantsDir, `${id}.lane.json`))).toBe(false);
          expect(h.lanes.managed(id)).toBe(false);
          expect(h.lanes.helloGate({ sessionId: `${id}-1`, pid: 4100, kind: "assistant", assistant: id })).toBeNull();
          expect((await refusal(h.lanes.submit(id, "hi", "user"))).code).toBe("agent_not_found");
        }
        expect(h.lanes.listing().map((lane) => lane.agent)).toEqual(["polaris"]);
        expect(h.rows.filter((row) => row.id !== "polaris")).toEqual([]);
        expect(owned(h)).toEqual(["polaris"]);
      };
      const alertsFor = (h: Rig): string[] =>
        h
          .alerts()
          .filter((a) => EXCLUDED.includes(a.agent))
          .map((a) => `${a.agent} ${a.kind}`)
          .sort();
      await check(r);
      expect(alertsFor(r)).toEqual(["astra stray_marker", "iris stray_marker", "nova stray_marker", "penny stray_marker"]);
      // Polaris is served as before.
      await r.lanes.submit("polaris", "still served", "user");
      await r.lanes.shutdown();
      const restarted = rig({ root: r.root, allowed: ["polaris"], agents: MORE });
      await check(restarted);
      // The new host says so once more per stray, nothing else.
      expect(alertsFor(restarted)).toEqual(["astra stray_marker", "astra stray_marker", "iris stray_marker", "iris stray_marker", "nova stray_marker", "nova stray_marker", "penny stray_marker", "penny stray_marker"]);
    } finally {
      for (const dir of locked) chmodSync(dir, 0o700);
    }
  });

  it("C1 / r8 §8 (Sol, Astra) shrinking lanes to [] under a running Polaris: it stays managed and held (config_withdrawn); turns, controls, rollover and release are refused with nothing sent; backout returns it and only then leaves the ledger", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
    // An r7-era lane file of an eligible id is recorded as host-owned at load.
    expect(owned(r)).toEqual(["polaris"]);
    await r.lanes.submit("polaris", "hi", "user");
    await finish(r, 0, "hi");
    const own = r.lanes.sessionOf("polaris") as string;
    writeChildEnv(join(r.agentHome, ".omp", "assistant", "child-env.json"), []);
    expect(r.lanes.managed("polaris")).toBe(true);
    expect(r.alerts().filter((a) => a.kind === "config_withdrawn").map((a) => a.agent)).toEqual(["polaris"]);
    expect((await refusal(r.lanes.submit("polaris", "after the shrink", "user"))).message).toContain("config_withdrawn");
    expect(() => r.lanes.admit(own, "a note")).toThrow(/config_withdrawn/);
    expect(await r.lanes.rollover("polaris", Date.now())).toMatchObject({ result: "held", detail: expect.stringContaining("config_withdrawn") });
    expect((await r.lanes.release("polaris")).result).toBe("refused");
    expect(r.commands(0).filter((command) => JSON.stringify(command).includes("after the shrink"))).toEqual([]);
    expect(r.spawns).toHaveLength(1);
    expect(owned(r)).toEqual(["polaris"]);
    expect(await r.lanes.backout("polaris", false)).toMatchObject({ result: "returned" });
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(false);
    expect(owned(r)).toEqual([]);
    expect(r.lanes.managed("polaris")).toBe(false);
  });

  it("C1 restart after the shrink: the owned Polaris loads held (config_withdrawn), never herdr, its herdr record untouched; backout from the replacement returns it and clears the ledger; a stray Nova marker with no ledger entry stays a stray", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: ["/s/managed.jsonl"] } }, herdr: { polaris: { sessionFile: "/s/herdr-old.jsonl", history: [] } } });
    expect(owned(r)).toEqual(["polaris"]);
    await r.lanes.shutdown();
    writeFileSync(join(r.assistantsDir, "nova.lane.json"), JSON.stringify({ v: 1, history: [] }));
    const herdrRecord = readFileSync(join(r.assistantsDir, "polaris.json"), "utf8");
    const restarted = rig({ root: r.root, allowed: [] });
    expect(restarted.lanes.managed("polaris")).toBe(true);
    expect(restarted.lanes.listing()).toEqual([expect.objectContaining({ agent: "polaris", state: "held", held: expect.stringContaining("config_withdrawn") })]);
    expect((await refusal(restarted.lanes.submit("polaris", "hi", "user"))).message).toContain("config_withdrawn");
    expect(await restarted.lanes.rollover("polaris", Date.now())).toMatchObject({ result: "held" });
    // Release is no way out while lanes does not name it: only a backout is.
    expect(await restarted.lanes.release("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("does not name polaris") });
    expect(restarted.spawns).toHaveLength(0);
    expect(restarted.seeds).toHaveLength(0);
    expect(readFileSync(join(r.assistantsDir, "polaris.json"), "utf8")).toBe(herdrRecord);
    expect(restarted.alerts().filter((a) => a.agent === "polaris").map((a) => a.kind)).toEqual(["config_withdrawn"]);
    // Nova: a marker with no ledger entry, which lanes excludes, is a stray: no authority, only the r7 alert.
    expect(restarted.lanes.managed("nova")).toBe(false);
    expect(restarted.lanes.helloGate({ sessionId: "n1", pid: 4100, kind: "assistant", assistant: "nova" })).toBeNull();
    expect(restarted.alerts().filter((a) => a.agent === "nova").map((a) => a.kind)).toEqual(["stray_marker"]);
    expect(owned(restarted)).toEqual(["polaris"]);
    expect((await restarted.lanes.backout("polaris", false)).result).toBe("returned");
    expect(owned(restarted)).toEqual([]);
    expect(restarted.lanes.managed("polaris")).toBe(false);
  });

  it("C1: an owned id with no lane file is held (marker rewritten), and one whose tombstone is newer finished its return and leaves the ledger; an unreadable ledger holds every lane with a file and touches no other", async () => {
    const ledger = (ids: string[]): string => JSON.stringify({ v: 1, owned: Object.fromEntries(ids.map((id) => [id, { since: "2026-11-01T00:00:00.000Z" }])) });
    const orphan = rig({ allowed: [], setup: ({ assistantsDir }) => writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger(["polaris"])) });
    expect(orphan.lanes.managed("polaris")).toBe(true);
    expect(orphan.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held", held: expect.stringContaining("host-owned") });
    expect(laneFile(orphan, "polaris")).toMatchObject({ held: { reason: expect.stringContaining("host-owned") } });
    const finished = rig({
      setup: ({ assistantsDir }) => {
        writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger(["polaris"]));
        writeFileSync(join(assistantsDir, "polaris.lane.returned-2026-11-02T00-00-00-000Z.json"), JSON.stringify({ v: 1, history: [] }));
      },
    });
    expect(finished.lanes.managed("polaris")).toBe(false);
    expect(owned(finished)).toEqual([]);
    expect(existsSync(join(finished.assistantsDir, "polaris.lane.json"))).toBe(false);
    const unreadable = rig({ lanes: { polaris: { v: 1, history: [] } }, setup: ({ assistantsDir }) => writeFileSync(join(assistantsDir, "lanes-owned.json"), "{half") });
    expect(unreadable.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held", held: expect.stringContaining("lanes-owned.json not JSON") });
    expect(unreadable.lanes.managed("iris")).toBe(false);
    expect(existsSync(join(unreadable.assistantsDir, "iris.lane.json"))).toBe(false);
    expect(await unreadable.lanes.release("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("lanes-owned.json") });
    expect(readFileSync(join(unreadable.assistantsDir, "lanes-owned.json"), "utf8")).toBe("{half");
  });

  it("r9 D3 (Sol B3 / Astra 5): with a Polaris-only config, malformed and usable-looking .procs records of excluded and external ids (Nova, Iris, Penny, Astra, Dot) get no thread row, marker, hold or signal, at boot and after a restart; one stray_marker each per boot; records untouched; Polaris still serves", async () => {
    const ids = ["nova", "iris", "penny", "astra", "dot"];
    // Signals to Polaris's own child go through (its close at shutdown); none may name a bystander.
    const signals = recorder();
    // A live decoy in its own group, as a crashed host's Nova child would be: a record naming it looks usable to a proof.
    const decoy = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    procs.push(decoy);
    const pid = decoy.pid as number;
    const tz = process.env["TZ"];
    process.env["TZ"] = "UTC0";
    try {
      const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" } }).toString().trim().split(/\s+/).join(" ");
      const r = rig({
        allowed: ["polaris"],
        agents: MORE,
        lanes: { polaris: { v: 1, history: [] } },
        setup: ({ sessionsRoot }) => {
          mkdirSync(join(sessionsRoot, ".procs"), { recursive: true });
          for (const id of ids) writeFileSync(join(sessionsRoot, ".procs", `${id}.json`), "{not json");
          // Nova's a valid one naming the live decoy (pid, its own group, its exact start).
          writeFileSync(join(sessionsRoot, ".procs", "nova.json"), JSON.stringify({ v: 1, procs: [{ launchId: "l1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid, pgid: pid, start }] }));
        },
      });
      const dir = join(r.sessionsRoot, ".procs");
      const records = (): string[] => ids.map((id) => `${id} ${readFileSync(join(dir, `${id}.json`), "utf8")}`);
      const check = async (h: Rig): Promise<void> => {
        // Polaris is served (its launch awaits more than a proof's first listing would).
        await h.lanes.submit("polaris", "still served", "user");
        expect(signals.to([pid])).toEqual([]);
        expect(alive(pid)).toBe(true);
        expect(h.rows.filter((row) => row.id !== "polaris")).toEqual([]);
        for (const id of ids) {
          expect(existsSync(join(h.assistantsDir, `${id}.lane.json`))).toBe(false);
          expect(h.lanes.managed(id)).toBe(false);
          expect(h.lanes.helloGate({ sessionId: `${id}-1`, pid: 4100, kind: "assistant", assistant: id })).toBeNull();
        }
        expect(h.lanes.listing().map((lane) => lane.agent)).toEqual(["polaris"]);
        expect(h.alerts().filter((a) => ids.includes(a.agent) && a.kind !== "stray_marker")).toEqual([]);
        expect(owned(h)).toEqual(["polaris"]);
      };
      const strays = (h: Rig): string[] =>
        h
          .alerts()
          .filter((a) => ids.includes(a.agent))
          .map((a) => `${a.agent} ${a.kind}`)
          .sort();
      const before = records();
      await check(r);
      expect(records()).toEqual(before);
      expect(strays(r)).toEqual(["astra stray_marker", "dot stray_marker", "iris stray_marker", "nova stray_marker", "penny stray_marker"]);
      await r.lanes.shutdown();
      // A restart, Nova's record now malformed too.
      writeFileSync(join(dir, "nova.json"), "{not json");
      const after = records();
      const restarted = rig({ root: r.root, allowed: ["polaris"], agents: MORE });
      await check(restarted);
      expect(records()).toEqual(after);
      expect(strays(restarted)).toEqual(ids.flatMap((id) => [`${id} stray_marker`, `${id} stray_marker`]).sort());
    } finally {
      if (tz === undefined) delete process.env["TZ"];
      else process.env["TZ"] = tz;
    }
  });

  it("r9 D3 (Sol B4 / Astra 6): an ownership newer than the last return tombstone (a second flip stopped after taking ownership, before its marker) holds Polaris and keeps it owned; the first flip's checkpoint holds; a tombstone not older than since finishes the return", async () => {
    const ledger = (since: string): string => JSON.stringify({ v: 1, owned: { polaris: { since } } });
    const tombstone = (assistantsDir: string, iso: string): void =>
      writeFileSync(join(assistantsDir, `polaris.lane.returned-${iso.replace(/[:.]/g, "-")}.json`), JSON.stringify({ v: 1, history: [] }));
    const second = rig({
      setup: ({ assistantsDir }) => {
        writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger("2026-11-28T10:00:00.000Z"));
        tombstone(assistantsDir, "2026-11-26T10:00:00.000Z");
      },
    });
    expect(second.lanes.managed("polaris")).toBe(true);
    expect(owned(second)).toEqual(["polaris"]);
    expect(second.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held", held: expect.stringContaining("older than that ownership") });
    expect(laneFile(second, "polaris")).toMatchObject({ held: { reason: expect.stringContaining("host-owned") } });
    expect(second.alerts().map((a) => [a.agent, a.kind])).toEqual([["polaris", "held"]]);
    expect((await refusal(second.lanes.submit("polaris", "hi", "user"))).message).toContain("paused");
    expect(second.spawns).toHaveLength(0);
    // A restart keeps it held from its rewritten marker.
    await second.lanes.shutdown();
    const again = rig({ root: second.root });
    expect(again.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held" });
    expect(owned(again)).toEqual(["polaris"]);
    // The first flip's checkpoint: owned, no tombstone, no lane file.
    const first = rig({ setup: ({ assistantsDir }) => writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger("2026-11-28T10:00:00.000Z")) });
    expect(first.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held", held: expect.stringContaining("host-owned") });
    expect(owned(first)).toEqual(["polaris"]);
    // Guard: a tombstone at (or after) since is this ownership's return: finished, disowned.
    const done = rig({
      setup: ({ assistantsDir }) => {
        writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger("2026-11-28T10:00:00.000Z"));
        tombstone(assistantsDir, "2026-11-28T10:00:00.000Z");
      },
    });
    expect(done.lanes.managed("polaris")).toBe(false);
    expect(owned(done)).toEqual([]);
    expect(existsSync(join(done.assistantsDir, "polaris.lane.json"))).toBe(false);
  });

  it("r9 D3 (Sol B4, PLAN §8): a corrupt ledger never holds an excluded bystander's stray marker (Nova stays herdr, one stray_marker, file untouched), across a restart; an eligible Polaris with a lane file is held", async () => {
    const r = rig({
      allowed: ["polaris"],
      lanes: { polaris: { v: 1, history: [] }, nova: { v: 1, history: [] } },
      setup: ({ assistantsDir }) => writeFileSync(join(assistantsDir, "lanes-owned.json"), "{half"),
    });
    const check = async (h: Rig): Promise<void> => {
      expect(h.lanes.managed("nova")).toBe(false);
      expect(h.lanes.helloGate({ sessionId: "n1", pid: 4100, kind: "assistant", assistant: "nova" })).toBeNull();
      expect((await refusal(h.lanes.submit("nova", "hi", "user"))).code).toBe("agent_not_found");
      expect(h.lanes.listing()).toEqual([expect.objectContaining({ agent: "polaris", state: "held", held: expect.stringContaining("lanes-owned.json not JSON") })]);
      expect(h.rows.filter((row) => row.id === "nova")).toEqual([]);
      expect(h.alerts().filter((a) => a.agent === "nova").map((a) => a.kind)).toEqual(["stray_marker"]);
      expect(laneFile(h, "nova")).toEqual({ v: 1, history: [] });
      expect(readFileSync(join(h.assistantsDir, "lanes-owned.json"), "utf8")).toBe("{half");
    };
    await check(r);
    await r.lanes.shutdown();
    rmSync(join(r.root, "xdg", "relay", "omp-lanes", "alerts.jsonl"), { force: true });
    await check(rig({ root: r.root, allowed: ["polaris"] }));
  });

  it("r9 D3 (Astra 6): child-env.json removed or made malformed under a running owned Polaris: the next turn and note are refused (config_withdrawn, naming which), nothing reaches the child; backout returns it", async () => {
    for (const change of ["missing", "malformed"] as const) {
      const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
      await r.lanes.submit("polaris", "hi", "user");
      await finish(r, 0, "hi");
      const own = r.lanes.sessionOf("polaris") as string;
      const path = join(r.agentHome, ".omp", "assistant", "child-env.json");
      if (change === "missing") unlinkSync(path);
      else writeFileSync(path, "{not json");
      const said = await r.lanes.submit("polaris", "after the change", "user").then(
        () => "delivered",
        (error: unknown) => (error instanceof AckFailure ? error.error.message : String(error)),
      );
      expect(said).toContain("config_withdrawn");
      expect(said).toContain(change === "missing" ? "child-env.json is missing" : "child-env.json is unreadable");
      expect(() => r.lanes.admit(own, "a note")).toThrow(/config_withdrawn/);
      expect(r.commands(0).filter((command) => JSON.stringify(command).includes("after the change"))).toEqual([]);
      expect(r.lanes.managed("polaris")).toBe(true);
      expect(r.alerts().filter((a) => a.kind === "config_withdrawn").map((a) => a.agent)).toEqual(["polaris"]);
      expect(await r.lanes.backout("polaris", false)).toMatchObject({ result: "returned" });
      expect(owned(r)).toEqual([]);
    }
  });

  it("r9 D3 (Astra 6): an owned Polaris held under a malformed child-env.json is not released; fixed config releases it", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    expect(owned(r)).toEqual(["polaris"]);
    await r.lanes.shutdown();
    const path = join(r.agentHome, ".omp", "assistant", "child-env.json");
    writeFileSync(path, "{not json");
    const restarted = rig({ root: r.root, childEnv: false });
    expect(restarted.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held" });
    expect(await restarted.lanes.release("polaris")).toMatchObject({ result: "refused", detail: expect.stringContaining("cannot say whether lanes names polaris") });
    expect(restarted.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held" });
    expect(restarted.alerts().filter((a) => a.agent === "polaris").map((a) => a.kind)).toEqual(["held", "config_withdrawn"]);
    writeChildEnv(path, ["polaris", "iris"]);
    expect((await restarted.lanes.release("polaris")).result).toBe("released");
    await restarted.lanes.submit("polaris", "back", "user");
    expect(restarted.spawns).toHaveLength(1);
  });

  // r10 E1/E2 (Sol r10 blocker 2 / Astra r10 blocker 2): config loss never gives a bystander's stray marker or process
  // record authority. Real `Lanes`, a live decoy in its own group named by a usable-looking `.procs/nova.json` with its
  // exact start; a signal recorder that sends nothing (Sol's harness), so a request is visible and harmless.
  it("Sol r10 B2: child-env.json missing or malformed, with a valid Polaris-only ledger or a corrupt one: never-managed Nova's stray marker and its usable-looking process record give it no lane, row, hold or signal request; the decoy lives; Nova keeps one stray_marker", async () => {
    const decoy = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    procs.push(decoy);
    const pid = decoy.pid as number;
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" } }).toString().trim().split(/\s+/).join(" ");
    const valid = JSON.stringify({ v: 1, owned: { polaris: { since: "2026-11-20T10:00:00.000Z" } } });
    for (const config of ["missing", "malformed"] as const)
      for (const ledger of [valid, "{half"]) {
        const signals = recorder();
        const r = rig({
          childEnv: false,
          lanes: { polaris: { v: 1, history: [] }, nova: { v: 1, history: [] } },
          setup: ({ assistantsDir, sessionsRoot }) => {
            if (config === "malformed") {
              mkdirSync(join(assistantsDir, "..", "..", "..", "eva", ".omp", "assistant"), { recursive: true });
              writeFileSync(join(assistantsDir, "..", "..", "..", "eva", ".omp", "assistant", "child-env.json"), "{not json");
            }
            writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger);
            mkdirSync(join(sessionsRoot, ".procs"), { recursive: true });
            writeFileSync(join(sessionsRoot, ".procs", "nova.json"), JSON.stringify({ v: 1, procs: [{ launchId: "l1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid, start }] }));
          },
        });
        const label = `${config} config, ledger ${ledger === valid ? "valid" : "corrupt"}`;
        // Let any boot proof run its course before looking.
        await r.lanes.backout("polaris", true).catch(() => undefined);
        expect(r.lanes.managed("nova"), label).toBe(false);
        expect(r.lanes.helloGate({ sessionId: "n1", pid: 4100, kind: "assistant", assistant: "nova" }), label).toBeNull();
        expect(r.rows.filter((row) => row.id === "nova"), label).toEqual([]);
        expect(signals.to([pid]), label).toEqual([]);
        signals.restore();
        expect(alive(pid), label).toBe(true);
        expect(r.alerts().filter((a) => a.agent === "nova").map((a) => a.kind), label).toEqual(["stray_marker", "stray_marker"]);
        expect(laneFile(r, "nova"), label).toEqual({ v: 1, history: [] });
        expect(r.lanes.everManaged("nova"), label).toBe(false);
      }
  });

  it("Sol r10 B2 (E2 without E1): even for an id in the canary set, config loss with no ledger entry for it grants no process authority: its record's live decoy gets no signal request; the lane holds instead", async () => {
    const decoy = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    procs.push(decoy);
    const pid = decoy.pid as number;
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" } }).toString().trim().split(/\s+/).join(" ");
    for (const ledger of [JSON.stringify({ v: 1, owned: { polaris: { since: "2026-11-20T10:00:00.000Z" } } }), "{half"]) {
      const signals = recorder();
      const r = rig({
        childEnv: false,
        canary: ["polaris", "iris", "nova"],
        lanes: { nova: { v: 1, history: [] } },
        setup: ({ assistantsDir, sessionsRoot }) => {
          writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger);
          mkdirSync(join(sessionsRoot, ".procs"), { recursive: true });
          writeFileSync(join(sessionsRoot, ".procs", "nova.json"), JSON.stringify({ v: 1, procs: [{ launchId: "l1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid, start }] }));
        },
      });
      expect(r.lanes.listing().find((lane) => lane.agent === "nova")).toMatchObject({ agent: "nova", state: "held" });
      expect((await r.lanes.backout("nova", true)).result).toBe("failed");
      expect(await r.lanes.procsChecked("nova")).toMatchObject({ result: "refused", detail: expect.stringContaining("no positive ownership") });
      expect(signals.sent).toEqual([]);
      signals.restore();
      expect(alive(pid)).toBe(true);
      expect(r.alerts().some((a) => a.agent === "nova" && a.kind === "held" && a.detail.includes("no positive ownership"))).toBe(true);
    }
  });

  it("Sol r10 B2 → r13: hold Polaris instead: child-env.json missing and a corrupt ledger, Polaris's record naming a live process: held, nothing signalled, the backout refused; once the ledger says who owns it the backout still fails, naming that process (a recorded process alive with no recorded end is no spawn handle of this host: never signalled); once the operator stopped it, procs-checked and the backout return", async () => {
    const decoy = spawn("sleep", ["30"], { detached: true, stdio: "ignore" });
    procs.push(decoy);
    const pid = decoy.pid as number;
    const start = execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" } }).toString().trim().split(/\s+/).join(" ");
    const signals = recorder();
    const r = rig({
      childEnv: false,
      lanes: { polaris: { v: 1, history: [] } },
      setup: ({ assistantsDir, sessionsRoot }) => {
        writeFileSync(join(assistantsDir, "lanes-owned.json"), "{half");
        mkdirSync(join(sessionsRoot, ".procs"), { recursive: true });
        writeFileSync(join(sessionsRoot, ".procs", "polaris.json"), JSON.stringify({ v: 1, procs: [{ launchId: "l1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid, born: start, kernelBirth: kernelBirth(pid), coalition: String(kernelCoalition(process.pid)) }] }));
      },
    });
    expect(r.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "held" });
    expect(await r.lanes.backout("polaris", true)).toMatchObject({ result: "failed", detail: expect.stringContaining("no positive ownership") });
    expect(alive(pid)).toBe(true);
    writeFileSync(join(r.assistantsDir, "lanes-owned.json"), JSON.stringify({ v: 1, owned: { polaris: { since: "2026-11-20T10:00:00.000Z" } } }));
    expect(await r.lanes.backout("polaris", true)).toMatchObject({ result: "failed", detail: expect.stringContaining(`pid ${String(pid)} still runs`) });
    expect(alive(pid)).toBe(true);
    expect(signals.sent).toEqual([]);
    signals.kill(pid, "SIGKILL");
    await until(() => !alive(pid));
    expect((await r.lanes.procsChecked("polaris")).result).toBe("checked");
    expect((await r.lanes.backout("polaris", true)).result).toBe("returned");
    expect(signals.sent).toEqual([]);
  });

  it("Sol r10 B2: a ledger `since` that is not the host's timestamp (`not-a-date`) makes the ledger invalid: no lane file is written for the bystander, no row, not managed; Polaris (with its marker) holds", async () => {
    const r = rig({
      allowed: ["polaris"],
      lanes: { polaris: { v: 1, history: [] } },
      setup: ({ assistantsDir }) =>
        writeFileSync(join(assistantsDir, "lanes-owned.json"), JSON.stringify({ v: 1, owned: { polaris: { since: "2026-11-20T10:00:00.000Z" }, nova: { since: "not-a-date" } } })),
    });
    expect(readOwnedLedger(r.assistantsDir)).toMatchObject({ kind: "invalid", reason: expect.stringContaining("since") });
    expect(r.lanes.managed("nova")).toBe(false);
    expect(existsSync(join(r.assistantsDir, "nova.lane.json"))).toBe(false);
    expect(r.rows.filter((row) => row.id === "nova")).toEqual([]);
    expect(r.alerts().filter((a) => a.agent === "nova")).toEqual([]);
    expect(r.lanes.listing()).toEqual([expect.objectContaining({ agent: "polaris", state: "held", held: expect.stringContaining("lanes-owned.json") })]);
  });
});

describe("shutdown", { timeout: 20_000 }, () => {
  it("ends every own child within the shutdown bound", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] }, iris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "a", "user");
    await r.lanes.submit("iris", "b", "user");
    const t0 = Date.now();
    await r.lanes.shutdown();
    expect(Date.now() - t0).toBeLessThan(3_500);
    for (const s of r.spawns) await until(() => !alive(s.child.identity.pid), 2000);
    expect((await refusal(r.lanes.submit("polaris", "late", "user"))).message).toContain("switching over");
  });

  it("Sol SF: a child that refuses EOF does not outlive host termination: after the shutdown bound it gets the force ladder", async () => {
    // Production ladder: 5 s for EOF, longer than the 3 s shutdown bound.
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--ignore-eof"], timings: { eofMs: 5_000, termMs: 600, killMs: 600 } });
    await r.lanes.submit("polaris", "a", "user");
    const pid = (r.spawns[0] as Spawned).child.identity.pid;
    const t0 = Date.now();
    await r.lanes.shutdown();
    expect(alive(pid)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(3_000 + 600 + 600 + 500);
  });
});

describe("bounded transcript scans (Sol B5)", { timeout: 20_000 }, () => {
  const scratch = (): string => {
    const dir = realpathSync(mkdtempSync(join(tmpdir(), "lane-scan-")));
    roots.push(dir);
    return dir;
  };

  it("hasMessages streams with an early exit: a message row across a chunk boundary is found; none is false; a file past the budget is taken to have turns without being read whole", async () => {
    const dir = scratch();
    // The needle `"type":"message"` starts 5 bytes before the first 64 KiB chunk ends.
    const straddle = join(dir, "straddle.jsonl");
    writeFileSync(straddle, `{"type":"custom","d":"${"x".repeat(65_505)}"}\n{"type":"message","message":{}}\n`);
    expect(await hasMessages(straddle)).toBe(true);
    const none = join(dir, "none.jsonl");
    writeFileSync(none, `{"type":"session","id":"s"}\n{"type":"custom","d":"x"}\n`);
    expect(await hasMessages(none)).toBe(false);
    const huge = join(dir, "huge.jsonl");
    writeFileSync(huge, Buffer.alloc(SCAN_BYTES + 1024 * 1024, 0x78));
    expect(await hasMessages(huge)).toBe(true);
    expect(await hasMessages(join(dir, "missing.jsonl"))).toBe(false);
  });

  it("lastActivityMs never follows a link (a loop ends), and past its depth or time budget answers null (read as busy)", async () => {
    const dir = scratch();
    const file = join(dir, "t.jsonl");
    writeFileSync(file, "{}\n");
    const sub = join(dir, "t");
    mkdirSync(sub);
    writeFileSync(join(sub, "agent.jsonl"), "{}\n");
    const future = new Date(Date.now() + 60_000);
    utimesSync(join(sub, "agent.jsonl"), future, future);
    symlinkSync(sub, join(sub, "loop"));
    expect(await lastActivityMs(file, Number.POSITIVE_INFINITY, () => 0)).toBe(future.getTime());
    // Out of time: the walk stops and cannot tell.
    expect(await lastActivityMs(file, 0, () => 1)).toBeNull();
    // Deeper than the budget with something in it: cannot tell.
    let deep = sub;
    for (let depth = 0; depth <= WALK_DEPTH; depth += 1) {
      deep = join(deep, `d${String(depth)}`);
      mkdirSync(deep);
    }
    writeFileSync(join(deep, "x.jsonl"), "{}\n");
    expect(await lastActivityMs(file, Number.POSITIVE_INFINITY, () => 0)).toBeNull();
  });

  it("Astra r8 SF clock: a subagent directory the busy walk cannot read is busy (null), not the old transcript mtime; one that is simply absent counts as none", async () => {
    const dir = scratch();
    const file = join(dir, "t.jsonl");
    writeFileSync(file, "{}\n");
    const old = new Date(Date.now() - 3_600_000);
    utimesSync(file, old, old);
    // No sibling dir at all: nothing to count but the transcript.
    expect(await lastActivityMs(file, Number.POSITIVE_INFINITY, () => 0)).toBe(old.getTime());
    const agents = join(dir, "t", "agents");
    mkdirSync(agents, { recursive: true });
    // Fresh work the walk cannot see.
    writeFileSync(join(agents, "fresh.jsonl"), "{}\n");
    chmodSync(agents, 0o000);
    try {
      expect(await lastActivityMs(file, Number.POSITIVE_INFINITY, () => 0)).toBeNull();
    } finally {
      chmodSync(agents, 0o700);
    }
    // The top sibling dir itself unreadable: busy too.
    chmodSync(join(dir, "t"), 0o000);
    try {
      expect(await lastActivityMs(file, Number.POSITIVE_INFINITY, () => 0)).toBeNull();
    } finally {
      chmodSync(join(dir, "t"), 0o700);
    }
    // Readable again: the fresh work counts.
    expect(await lastActivityMs(file, Number.POSITIVE_INFINITY, () => 0)).toBeGreaterThan(old.getTime());
  });

  it("grewPast reads at most LATE_TAIL_BYTES past the cursor: omp's exit marker alone is not late, any other row or a large growth is", async () => {
    const dir = scratch();
    const file = join(dir, "t.jsonl");
    writeFileSync(file, `${JSON.stringify({ type: "session", id: "s" })}\n`);
    const cursor = readFileSync(file).length;
    appendFileSync(file, `${JSON.stringify({ type: "custom", customType: "session_exit" })}\n`);
    expect(await grewPast(file, cursor)).toBe(false);
    appendFileSync(file, `${JSON.stringify({ type: "message", message: { role: "assistant" } })}\n`);
    expect(await grewPast(file, cursor)).toBe(true);
    const big = join(dir, "big.jsonl");
    writeFileSync(big, Buffer.alloc(LATE_TAIL_BYTES + 1, 0x20));
    expect(await grewPast(big, 0)).toBe(true);
  });
});

describe("launch failure bounds (Sol SF)", { timeout: 20_000 }, () => {
  it("preflight cancellation: a backout during a launch's slow preflight cancels it at once: nothing spawned or seeded, the sender told, returned", async () => {
    const hashing = Promise.withResolvers<undefined>();
    const aborted: string[] = [];
    const r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      hash: (_path, _pin, signal) => {
        hashing.resolve(undefined);
        const never = Promise.withResolvers<string>();
        signal?.addEventListener("abort", () => {
          aborted.push(String((signal.reason as Error).message));
          never.reject(signal.reason);
        });
        return never.promise;
      },
    });
    const turn = refusal(r.lanes.submit("polaris", "hi", "user"));
    await hashing.promise;
    expect((await r.lanes.backout("polaris", false)).result).toBe("returned");
    expect((await turn).message).toContain("switching back");
    expect(aborted).toEqual(["the launch was cancelled; nothing was sent"]);
    expect(r.spawns).toHaveLength(0);
    expect(r.seeds).toHaveLength(0);
  });

  it("superseded launch: a cold turn whose one deadline runs out during preflight is refused with nothing spawned; the next turn launches fresh", async () => {
    // Every clock read after the turn's arrival is 150 ms short of its deadline: the preflight has 150 ms.
    let squeeze = true;
    let reads = 0;
    let slow = true;
    const r = rig({
      lanes: { polaris: { v: 1, history: [] } },
      clock: () => performance.now() + (squeeze && (reads += 1) > 1 ? LANE_TURN_MS - 150 : 0),
      hash: (_path, pin) => (slow ? Promise.withResolvers<string>().promise : Promise.resolve(pin)),
    });
    const refused = await refusal(r.lanes.submit("polaris", "hi", "user"));
    expect(refused).toEqual({ code: "agent_launch_failed", message: "Polaris can't start: it ran out of time checking its runtime; nothing was sent. Send it again." });
    expect(r.spawns).toHaveLength(0);
    expect(r.seeds).toHaveLength(0);
    squeeze = false;
    slow = false;
    await r.lanes.submit("polaris", "again", "user");
    expect(r.spawns).toHaveLength(1);
    expect(prompts(r, 0)).toEqual(["PRIME polaris", "again"]);
  });
});

// r9 D2: "was this lane ever host-owned" — a backout tombstone of any age or a valid ledger entry; an unreadable ledger answers yes only for a canary-eligible id.
describe("Lanes.everManaged", () => {
  it("answers by a tombstone of any age or a ledger entry; an unreadable ledger fails closed only for a canary-eligible id", () => {
    const now = Date.parse("2026-11-28T12:00:00.000Z");
    const ledger = (ids: string[]): string => JSON.stringify({ v: 1, owned: Object.fromEntries(ids.map((id) => [id, { since: "2026-11-01T00:00:00.000Z" }])) });
    const r = rig({
      now: () => now,
      setup: ({ assistantsDir }) => {
        writeFileSync(join(assistantsDir, `polaris.lane.returned-${new Date(now - 30 * 24 * 60 * 60_000).toISOString().replace(/[:.]/g, "-")}.json`), "{}");
        writeFileSync(join(assistantsDir, "lanes-owned.json"), ledger(["iris"]));
      },
    });
    expect(r.lanes.everManaged("polaris")).toBe(true);
    expect(r.lanes.everManaged("iris")).toBe(true);
    expect(r.lanes.everManaged("nova")).toBe(false);
    const broken = rig({ setup: ({ assistantsDir }) => writeFileSync(join(assistantsDir, "lanes-owned.json"), "{half") });
    expect(broken.lanes.everManaged("polaris")).toBe(true);
    expect(broken.lanes.everManaged("nova")).toBe(false);
  });
});
