// Sol SF failure-bound / Sol B6 runtime / r8 C2 (Sol B3, Astra (b)4) / r9 D1 (Sol B1, Astra 1): across a host
// replacement, an EOF-refusing child in the middle of an ordinary tool call (its external in its own session and
// group, as omp's embedded shell runs one) and an in-flight seed are positively gone (real processes) before the
// replacement launches, hands back or answers `returned`, whether the first host shut down (SIGTERM) or died
// (SIGKILL); when that cannot be proven (the child was stopped after its host died, so its external left the
// tree) the lane is held and refused, the leftover is named but never signalled, and the operator's clearance
// passes only once that leftover is seen gone (r10 E3), then the backout proceeds. Nothing it does not own is
// ever signalled. No host restart is the inverse. The host is `fixtures/lane-host.ts` (the real `Lanes`).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const HOST = join(__dirname, "fixtures/lane-host.ts");
const roots: string[] = [];
const pids: number[] = [];

afterEach(() => {
  for (const pid of pids.splice(0)) {
    // Never 0 or below (a refused launch reports `null`, `Number(null)` is 0: kill(0) would end this test run's group).
    if (!(pid > 0)) continue;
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

/** A first host serving iris (an EOF-refusing child running an external) and polaris (a launch in its never-ending seed): its root and the pids. */
async function serving(): Promise<{ root: string; first: Host; iris: number; external: number; seed: number }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-host-")));
  roots.push(root);
  const first = host(root, "serve");
  const iris = Number((await first.next("iris"))["iris"]);
  const external = Number((await first.next("external"))["external"]);
  const seed = Number((await first.next("seed"))["seed"]);
  await first.next("ready");
  pids.push(iris, external, seed);
  expect([alive(iris), alive(external), alive(seed)]).toEqual([true, true, true]);
  return { root, first, iris, external, seed };
}

/** `pid`'s parent and process group, as `ps` lists them. */
const facts = (pid: number): { ppid: number; pgid: number } => {
  const [ppid, pgid] = execFileSync("/bin/ps", ["-o", "ppid=,pgid=", "-p", String(pid)], { encoding: "utf8" }).trim().split(/\s+/).map(Number);
  return { ppid: ppid ?? Number.NaN, pgid: pgid ?? Number.NaN };
};

/** Polls a real process's state (no event exists for another process's exit). */
const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

/** Pids the replacement's process record signalled (`LANE_HOST_SIGNAL=record`). */
const signalled = (lines: readonly Record<string, unknown>[]): number[] =>
  lines.flatMap((line) => {
    const signal = line["signal"];
    return Array.isArray(signal) && typeof signal[0] === "number" ? [signal[0]] : [];
  });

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

describe("host replacement (Sol SF failure-bound, r8 C2, r9 D1)", { timeout: 60_000 }, () => {
  it("r9 D1: the host's SIGTERM shutdown reaps the child's external, closes the EOF-refusing child and the seed, and records them ended; the replacement proves them with zero signals, launches fresh and backs the lanes out", async () => {
    const { root, first, iris, external, seed } = await serving();
    first.proc.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(first.lines).toContainEqual({ shutdown: "done" });
    // Positive death, seen after the host is gone: nothing of it can still write.
    expect([alive(iris), alive(external), alive(seed)]).toEqual([false, false, false]);
    // The orderly close and the seed's tree reap are the spawning host's own record of their end.
    const recorded = (id: string): unknown => (JSON.parse(readFileSync(join(procsDir(root), `${id}.json`), "utf8")) as { procs: unknown }).procs;
    expect(recorded("iris")).toEqual([expect.objectContaining({ role: "child", pid: iris, ended: expect.any(String) })]);
    expect(recorded("polaris")).toEqual([expect.objectContaining({ role: "seed", pid: seed, ended: expect.any(String) })]);

    const second = host(root, "replace", [iris, seed, external], { LANE_HOST_SIGNAL: "record" });
    const fresh = Number((await second.next("iris"))["iris"]);
    pids.push(fresh);
    expect(fresh).not.toBe(iris);
    expect(await second.next("backout")).toMatchObject({ backout: "returned" });
    expect(await second.next("polaris")).toMatchObject({ polaris: "returned" });
    expect(await second.exited).toBe(0);
    expect(alive(fresh)).toBe(false);
    // Ended entries needed no signal: all the replacement signalled was its own fresh child's close.
    expect(signalled(second.lines).filter((pid) => [iris, seed, external].includes(pid))).toEqual([]);
  });

  it("Sol B1 / Astra 1: after a host SIGKILL with its child still alive, the replacement reaps the child's tree (its external in its own session and group included) and the running seed before it launches or answers returned, and leaves unrelated processes alone", async () => {
    const { root, first, iris, external, seed } = await serving();
    // The external is a direct child of the omp in its own group (and session), as the embedded shell runs one.
    expect(facts(external)).toEqual({ ppid: iris, pgid: external });
    first.proc.kill("SIGKILL");
    expect(await first.exited).toBe(null);
    // A crash runs no shutdown: all of the first host's processes outlive it.
    expect([alive(iris), alive(external), alive(seed)]).toEqual([true, true, true]);
    const decoys = [decoy(), decoy()];
    const second = host(root, "replace", [iris, seed, external]);
    // The fresh launch came only after all three were proven gone.
    const launched = await second.next("iris");
    expect(launched["oldAlive"]).toEqual([false, false, false]);
    const fresh = Number(launched["iris"]);
    pids.push(fresh);
    expect(fresh).not.toBe(iris);
    expect(await second.next("backout")).toMatchObject({ backout: "returned", oldAlive: [false, false, false] });
    expect(await second.next("polaris")).toMatchObject({ polaris: "returned", oldAlive: [false, false, false] });
    expect(await second.exited).toBe(0);
    expect(alive(fresh)).toBe(false);
    expect(decoys.map(alive)).toEqual([true, true]);
    // Every entry left the record only once accounted for; nothing is left to prove.
    expect(existsSync(join(procsDir(root), "iris.json"))).toBe(false);
    expect(existsSync(join(procsDir(root), "polaris.json"))).toBe(false);
    expect(alerts(root).filter((alert) => alert.kind === "orphan_unverified")).toEqual([]);
  });

  it("Sol B1 / Astra 1, r10 Astra 3: the child stopped after its host died (its external now orphaned at the lane tag): the replacement holds the lane orphan_unverified, launches and returns nothing for it, never signals the external but names it; while it runs no lane's proof passes (Polaris's reaped seed waits too) and procs-checked is refused; only once the operator stopped it (seen gone) do the clearances pass and both backouts return", async () => {
    const { root, first, iris, external, seed } = await serving();
    first.proc.kill("SIGKILL");
    expect(await first.exited).toBe(null);
    // "Stopped the owned omp": the external it was running is adopted by launchd, outside any tree the record reaches.
    process.kill(iris, "SIGKILL");
    await until(() => !alive(iris));
    expect(facts(external).ppid).toBe(1);
    const decoys = [decoy(), decoy()];
    const second = host(root, "replace", [iris, seed, external], { LANE_HOST_CHECK: "1", LANE_HOST_SIGNAL: "record" });
    const launched = await second.next("iris");
    expect(launched["iris"]).toBeNull();
    expect(String(launched["refused"])).toContain("could not be proven stopped");
    expect(launched["oldAlive"]).toEqual([false, expect.any(Boolean), true]);
    expect((await second.next("backout"))["backout"]).not.toBe("returned");
    // Polaris's seed was alive and verified: reaped; but the stray (which no listing can tell from Polaris's work) holds it too.
    const polaris = await second.next("polaris");
    expect(polaris).toMatchObject({ polaris: "failed", oldAlive: [false, false, true] });
    expect(String(polaris["detail"])).toContain(`${String(external)} (`);
    // The clearance sees the external (the lane's work, at the lane tag) and refuses, naming it; nothing signalled.
    const early = await second.next("early");
    expect(early).toMatchObject({ early: "refused", oldAlive: [false, false, true] });
    expect(String(early["detail"])).toContain(`${String(external)} (`);
    // The operator stops it; the test sees it gone before the operator checks again.
    process.kill(external, "SIGKILL");
    await until(() => !alive(external));
    writeFileSync(join(root, "operator-stopped"), "");
    expect(await second.next("checked")).toMatchObject({ checked: "checked", oldAlive: [false, false, false] });
    expect(await second.next("after")).toMatchObject({ after: "returned", oldAlive: [false, false, false] });
    expect(await second.next("polarisChecked")).toMatchObject({ polarisChecked: "checked" });
    expect(await second.next("polarisAfter")).toMatchObject({ polarisAfter: "returned" });
    expect(await second.exited).toBe(0);
    // The external was never signalled by the host, only named; nothing unrelated was touched.
    expect(signalled(second.lines)).not.toContain(external);
    expect(decoys.map(alive)).toEqual([true, true]);
    const held = alerts(root).filter((alert) => alert.kind === "orphan_unverified" && alert.agent === "iris");
    expect(held.length).toBeGreaterThan(0);
    expect(held.some((alert) => alert.detail.includes(`${String(external)} (`))).toBe(true);
    expect(existsSync(join(procsDir(root), "iris.json"))).toBe(false);
  });

  for (const [why, env] of [
    ["the process listing fails", { LANE_HOST_PS: "/usr/bin/false" }],
    ["a recorded process with its recorded identity does not stop", { LANE_HOST_SIGNAL: "noop" }],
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
