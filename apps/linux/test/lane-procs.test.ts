// r8 C2: the lanes' process record (`src/assistant/lane-procs.ts`) against real processes. A replacement (a new
// `LaneProcs` on the same dir) proves every recorded group gone, reaping what still runs, including a process whose
// host died between its spawn and its record (found by the tag file it holds) and the members a dead leader left in
// its group; it refuses what it cannot verify and never signals a pid whose start time is not the recorded one.
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LaneProcs, type ProcEntry } from "../src/assistant/lane-procs";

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

const lstart = (pid: number): string => execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C" }, encoding: "utf8" }).trim();

function rig(seams: { ps?: string; signal?: (target: number, signal: "SIGTERM" | "SIGKILL") => void } = {}): { dir: string; procs: () => LaneProcs; record: (id: string) => ProcEntry[] | null; write: (id: string, procs: unknown[]) => void } {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-procs-")));
  roots.push(root);
  const dir = join(root, ".procs");
  mkdirSync(dir, { recursive: true });
  return {
    dir,
    // Each call is a new host on the same files: nothing in memory carries over.
    procs: () => new LaneProcs({ dir, log: () => undefined, termMs: 400, killMs: 400, ...seams }),
    record: (id) => {
      const file = join(dir, `${id}.json`);
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { procs: ProcEntry[] }).procs : null;
    },
    write: (id, procs) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ v: 1, procs })),
  };
}

/** A process the test owns: `sleep 60`, its own group leader when `detached`, holding `fd` as its fd 3 when given. */
function sleeper(o: { detached?: boolean; fd?: number } = {}): ChildProcess {
  const proc = spawn("/bin/sleep", ["60"], { detached: o.detached ?? true, stdio: o.fd === undefined ? "ignore" : ["ignore", "ignore", "ignore", o.fd] });
  pids.push(proc.pid as number);
  return proc;
}

/** A group whose leader exited, leaving one member: `[leader pid (= group id), member pid]`. */
async function leaderless(): Promise<[number, number]> {
  const sh = spawn("/bin/sh", ["-c", "/bin/sleep 60 >/dev/null 2>&1 & echo $$ $!"], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
  let out = "";
  sh.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const closed = Promise.withResolvers<undefined>();
  sh.once("close", () => closed.resolve(undefined));
  await closed.promise;
  const [leader, member] = out.trim().split(" ").map(Number) as [number, number];
  pids.push(member);
  return [leader, member];
}

const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("lane process record (r8 C2)", { timeout: 20_000 }, () => {
  it("record-then-spawn: the intent is durable before the spawn; pid and group right after; the start time once ps reports it", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    expect(r.record("polaris")).toEqual([expect.objectContaining({ launchId: "L1", role: "child" })]);
    expect(r.record("polaris")?.[0]?.pid).toBeUndefined();
    const proc = sleeper({ fd });
    closeSync(fd);
    procs.spawned("polaris", "L1", "child", proc.pid as number);
    expect(r.record("polaris")?.[0]).toMatchObject({ pid: proc.pid, pgid: proc.pid });
    await until(() => r.record("polaris")?.[0]?.start !== undefined);
    expect(r.record("polaris")?.[0]?.start).toBe(lstart(proc.pid as number));
  });

  it("a host that died between the spawn and the record: the replacement finds the process by the tag file it holds, reaps it, and clears the record", async () => {
    const r = rig();
    const { fd } = r.procs().intent("polaris", "L1", "seed");
    const proc = sleeper({ fd });
    closeSync(fd);
    // No `spawned`: the host is gone. A new host proves the lane.
    const proof = await r.procs().prove("polaris");
    expect(proof).toEqual({ ok: true, stopped: [proc.pid] });
    expect(alive(proc.pid as number)).toBe(false);
    expect(r.record("polaris")).toBeNull();
  });

  it("a recorded leader alive with its recorded start time is reaped with its whole group; a recycled pid (another start time) is never signalled", async () => {
    const r = rig();
    const leader = sleeper();
    const recycled = sleeper();
    r.write("polaris", [
      { launchId: "L1", role: "child", at: "x", pid: leader.pid, pgid: leader.pid, start: lstart(leader.pid as number) },
      { launchId: "L0", role: "child", at: "x", pid: recycled.pid, pgid: recycled.pid, start: "Thu Jan  1 00:00:00 2015" },
    ]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toEqual({ ok: true, stopped: [leader.pid] });
    expect(alive(leader.pid as number)).toBe(false);
    expect(alive(recycled.pid as number)).toBe(true);
    expect(r.record("polaris")).toBeNull();
  });

  it("a group whose leader is gone: members that started after the recorded leader are reaped; one that started before it is not ours, so the lane is refused and nothing is signalled", async () => {
    const r = rig();
    const [leader, member] = await leaderless();
    expect(alive(member)).toBe(true);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "x", pid: leader, pgid: leader, start: "Fri Jan  1 00:00:00 2100" }]);
    const refused = await r.procs().prove("polaris");
    expect(refused.ok).toBe(false);
    expect(refused.ok ? "" : refused.reason).toContain("started before its recorded leader");
    expect(alive(member)).toBe(true);
    expect(r.record("polaris")).toHaveLength(1);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "x", pid: leader, pgid: leader, start: "Thu Jan  1 00:00:00 2015" }]);
    expect(await r.procs().prove("polaris")).toEqual({ ok: true, stopped: [member] });
    expect(alive(member)).toBe(false);
  });

  it("refuses when it cannot tell: ps fails, the record does not parse, or a recorded process outlives SIGKILL; nothing is dropped from the record", async () => {
    const live = sleeper();
    const entry = { launchId: "L1", role: "child", at: "x", pid: live.pid, pgid: live.pid, start: lstart(live.pid as number) };

    const noPs = rig({ ps: "/usr/bin/false" });
    noPs.write("polaris", [entry]);
    expect(await noPs.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("ps failed") });
    expect(noPs.record("polaris")).toHaveLength(1);

    const corrupt = rig();
    writeFileSync(join(corrupt.dir, "polaris.json"), "{corrupt");
    expect(await corrupt.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("does not parse") });

    const sent: string[] = [];
    const stubborn = rig({ signal: (target, signal) => sent.push(`${signal} ${String(target)}`) });
    stubborn.write("polaris", [entry]);
    expect(await stubborn.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("still run after SIGKILL") });
    expect(sent).toEqual([`SIGTERM -${String(live.pid)}`, `SIGKILL -${String(live.pid)}`]);
    expect(alive(live.pid as number)).toBe(true);
    expect(stubborn.record("polaris")).toHaveLength(1);
  });

  it("nothing recorded: no listing, nothing signalled; an intent whose spawn threw is forgotten", async () => {
    const r = rig({ ps: "/usr/bin/false" });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true, stopped: [] });
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    closeSync(fd);
    procs.forget("polaris", "L1", "child");
    expect(r.record("polaris")).toBeNull();
    expect(await procs.prove("polaris")).toEqual({ ok: true, stopped: [] });
  });
});
