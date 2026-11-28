// Sol SF failure-bound / Sol B6 runtime / r8 C2 (Sol B3, Astra (b)4): across a host replacement, an EOF-refusing
// child and an in-flight seed are positively gone (real processes) before the replacement launches, hands back or
// answers `returned`, whether the first host shut down (SIGTERM) or died (SIGKILL); when that cannot be proven the
// lane is held and refused, and nothing it does not own is ever signalled. No host restart is the inverse. The
// host is `fixtures/lane-host.ts` (the real `Lanes`).
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const HOST = join(__dirname, "fixtures/lane-host.ts");
const roots: string[] = [];
const pids: number[] = [];

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

interface Host {
  readonly proc: ChildProcess;
  readonly lines: Record<string, unknown>[];
  readonly next: (has: string) => Promise<Record<string, unknown>>;
  readonly exited: Promise<number | null>;
}

/** Runs the host stand-in; `lines` collects its JSON lines, `exited` resolves with its exit code. */
function host(root: string, mode: "serve" | "replace", old: readonly number[] = [], env: Record<string, string> = {}): Host {
  const proc = spawn("bun", [HOST, root, mode, old.join(",")], { stdio: ["ignore", "pipe", "inherit"], env: { ...process.env, ...env } });
  pids.push(proc.pid as number);
  const lines: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  let buffer = "";
  proc.stdout?.setEncoding("utf8");
  proc.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      lines.push(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
      buffer = buffer.slice(nl + 1);
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const exited = new Promise<number | null>((resolve) => proc.once("exit", (code) => resolve(code)));
  const next = async (has: string): Promise<Record<string, unknown>> => {
    for (;;) {
      const line = lines.find((entry) => has in entry);
      if (line !== undefined) return line;
      const { promise, resolve } = Promise.withResolvers<undefined>();
      waiters.push(() => resolve(undefined));
      const ended = await Promise.race([promise.then(() => false), exited.then(() => true)]);
      if (ended && lines.find((entry) => has in entry) === undefined) throw new Error(`host exited without "${has}": ${JSON.stringify(lines)}`);
    }
  };
  return { proc, lines, next, exited };
}

/** A first host serving iris (an EOF-refusing child) and polaris (a launch in its never-ending seed): its root and both pids. */
async function serving(): Promise<{ root: string; first: Host; iris: number; seed: number }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-host-")));
  roots.push(root);
  const first = host(root, "serve");
  const iris = Number((await first.next("iris"))["iris"]);
  const seed = Number((await first.next("seed"))["seed"]);
  await first.next("ready");
  pids.push(iris, seed);
  expect(alive(iris)).toBe(true);
  expect(alive(seed)).toBe(true);
  return { root, first, iris, seed };
}

const procsDir = (root: string): string => join(root, "xdg", "relay", "omp-sessions", ".procs");
const alerts = (root: string): { agent: string; kind: string; detail: string }[] => {
  const file = join(root, "xdg", "relay", "omp-lanes", "alerts.jsonl");
  return existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line !== "")
        .map((line) => JSON.parse(line) as { agent: string; kind: string; detail: string })
    : [];
};

/** A live process standing in for an unrelated one, killed after the test. */
function decoy(): number {
  const proc = spawn("sleep", ["60"], { stdio: "ignore" });
  pids.push(proc.pid as number);
  return proc.pid as number;
}

describe("host replacement (Sol SF failure-bound, r8 C2)", { timeout: 60_000 }, () => {
  it("an EOF-refusing child and an in-flight seed die with the host's SIGTERM shutdown; the replacement host launches fresh and backs the lanes out with no restart", async () => {
    const { root, first, iris, seed } = await serving();
    first.proc.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(first.lines).toContainEqual({ shutdown: "done" });
    // Positive death, seen after the host is gone: nothing of it can still write.
    expect(alive(iris)).toBe(false);
    expect(alive(seed)).toBe(false);

    const second = host(root, "replace", [iris, seed]);
    const fresh = Number((await second.next("iris"))["iris"]);
    pids.push(fresh);
    expect(fresh).not.toBe(iris);
    expect(await second.next("backout")).toMatchObject({ backout: "returned" });
    expect(await second.next("polaris")).toMatchObject({ polaris: "returned" });
    expect(await second.exited).toBe(0);
    expect(alive(fresh)).toBe(false);
  });

  it("Astra (b)4 / Sol B3: after a host SIGKILL the replacement reaps the EOF-refusing child and the running seed before it launches or answers returned, and never signals a process that is not the one recorded", async () => {
    const { root, first, iris, seed } = await serving();
    first.proc.kill("SIGKILL");
    expect(await first.exited).toBe(null);
    // A crash runs no shutdown: both of the first host's processes outlive it.
    expect(alive(iris)).toBe(true);
    expect(alive(seed)).toBe(true);
    // An unrelated live process under a recorded-looking identity: a recycled pid (its start time is not the recorded one).
    const recycled = decoy();
    const bystander = decoy();
    mkdirSync(procsDir(root), { recursive: true });
    const read = (id: string): Record<string, unknown>[] => {
      const file = join(procsDir(root), `${id}.json`);
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { procs: Record<string, unknown>[] }).procs : [];
    };
    // What the dead host had recorded (record-then-spawn): checked after the replacement ran.
    const recorded = { iris: read("iris"), polaris: read("polaris") };
    writeFileSync(
      join(procsDir(root), "iris.json"),
      JSON.stringify({ v: 1, procs: [...recorded.iris, { launchId: "recycled", role: "child", at: new Date().toISOString(), pid: recycled, pgid: recycled, start: "Thu Jan  1 00:00:00 2015" }] }),
    );

    const second = host(root, "replace", [iris, seed]);
    // The fresh launch came only after both were proven gone.
    const launched = await second.next("iris");
    expect(launched["oldAlive"]).toEqual([false, false]);
    const fresh = Number(launched["iris"]);
    pids.push(fresh);
    expect(fresh).not.toBe(iris);
    expect(await second.next("backout")).toMatchObject({ backout: "returned", oldAlive: [false, false] });
    expect(await second.next("polaris")).toMatchObject({ polaris: "returned", oldAlive: [false, false] });
    expect(await second.exited).toBe(0);
    expect(alive(fresh)).toBe(false);
    // Never touched: the recycled-looking pid and a process no record names.
    expect(alive(recycled)).toBe(true);
    expect(alive(bystander)).toBe(true);
    // Every entry left the record only once proven gone; nothing is left to prove.
    expect(existsSync(join(procsDir(root), "iris.json"))).toBe(false);
    expect(existsSync(join(procsDir(root), "polaris.json"))).toBe(false);
    expect(alerts(root).filter((alert) => alert.kind === "orphan_unverified")).toEqual([]);
    // The dead host had both in its record, each the leader of its own group.
    expect(recorded.iris).toContainEqual(expect.objectContaining({ role: "child", pid: iris, pgid: iris }));
    expect(recorded.polaris).toContainEqual(expect.objectContaining({ role: "seed", pid: seed, pgid: seed }));
  });

  for (const [why, env] of [
    ["the process listing fails", { LANE_HOST_PS: "/usr/bin/false" }],
    ["a recorded process with its recorded identity does not die within the bound", { LANE_HOST_SIGNAL: "noop" }],
  ] as const)
    it(`r8 C2: after a host SIGKILL, when ${why}, the replacement holds both lanes (orphan_unverified): no launch, no returned, nothing it cannot verify is signalled`, async () => {
      const { root, first, iris, seed } = await serving();
      first.proc.kill("SIGKILL");
      expect(await first.exited).toBe(null);

      const second = host(root, "replace", [iris, seed], env);
      const launched = await second.next("iris");
      expect(launched).toMatchObject({ iris: null, oldAlive: [true, true] });
      expect(String(launched["refused"])).toContain("could not be proven stopped");
      expect((await second.next("backout"))["backout"]).not.toBe("returned");
      expect((await second.next("polaris"))["polaris"]).not.toBe("returned");
      expect(await second.exited).toBe(0);
      expect(second.lines.some((line) => Object.values(line).includes("returned"))).toBe(false);
      // Nothing launched, nothing returned: the lane files stand, no tombstone, and the old processes were left as they were.
      expect(existsSync(join(root, "xdg", "relay", "assistants", "iris.lane.json"))).toBe(true);
      expect(existsSync(join(root, "xdg", "relay", "assistants", "polaris.lane.json"))).toBe(true);
      expect(alive(iris)).toBe(true);
      expect(alive(seed)).toBe(true);
      const held = alerts(root).filter((alert) => alert.kind === "orphan_unverified");
      expect(new Set(held.map((alert) => alert.agent))).toEqual(new Set(["iris", "polaris"]));
    });
});
