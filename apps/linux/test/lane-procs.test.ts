// r8 C2 / r9 D1 / r10 E3 / r12 / r13: the lanes' process record (`src/assistant/lane-procs.ts`). It signals nothing
// (r13): every test records each `process.kill` this process makes (`fixtures/signals.ts`, nothing delivered) and
// expects none. A replacement (a new `LaneProcs` on the same dir) accounts for an entry only when it is marked ended
// with its birth record (r12: its launcher checks it runs at the lane tag and writes its pid and start time before it
// execs anything of the lane). Anything else (a recorded leader still running, a leader gone with no recorded end, an
// entry with no birth record, ended or not) is refused with its candidate orphans named, until the operator clears
// it, which needs a listing with no lane work left (r10). Lane work that left the tree is a stray: launchd's child at
// the lane's nice tag in the host's coalition, whenever it started; it keeps the proof refused and is never
// signalled. `ps` always runs as `LC_ALL=C TZ=UTC0` with start times compared whitespace-collapsed. Real processes
// where the kernel decides; a synthetic `ps` (a process table the test owns) where a counterexample needs a table the
// kernel will not hand out on demand (Sol B2's stale group, Astra 2's two-space date, a pid slot reused within the
// recorded second).
import { type ChildProcess, execFileSync, spawn, spawnSync } from "node:child_process";
import { once } from "node:events";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { setTimeout as sleep } from "node:timers/promises";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { type Clearance, LANE_NICE, LANE_PROC_ENV, LAUNCH_REFUSED, LaneProcs, type ProcEntry, type Proof } from "../src/assistant/lane-procs";
import { kernelBirth, kernelCoalition, ownCoalition } from "./fixtures/coalition";
import { recordSignals, type Signals } from "./fixtures/signals";

/** A real process's instance as the check prints it and the operator names it back (r15): `<pid>@<kernel birth>`. */
const instance = (pid: number): string => `${String(pid)}@${kernelBirth(pid) ?? "unreadable"}`;

/** The operator's keep of real processes (r14), each named as its instance (r15). */
const keeping = (pids: readonly number[], reason: string): Clearance => ({ keep: pids.map(instance), stale: [], reason });

/** The coalition this test process (the host) is in, as an r11 host records it in each entry. */
const here = (): string => String(kernelCoalition(process.pid));

/** This file's lane tag for real processes: not the default, so lane work other test files leave meanwhile is never one of its strays. */
const TAG = 7;

const roots: string[] = [];
const pids: number[] = [];
let signals: Signals;

beforeEach(() => {
  signals = recordSignals();
});

afterEach(() => {
  signals.restore();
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

const UID = process.getuid?.() ?? 0;
const SHELL_OMP = join(__dirname, "fixtures/fake-omp-shell.ts");
/** r14 Astra 1's fixture: a daemon in a lane leader's group serving another client (`fixtures/group-daemon.ts`). */
const GROUP_DAEMON = join(__dirname, "fixtures/group-daemon.ts");

/** `ps -o lstart=` of `pid` as the record keeps it: C locale, UTC, whitespace collapsed. */
const lstart = (pid: number): string =>
  execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8" }).trim().split(/\s+/).join(" ");

/** One test's record dir on a fresh tmp root (`rig`). */
interface Rig {
  root: string;
  dir: string;
  procs: () => LaneProcs;
  record: (id: string) => ProcEntry[] | null;
  write: (id: string, procs: unknown[]) => void;
}

function rig(seams: { ps?: string } = {}): Rig {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-procs-")));
  roots.push(root);
  const dir = join(root, ".procs");
  mkdirSync(dir, { recursive: true });
  return {
    root,
    dir,
    // Each call is a new host on the same files: nothing in memory carries over. Only this file's processes are
    // in the host's coalition (r11, `fixtures/coalition.ts`); kernel births are the kernel's (r15).
    procs: () => new LaneProcs({ dir, log: () => undefined, settleMs: 300, nice: TAG, coalition: ownCoalition((pid) => pids.includes(pid)), kernelBirth, ...seams }),
    record: (id) => {
      const file = join(dir, `${id}.json`);
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { procs: ProcEntry[] }).procs : null;
    },
    write: (id, procs) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ v: 1, procs })),
  };
}

/** A process table row of the synthetic `ps`: `lstart` exactly as `ps` would print it; `env` what `ps -E` appends (none: unreadable); `nice` 0 unless given; `coalition` the host's unless given; `birth` its kernel birth (`sec.µs`, r15), the start second's `.000000` unless given. */
interface TableRow {
  pid: number;
  ppid: number;
  pgid: number;
  uid: number;
  nice?: number;
  stat: string;
  lstart: string;
  comm: string;
  env?: string;
  coalition?: number;
  birth?: string;
}

/** The synthetic host's coalition (as an entry records it: `"1"`); another program's (`coalition: OTHER`). */
const HOST_COALITION = 1;
const OTHER = 2;

/**
 * A synthetic `ps`: prints the requested `-o` columns of a table the test owns (all rows for `-A`, one for `-p`;
 * `command` is `comm`, followed by `env` under `-E`), and logs the environment it ran with. `save` writes `rows`
 * back after the test changed them.
 */
interface Table {
  readonly ps: string;
  readonly envs: () => Record<string, string>[];
  readonly rows: TableRow[];
  readonly save: () => void;
  readonly coalition: (pid: number) => bigint | null;
  readonly kernelBirth: (pid: number) => string | null;
}

function table(root: string, rows: TableRow[]): Table {
  const model = join(root, "table.json");
  const envlog = join(root, "ps-env.jsonl");
  const save = (): void => writeFileSync(model, JSON.stringify(rows));
  save();
  const ps = join(root, "ps");
  writeFileSync(
    ps,
    `#!${process.execPath}
const fs = require("node:fs");
fs.appendFileSync(${JSON.stringify(envlog)}, JSON.stringify(process.env) + "\\n");
const args = process.argv.slice(2);
const spec = args[args.indexOf("-o") + 1].split(",").map((c) => c.replace(/=$/, ""));
const rows = JSON.parse(fs.readFileSync(${JSON.stringify(model)}, "utf8"));
const at = args.indexOf("-p");
const pick = at === -1 ? rows : rows.filter((r) => String(r.pid) === args[at + 1]);
if (at !== -1 && pick.length === 0) process.exit(1);
const value = (r, c) => (c === "command" ? r.comm + (args.includes("-E") && r.env ? " " + r.env : "") : c === "nice" ? String(r.nice ?? 0) : String(r[c] ?? ""));
for (const r of pick) console.log(spec.map((c) => value(r, c)).join("  "));
`,
  );
  chmodSync(ps, 0o755);
  const envs = (): Record<string, string>[] =>
    existsSync(envlog)
      ? readFileSync(envlog, "utf8")
          .split("\n")
          .filter((line) => line !== "")
          .map((line) => JSON.parse(line) as Record<string, string>)
      : [];
  const coalition = (pid: number): bigint | null => {
    const row = rows.find((one) => one.pid === pid);
    return row === undefined ? null : BigInt(row.coalition ?? HOST_COALITION);
  };
  const kernelBirth = (pid: number): string | null => {
    const row = rows.find((one) => one.pid === pid);
    return row === undefined ? null : (row.birth ?? `${String(Date.parse(`${row.lstart} GMT`) / 1000)}.000000`);
  };
  return { ps, envs, rows, save, coalition, kernelBirth };
}

/** A `LaneProcs` on `dir` reading the synthetic table `t`. */
const tabled = (dir: string, t: Table): LaneProcs => new LaneProcs({ dir, log: () => undefined, settleMs: 200, ps: t.ps, coalition: t.coalition, kernelBirth: t.kernelBirth });

/** The host's own row and launchd's, so a table looks like a machine. */
const machine = (): TableRow[] => [
  { pid: 1, ppid: 0, pgid: 1, uid: 0, stat: "Ss", lstart: "Fri Nov 27 03:54:39 2026", comm: "/sbin/launchd" },
  { pid: process.pid, ppid: 1, pgid: process.pid, uid: UID, stat: "S", lstart: "Fri Nov 27 04:00:00 2026", comm: "node" },
];

/**
 * The argv prefix the host starts a lane process through: `launcher()` (r12: the process tags and checks itself and
 * writes its birth record before it runs anything); a host before r12 had none and started it through `nice` alone.
 */
const prefix = (procs: LaneProcs): string[] =>
  typeof (procs as { launcher?: unknown }).launcher === "function" ? procs.launcher() : ["/usr/bin/nice", "-n", String(procs.increment())];

/** `argv` started as the host starts a lane process (`prefix`), its own group and session leader, holding `fd` (the entry's tag file) as its fd 3. */
function launched(procs: LaneProcs, fd: number, argv: string[], wrap: string[] = []): ChildProcess {
  const line = [...wrap, ...prefix(procs), ...argv];
  const proc = spawn(line[0] as string, line.slice(1), { detached: true, stdio: ["ignore", "ignore", "pipe", fd] });
  pids.push(proc.pid as number);
  return proc;
}

/** A process the test owns: `sleep 60` at this file's lane tag (as a host before r12 started one), its own group and session leader. */
function sleeper(): ChildProcess {
  const proc = spawn("/usr/bin/nice", ["-n", String(TAG), "/bin/sleep", "60"], { detached: true, stdio: "ignore" });
  pids.push(proc.pid as number);
  return proc;
}

/** The tag file of entry (`launchId`, `role`) of `id`, where its launcher writes its birth record. */
const tagFile = (dir: string, id: string, launchId: string, role: string): string => join(dir, `${id}.${launchId}.${role}.tag`);

/**
 * A group whose leader exited, leaving one member adopted by launchd (`sh -c 'cmd &'`): `[leader pid (= group
 * id), member pid]`. The member is node (its environment readable, carrying `env`) running `script`. `tagged`:
 * started at this file's lane tag (lane work); otherwise at the test's own nice, as an unrelated program's would be.
 */
async function leaderless(env: Record<string, string> = {}, tagged = false, script = "setTimeout(() => {}, 60000)"): Promise<[number, number]> {
  const line = `'${process.execPath}' -e '${script}' >/dev/null 2>&1 & echo $$ $!`;
  const sh = spawn(tagged ? "/usr/bin/nice" : "/bin/sh", tagged ? ["-n", String(TAG), "/bin/sh", "-c", line] : ["-c", line], {
    detached: true,
    stdio: ["ignore", "pipe", "ignore"],
    env: { ...process.env, ...env },
  });
  let out = "";
  sh.stdout?.on("data", (chunk: Buffer) => (out += chunk.toString()));
  const closed = Promise.withResolvers<undefined>();
  sh.once("close", () => closed.resolve(undefined));
  await closed.promise;
  const [leader, member] = out.trim().split(" ").map(Number) as [number, number];
  pids.push(member);
  await until(() => ppidOf(member) === 1);
  return [leader, member];
}

/** `ps -o ppid=` of a live pid. */
const ppidOf = (pid: number): number => Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());

/**
 * A lane process at this file's tag, started as the host starts one (`launched`), that starts `/bin/sleep 60` the way
 * a double-forking daemon does (fork, the parent exits, setsid, exec): the sleep is launchd's child, leads its own
 * group and session, and its environment cannot be read (a platform binary): Sol r10 B3's shape. Then the leader
 * itself sleeps (`stay`) or exits. `[leader, escaped]`, once the escaped one is launchd's.
 */
async function escaping(root: string, stay: boolean, procs: LaneProcs, fd: number): Promise<[number, number]> {
  const pidfile = join(root, `escaped-${String(Date.now())}.pid`);
  const fork = `/usr/bin/perl -MPOSIX -e 'exit if fork; POSIX::setsid(); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "/bin/sleep", "60"' '${pidfile}'`;
  const leader = launched(procs, fd, ["/bin/sh", "-c", `${fork}; ${stay ? "exec /bin/sleep 60" : "exit 0"}`]);
  await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8") !== "");
  const escaped = Number(readFileSync(pidfile, "utf8"));
  pids.push(escaped);
  await until(() => ppidOf(escaped) === 1);
  return [leader.pid as number, escaped];
}

/** A lane process that wrote its birth record and exited at once (`sh -c 'exit 0'` through the launcher): the entry (`launchId`, child) of `id` as its spawning host leaves it. */
async function exitedLaunch(procs: LaneProcs, id: string, launchId: string): Promise<{ readonly token: string; readonly pid: number }> {
  const { fd, token } = procs.intent(id, launchId, "child");
  const proc = launched(procs, fd, ["/bin/sh", "-c", "exit 0"]);
  closeSync(fd);
  procs.spawned(id, launchId, "child", proc.pid as number);
  await once(proc, "exit");
  return { token, pid: proc.pid as number };
}

/** Polls a real process or file state (no event exists for another process's exit or a file write). */
const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

const named = (proof: Proof): number[] => (proof.ok ? [] : proof.candidates.map((orphan) => orphan.pid));

describe("lane process record (r8 C2, r9 D1)", { timeout: 20_000 }, () => {
  it("record-then-spawn (r12): the intent is durable before the spawn; the pid right after; the process tags and checks itself and writes its birth record (pid, nice, start time in UTC) before it execs, then no longer holds the tag file; that record is its identity (r13: a replacement names it, never signals it)", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    expect(r.record("polaris")).toEqual([expect.objectContaining({ launchId: "L1", role: "child" })]);
    expect(r.record("polaris")?.[0]?.pid).toBeUndefined();
    const proc = launched(procs, fd, ["/bin/sleep", "60"]);
    closeSync(fd);
    const pid = proc.pid as number;
    procs.spawned("polaris", "L1", "child", pid);
    // r15: its kernel birth too, read from the host's own unreaped child: the one exec keeps.
    expect(r.record("polaris")?.[0]).toMatchObject({ pid, kernelBirth: kernelBirth(pid) });
    const tag = tagFile(r.dir, "polaris", "L1", "child");
    await until(() => readFileSync(tag, "utf8").endsWith("\n"));
    await until(() => execFileSync("/bin/ps", ["-o", "comm=", "-p", String(pid)], { encoding: "utf8" }).trim() === "/bin/sleep");
    expect(readFileSync(tag, "utf8").trim().split(/\s+/).join(" ")).toBe(`${String(pid)} ${String(TAG)} ${lstart(pid)}`);
    expect(Number(execFileSync("/bin/ps", ["-o", "nice=", "-p", String(pid)], { encoding: "utf8" }).trim())).toBe(TAG);
    expect(spawnSync("/usr/sbin/lsof", ["-t", "--", tag], { encoding: "utf8" }).stdout.trim()).toBe("");
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining(`pid ${String(pid)} still runs with no recorded end`), unaccounted: ["L1.child"] });
    expect(named(proof)).toContain(pid);
    expect(alive(pid)).toBe(true);
    expect(signals.sent).toEqual([]);
  });

  it("the launcher hands the lane's argv exactly the environment the host composed: its shell adds nothing (S3 R27 parity on r12: `/bin/sh` is bash, which exports PWD and SHLVL)", () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    const line = [...prefix(procs), "/usr/bin/env"];
    const out = spawnSync(line[0] as string, line.slice(1), { env: { A: "1", PATH: "/usr/bin:/bin" }, stdio: ["ignore", "pipe", "pipe", fd], encoding: "utf8" });
    closeSync(fd);
    expect(out.status).toBe(0);
    expect(out.stdout.trim().split("\n").sort()).toEqual(["A=1", "PATH=/usr/bin:/bin"]);
  });

  it("r13: a host that died between the spawn and the record: the replacement knows the process by the birth record it wrote and holds the lane naming it, never signalling it (r15: with no kernel birth recorded, unresolved: the operator checks it by hand, finds its token, stops it); once the operator stopped it the clearance passes and the next proof clears the record", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "seed");
    const proc = launched(procs, fd, ["/bin/sleep", "60"]);
    closeSync(fd);
    await until(() => readFileSync(tagFile(r.dir, "polaris", "L1", "seed"), "utf8").endsWith("\n"));
    // No `spawned`: the host is gone. A new host proves the lane.
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, unaccounted: ["L1.seed"], reason: expect.stringContaining("identity unresolved; do not signal on this match") });
    expect(named(proof)).toContain(proc.pid);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(proc.pid)} (`) });
    expect(alive(proc.pid as number)).toBe(true);
    signals.kill(proc.pid as number, "SIGKILL");
    await until(() => !alive(proc.pid as number));
    expect(await r.procs().attest("polaris")).toEqual({ ok: true, attested: ["L1.seed"], kept: [], stale: [] });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    expect(r.record("polaris")).toBeNull();
    expect(signals.sent).toEqual([]);
  });

  it("Sol B1 → r13: a live recorded leader with an external in its own session and group (a host that died left them): refused naming the leader, neither signalled, both still run", async () => {
    const r = rig();
    const pidfile = join(r.root, "external.pid");
    const omp = spawn("bun", [SHELL_OMP, "--ignore-eof", `--external-pid=${pidfile}`], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    pids.push(omp.pid as number);
    await until(() => existsSync(pidfile));
    const external = Number(readFileSync(pidfile, "utf8"));
    pids.push(external);
    const leader = omp.pid as number;
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date().toISOString(), pid: leader, born: lstart(leader), coalition: here() }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(named(proof)).toContain(leader);
    expect([alive(leader), alive(external)]).toEqual([true, true]);
    expect(signals.sent).toEqual([]);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("a recycled pid (listed with another start time) is never signalled and is no ground for ok: refused, its entry kept", async () => {
    const r = rig();
    const recycled = sleeper();
    r.write("polaris", [{ launchId: "L0", role: "child", at: new Date().toISOString(), pid: recycled.pid, born: "Thu Jan  1 00:00:00 2015" }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("recycled pid") });
    expect(alive(recycled.pid as number)).toBe(true);
    expect(r.record("polaris")).toHaveLength(1);
    expect(signals.sent).toEqual([]);
  });

  it("Sol B2: a truly leaderless owned group (the recorded leader gone, a member alive, no recorded end) is refused with zero signals", async () => {
    const r = rig();
    // Lane work: the member runs at the lane tag (its group leader was the recorded leader).
    const [leader, member] = await leaderless({}, true);
    expect(alive(member)).toBe(true);
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: leader, born: "Thu Jan  1 00:00:00 2015" }]);
    const refused = await r.procs().prove("polaris");
    expect(refused.ok).toBe(false);
    expect(signals.sent).toEqual([]);
    expect(alive(member)).toBe(true);
    expect(r.record("polaris")).toHaveLength(1);
    // A stray: launchd's child at the lane tag; named, not signalled.
    expect(named(refused)).toContain(member);
  });

  it("Sol B2: a stale group 777 with an unrelated newer member 801: zero signals, refused (no group signal, no leaderless heuristic)", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { pid: 801, ppid: 1, pgid: 777, uid: UID, stat: "S", lstart: "Sat Nov 28 10:00:00 2026", comm: "/usr/bin/unrelated" }]);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T09:00:00.000Z", pid: 777, born: "Sat Nov 28 09:00:00 2026" }]);
    const proof = await tabled(r.dir, t).prove("polaris");
    expect(signals.sent).toEqual([]);
    expect(proof.ok).toBe(false);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("Sol B2 / r12: an intent whose process exited before its pid was published and wrote no birth record is refused, nothing signalled (not proof that nothing it started remains)", async () => {
    const r = rig();
    const procs = tabled(r.dir, table(r.root, machine()));
    // The dead host's intent and tag file; the process it spawned exited before its pid was written or its birth recorded.
    closeSync(procs.intent("polaris", "L1", "seed").fd);
    expect(await procs.prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("no birth record") });
    expect(signals.sent).toEqual([]);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("Astra 2: a live leader listed as `Wed Dec  2 12:00:00 2026` (two spaces), recorded the same way, is recognized as the recorded leader still running (named, never signalled), not read as recycled", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { pid: 900, ppid: 1, pgid: 900, uid: UID, stat: "S", lstart: "Wed Dec  2 12:00:00 2026", comm: "omp" }]);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-12-02T12:00:00.000Z", pid: 900, born: "Wed Dec  2 12:00:00 2026", kernelBirth: "1796212800.000000" }]);
    const proof = await tabled(r.dir, t).prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("pid 900 still runs with no recorded end") });
    expect(proof.ok ? "" : proof.reason).not.toContain("recycled");
    expect(named(proof)).toEqual([900]);
    expect(signals.sent).toEqual([]);
  });

  it("Astra 2: ps runs with exactly LC_ALL=C and TZ=UTC0, whatever the host's TZ", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { pid: 900, ppid: 1, pgid: 900, uid: UID, stat: "S", lstart: "Wed Dec  2 12:00:00 2026", comm: "omp" }]);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-12-02T12:00:00.000Z", pid: 900, born: "Wed Dec 2 12:00:00 2026" }]);
    const zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    try {
      await tabled(r.dir, t).prove("polaris");
    } finally {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    }
    const envs = t.envs();
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) expect({ LC_ALL: env["LC_ALL"], TZ: env["TZ"] }).toEqual({ LC_ALL: "C", TZ: "UTC0" });
  });

  it("an entry its spawning host recorded as ended (with its birth record) proves ok with zero signals and no listing", async () => {
    const r = rig({ ps: "/usr/bin/false" });
    // The spawning host's own look at `ended` lists a quiet machine.
    const procs = tabled(r.dir, table(r.root, machine()));
    const { fd } = procs.intent("polaris", "L1", "child");
    closeSync(fd);
    // Its launcher's birth record (r12), as `launcher()` writes it before the exec.
    writeFileSync(tagFile(r.dir, "polaris", "L1", "child"), `4242   ${String(LANE_NICE)} Sat Nov 28 12:00:00 2026\n`);
    procs.spawned("polaris", "L1", "child", 4242);
    expect(await procs.ended("polaris", "L1", "child")).toBe(true);
    expect(r.record("polaris")?.[0]?.ended).toEqual(expect.any(String));
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    expect(signals.sent).toEqual([]);
    expect(r.record("polaris")).toBeNull();
  });

  it("r10 E3 / r13: the orderly close's `ended` refuses while a stray runs (launchd's child at the lane tag, whatever token its environment shows): named, never signalled; the next proof refuses and the clearance is refused while it runs and passes once it is gone; adopted processes below the tag are no lane work", async () => {
    const r = rig();
    const token = "0123456789abcdef0123456789abcdef";
    const t = table(r.root, [
      ...machine(),
      // Left by the child's `sh -c 'node … &'`, at the lane tag (its token readable or not: the nice decides).
      { pid: 950, ppid: 1, pgid: 949, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:00:05 2026", comm: "node", env: `HOME=/x ${LANE_PROC_ENV}=${token}` },
      // Readable, the same token, not at the lane tag: no lane work (a token is text, no identity).
      { pid: 960, ppid: 1, pgid: 959, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:06 2026", comm: "node", env: `HOME=/x ${LANE_PROC_ENV}=${token}` },
      // Unreadable, adopted by launchd, but not at the lane tag: another program's, never in doubt.
      { pid: 970, ppid: 1, pgid: 969, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:07 2026", comm: "/bin/sleep" },
    ]);
    const procs = tabled(r.dir, t);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, born: "Sat Nov 28 12:00:00 2026", token }]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    const refused = await procs.prove("polaris");
    expect(refused).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(named(refused)).toEqual([950]);
    expect(await procs.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("950 (node") });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    // The operator stops it; the clearance sees it gone.
    t.rows.splice(
      t.rows.findIndex((row) => row.pid === 950),
      1,
    );
    t.save();
    expect(await procs.attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(await procs.prove("polaris")).toEqual({ ok: true });
    expect(signals.sent).toEqual([]);
  });

  it("r10 E3 / r13: a recorded leader still running at boot (a host that died left it) and a stray: refused, both named, neither signalled", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 900, ppid: 1, pgid: 900, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "omp", env: `HOME=/x ${LANE_PROC_ENV}=0123456789abcdef0123456789abcdef` },
      { pid: 980, ppid: 1, pgid: 979, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:30:00 2026", comm: "/bin/sleep" },
    ]);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, born: "Sat Nov 28 12:00:00 2026", kernelBirth: "1795867200.000000", token: "0123456789abcdef0123456789abcdef" }]);
    const proof = await tabled(r.dir, t).prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("still runs with no recorded end"), unaccounted: ["L1.child"] });
    expect(named(proof)).toEqual([900, 980]);
    expect(signals.sent).toEqual([]);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("r10 E3 / r11 (spurious holds; Astra r11: an unrelated same-tag worker): another program's processes adopted by launchd, environment unreadable, are no doubt: below the tag (nc at 0), or in a coalition of their own whatever their nice (mdworker at 17, a hand-run job at exactly the lane tag and one above it): the orderly close records `ended`, the proof is ok, none signalled", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      // nas-smb-relay's `nc` every 5 s (the host's coalition here, below the tag), an mdworker, a hand-run `nice -n 3` job and its `nice -n 4` twin.
      { pid: 970, ppid: 1, pgid: 969, uid: UID, stat: "S", lstart: "Sat Nov 28 12:30:00 2026", comm: "/usr/bin/nc" },
      { pid: 971, ppid: 1, pgid: 971, uid: UID, nice: 17, stat: "SN", lstart: "Sat Nov 28 12:31:00 2026", comm: "/System/Library/Frameworks/CoreServices.framework/mdworker_shared", coalition: OTHER },
      { pid: 972, ppid: 1, pgid: 972, uid: UID, nice: LANE_NICE, stat: "SN", lstart: "Sat Nov 28 12:32:00 2026", comm: "/bin/sleep", coalition: OTHER },
      { pid: 973, ppid: 1, pgid: 973, uid: UID, nice: LANE_NICE + 1, stat: "SN", lstart: "Sat Nov 28 12:33:00 2026", comm: "/bin/sleep", coalition: OTHER },
    ]);
    const procs = tabled(r.dir, t);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, born: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) }]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(true);
    expect(await procs.prove("polaris")).toEqual({ ok: true });
    expect(signals.sent).toEqual([]);
    expect(r.record("polaris")).toBeNull();
  });

  it("r11 fail closed: an entry recorded before r11 (no coalition), or a candidate whose coalition the kernel does not report, narrows nothing: every adopted process of this uid at or above the tag holds the proof, named, never signalled", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 972, ppid: 1, pgid: 972, uid: UID, nice: LANE_NICE, stat: "SN", lstart: "Sat Nov 28 12:32:00 2026", comm: "/bin/sleep", coalition: OTHER },
      { pid: 974, ppid: 1, pgid: 974, uid: UID, nice: LANE_NICE + 2, stat: "SN", lstart: "Sat Nov 28 12:34:00 2026", comm: "/bin/sleep" },
    ]);
    const legacy = tabled(r.dir, t);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, born: "Sat Nov 28 12:00:00 2026" }]);
    expect(await legacy.ended("polaris", "L1", "child")).toBe(false);
    expect(named(await legacy.prove("polaris"))).toEqual([972, 974]);
    const blind = new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, ps: t.ps, coalition: (pid) => (pid === process.pid ? BigInt(HOST_COALITION) : null) });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, born: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) }]);
    expect(named(await blind.prove("polaris"))).toEqual([972, 974]);
    expect(signals.sent).toEqual([]);
  });

  it("Sol r11 (a bystander record masks a live worker): lane work double-forked out of the tree, and a usable-looking .procs/nova.json naming that same worker by pid and start time: `ended` refuses, the proof refuses naming it, the clearance is refused while it runs; nothing signals it; once it is seen gone the clearance passes", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    const [leader, escaped] = await escaping(r.root, false, procs, fd);
    closeSync(fd);
    procs.spawned("polaris", "L1", "child", leader);
    await until(() => !alive(leader));
    // Nova has no lane, no marker, no ledger entry: only this record, naming Polaris's worker.
    r.write("nova", [{ launchId: "N1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: escaped, start: lstart(escaped), token: "0123456789abcdef0123456789abcdef" }]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(named(await r.procs().prove("polaris"))).toEqual([escaped]);
    expect(r.record("polaris")).toHaveLength(1);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(escaped)} (`) });
    expect(alive(escaped)).toBe(true);
    signals.kill(escaped, "SIGKILL");
    await until(() => !alive(escaped));
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(signals.sent).toEqual([]);
  });

  it("Astra / Sol r11 (a lower-priority worker): a shell at the lane tag starts a housekeeping sleep one increment lower in priority (nice tag+1), adopted by launchd, and exits 0: `ended` refuses, the proof refuses naming it, the clearance is refused while it runs; the kernel reports the sleep in the host's coalition; nothing signals it", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    const pidfile = join(r.root, "lower.pid");
    const shell = launched(procs, fd, ["/bin/sh", "-c", `(/usr/bin/nice -n 1 /bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $! > '${pidfile}'); exit 0`]);
    closeSync(fd);
    procs.spawned("polaris", "L1", "child", shell.pid as number);
    await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim() !== "");
    const worker = Number(readFileSync(pidfile, "utf8"));
    pids.push(worker);
    await until(() => !alive(shell.pid as number) && ppidOf(worker) === 1);
    expect(Number(execFileSync("/bin/ps", ["-o", "nice=", "-p", String(worker)], { encoding: "utf8" }).trim())).toBe(TAG + 1);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(named(await r.procs().prove("polaris"))).toEqual([worker]);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(worker)} (`) });
    expect(alive(worker)).toBe(true);
    expect(signals.sent).toEqual([]);
    expect(r.record("polaris")?.[0]?.coalition).toBe(String(kernelCoalition(process.pid)));
    expect(kernelCoalition(worker)).toBe(kernelCoalition(process.pid));
  });

  it("Sol r12 (a denied tag, a fast seed, a live worker): under a sandbox that refuses setpriority (Seatbelt `system-sched`, as rehearsal/POLICY.md E6 found), a seed that would start a worker and exit 0 at once refuses itself before running anything (exit LAUNCH_REFUSED, `below the lane tag`, no worker, no birth record); `ended` refuses, the proof refuses with nothing signalled, the clearance refuses naming the record file; the entry stays", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "seed");
    const pidfile = join(r.root, "worker.pid");
    const deny = '(version 1)(allow default)(deny system-sched)(allow process-exec (literal "/bin/ps") (with no-sandbox))';
    const seed = launched(procs, fd, ["/bin/sh", "-c", `/bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $! > '${pidfile}'; exit 0`], ["/usr/bin/sandbox-exec", "-p", deny]);
    closeSync(fd);
    let err = "";
    seed.stderr?.on("data", (chunk: Buffer) => (err += chunk.toString()));
    const [code] = (await once(seed, "exit")) as [number | null];
    // Sol's race: the seed is gone before the host's first look at its pid (a host before r12 then had nothing to check).
    procs.spawned("polaris", "L1", "seed", seed.pid as number);
    const worker = existsSync(pidfile) ? Number(readFileSync(pidfile, "utf8")) : null;
    if (worker !== null) pids.push(worker);
    expect(await procs.ended("polaris", "L1", "seed")).toBe(false);
    expect(await r.procs().prove("polaris")).toMatchObject({ ok: false, unaccounted: ["L1.seed"], candidates: [] });
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(join(r.dir, "polaris.json")) });
    expect(r.record("polaris")).toEqual([expect.not.objectContaining({ ended: expect.anything() })]);
    expect({ code, worker, refusal: err.includes("below the lane tag") }).toEqual({ code: LAUNCH_REFUSED, worker: null, refusal: true });
    expect(signals.sent).toEqual([]);
  });

  it("Astra r12 (missing tag evidence, modeled): the spawned pid is gone at the first look and wrote no birth record, while an adopted same-uid, same-coalition worker runs at nice 0 with an unreadable environment: the orderly close's `ended` refuses; from a fresh entry a replacement's proof refuses with no candidates, the clearance refuses too, and the next proof still refuses; zero signals; the entries stay", async () => {
    const worker: TableRow = { pid: 5002, ppid: 1, pgid: 5002, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:01 2026", comm: "/bin/sleep" };
    const orderly = rig();
    const host1 = tabled(orderly.dir, table(orderly.root, [...machine(), { ...worker }]));
    closeSync(host1.intent("polaris", "L1", "seed").fd);
    host1.spawned("polaris", "L1", "seed", 5001);
    // A host before r12 looked at the pid asynchronously after `spawned`: that look gets its time (r12 runs nothing after it).
    await sleep(300);
    expect(await host1.ended("polaris", "L1", "seed")).toBe(false);
    expect(orderly.record("polaris")).toHaveLength(1);

    const fresh = rig();
    const t2 = table(fresh.root, [...machine(), { ...worker }]);
    const host2 = tabled(fresh.dir, t2);
    closeSync(host2.intent("polaris", "L1", "child").fd);
    host2.spawned("polaris", "L1", "child", 5001);
    await sleep(300);
    const replacement = tabled(fresh.dir, t2);
    expect(await replacement.prove("polaris")).toMatchObject({ ok: false, unaccounted: ["L1.child"], candidates: [] });
    expect(await replacement.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("no birth record") });
    expect(await replacement.prove("polaris")).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(fresh.record("polaris")).toEqual([expect.not.objectContaining({ ended: expect.anything() })]);
    expect(signals.sent).toEqual([]);
  });

  it("Astra r12 (a stale pid slot): the spawned pid's slot already belongs to another assistant's process (nice 0, another coalition) when the host first looks: zero signal requests at the spawn and from `ended`, the proof and the clearance, each of which refuses; that process is untouched", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { pid: 71001, ppid: 1, pgid: 71001, uid: UID, stat: "S", lstart: "Sat Nov 28 11:00:00 2026", comm: "/opt/homebrew/bin/omp", coalition: OTHER }]);
    const procs = tabled(r.dir, t);
    closeSync(procs.intent("polaris", "L1", "child").fd);
    procs.spawned("polaris", "L1", "child", 71001);
    // A host before r12 looked at the pid asynchronously after `spawned`: that look gets its time (r12 runs nothing after it).
    await sleep(300);
    expect(signals.sent).toEqual([]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(await procs.prove("polaris")).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(await procs.attest("polaris")).toMatchObject({ ok: false });
    expect(signals.sent).toEqual([]);
  });

  it("Sol r10 B3: lane work double-forked out of the tree (launchd's child, its own group and session, a platform binary nobody can read) while the leader still runs: the proof refuses naming both and signals neither; the clearance is refused while either runs and passes once both are seen gone", async () => {
    const r = rig();
    // The host that launched it is gone (no `spawned`): the replacement knows the leader by its birth record.
    const launcher = r.procs();
    const { fd } = launcher.intent("polaris", "L1", "child");
    const [leader, escaped] = await escaping(r.root, true, launcher, fd);
    closeSync(fd);
    expect(execFileSync("/bin/ps", ["-o", "ppid=,pgid=", "-p", String(escaped)], { encoding: "utf8" }).trim().split(/\s+/).map(Number)).toEqual([1, escaped]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(named(proof)).toEqual([leader, escaped]);
    expect([alive(leader), alive(escaped)]).toEqual([true, true]);
    expect(r.record("polaris")).toHaveLength(1);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(escaped)} (`) });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    // The operator stops both; the test sees them gone before the clearance.
    signals.kill(leader, "SIGKILL");
    signals.kill(escaped, "SIGKILL");
    await until(() => !alive(leader) && !alive(escaped));
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    expect(signals.sent).toEqual([]);
  });

  it("Sol/Astra r10 B3 (late close): lane work a process leaves outside its tree just before it exits keeps its entry open: `ended` refuses, the next proof names it, nothing signals it", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    const [leader, escaped] = await escaping(r.root, false, procs, fd);
    closeSync(fd);
    procs.spawned("polaris", "L1", "child", leader);
    await until(() => !alive(leader));
    // Its spawning host saw it exit after an orderly close: the record of its end is refused.
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    const refused = await r.procs().prove("polaris");
    expect(refused.ok).toBe(false);
    expect(named(refused)).toEqual([escaped]);
    expect(alive(escaped)).toBe(true);
    expect(signals.sent).toEqual([]);
  });

  it("r10 E3: a host at or above the lane tag starts nothing (its own processes could not be told from lane work); below it, the increment reaches the tag", () => {
    const r = rig();
    expect(() => new LaneProcs({ dir: r.dir, log: () => undefined, nice: 0 }).increment()).toThrow(/not below the lane tag/);
    expect(new LaneProcs({ dir: r.dir, log: () => undefined, nice: TAG }).increment()).toBe(TAG);
  });

  it("attest: refused while nothing is unaccounted or ps fails; r14: what stays in the gone leader's group (another program's process, below the tag) is named, so the clearance refuses until the operator keeps it with a reason; then it marks the entries ended (attestedAt), records the keep and signals nothing; the kept process runs on and the next proof is ok; r15: a keep names the instance as printed, never a bare pid", async () => {
    const r = rig();
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false });
    const [leader, member] = await leaderless();
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: leader, born: "Thu Jan  1 00:00:00 2015", coalition: here() }]);
    const noPs = new LaneProcs({ dir: r.dir, log: () => undefined, ps: "/usr/bin/false" });
    expect(await noPs.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("ps failed") });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(member)} (`) });
    expect(await r.procs().attest("polaris", keeping([member], " "))).toMatchObject({ ok: false, reason: expect.stringContaining("needs the reason") });
    expect(await r.procs().attest("polaris", { keep: [String(member)], stale: [], reason: "another program's" })).toMatchObject({ ok: false, reason: expect.stringContaining("name each process as the check printed it") });
    expect(await r.procs().attest("polaris", { keep: [instance(member), "999999@1.000000"], stale: [], reason: "another program's" })).toMatchObject({ ok: false, reason: expect.stringContaining("--keep 999999@1.000000: no process this check names now") });
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(await r.procs().attest("polaris", keeping([member], "another program's"))).toEqual({ ok: true, attested: ["L1.child"], kept: [expect.objectContaining({ pid: member, pgid: leader, instance: instance(member) })], stale: [] });
    expect(r.record("polaris")?.[0]).toMatchObject({ ended: expect.any(String), attestedAt: expect.any(String) });
    expect(JSON.parse(readFileSync(join(r.dir, "polaris.kept.jsonl"), "utf8"))).toMatchObject({ kind: "keep", pid: member, instance: instance(member), start: lstart(member), pgid: leader, reason: "another program's", entries: ["L1.child"] });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    expect(signals.sent).toEqual([]);
    expect(alive(member)).toBe(true);
  });

  it("refuses when it cannot tell: ps fails or the record does not parse; nothing is dropped from the record", async () => {
    const live = sleeper();
    const entry = { launchId: "L1", role: "child", at: new Date().toISOString(), pid: live.pid, born: lstart(live.pid as number) };
    const noPs = rig({ ps: "/usr/bin/false" });
    noPs.write("polaris", [entry]);
    expect(await noPs.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("ps failed") });
    expect(noPs.record("polaris")).toHaveLength(1);
    const corrupt = rig();
    writeFileSync(join(corrupt.dir, "polaris.json"), "{corrupt");
    expect(await corrupt.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("does not parse") });
    expect(alive(live.pid as number)).toBe(true);
    expect(signals.sent).toEqual([]);
  });

  it("nothing recorded: no listing, nothing signalled; an intent whose spawn threw is forgotten", async () => {
    const r = rig({ ps: "/usr/bin/false" });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    closeSync(fd);
    procs.forget("polaris", "L1", "child");
    expect(r.record("polaris")).toBeNull();
    expect(await procs.prove("polaris")).toEqual({ ok: true });
    expect(signals.sent).toEqual([]);
  });
});

// r13 (reviews/r13.md Sol B1/B2, reviews/r13-astra.md Astra 1/2): the reviewers' repros, each with a signal
// request count of zero to anything the host did not spawn and has not reaped; every request is recorded, none
// delivered. Before r13 each requested SIGSTOP (and SIGKILL or SIGCONT) or cleared the proof with a worker alive.
describe("r13: nothing but a spawn handle signals; no proof clears on missing evidence", { timeout: 30_000 }, () => {
  it("r13 Sol B1 row 3 / Astra 2 (a pid slot reused within the recorded second, modeled): the recorded leader's pid and birth second now belong to another program's process (nice 0, another coalition) with a child: zero signal requests; the proof and the clearance refuse naming it; r15 (Astra r15): with no kernel birth recorded the match is unresolved, never called the lane's own process or something to stop, and a keep of it is refused", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 71001, ppid: 1, pgid: 71001, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "/Applications/Other.app/bystander", coalition: OTHER },
      { pid: 71002, ppid: 71001, pgid: 71001, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:01 2026", comm: "/Applications/Other.app/helper", coalition: OTHER },
    ]);
    const procs = tabled(r.dir, t);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 71001, born: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) }]);
    const proof = await procs.prove("polaris");
    expect(signals.sent).toEqual([]);
    expect(proof).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    // r14: its group's member is named too (a group id is the leader's while the group lives).
    expect(named(proof)).toEqual([71001, 71002]);
    expect(await procs.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("71001 (") });
    const kept = await procs.attest("polaris", { keep: ["71001@1795867200.000000"], stale: [], reason: "looks like another app" });
    expect(kept).toMatchObject({ ok: false, reason: expect.stringContaining("identity unresolved; do not signal on this match") });
    expect(kept).not.toMatchObject({ reason: expect.stringContaining("own recorded process") });
    expect(kept).not.toMatchObject({ reason: expect.stringContaining("stop it, then check again") });
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(signals.sent).toEqual([]);
    expect(t.rows.map((row) => row.stat)).toEqual(["Ss", "S", "S", "S"]);
  });

  it("r13 Astra 1 (diagnostic text is no authority, real processes): an independent process with no RELAY_LANE_PROC variable, one environment value quoting the entry's token, runs beside a seed that exited: `ended` requests no signal, records the end, and the process still runs", async () => {
    const r = rig();
    const procs = r.procs();
    const { token } = await exitedLaunch(procs, "polaris", "L1");
    const sibling = spawn(process.execPath, ["-e", `process.stdout.write(String(Object.hasOwn(process.env, ${JSON.stringify(LANE_PROC_ENV)}))); setTimeout(() => {}, 60000)`], {
      env: { PATH: "/usr/bin:/bin", DIAG: `the seed logged ${LANE_PROC_ENV}=${token} and exited` },
      stdio: ["ignore", "pipe", "ignore"],
    });
    pids.push(sibling.pid as number);
    const [has] = (await once(sibling.stdout as NodeJS.ReadableStream, "data")) as [Buffer];
    expect(String(has)).toBe("false");
    expect(execFileSync("/bin/ps", ["-E", "-ww", "-o", "command=", "-p", String(sibling.pid)], { encoding: "utf8" })).toContain(` ${LANE_PROC_ENV}=${token} `);
    expect(await procs.ended("polaris", "L1", "child")).toBe(true);
    expect(signals.sent).toEqual([]);
    expect(alive(sibling.pid as number)).toBe(true);
  });

  it("r13 → r14 (a lane-started shared daemon serving another client, real processes): a daemon the lane started (at the lane tag, carrying the token, adopted by launchd) runs a job for someone else with a clean environment: `ended` requests no signal to either, refuses naming the daemon; the operator keeps it (Astra r14 2): the clearance passes, a later launch's `ended` and the proof pass beside it, both still run, zero signals", async () => {
    const r = rig();
    const procs = r.procs();
    const { token } = await exitedLaunch(procs, "polaris", "L1");
    const jobFile = join(r.root, "job.pid");
    const daemon = `require("node:fs").writeFileSync(${JSON.stringify(jobFile)}, String(require("node:child_process").spawn("/bin/sleep", ["60"], { env: {}, stdio: "ignore" }).pid)); setTimeout(() => {}, 60000)`;
    const [, server] = await leaderless({ [LANE_PROC_ENV]: token }, true, daemon.replaceAll("'", "\\'"));
    await until(() => existsSync(jobFile) && readFileSync(jobFile, "utf8") !== "");
    const job = Number(readFileSync(jobFile, "utf8"));
    pids.push(job);
    expect(ppidOf(job)).toBe(server);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(signals.sent).toEqual([]);
    expect(named(await r.procs().prove("polaris"))).toEqual([server]);
    expect(await r.procs().attest("polaris", keeping([server], "shared daemon serving another client"))).toMatchObject({ ok: true, attested: ["L1.child"], kept: [expect.objectContaining({ pid: server })] });
    await exitedLaunch(procs, "polaris", "L2");
    expect(await procs.ended("polaris", "L2", "child")).toBe(true);
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    expect([alive(server), alive(job)]).toEqual([true, true]);
    expect(signals.sent).toEqual([]);
  });

  it("r14 Astra 1 (what stays in the leader's group, real processes): a lane leader started a server in its own group and exited; an independent client in another session gets the server to run a worker (its parent the server, no stray) in that group: `ended` refuses and the proof names both, zero signals; the clearance refuses while either runs unkept, passes once the operator keeps both; the client's job then completes", async () => {
    const r = rig();
    const procs = r.procs();
    const dir = mkdtempSync(join(tmpdir(), "group-"));
    roots.push(dir);
    const { fd } = procs.intent("polaris", "L1", "child");
    const proc = launched(procs, fd, ["bun", GROUP_DAEMON, "leader", dir]);
    const exited = once(proc, "exit");
    closeSync(fd);
    const leader = proc.pid as number;
    procs.spawned("polaris", "L1", "child", leader);
    await until(() => existsSync(join(dir, "server.pid")));
    const server = Number(readFileSync(join(dir, "server.pid"), "utf8"));
    pids.push(server);
    await exited;
    const client = spawn("bun", [GROUP_DAEMON, "client", dir], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    pids.push(client.pid as number);
    let answer = "";
    client.stdout?.on("data", (chunk: Buffer) => (answer += chunk.toString()));
    const closed = Promise.withResolvers<number | null>();
    client.once("close", closed.resolve);
    await until(() => existsSync(join(dir, "worker.pid")) && readFileSync(join(dir, "worker.pid"), "utf8").endsWith("\n"));
    const worker = Number(readFileSync(join(dir, "worker.pid"), "utf8"));
    pids.push(worker);
    expect([ppidOf(server), ppidOf(worker)]).toEqual([1, server]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    const proof = await r.procs().prove("polaris");
    expect(named(proof).sort()).toEqual([server, worker].sort());
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(worker)} (`) });
    expect(await r.procs().attest("polaris", keeping([server], "shared daemon"))).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(worker)} (`) });
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(await r.procs().attest("polaris", keeping([server, worker], "the shared daemon and its job for another client"))).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true });
    writeFileSync(join(dir, "release"), "go\n");
    expect(await closed.promise).toBe(0);
    expect(answer.trim()).toBe("done");
    expect(alive(server)).toBe(true);
    expect(signals.sent).toEqual([]);
  });

  it("r13 Sol B2 (a legacy end is no evidence, real worker): an entry a host before r12 recorded as ended (a start time it read, no birth record) while lane work it left still runs (adopted, at the lane tag): the proof refuses naming the worker, the clearance refuses (no birth record), zero signals, the entry stays", async () => {
    const r = rig();
    const [, worker] = await leaderless({}, true);
    r.write("polaris", [{ launchId: "L0", role: "seed", at: new Date(Date.now() - 60_000).toISOString(), pid: 4242, start: "Sat Nov 28 12:00:00 2026", token: "0123456789abcdef0123456789abcdef", coalition: here(), ended: new Date().toISOString() }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("is no evidence"), unaccounted: ["L0.seed"] });
    expect(named(proof)).toEqual([worker]);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("no birth record") });
    expect(r.record("polaris")).toHaveLength(1);
    expect(alive(worker)).toBe(true);
    expect(signals.sent).toEqual([]);
  });

  it("r13 Sol B2 (a clock that stepped back, real worker): the entry's intent time is later than the start of lane work that left the tree after it (as a backward wall-clock step leaves it): `ended` refuses naming the worker, the proof refuses, zero signals", async () => {
    const r = rig();
    const procs = r.procs();
    await exitedLaunch(procs, "polaris", "L1");
    const ahead = new Date(Date.now() + 600_000).toISOString();
    r.write("polaris", (r.record("polaris") ?? []).map((entry) => ({ ...entry, at: ahead })));
    const [, worker] = await leaderless({}, true);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(named(await r.procs().prove("polaris"))).toEqual([worker]);
    expect(alive(worker)).toBe(true);
    expect(signals.sent).toEqual([]);
  });
});

// r15 (reviews/r15.md Sol, reviews/r15-astra.md Astra): a keep binds to the process instance the operator inspected
// (pid + kernel birth to the µs), and a recorded leader's pid and start second held by a process no kernel birth tells
// from it is unresolved: never "stop it", recoverable Polaris-only (`stale`) with the process left running.
describe("r15: the operator's call binds to the inspected process instance", { timeout: 30_000 }, () => {
  /** Another program's process at a gone Polaris leader's pid and start second, with a child in its group (Astra r15's fixture). */
  const reused = (): TableRow[] => [
    ...machine(),
    { pid: 71001, ppid: 1, pgid: 71001, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "/Applications/Other.app/bystander", coalition: OTHER, birth: "1795867200.400000" },
    { pid: 71002, ppid: 71001, pgid: 71001, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:01 2026", comm: "/Applications/Other.app/helper", coalition: OTHER },
  ];
  const leader = { launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 71001, born: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) };

  it("Sol r15 (a stale keep, modeled): the operator inspected another assistant's process at 71002; before the keep the slot holds a Polaris worker (adopted, nice 4, the host's coalition, another start): the keep naming the inspected instance is refused, nothing kept, no end recorded, the worker still named, zero signals; a keep line never exempts another instance at that pid, even one born in the same second; with the worker gone the clearance passes", async () => {
    const r = rig();
    const other: TableRow = { pid: 71002, ppid: 1, pgid: 71002, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:01:00 2026", comm: "/fixture/other-assistant", birth: "1795867260.250000" };
    const t = table(r.root, [...machine(), { ...other }]);
    const procs = tabled(r.dir, t);
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T11:59:00.000Z", pid: 70001, born: "Sat Nov 28 11:59:00 2026", kernelBirth: "1795867140.100000", coalition: String(HOST_COALITION) }]);
    const seen = await procs.prove("polaris");
    expect(seen.ok ? [] : seen.candidates).toEqual([expect.objectContaining({ pid: 71002, command: "/fixture/other-assistant", instance: "71002@1795867260.250000" })]);
    const inspected = "71002@1795867260.250000";
    t.rows[2] = { pid: 71002, ppid: 1, pgid: 71002, uid: UID, nice: 4, stat: "S", lstart: "Sat Nov 28 12:02:00 2026", comm: "/fixture/polaris-worker", birth: "1795867320.500000" };
    t.save();
    const control = await procs.prove("polaris");
    expect(control.ok ? [] : control.candidates).toEqual([expect.objectContaining({ pid: 71002, command: "/fixture/polaris-worker", instance: "71002@1795867320.500000" })]);
    const stale = await procs.attest("polaris", { keep: [inspected], stale: [], reason: "keeping the other assistant" });
    expect(stale).toMatchObject({ ok: false, reason: expect.stringContaining("not the process this check names at that pid now") });
    expect(stale).toMatchObject({ ok: false, reason: expect.stringContaining("/fixture/polaris-worker") });
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(named(await procs.prove("polaris"))).toEqual([71002]);
    // The kept instance is the exemption, not the pid and start second: another process born in that second at that pid holds.
    t.rows[2] = { ...other };
    t.save();
    expect(await procs.attest("polaris", { keep: [inspected], stale: [], reason: "the other assistant's process" })).toMatchObject({ ok: true, kept: [expect.objectContaining({ instance: inspected })] });
    r.write("polaris", [{ launchId: "L2", role: "child", at: "2026-11-28T12:03:00.000Z", pid: 70002, born: "Sat Nov 28 12:03:00 2026", kernelBirth: "1795867380.100000", coalition: String(HOST_COALITION) }]);
    expect(named(await procs.prove("polaris"))).toEqual([]);
    t.rows[2] = { ...other, nice: 4, comm: "/fixture/polaris-worker", birth: "1795867260.750000" };
    t.save();
    expect(named(await procs.prove("polaris"))).toEqual([71002]);
    expect(await procs.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("71002@1795867260.750000") });
    t.rows.splice(2, 1);
    t.save();
    expect(await procs.attest("polaris")).toMatchObject({ ok: true, attested: ["L2.child"], kept: [] });
    expect(signals.sent).toEqual([]);
  });

  it("Astra r15 (a reused leader slot within the recorded second, no kernel birth recorded): the proof and the clearance say the identity is unresolved and never to stop it on this match; a stale recovery naming another instance is refused; the one naming the listed instance, with the evidence, clears the entry Polaris-only: both unrelated processes run on, the recovery is recorded, the next proof is ok, zero signals", async () => {
    const r = rig();
    const t = table(r.root, reused());
    const procs = tabled(r.dir, t);
    r.write("polaris", [leader]);
    const proof = await procs.prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("identity unresolved; do not signal on this match"), matches: [{ key: "L1.child", pid: 71001, own: false }] });
    expect(named(proof)).toEqual([71001, 71002]);
    const plain = await procs.attest("polaris");
    expect(plain).toMatchObject({ ok: false, reason: expect.stringContaining("--stale <pid>@<kernel birth>") });
    expect(plain).not.toMatchObject({ reason: expect.stringContaining("stop it, then check again") });
    expect(await procs.attest("polaris", { keep: [], stale: ["71001@1795867200.999999"], reason: "Other.app" })).toMatchObject({ ok: false, reason: expect.stringContaining("not the process you inspected") });
    expect(await procs.attest("polaris", { keep: [], stale: ["71002@1795867201.000000"], reason: "Other.app" })).toMatchObject({ ok: false, reason: expect.stringContaining("no unresolved recorded leader at pid 71002") });
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    const evidence = "Other.app's bystander: no RELAY_LANE_PROC in its environment, started by Other.app";
    expect(await procs.attest("polaris", { keep: [], stale: ["71001@1795867200.400000"], reason: evidence })).toEqual({
      ok: true,
      attested: ["L1.child"],
      kept: [],
      stale: [expect.objectContaining({ pid: 71001, instance: "71001@1795867200.400000" })],
    });
    expect(JSON.parse(readFileSync(join(r.dir, "polaris.kept.jsonl"), "utf8"))).toMatchObject({ kind: "stale", pid: 71001, instance: "71001@1795867200.400000", reason: evidence, entries: ["L1.child"] });
    expect(r.record("polaris")?.[0]).toMatchObject({ ended: expect.any(String), attestedAt: expect.any(String) });
    expect(await procs.prove("polaris")).toEqual({ ok: true });
    expect(t.rows.map((row) => [row.pid, row.stat])).toEqual([[1, "Ss"], [process.pid, "S"], [71001, "S"], [71002, "S"]]);
    expect(signals.sent).toEqual([]);
  });

  it("r15: with the spawn's kernel birth recorded, a process born in the recorded second at the leader's pid is told apart (a recycled pid: it and its group are not named, the clearance passes with nothing kept); the leader itself is its own recorded process: never kept, never stale, stop it; zero signals", async () => {
    const recycled = rig();
    const t = table(recycled.root, reused());
    recycled.write("polaris", [{ ...leader, kernelBirth: "1795867200.100000" }]);
    const proof = await tabled(recycled.dir, t).prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("a recycled pid"), matches: [] });
    expect(named(proof)).toEqual([]);
    expect(await tabled(recycled.dir, t).attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"], kept: [], stale: [] });
    const own = rig();
    const u = table(own.root, reused());
    own.write("polaris", [{ ...leader, kernelBirth: "1795867200.400000" }]);
    const procs = tabled(own.dir, u);
    expect(await procs.prove("polaris")).toMatchObject({ ok: false, matches: [{ pid: 71001, own: true }] });
    expect(await procs.attest("polaris", { keep: ["71001@1795867200.400000"], stale: [], reason: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("own recorded process") });
    expect(await procs.attest("polaris", { keep: [], stale: ["71001@1795867200.400000"], reason: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("never stale; stop it") });
    expect(existsSync(join(own.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(signals.sent).toEqual([]);
  });
});

// r16 (reviews/r16.md Sol, reviews/r16-astra.md Astra): the process shown, judged and offered is one instance even
// when its pid changes hands DURING one inspection (between the listing and the kernel-birth read, or between two
// kernel-birth reads), not only between two inspections (r15's stale keep).
describe("r16: one inspection binds every word it shows to one instance", { timeout: 30_000 }, () => {
  /**
   * The table's kernel-birth seam, with `pid`'s slot handed to `next` exactly once: `before` the first birth read of
   * `pid` returns (Sol r16: the slot changed after the listing, before the birth lookup), or right `after` it (Astra
   * r16: the slot changed while one inspection read it).
   */
  const swapping = (t: Table, pid: number, next: TableRow, when: "before" | "after"): ((asked: number) => string | null) => {
    let done = false;
    const swap = (): void => {
      done = true;
      t.rows[t.rows.findIndex((row) => row.pid === pid)] = next;
      t.save();
    };
    return (asked) => {
      if (asked === pid && !done && when === "before") swap();
      const out = t.kernelBirth(asked);
      if (asked === pid && !done && when === "after") swap();
      return out;
    };
  };
  const other: TableRow = { pid: 71002, ppid: 1, pgid: 71002, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:01:00 2026", comm: "/fixture/other-assistant", birth: "1795867260.250000" };
  /** The adopted Polaris worker that takes the slot in the same displayed second (Sol r16). */
  const worker: TableRow = { ...other, nice: 4, comm: "/fixture/polaris-worker", birth: "1795867260.750000" };
  const gone = { launchId: "L1", role: "child", at: "2026-11-28T11:59:00.000Z", pid: 70001, born: "Sat Nov 28 11:59:00 2026", kernelBirth: "1795867140.100000", coalition: String(HOST_COALITION) };

  it("Sol r16 (r18: held): the slot passes to a Polaris worker after the listing, before the birth lookup, in the same second: the proof never pairs the other assistant's details with the worker's instance (r18: the pid did not read as one process through the check, so it is held with no instance at all); a keep of the other assistant's instance is refused, nothing kept or ended, the worker still named; zero signals", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { ...other }]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapping(t, 71002, { ...worker }, "before") });
    r.write("polaris", [gone]);
    const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
    const seen = await procs.prove("polaris");
    expect(seen.ok ? [] : seen.candidates).toEqual([expect.objectContaining({ pid: 71002, command: "/fixture/polaris-worker", instance: null, unverified: expect.stringContaining("check again") })]);
    expect(seen.ok ? "" : seen.reason).not.toMatch(/71002@/);
    const out = await procs.attest("polaris", { keep: ["71002@1795867260.250000"], stale: [], reason: "keeping the other assistant" });
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("not the process this check names at that pid now") });
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    expect(await procs.prove("polaris")).toMatchObject({ ok: false, candidates: [expect.objectContaining({ pid: 71002, command: "/fixture/polaris-worker" })] });
    expect(signals.sent).toEqual([]);
  });

  it("Astra r16: the slot passes to a Polaris worker while one inspection reads it (between its two kernel-birth reads): the candidate is named unverified with no instance to keep, the proof says to check again with no stop instruction, any keep of either instance is refused with nothing kept or ended; the next inspection names the worker as its own instance; zero signals", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { ...other }]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapping(t, 71002, { ...worker }, "after") });
    r.write("polaris", [gone]);
    const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
    const seen = await procs.prove("polaris");
    expect(seen.ok ? [] : seen.candidates).toEqual([expect.objectContaining({ pid: 71002, instance: null, unverified: expect.stringContaining("check again") })]);
    expect(seen.ok ? "" : seen.reason).toContain("check again");
    expect(seen.ok ? "" : seen.reason).not.toContain("stop it");
    for (const keep of ["71002@1795867260.250000", "71002@1795867260.750000"]) {
      const once = new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapping(t, 71002, { ...other }, "after") });
      t.rows[2] = { ...worker };
      t.save();
      const out = await once.attest("polaris", { keep: [keep], stale: [], reason: "keeping the other assistant" });
      expect(out).toMatchObject({ ok: false });
      expect(out.ok ? "" : out.reason).not.toContain("stop it");
    }
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    t.rows[2] = { ...worker };
    t.save();
    expect(await tabled(r.dir, t).prove("polaris")).toMatchObject({ ok: false, candidates: [{ pid: 71002, command: "/fixture/polaris-worker", instance: "71002@1795867260.750000" }] });
    expect(signals.sent).toEqual([]);
  });

  it("Astra r16 (stop advice): Polaris's own recorded leader is listed, then its pid passes to an unrelated program in the same second while the inspection reads it: no match is judged own, nothing says to stop it, and a keep or stale recovery of the program's instance is refused without a stop instruction; zero signals", async () => {
    const r = rig();
    const own: TableRow = { pid: 71001, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "/fixture/polaris-omp", birth: "1795867200.400000" };
    const program: TableRow = { ...own, nice: 0, comm: "/Applications/Other.app/program", coalition: OTHER, birth: "1795867200.900000" };
    const t = table(r.root, [...machine(), { ...own }]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapping(t, 71001, { ...program }, "after") });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 71001, born: "Sat Nov 28 12:00:00 2026", kernelBirth: "1795867200.400000", coalition: String(HOST_COALITION) }]);
    const seen = await procs.prove("polaris");
    expect(seen).toMatchObject({ ok: false, matches: [] });
    expect(seen.ok ? "" : seen.reason).toContain("did not read as one process throughout this check");
    expect(seen.ok ? [] : seen.candidates.map((one) => one.instance)).toEqual([null]);
    for (const call of [
      { keep: ["71001@1795867200.900000"], stale: [] },
      { keep: [], stale: ["71001@1795867200.900000"] },
    ]) {
      const out = await tabled(r.dir, t).attest("polaris", { ...call, reason: "Other.app" });
      expect(out).toMatchObject({ ok: false });
      expect(out.ok ? "" : out.reason).not.toContain("stop it");
    }
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(signals.sent).toEqual([]);
  });
});

// r17 (reviews/r17.md Sol, reviews/r17-astra.md Astra): one proof may read the same pid more than once (the recorded
// leader's bracket, then the group and stray scan). A later reading that sees the slot change voids what an earlier one
// offered (own match, instance, recovery) for that whole proof; a leader reading that saw the slot change is a hold,
// never a settled recycle. Nothing is ended, audited or advised to stop on such a proof; a later stable one proceeds.
describe("r17: a slot change seen anywhere in one proof voids what that proof offers for the pid", { timeout: 30_000 }, () => {
  /** The table's kernel-birth seam, with `pid`'s slot handed to `next` once, right after the `n`th birth read of `pid` returns. */
  const swapAfter = (t: Table, pid: number, next: TableRow, n: number): ((asked: number) => string | null) => {
    let reads = 0;
    return (asked) => {
      const out = t.kernelBirth(asked);
      if (asked === pid && ++reads === n) {
        t.rows[t.rows.findIndex((row) => row.pid === pid)] = next;
        t.save();
      }
      return out;
    };
  };
  const own: TableRow = { pid: 71001, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "/fixture/polaris-omp", birth: "1795867200.400000" };
  const entry = { launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 71001, born: "Sat Nov 28 12:00:00 2026", kernelBirth: "1795867200.400000", coalition: String(HOST_COALITION) };
  const reset = (t: Table, row: TableRow): void => {
    t.rows[t.rows.findIndex((one) => one.pid === 71001)] = { ...row };
    t.save();
  };

  it("Sol r17 / Astra r17 1 (birth reads .400000, .400000, .400000, then .900000 in the same second): the leader's bracket sees its own process, the group scan sees the slot pass to an unrelated program: no own match, the candidate is unverified with no instance, no stop advice; --keep and --stale of the own instance are refused without 'stop it', nothing audited or ended; a later stable inspection proceeds normally; zero signals", async () => {
    const r = rig();
    const unrelated: TableRow = { ...own, nice: 0, comm: "/fixture/unrelated", coalition: OTHER, birth: "1795867200.900000" };
    const t = table(r.root, [...machine(), { ...own }]);
    const swapping = (): LaneProcs => new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapAfter(t, 71001, { ...unrelated }, 3) });
    r.write("polaris", [entry]);
    const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
    const proof = await swapping().prove("polaris");
    expect(proof).toMatchObject({ ok: false, matches: [], candidates: [{ pid: 71001, instance: null, unverified: expect.stringContaining("check again") }] });
    expect(proof.ok ? "" : proof.reason).not.toContain("stop it");
    for (const call of [
      { keep: ["71001@1795867200.400000"], stale: [] },
      { keep: [], stale: ["71001@1795867200.400000"] },
    ]) {
      reset(t, own);
      const out = await swapping().attest("polaris", { ...call, reason: "x" });
      expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("check again") });
      expect(out.ok ? "" : out.reason).not.toContain("stop it");
    }
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    reset(t, own);
    expect(await tabled(r.dir, t).prove("polaris")).toMatchObject({ ok: false, matches: [{ pid: 71001, own: true, instance: "71001@1795867200.400000" }] });
    expect(await tabled(r.dir, t).attest("polaris", { keep: ["71001@1795867200.400000"], stale: [], reason: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("own recorded process") });
    reset(t, unrelated);
    expect(await tabled(r.dir, t).attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"], kept: [], stale: [] });
    expect(signals.sent).toEqual([]);
  });

  it("Astra r17 2 (the slot passes after birth read 1 to a nice-0 bystander started in the next displayed second): the leader reading is unverified, not a settled recycle: the bare clearance is refused (check again), no end or attestedAt written, no audit, no stop advice; a later stable inspection takes it as a recycled pid and clears; zero signals", async () => {
    const r = rig();
    const bystander: TableRow = { ...own, nice: 0, comm: "/fixture/bystander", coalition: OTHER, lstart: "Sat Nov 28 12:00:01 2026", birth: "1795867201.100000" };
    const t = table(r.root, [...machine(), { ...own }]);
    r.write("polaris", [entry]);
    const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
    const out = await new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapAfter(t, 71001, { ...bystander }, 1) }).attest("polaris");
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("check again") });
    expect(out.ok ? "" : out.reason).not.toContain("stop it");
    expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    reset(t, own);
    const proof = await new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: t.coalition, kernelBirth: swapAfter(t, 71001, { ...bystander }, 1) }).prove("polaris");
    expect(proof).toMatchObject({ ok: false, matches: [], candidates: [{ pid: 71001, instance: null, unverified: expect.stringContaining("check again") }] });
    expect(proof.ok ? "" : proof.reason).not.toContain("stop it");
    expect(await tabled(r.dir, t).attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"], kept: [], stale: [] });
    expect(r.record("polaris")?.[0]).toMatchObject({ ended: expect.any(String), attestedAt: expect.any(String) });
    expect(signals.sent).toEqual([]);
  });
});

// r18 (reviews/r18.md Sol, reviews/r18-astra.md Astra): the class, not one more schedule. Every listing and kernel-birth
// read of one proof is reconciled per pid before any filter; a pid the proof relies on that did not read as one process
// throughout has no instance, match or recovery, and the clearance acts on nothing in that proof.
describe("r18: every pid a proof relies on reads as one process throughout it, or nothing is acted on", { timeout: 60_000 }, () => {
  const own: TableRow = { pid: 71001, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "/fixture/polaris-omp", birth: "1795867200.400000" };
  const spawned = { launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 71001, born: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) };
  const old = "71001@1795867200.400000";
  /** Seams on `t` that hand pid 71001's slot to `next` right after the `n`th seam call (kernel birth of 71001 or any coalition read), recording whether a later reading could see another process there: a live listing, or a birth read where the birth changed. An exit (`next` null or a zombie) is no other process: never counted. */
  const swapping = (t: Table, next: TableRow | null, n: number): { readonly kernelBirth: (pid: number) => string | null; readonly coalition: (pid: number) => bigint | null; readonly seen: () => boolean } => {
    let calls = 0;
    let at: { readonly listings: number; readonly births: number } | null = null;
    let births = 0;
    const tick = (): void => {
      if (++calls !== n) return;
      const index = t.rows.findIndex((row) => row.pid === 71001);
      if (next === null) t.rows.splice(index, 1);
      else t.rows[index] = { ...next };
      t.save();
      at = { listings: t.envs().length, births };
    };
    return {
      kernelBirth: (pid) => {
        const out = t.kernelBirth(pid);
        if (pid === 71001) births += 1;
        if (pid === 71001) tick();
        return out;
      },
      coalition: (pid) => {
        const out = t.coalition(pid);
        tick();
        return out;
      },
      seen: () => at !== null && next !== null && next.stat !== "Z" && (t.envs().length > at.listings || (births > at.births && next.birth !== own.birth)),
    };
  };
  const reset = (t: Table): void => {
    t.rows.splice(0, t.rows.length, ...machine(), { ...own });
    t.save();
  };
  /** Sol r18 / Astra r18: after the leader's bracket, the slot holds a process no group or stray scan selects (nice 0, parent and group 71000, the next second). */
  const outside: TableRow = { pid: 71001, ppid: 71000, pgid: 71000, uid: UID, nice: 0, stat: "S", lstart: "Sat Nov 28 12:00:01 2026", comm: "/fixture/unrelated", coalition: OTHER, birth: "1795867201.300000" };

  it("Sol r18 / Astra r18 (the own leader confirmed by its bracket, then a later listing shows an unselected process at its pid): no own match and no instance; --keep and --stale of the old instance are refused with check again and no stop advice; nothing audited or ended; the next stable proof decides normally; zero signals", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { ...own }]);
    r.write("polaris", [{ ...spawned, kernelBirth: "1795867200.400000" }]);
    const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
    const fresh = (): LaneProcs => {
      reset(t);
      const s = swapping(t, outside, 3); // birth read, coalition read, closing birth read: then the slot changes (the reviewers' schedule)
      return new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: s.coalition, kernelBirth: s.kernelBirth });
    };
    const proof = await fresh().prove("polaris");
    expect(proof).toMatchObject({ ok: false, matches: [], candidates: [{ pid: 71001, instance: null, unverified: expect.stringContaining("check again") }], doubted: [expect.stringContaining("pid 71001 did not read as one process")] });
    for (const call of [
      { keep: [old], stale: [] },
      { keep: [], stale: [old] },
    ]) {
      const out = await fresh().attest("polaris", { ...call, reason: "x" });
      expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("check again") });
      expect(out.ok ? "" : out.reason).not.toContain("stop it");
    }
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    reset(t);
    expect(await tabled(r.dir, t).prove("polaris")).toMatchObject({ ok: false, matches: [{ pid: 71001, own: true, instance: old }] });
    expect(await tabled(r.dir, t).attest("polaris", { keep: [old], stale: [], reason: "x" })).toMatchObject({ ok: false, reason: expect.stringContaining("stop it") });
    t.rows[t.rows.findIndex((row) => row.pid === 71001)] = { ...outside };
    t.save();
    expect(await tabled(r.dir, t).attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(signals.sent).toEqual([]);
  });

  it("Astra r18 (no spawn kernel birth: the same later listing): --stale of the inspected instance is refused, nothing audited, no end; a stable inspection then recovers it normally; zero signals", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { ...own }]);
    r.write("polaris", [spawned]);
    const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
    const s = swapping(t, outside, 3);
    const out = await new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: s.coalition, kernelBirth: s.kernelBirth }).attest("polaris", { keep: [], stale: [old], reason: "found by hand: not Polaris" });
    expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("check again") });
    expect(out.ok ? "" : out.reason).not.toContain("stop it");
    expect(existsSync(join(r.dir, "polaris.kept.jsonl"))).toBe(false);
    expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    // Stable now, and what the operator found by hand: another program's process at the pid and start second (Astra r15's shape).
    t.rows[t.rows.findIndex((row) => row.pid === 71001)] = { ...own, comm: "/Applications/Other.app/bystander", nice: 0, coalition: OTHER };
    t.save();
    expect(await tabled(r.dir, t).attest("polaris", { keep: [], stale: [old], reason: "found by hand: not Polaris" })).toMatchObject({ ok: true, attested: ["L1.child"], stale: [expect.objectContaining({ instance: old })] });
    expect(signals.sent).toEqual([]);
  });

  it("property: random slot changes at any point of one proof (another birth in the same second, the next second, another group, parent, nice or command; or an exit), with or without the spawn's kernel birth, for prove, bare clearance, --keep and --stale of the inspected instance: whenever a later listing or birth read saw another process at the pid, no 'stop it', no own match, nothing audited or ended; never a signal", async () => {
    let seed = 0x5eed18;
    const random = (below: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) % below;
    };
    const variants: (TableRow | null)[] = [
      { ...own, comm: "/fixture/same-second", nice: 0, coalition: OTHER, birth: "1795867200.900000" },
      { ...outside },
      { ...own, ppid: 71000, pgid: 71000 },
      { ...own, comm: "/fixture/renamed" },
      { ...own, nice: 0 },
      { ...own, stat: "Z" },
      null,
    ];
    const r = rig();
    const t = table(r.root, [...machine(), { ...own }]);
    let observed = 0;
    for (let trial = 0; trial < 48; trial++) {
      const next = variants[random(variants.length)] ?? null;
      const entry = random(2) === 0 ? spawned : { ...spawned, kernelBirth: "1795867200.400000" };
      const call = random(4);
      rmSync(join(r.dir, "polaris.kept.jsonl"), { force: true });
      r.write("polaris", [entry]);
      const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
      reset(t);
      const s = swapping(t, next, 1 + random(6));
      const procs = new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, quietTries: 1, ps: t.ps, coalition: s.coalition, kernelBirth: s.kernelBirth });
      const out = call === 0 ? await procs.prove("polaris") : await procs.attest("polaris", call === 1 ? undefined : { keep: call === 2 ? [old] : [], stale: call === 3 ? [old] : [], reason: "x" });
      const what = `trial ${String(trial)}: ${JSON.stringify({ next: next?.comm ?? null, stat: next?.stat, kernelBirth: "kernelBirth" in entry, call })}: ${JSON.stringify(out)}`;
      if (!s.seen()) continue;
      observed += 1;
      expect(out.ok, what).toBe(false);
      expect("reason" in out ? out.reason : "", what).not.toContain("stop it");
      const matches = "candidates" in out ? ((out as Extract<Proof, { ok: false }>).matches ?? []) : [];
      expect(matches.some((one) => one.pid === 71001), what).toBe(false);
      expect(existsSync(join(r.dir, "polaris.kept.jsonl")), what).toBe(false);
      expect(readFileSync(join(r.dir, "polaris.json"), "utf8"), what).toBe(before);
    }
    expect(observed).toBeGreaterThan(24);
    expect(signals.sent).toEqual([]);
  });
});

// r19 (reviews/r19.md Sol, reviews/r19-astra.md Astra; Nova's rule: quiescence, not one more case): a check may
// certify an end, give stop advice or accept a keep or a recovery only when its last two complete listings agree on
// every pid that matters (a relied-on leader, a group member, a stray) and every relied-on pid was in one state
// throughout; anything else is doubted: nothing acted on. The clearance takes the check again a bounded number of
// times (`quietTries`), then answers "busy, retry"; `ended` keeps waiting its settle time, then refuses.
describe("r19: only a quiescent check certifies an end, gives stop advice or accepts a keep or a recovery", { timeout: 120_000 }, () => {
  const own: TableRow = { pid: 71001, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "/fixture/polaris-omp", birth: "1795867200.400000" };
  const entry = { launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 71001, born: "Sat Nov 28 12:00:00 2026", kernelBirth: "1795867200.400000", coalition: String(HOST_COALITION) };
  const old = "71001@1795867200.400000";
  type Change = { readonly pid: number; readonly n: number; readonly change: (rows: TableRow[]) => void };
  /** The table's kernel-birth seam: right after the `n`th birth read of `pid` returns, `change` edits the table (each fires once). Every birth read is followed by a listing in the same check, so its closing listing is the final table. */
  const onBirth = (t: Table, changes: readonly Change[]): ((pid: number) => string | null) => {
    const reads = new Map<number, number>();
    return (asked) => {
      const out = t.kernelBirth(asked);
      const count = (reads.get(asked) ?? 0) + 1;
      reads.set(asked, count);
      for (const one of changes)
        if (one.pid === asked && one.n === count) {
          one.change(t.rows);
          t.save();
        }
      return out;
    };
  };
  /** A change that puts `row` at `pid` (or, null, removes what is there). */
  const put =
    (pid: number, row: TableRow | null) =>
    (rows: TableRow[]): void => {
      const index = rows.findIndex((one) => one.pid === pid);
      if (row === null) {
        if (index !== -1) rows.splice(index, 1);
      } else if (index === -1) rows.push({ ...row });
      else rows[index] = { ...row };
    };
  const lane = (r: Rig, t: Table, kernelBirth: (pid: number) => string | null, quietTries?: number): LaneProcs =>
    new LaneProcs({ dir: r.dir, log: () => undefined, settleMs: 200, ...(quietTries === undefined ? {} : { quietTries }), ps: t.ps, coalition: t.coalition, kernelBirth });
  const reasonOf = (out: { readonly ok: boolean }): string => ("reason" in out ? String(out.reason) : "");

  it("Sol r19 #1: listings 1 and 2 and both birth reads confirm the own leader, then the next listing shows its slot empty or another zombie (the next second, another parent and group, nice 0): --keep and --stale of the old instance get no 'stop it' (one check: busy, retry; the default retries: the settled refusal), no audit, record byte-identical; prove offers no own match; zero signals", async () => {
    const zombie: TableRow = { pid: 71001, ppid: 70900, pgid: 70900, uid: UID, nice: 0, stat: "Z", lstart: "Sat Nov 28 12:00:01 2026", comm: "<defunct>", birth: "1795867201.200000" };
    for (const next of [null, zombie]) {
      for (const tries of [1, undefined]) {
        for (const call of [
          { keep: [old], stale: [] },
          { keep: [], stale: [old] },
        ]) {
          const r = rig();
          const t = table(r.root, [...machine(), { ...own }]);
          r.write("polaris", [entry]);
          const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
          const what = JSON.stringify({ next: next?.stat ?? null, tries, call });
          const out = await lane(r, t, onBirth(t, [{ pid: 71001, n: 2, change: put(71001, next) }]), tries).attest("polaris", { ...call, reason: "x" });
          expect(out.ok, what).toBe(false);
          expect(reasonOf(out), what).not.toContain("stop it");
          if (tries === 1) expect(reasonOf(out), what).toContain("busy, retry");
          expect(existsSync(join(r.dir, "polaris.kept.jsonl")), what).toBe(false);
          expect(readFileSync(join(r.dir, "polaris.json"), "utf8"), what).toBe(before);
        }
      }
      const r = rig();
      const t = table(r.root, [...machine(), { ...own }]);
      r.write("polaris", [entry]);
      const proof = await lane(r, t, onBirth(t, [{ pid: 71001, n: 2, change: put(71001, next) }])).prove("polaris");
      expect(proof.ok).toBe(false);
      expect(reasonOf(proof)).not.toContain("stop it");
      expect(proof.ok ? [] : (proof.matches ?? [])).toEqual([]);
    }
    expect(signals.sent).toEqual([]);
  });

  it("Sol r19 #2 = Astra r19 #1: the leader is gone; its group's worker 71002 forks 71003 (same group, adopted, nice 3) and exits while the check reads it: one check is busy, the default retries refuse naming 71003, ended() returns false; nothing ended, no attestedAt; the genuine exit (no 71003) clears both ways; zero signals", async () => {
    const worker: TableRow = { pid: 71002, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:05 2026", comm: "/fixture/polaris-worker", birth: "1795867205.100000" };
    const forked: TableRow = { ...worker, pid: 71003, lstart: "Sat Nov 28 12:00:06 2026", comm: "/fixture/polaris-worker-child", birth: "1795867206.300000" };
    const handoff: Change = {
      pid: 71002,
      n: 1,
      change: (rows) => {
        put(71002, null)(rows);
        put(71003, forked)(rows);
      },
    };
    const exit: Change = { pid: 71002, n: 1, change: put(71002, null) };
    const start = (): { r: Rig; t: Table; before: string } => {
      const r = rig();
      const t = table(r.root, [...machine(), { ...worker }]);
      r.write("polaris", [entry]);
      return { r, t, before: readFileSync(join(r.dir, "polaris.json"), "utf8") };
    };
    {
      const { r, t, before } = start();
      const out = await lane(r, t, onBirth(t, [handoff]), 1).attest("polaris");
      expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("busy, retry") });
      expect(reasonOf(out)).toContain("pid 71003");
      expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    }
    {
      const { r, t, before } = start();
      const out = await lane(r, t, onBirth(t, [handoff])).attest("polaris");
      expect(out).toMatchObject({ ok: false, reason: expect.stringContaining("71003@1795867206.300000") });
      expect(reasonOf(out)).not.toContain("busy");
      expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
      expect(await tabled(r.dir, t).prove("polaris")).toMatchObject({ ok: false, candidates: [expect.objectContaining({ pid: 71003, instance: "71003@1795867206.300000" })] });
    }
    {
      const { r, t, before } = start();
      expect(await lane(r, t, onBirth(t, [handoff])).ended("polaris", "L1", "child")).toBe(false);
      expect(readFileSync(join(r.dir, "polaris.json"), "utf8")).toBe(before);
    }
    {
      const { r, t } = start();
      expect(await lane(r, t, onBirth(t, [exit]), 1).attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"], kept: [], stale: [] });
      expect(r.record("polaris")?.[0]).toMatchObject({ ended: expect.any(String), attestedAt: expect.any(String) });
    }
    {
      const { r, t } = start();
      expect(await lane(r, t, onBirth(t, [exit])).ended("polaris", "L1", "child")).toBe(true);
      expect(r.record("polaris")?.[0]).toMatchObject({ ended: expect.any(String) });
    }
    expect(signals.sent).toEqual([]);
  });

  it("Astra r19 #2: listings 1 and 2 confirm the own leader, listing 3 shows it a zombie (or absent) and an unrelated stray, whose bracket's listing shows 71001 live again (same parent, group, uid, nice and displayed start; another kernel birth, never read): no 'stop it' for --keep or --stale of the old instance, no own match, no audit, record byte-identical; zero signals", async () => {
    const stray: TableRow = { pid: 71005, ppid: 1, pgid: 71005, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:07 2026", comm: "/fixture/unrelated-candidate", birth: "1795867207.500000" };
    const again: TableRow = { ...own, birth: "1795867200.700000" };
    for (const gone of [{ ...own, stat: "Z" }, null]) {
      const schedule = (t: Table): ((pid: number) => string | null) =>
        onBirth(t, [
          {
            pid: 71001,
            n: 2,
            change: (rows) => {
              put(71001, gone)(rows);
              put(71005, stray)(rows);
            },
          },
          { pid: 71005, n: 1, change: put(71001, again) },
        ]);
      for (const tries of [1, undefined]) {
        for (const call of [
          { keep: [old], stale: [] },
          { keep: [], stale: [old] },
        ]) {
          const r = rig();
          const t = table(r.root, [...machine(), { ...own }]);
          r.write("polaris", [entry]);
          const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
          const what = JSON.stringify({ gone: gone?.stat ?? null, tries, call });
          const out = await lane(r, t, schedule(t), tries).attest("polaris", { ...call, reason: "x" });
          expect(out.ok, what).toBe(false);
          expect(reasonOf(out), what).not.toContain("stop it");
          if (tries === 1) expect(reasonOf(out), what).toContain("busy, retry");
          expect(existsSync(join(r.dir, "polaris.kept.jsonl")), what).toBe(false);
          expect(readFileSync(join(r.dir, "polaris.json"), "utf8"), what).toBe(before);
        }
      }
      const r = rig();
      const t = table(r.root, [...machine(), { ...own }]);
      r.write("polaris", [entry]);
      const proof = await lane(r, t, schedule(t)).prove("polaris");
      expect(proof.ok).toBe(false);
      expect(reasonOf(proof)).not.toContain("stop it");
      expect(proof.ok ? [] : (proof.matches ?? []).filter((one) => one.own)).toEqual([]);
    }
    expect(signals.sent).toEqual([]);
  });

  it("property: random fork, exit, zombie and reuse schedules (each fired on a kernel-birth read, so the closing listing is the final table), for prove, bare clearance, --keep and --stale of the old instance and ended(): never ok or an end while the final table holds a live eligible pid (a stray at the lane tag, or the own leader); never 'stop it' or an own match once 71001 changed during the call; a refusal leaves the record and audit untouched; never a signal", async () => {
    let seed = 0x5eed19;
    const random = (below: number): number => {
      seed = (seed + 0x6d2b79f5) | 0;
      let x = Math.imul(seed ^ (seed >>> 15), 1 | seed);
      x = (x + Math.imul(x ^ (x >>> 7), 61 | x)) ^ x;
      return ((x ^ (x >>> 14)) >>> 0) % below;
    };
    const reused: TableRow[] = [
      { ...own, birth: "1795867200.700000" },
      { ...own, nice: 0, coalition: OTHER, comm: "/fixture/other", birth: "1795867200.900000" },
      { ...own, stat: "Z" },
      { ...own, ppid: 70900, pgid: 70900, nice: 0, lstart: "Sat Nov 28 12:00:01 2026", comm: "/fixture/next-second", birth: "1795867201.100000" },
    ];
    const noise: TableRow = { pid: 72000, ppid: 1, pgid: 72000, uid: UID, nice: 0, stat: "S", lstart: "Sat Nov 28 11:00:00 2026", comm: "/fixture/bystander", coalition: OTHER };
    const eligible = (row: TableRow): boolean =>
      !row.stat.startsWith("Z") &&
      row.pid !== process.pid &&
      ((row.ppid === 1 && row.uid === UID && (row.nice ?? 0) >= 3 && (row.coalition ?? HOST_COALITION) === HOST_COALITION) || (row.pid === 71001 && row.birth === own.birth));
    const r = rig();
    const t = table(r.root, machine());
    let risky = 0;
    let cleared = 0;
    for (let trial = 0; trial < 64; trial++) {
      const rows: TableRow[] = [...machine(), { ...noise }];
      if (random(3) !== 0) rows.push({ ...own });
      for (let w = 0; w < random(3); w++) rows.push({ pid: 71002 + w, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:05 2026", comm: "/fixture/polaris-worker", birth: `1795867205.${String(100000 + w)}` });
      t.rows.splice(0, t.rows.length, ...rows);
      t.save();
      let changed = false;
      let born = 0;
      const events: { readonly at: number; readonly op: number }[] = Array.from({ length: 1 + random(3) }, () => ({ at: 1 + random(8), op: random(3) }));
      let reads = 0;
      const kernelBirth = (pid: number): string | null => {
        const out = t.kernelBirth(pid);
        reads += 1;
        for (const event of events.filter((one) => one.at === reads)) {
          if (event.op === 0) {
            born += 1;
            t.rows.push({ pid: 71100 + born, ppid: 1, pgid: 71001, uid: UID, nice: 3, stat: "S", lstart: "Sat Nov 28 12:00:06 2026", comm: "/fixture/polaris-fork", birth: `1795867206.${String(100000 + born)}` });
          } else if (event.op === 1) {
            const lanes = t.rows.filter((one) => one.pgid === 71001 && !one.stat.startsWith("Z"));
            const victim = lanes[random(Math.max(lanes.length, 1))];
            if (victim !== undefined) {
              if (victim.pid === 71001) changed = true;
              put(victim.pid, random(2) === 0 ? null : { ...victim, stat: "Z" })(t.rows);
            }
          } else {
            changed = true;
            put(71001, reused[random(reused.length)] ?? null)(t.rows);
          }
          t.save();
        }
        return out;
      };
      const call = random(5);
      rmSync(join(r.dir, "polaris.kept.jsonl"), { force: true });
      r.write("polaris", [entry]);
      const before = readFileSync(join(r.dir, "polaris.json"), "utf8");
      const procs = lane(r, t, kernelBirth, 1 + random(2));
      const out =
        call === 4
          ? { ok: await procs.ended("polaris", "L1", "child") }
          : call === 0
            ? await procs.prove("polaris")
            : await procs.attest("polaris", call === 1 ? undefined : { keep: call === 2 ? [old] : [], stale: call === 3 ? [old] : [], reason: "x" });
      const final = t.rows.filter(eligible).map((one) => one.pid);
      const what = `trial ${String(trial)}: ${JSON.stringify({ call, events, changed, final, rows: t.rows.filter((one) => one.pid > 70000) })}: ${JSON.stringify(out)}`;
      if (final.length > 0 && reads > 0) risky += 1;
      if (out.ok) {
        cleared += 1;
        expect(final, what).toEqual([]);
      } else {
        expect(readFileSync(join(r.dir, "polaris.json"), "utf8"), what).toBe(before);
        expect(existsSync(join(r.dir, "polaris.kept.jsonl")), what).toBe(false);
      }
      if (changed) {
        expect(reasonOf(out), what).not.toContain("stop it");
        const matches = "candidates" in out ? ((out as Extract<Proof, { ok: false }>).matches ?? []) : [];
        expect(
          matches.some((one) => one.pid === 71001 && one.own),
          what,
        ).toBe(false);
      }
    }
    expect(risky).toBeGreaterThan(16);
    expect(cleared).toBeGreaterThan(4);
    expect(signals.sent).toEqual([]);
  });
});
