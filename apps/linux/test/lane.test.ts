// Managed lanes (`src/assistant/lane.ts`) against a fake `omp --mode rpc-ui` child: launch, hello gate,
// one unobserved input, slash commands, exits, rollover, flip and backout from every lane state.
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from "node:fs";
import { spawn, type ChildProcess } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { AgentMessage, AgentSession, AssistantMessage } from "@relay/protocol";
import { OmpChild } from "../src/agents/omp-rpc";
import { type HelloFacts, type LaneAgent, Lanes } from "../src/assistant/lane";
import { AckFailure } from "../src/seams";

const FAKE = join(__dirname, "fixtures/fake-omp-rpc.ts");
const SHA_OMP = "a".repeat(64);
const SHA_BRIDGE = "b".repeat(64);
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
  readonly closed: string[];
  readonly sessions: AgentSession[];
  readonly logs: string[];
  /** Commands the fake omp of spawn `i` received. */
  commands(i: number): Record<string, unknown>[];
}

const roots: string[] = [];
const procs: ChildProcess[] = [];
const rigs: Rig[] = [];

afterEach(async () => {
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

function transcript(path: string): string {
  writeFileSync(path, `${JSON.stringify({ type: "session" })}\n${JSON.stringify({ type: "message", message: { role: "user" } })}\n`);
  return path;
}

function rig(o: {
  lanes?: Record<string, object | string>;
  herdr?: Record<string, object>;
  flags?: string[] | ((n: number) => string[]);
  seed?: (argv: string[]) => { code: number | null; out: string };
  hello?: (s: { launchId: string; pid: number; launchDir: string; id: string }) => HelloFacts | null;
  ompSha?: string;
  sessions?: AgentSession[];
  childEnv?: boolean;
  /** Called on every lane change, as the host's listeners are: they read the lanes back at once. */
  changed?: (lanes: Lanes, id: string) => void;
}): Rig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-")));
  roots.push(root);
  const assistantsDir = join(root, "xdg", "relay", "assistants");
  const agentHome = join(root, "eva");
  mkdirSync(assistantsDir, { recursive: true, mode: 0o700 });
  for (const id of ["polaris", "iris"]) {
    mkdirSync(join(agentHome, ".omp", "assistant", "agents", id), { recursive: true });
    writeFileSync(join(agentHome, ".omp", "assistant", "agents", id, "prime.md"), `PRIME ${id}\n`);
  }
  const childEnvPath = join(agentHome, ".omp", "assistant", "child-env.json");
  if (o.childEnv !== false)
    writeFileSync(
      childEnvPath,
      JSON.stringify({
        v: 1,
        omp: "/opt/omp/bin/omp",
        ompSha256: SHA_OMP,
        bridge: "/opt/omp/relay-bridge.ts",
        bridgeSha256: SHA_BRIDGE,
        config: "/opt/omp/config.yml",
        path: ["/usr/bin", "/bin"],
        set: { OMP_LANE_TEST: "1" },
        fromSecrets: [],
        secretsFile: "/opt/omp/secrets.env",
        seed: ["bun", "/eva/jobs/eva-rollover/scripts/recap.ts"],
      }).replace('"OMP_LANE_TEST"', '"LANE_TEST"'),
    );
  for (const [id, body] of Object.entries(o.lanes ?? {}))
    writeFileSync(join(assistantsDir, `${id}.lane.json`), typeof body === "string" ? body : JSON.stringify(body));
  for (const [id, body] of Object.entries(o.herdr ?? {})) writeFileSync(join(assistantsDir, `${id}.json`), JSON.stringify(body));
  const spawns: Spawned[] = [];
  const seeds: string[][] = [];
  const rows: { id: string; text: string }[] = [];
  const closed: string[] = [];
  const logs: string[] = [];
  const sessions: AgentSession[] = o.sessions ?? [];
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
    sessions,
    logs,
    commands: (i) => {
      const s = spawns[i];
      if (s === undefined || !existsSync(s.log)) return [];
      return readFileSync(s.log, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as Record<string, unknown>);
    },
  };
  lanes = new Lanes({
    assistantsDir,
    sessionsRoot: join(root, "xdg", "relay", "omp-sessions"),
    agentHome,
    childEnvPath,
    logDir: join(root, "logs"),
    agent: (id) => AGENTS.find((agent) => agent.id === id),
    sessions: () => sessions,
    closeSession: async (sessionId) => {
      closed.push(sessionId);
    },
    blocked: () => false,
    row: (id, row: AssistantMessage) => rows.push({ id, text: row.text }),
    // As in the host, listeners attach after construction: changes while `Lanes` loads its lanes reach nobody.
    changed: (id) => {
      if (lanes !== null) o.changed?.(lanes, id);
    },
    providerChange: () => undefined,
    hostEnv: { HOME: join(root, "home"), USER: "rig", LOGNAME: "rig", SHELL: "/bin/zsh", TMPDIR: join(root, "tmp"), LANG: "en_US.UTF-8" },
    hostOwnedEnv: () => ({ RELAY_AGENTS_SOCKET: join(root, "agents.sock") }),
    preflightDeps: {
      sha256: (path) => (path.includes("relay-bridge") ? SHA_BRIDGE : (o.ompSha ?? SHA_OMP)),
      realpath: (path) => path,
      exists: (path) => !path.endsWith(".local/state/omp"),
      isDir0700: () => true,
      which: (name, dirs) => `${dirs[0] ?? "/usr/bin"}/${name}`,
      home: join(root, "home"),
    },
    readSecrets: () => "",
    log: (line) => logs.push(line),
    now: Date.now,
    runSeed: async (argv) => {
      seeds.push(argv);
      return o.seed?.(argv) ?? { code: 0, out: "" };
    },
    spawnChild: (spawnOptions) => {
      const n = spawns.length;
      const log = join(root, `fake-${String(n)}.log`);
      const flags = typeof o.flags === "function" ? o.flags(n) : (o.flags ?? []);
      const child = OmpChild.spawn({
        ...spawnOptions,
        argv: ["bun", FAKE, `--log=${log}`, ...flags],
        env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
        timings: { eofMs: 600, termMs: 600, killMs: 600 },
      });
      const dirAt = spawnOptions.argv.indexOf("--session-dir");
      const launchDir = spawnOptions.argv[dirAt + 1] as string;
      const id = spawnOptions.env["RELAY_ASSISTANT"] as string;
      spawns.push({ argv: spawnOptions.argv, env: spawnOptions.env, launchId: spawnOptions.launchId, child, log, launchDir });
      const facts =
        o.hello === undefined
          ? { sessionId: `sess-${spawnOptions.launchId}`, pid: child.identity.pid, launchId: spawnOptions.launchId, kind: "assistant", assistant: id, sessionFile: join(launchDir, "t.jsonl") }
          : o.hello({ launchId: spawnOptions.launchId, pid: child.identity.pid, launchDir, id });
      if (facts !== null) setTimeout(() => lanes?.helloGate(facts), 30);
      return child;
    },
  });
  rigs.push(created);
  return created;
}

const userRow = (sessionId: string): { kind: "conversation"; sessionId: string; appended: AgentMessage[] } => ({
  kind: "conversation",
  sessionId,
  appended: [{ id: `u-${String(Math.random())}`, role: "user", text: "x", at: Date.now() } as unknown as AgentMessage],
});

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
  it("seeds from the lane's last file, spawns a fresh --session-dir child, records once, primes, then delivers the turn", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    const r = rig({ lanes: { polaris: { v: 1, history: [old] } } });
    await r.lanes.submit("polaris", "hello there", "user");

    expect(r.seeds).toHaveLength(1);
    const seed = r.seeds[0] as string[];
    expect(seed.slice(0, 2)).toEqual(["bun", "/eva/jobs/eva-rollover/scripts/recap.ts"]);
    expect(seed[seed.indexOf("--from") + 1]).toBe(old);
    expect(seed[seed.indexOf("--thread") + 1]).toBe(join(r.agentHome, "work", "eva", "agents", "polaris", "thread.md"));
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
      ["prompt", "PRIME polaris", undefined],
      ["prompt", "hello there", "steer"],
    ]);
    expect(r.lanes.listing()[0]).toMatchObject({ agent: "polaris", state: "ready.awaitingRow", owner: { pid: s.child.identity.pid, launchId: s.launchId } });
  });

  it("refuses the turn before spawning when the seed fails, and stays launchable", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-old-")));
    roots.push(root);
    const old = transcript(join(root, "old.jsonl"));
    let fail = true;
    const r = rig({ lanes: { polaris: { v: 1, history: [old] } }, seed: () => (fail ? { code: 3, out: "thread.md changed" } : { code: 0, out: "" }) });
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
    expect(r.lanes.helloGate({ sessionId: own, pid: s.child.identity.pid, launchId: s.launchId, kind: "assistant", assistant: "polaris" })).toBe("own");
    // In-process new session (F33): no launch id, file under the launch dir: own, and the lane file follows it.
    const next = join(s.launchDir, "t2.jsonl");
    writeFileSync(join(s.launchDir, "t.jsonl"), "{}\n");
    expect(r.lanes.helloGate({ sessionId: "sess-2", pid: s.child.identity.pid, kind: "assistant", assistant: "polaris", sessionFile: next })).toBe("own");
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
});

describe("one unobserved input", { timeout: 20_000 }, () => {
  it("refuses a second turn and a job line until omp reports the first, sending nothing for them", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "first", "user");
    const second = await refusal(r.lanes.submit("polaris", "second", "user"));
    expect(second.message).toContain("hasn't taken your last message");
    const line = await refusal(r.lanes.submit("polaris", "job line", "background"));
    expect(line.message).toContain("busy");
    await new Promise((res) => setTimeout(res, 100));
    expect(r.commands(0).filter((c) => c["type"] === "prompt").map((c) => c["message"])).toEqual(["PRIME polaris", "first"]);

    r.lanes.observe(userRow(r.lanes.sessionOf("polaris") as string));
    await r.lanes.submit("polaris", "second", "user");
    await until(() => r.commands(0).some((c) => c["message"] === "second"));
  });

  it("takes omp's prompt_result as the input landing", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--prompt-result"] });
    await r.lanes.submit("polaris", "one", "user");
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
    await r.lanes.submit("polaris", "two", "user");
  });

  it("refuses a job line while the child is working, but lets Isaac's turn steer in", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "first", "user");
    const sessionId = r.lanes.sessionOf("polaris") as string;
    r.lanes.observe(userRow(sessionId));
    r.sessions.push(fixtureSession({ id: sessionId, status: "working" }));
    const line = await refusal(r.lanes.submit("polaris", "job line", "background"));
    expect(line.message).toContain("busy (working)");
    await r.lanes.submit("polaris", "steer this", "user");
    await until(() => r.commands(0).some((c) => c["message"] === "steer this"));
    expect(r.commands(0).some((c) => c["message"] === "job line")).toBe(false);
  });

  it("runs a slash command through the same RPC prompt and shows its output as a row", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--builtin=/dirs"] });
    await r.lanes.submit("polaris", "warm up", "user");
    r.lanes.observe(userRow(r.lanes.sessionOf("polaris") as string));
    await r.lanes.submit("polaris", "/dirs", "user");
    await until(() => r.rows.some((row) => row.text === "ran /dirs"));
    // A builtin leaves no user row to wait for: the lane is open again.
    await until(() => r.lanes.listing()[0]?.state === "ready.open");
    const prompts = r.commands(0).filter((c) => c["type"] === "prompt");
    expect(prompts.at(-1)).toMatchObject({ message: "/dirs", streamingBehavior: "steer" });
  });

  it("refuses a job line while a question is open; Isaac's turn cancels the question, then goes in", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: ["--ui-on=start"] });
    await r.lanes.submit("polaris", "start", "user");
    await until(() => r.lanes.listing()[0]?.openDialogs === 1);
    r.lanes.observe(userRow(r.lanes.sessionOf("polaris") as string));
    const line = await refusal(r.lanes.submit("polaris", "job", "background"));
    expect(line.message).toContain("waiting on Isaac");
    await r.lanes.submit("polaris", "never mind, do this", "user");
    const tail = r.commands(0).slice(-2);
    expect(tail[0]).toMatchObject({ type: "extension_ui_response", id: "ui-2", cancelled: true });
    expect(tail[1]).toMatchObject({ type: "prompt", message: "never mind, do this" });
  });
});

describe("child exit", { timeout: 20_000 }, () => {
  it("quotes the input it had not taken, and the next turn launches a fresh child in a new dir", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "do the thing", "user");
    const first = r.spawns[0] as Spawned;
    process.kill(first.child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "idle");
    expect(r.rows.at(-1)?.text).toContain("stopped before taking: “do the thing”");
    await r.lanes.submit("polaris", "again", "user");
    const second = r.spawns[1] as Spawned;
    expect(second.launchId).not.toBe(first.launchId);
    expect(second.launchDir).not.toBe(first.launchDir);
  });
});

describe("rollover", { timeout: 20_000 }, () => {
  it("answers not_managed, fresh, busy and rolled, and launches the next child with the line as its first turn", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } }, flags: [SETTLED] });
    expect(await r.lanes.rollover("nova", 0)).toEqual({ result: "not_managed" });
    await r.lanes.submit("polaris", "hi", "user");
    const sessionId = r.lanes.sessionOf("polaris") as string;
    // omp wrote the transcript; the job's busy rule reads its age, so it is made an hour old.
    const file = join((r.spawns[0] as Spawned).launchDir, "t.jsonl");
    transcript(file);
    const hourAgo = new Date(Date.now() - 3_600_000);
    utimesSync(file, hourAgo, hourAgo);
    expect(await r.lanes.rollover("polaris", Date.now() - 60_000)).toEqual({ result: "fresh" });
    // An input not yet reported: busy, nothing closed.
    const since = Date.now() + 1;
    expect((await r.lanes.rollover("polaris", since)).result).toBe("busy");
    r.lanes.observe(userRow(sessionId));
    r.sessions.push(fixtureSession({ id: sessionId, status: "working" }));
    expect((await r.lanes.rollover("polaris", since)).result).toBe("busy");
    expect(alive((r.spawns[0] as Spawned).child.identity.pid)).toBe(true);
    r.sessions.splice(0, 1, fixtureSession({ id: sessionId, status: "idle" }));
    expect(await r.lanes.rollover("polaris", since)).toEqual({ result: "rolled" });
    expect(r.seeds.at(-1)?.[(r.seeds.at(-1)?.indexOf("--from") ?? 0) + 1]).toBe(file);
    await until(() => r.spawns.length === 2);
    await until(() => r.commands(1).filter((c) => c["type"] === "prompt").length === 2);
    expect(r.commands(1).filter((c) => c["type"] === "prompt").map((c) => c["message"])).toEqual([
      "PRIME polaris",
      "[From Polaris's background jobs] Rollover: fresh context, read work/eva/agents/polaris/thread.md",
    ]);
    expect(r.seeds.at(-1)).toContain("--stamp");
    await until(() => !alive((r.spawns[0] as Spawned).child.identity.pid));
  });

  it("holds only the lane whose close was not clean; another managed lane keeps taking turns", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] }, iris: { v: 1, history: [] } }, flags: [SETTLED, "--exit-on-eof=1"] });
    await r.lanes.submit("polaris", "hi", "user");
    r.lanes.observe(userRow(r.lanes.sessionOf("polaris") as string));
    const out = await r.lanes.rollover("polaris", Date.now() + 1);
    expect(out.result).toBe("held");
    expect(laneFile(r, "polaris")["held"]).toMatchObject({ reason: "close exit_error" });
    expect((await refusal(r.lanes.submit("polaris", "more", "user"))).message).toContain("paused");
    await r.lanes.submit("iris", "iris turn", "user");
    expect(r.lanes.listing().find((lane) => lane.agent === "iris")?.state).toBe("ready.awaitingRow");
    expect(existsSync(join(r.assistantsDir, "iris.lane.json"))).toBe(true);
    expect(laneFile(r, "iris")["held"]).toBeUndefined();
  });

  it("holds a lane whose file is corrupt at start, and leaves other lanes alone", async () => {
    const r = rig({ lanes: { polaris: "{not json", iris: { v: 1, history: [] } } });
    expect((await r.lanes.rollover("polaris", 0)).result).toBe("held");
    expect((await refusal(r.lanes.submit("polaris", "hi", "user"))).message).toContain("lane file unreadable");
    await r.lanes.submit("iris", "fine", "user");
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

  it("returns a lane whose child died", async () => {
    const r = rig({ lanes: { polaris: { v: 1, history: [] } } });
    await r.lanes.submit("polaris", "hi", "user");
    process.kill((r.spawns[0] as Spawned).child.identity.pid, "SIGKILL");
    await until(() => r.lanes.listing()[0]?.state === "idle");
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
    await until(() => !alive(pid));
    expect(alive(bystander.pid as number)).toBe(true);
    expect(r.closed).toEqual([]);
    expect(herdrRecord(r, "polaris")["sessionFile"]).toBeUndefined();
  });
});

describe("flip", { timeout: 20_000 }, () => {
  const pane = (status: string): AgentSession => fixtureSession({ id: "pane-1", kind: "assistant", assistant: "polaris", status, herdrPane: "p1" });

  it("refuses external, unknown and already-managed ids", async () => {
    const r = rig({ lanes: { iris: { v: 1, history: [] } } });
    expect((await refusal(r.lanes.flip("dot"))).code).toBe("invalid_command");
    expect((await refusal(r.lanes.flip("ghost"))).code).toBe("invalid_command");
    expect((await refusal(r.lanes.flip("iris"))).message).toContain("already runs on omp");
  });

  it("refuses with nothing written while the pane is busy; closes the idle pane by id and writes the lane file", async () => {
    const sessions = [pane("working")];
    const r = rig({ sessions, herdr: { polaris: { sessionFile: "/s/live.jsonl", history: ["/s/a.jsonl"] } } });
    expect((await r.lanes.flip("polaris")).result).toBe("busy");
    expect(r.closed).toEqual([]);
    expect(existsSync(join(r.assistantsDir, "polaris.lane.json"))).toBe(false);
    sessions.splice(0, 1, pane("idle"));
    expect(await r.lanes.flip("polaris")).toEqual({ result: "flipped" });
    expect(r.closed).toEqual(["pane-1"]);
    expect(laneFile(r, "polaris")).toEqual({ v: 1, history: ["/s/a.jsonl", "/s/live.jsonl"] });
    expect(r.lanes.managed("polaris")).toBe(true);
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
});
