// Sol SF failure-bound / Sol B6 runtime / r8 C2 / r9 D1 / r13: across a host replacement, an EOF-refusing child in
// the middle of an ordinary tool call (its external in its own session and group, as omp's embedded shell runs
// one) and an in-flight seed. r13: a host signals only its own unreaped children (and their groups) through their
// spawn handles: the first host's shutdown closes its child and kills its seed's group, and nothing else; what
// left those groups (the external) or outlived a crashed host is never signalled by anyone, only named. Until the
// operator stopped it (seen gone, r10 E3) every lane is held: no launch, no `returned`; then the clearance and the
// backouts pass. A replacement requests no signal at all for the first host's processes. No host restart is the
// inverse. The host is `fixtures/lane-host.ts` (the real `Lanes`).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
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
async function serving(env: Record<string, string> = {}): Promise<{ root: string; first: Host; iris: number; external: number; seed: number }> {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-host-")));
  roots.push(root);
  const first = host(root, "serve", [], env);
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

/** Every signal a host requested (`LANE_HOST_SIGNAL=record`): its target (negative: a group). */
const requested = (lines: readonly Record<string, unknown>[]): number[] =>
  lines.flatMap((line) => {
    const signal = line["signal"];
    return Array.isArray(signal) && typeof signal[0] === "number" ? [signal[0]] : [];
  });

/** A `ps` that lists every real process plus, for each `<pid> <parent>` line in `<dir>/rows`, a process the host never started (another program's, under the uid). */
function shadowPs(dir: string): string {
  const ps = join(dir, "ps");
  writeFileSync(
    ps,
    `#!/bin/sh\n/bin/ps "$@" || exit $?\ncase " $* " in *" -A "*lstart=*) [ -s '${dir}/rows' ] && while read -r pid parent; do printf '%s %s %s ${String(process.getuid?.() ?? 0)} 0 S Sat Nov 28 12:00:00 2026 /Applications/Other.app/helper\\n' "$pid" "$parent" "$pid"; done < '${dir}/rows' ;; esac\nexit 0\n`,
  );
  chmodSync(ps, 0o755);
  return ps;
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

/**
 * The replacement's held run (`LANE_HOST_CHECK=1`): iris refused and held, its backout fails, the clearance refused
 * naming `name` while it runs; Polaris's backout fails naming it too (no listing tells it from Polaris's work: the
 * end of the backout's own recap seed goes unrecorded while it runs). The operator stops `stop` (the test's own
 * hand), then everything clears.
 */
async function heldUntilStopped(root: string, second: Host, stop: readonly number[], name: number): Promise<void> {
  const launched = await second.next("iris");
  expect(launched["iris"]).toBeNull();
  expect(String(launched["refused"])).toContain("could not be proven stopped");
  expect((await second.next("backout"))["backout"]).not.toBe("returned");
  const polaris = await second.next("polaris");
  expect(polaris).toMatchObject({ polaris: "failed" });
  expect(String(polaris["detail"])).toContain(`${String(name)} (`);
  const early = await second.next("early");
  expect(early["early"]).toBe("refused");
  expect(String(early["detail"])).toContain(`${String(name)} (`);
  // Nothing it named was signalled: all of it still runs.
  expect(stop.map(alive)).toEqual(stop.map(() => true));
  for (const pid of stop) process.kill(pid, "SIGKILL");
  await until(() => !stop.some(alive));
  writeFileSync(join(root, "operator-stopped"), "");
  expect(await second.next("checked")).toMatchObject({ checked: "checked" });
  expect(await second.next("after")).toMatchObject({ after: "returned" });
  expect(await second.next("polarisChecked")).toMatchObject({ polarisChecked: "checked" });
  expect(await second.next("polarisAfter")).toMatchObject({ polarisAfter: "returned" });
  expect(await second.exited).toBe(0);
  expect(existsSync(join(procsDir(root), "iris.json"))).toBe(false);
  const held = alerts(root).filter((alert) => alert.kind === "orphan_unverified");
  expect(new Set(held.map((alert) => alert.agent))).toEqual(new Set(["iris", "polaris"]));
}

describe("host replacement (Sol SF failure-bound, r8 C2, r9 D1, r13)", { timeout: 60_000 }, () => {
  it("r13 Astra 2 / Sol B1 → r14 (a seed's and a child's tree, real host): the SIGTERM shutdown signals only its own child and its seed themselves through their spawn handles (r14: never a group): never the external that left the child's group, never another program's process the listing shows below the seed or the child; the external is named, so the child's end goes unrecorded and the replacement holds both lanes, signalling none of the first host's processes, until the operator stopped it", async () => {
    const shadow = realpathSync(mkdtempSync(join(tmpdir(), "lane-host-shadow-")));
    roots.push(shadow);
    const { root, first, iris, external, seed } = await serving({ LANE_HOST_SIGNAL: "record", LANE_HOST_PS: shadowPs(shadow) });
    // Two processes the host never started, listed as children of its seed and of its child (pid reuse, Astra 2).
    writeFileSync(join(shadow, "rows"), `71002 ${String(seed)}\n71003 ${String(iris)}\n`);
    first.proc.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(first.lines).toContainEqual({ shutdown: "done" });
    // Only its own two children themselves (never a group, r14) were ever a target.
    expect(requested(first.lines).filter((target) => ![iris, seed].includes(target))).toEqual([]);
    expect(requested(first.lines)).toContain(iris);
    expect(requested(first.lines)).toContain(seed);
    expect([alive(iris), alive(seed), alive(external)]).toEqual([false, false, true]);
    // The external left the child's group and outlived it at the lane tag: the child's end is not recorded. The seed
    // was killed first, while the child (the external's parent) still ran: nothing it left was adopted, so its end is.
    const ends = (id: string): unknown[] => (JSON.parse(readFileSync(join(procsDir(root), `${id}.json`), "utf8")) as { procs: { ended?: string }[] }).procs.map((entry) => entry.ended);
    expect(ends("iris")).toEqual([undefined]);
    expect(ends("polaris")).toEqual([expect.any(String)]);

    const second = host(root, "replace", [iris, seed, external], { LANE_HOST_CHECK: "1", LANE_HOST_SIGNAL: "record" });
    await heldUntilStopped(root, second, [external], external);
    expect(requested(second.lines).filter((target) => [iris, seed, external, 71002, 71003].includes(Math.abs(target)))).toEqual([]);
  });

  for (const [state, stopChild] of [
    ["still alive", false],
    ["stopped after its host died (its external now orphaned at the lane tag)", true],
  ] as const)
    it(`r13 (Sol B1 / Astra 1, r10 Astra 3): after a host SIGKILL with its child ${state}, the replacement holds both lanes orphan_unverified (no launch, no returned), names what runs and requests no signal for any of the first host's processes (no spawn handle of its own holds them); unrelated processes untouched; once the operator stopped them the clearances pass and both backouts return`, async () => {
      const { root, first, iris, external, seed } = await serving();
      // The external is a direct child of the omp in its own group (and session), as the embedded shell runs one.
      expect(facts(external)).toEqual({ ppid: iris, pgid: external });
      first.proc.kill("SIGKILL");
      expect(await first.exited).toBe(null);
      // A crash runs no shutdown: all of the first host's processes outlive it.
      expect([alive(iris), alive(external), alive(seed)]).toEqual([true, true, true]);
      if (stopChild) {
        process.kill(iris, "SIGKILL");
        await until(() => !alive(iris));
        expect(facts(external).ppid).toBe(1);
      }
      const decoys = [decoy(), decoy()];
      const second = host(root, "replace", [iris, seed, external], { LANE_HOST_CHECK: "1", LANE_HOST_SIGNAL: "record" });
      await heldUntilStopped(root, second, stopChild ? [external, seed] : [iris, external, seed], stopChild ? external : iris);
      expect(requested(second.lines).filter((target) => [iris, seed, external].includes(Math.abs(target)))).toEqual([]);
      expect(decoys.map(alive)).toEqual([true, true]);
    });

  it("r8 C2: after a host SIGKILL, when the process listing fails, the replacement holds both lanes (orphan_unverified): no launch, no returned, no signal requested", async () => {
    const { root, first, iris, seed } = await serving();
    first.proc.kill("SIGKILL");
    expect(await first.exited).toBe(null);

    const second = host(root, "replace", [iris, seed], { LANE_HOST_PS: "/usr/bin/false", LANE_HOST_SIGNAL: "record" });
    const launched = await second.next("iris");
    expect(launched).toMatchObject({ iris: null, oldAlive: [true, true] });
    expect(String(launched["refused"])).toContain("could not be proven stopped");
    expect((await second.next("backout"))["backout"]).not.toBe("returned");
    expect((await second.next("polaris"))["polaris"]).not.toBe("returned");
    expect(await second.exited).toBe(0);
    expect(second.lines.some((line) => Object.values(line).includes("returned"))).toBe(false);
    expect(requested(second.lines)).toEqual([]);
    // Nothing launched, nothing returned: the lane files stand, no tombstone, and the old processes were left as they were.
    expect(existsSync(join(root, "xdg", "relay", "assistants", "iris.lane.json"))).toBe(true);
    expect(existsSync(join(root, "xdg", "relay", "assistants", "polaris.lane.json"))).toBe(true);
    expect(alive(iris)).toBe(true);
    expect(alive(seed)).toBe(true);
    const held = alerts(root).filter((alert) => alert.kind === "orphan_unverified");
    expect(new Set(held.map((alert) => alert.agent))).toEqual(new Set(["iris", "polaris"]));
  });
});
