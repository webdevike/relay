// r8 C2 / r9 D1 / r10 E3: the lanes' process record (`src/assistant/lane-procs.ts`). A replacement (a new `LaneProcs` on
// the same dir) accounts for every recorded process: a live verified leader's whole tree (across groups and
// sessions) is frozen, then killed; an entry its spawning host recorded as ended needs nothing; anything else
// (a leader gone with no recorded end, an intent nobody holds) is refused with nothing signalled for it and its
// candidate orphans named, until the operator clears it, which needs a listing with no lane work left (r10). Lane
// work that left the tree is a stray: launchd's child at the lane's nice tag; it keeps the proof refused and is
// never signalled. No process group is ever signalled, and `ps` always runs as `LC_ALL=C TZ=UTC0` with start times
// compared whitespace-collapsed. Real processes where the kernel decides; a synthetic `ps` (a process table the test
// owns) and a signal recorder where a counterexample needs a table the kernel will not hand out on demand (Sol B2's
// stale group, Astra 2's two-space date).
import { type ChildProcess, execFileSync, spawn } from "node:child_process";
import { chmodSync, closeSync, existsSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { LANE_NICE, LANE_PROC_ENV, LaneProcs, type ProcEntry } from "../src/assistant/lane-procs";
import { kernelCoalition, ownCoalition } from "./fixtures/coalition";

/** The coalition this test process (the host) is in, as an r11 host records it in each entry. */
const here = (): string => String(kernelCoalition(process.pid));

/** This file's lane tag for real processes: not the default, so lane work other test files leave meanwhile is never one of its strays. */
const TAG = 7;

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

const UID = process.getuid?.() ?? 0;
const SHELL_OMP = join(__dirname, "fixtures/fake-omp-shell.ts");

/** `ps -o lstart=` of `pid` as the record keeps it: C locale, UTC, whitespace collapsed. */
const lstart = (pid: number): string =>
  execFileSync("/bin/ps", ["-o", "lstart=", "-p", String(pid)], { env: { LC_ALL: "C", TZ: "UTC0" }, encoding: "utf8" }).trim().split(/\s+/).join(" ");

type Sent = string[];

function rig(seams: { ps?: string; lsof?: string; signal?: (pid: number, signal: string) => void } = {}): {
  root: string;
  dir: string;
  procs: () => LaneProcs;
  record: (id: string) => ProcEntry[] | null;
  write: (id: string, procs: unknown[]) => void;
} {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-procs-")));
  roots.push(root);
  const dir = join(root, ".procs");
  mkdirSync(dir, { recursive: true });
  return {
    root,
    dir,
    // Each call is a new host on the same files: nothing in memory carries over. Only this file's processes are
    // in the host's coalition (r11, `fixtures/coalition.ts`).
    procs: () => new LaneProcs({ dir, log: () => undefined, killMs: 400, nice: TAG, coalition: ownCoalition((pid) => pids.includes(pid)), ...seams }),
    record: (id) => {
      const file = join(dir, `${id}.json`);
      return existsSync(file) ? (JSON.parse(readFileSync(file, "utf8")) as { procs: ProcEntry[] }).procs : null;
    },
    write: (id, procs) => writeFileSync(join(dir, `${id}.json`), JSON.stringify({ v: 1, procs })),
  };
}

/** A process table row of the synthetic `ps`: `lstart` exactly as `ps` would print it; `env` what `ps -E` appends (none: unreadable); `nice` 0 unless given; `coalition` the host's unless given. */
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
}

/** The synthetic host's coalition (as an entry records it: `"1"`); another program's (`coalition: OTHER`). */
const HOST_COALITION = 1;
const OTHER = 2;

/**
 * A synthetic `ps`: prints the requested `-o` columns of a table the test owns (all rows for `-A`, one for `-p`;
 * `command` is `comm`, followed by `env` under `-E`), and logs the environment it ran with. Signals sent through
 * `signal` act on the table as the kernel would (SIGSTOP stops, SIGCONT resumes, SIGKILL removes) and are
 * recorded in `sent`.
 */
function table(
  root: string,
  rows: TableRow[],
): { ps: string; sent: Sent; signal: (pid: number, signal: string) => void; envs: () => Record<string, string>[]; rows: TableRow[]; coalition: (pid: number) => bigint | null } {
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
  const sent: Sent = [];
  const signal = (pid: number, name: string): void => {
    sent.push(`${name} ${String(pid)}`);
    const at = rows.findIndex((row) => row.pid === pid);
    if (pid < 0 || at === -1) return;
    if (name === "SIGKILL" || name === "SIGTERM") rows.splice(at, 1);
    else if (name === "SIGSTOP") (rows[at] as TableRow).stat = "T";
    else if (name === "SIGCONT") (rows[at] as TableRow).stat = "S";
    save();
  };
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
  return { ps, sent, signal, envs, rows, coalition };
}

/** The host's own row and launchd's, so a table looks like a machine. */
const machine = (): TableRow[] => [
  { pid: 1, ppid: 0, pgid: 1, uid: 0, stat: "Ss", lstart: "Fri Nov 27 03:54:39 2026", comm: "/sbin/launchd" },
  { pid: process.pid, ppid: 1, pgid: process.pid, uid: UID, stat: "S", lstart: "Fri Nov 27 04:00:00 2026", comm: "node" },
];

/** A process the test owns: `sleep 60` at this file's lane tag (as the host starts one), its own group and session leader, holding `fd` as its fd 3 when given. */
function sleeper(o: { fd?: number } = {}): ChildProcess {
  const proc = spawn("/usr/bin/nice", ["-n", String(TAG), "/bin/sleep", "60"], { detached: true, stdio: o.fd === undefined ? "ignore" : ["ignore", "ignore", "ignore", o.fd] });
  pids.push(proc.pid as number);
  return proc;
}

/**
 * A group whose leader exited, leaving one member adopted by launchd (`sh -c 'cmd &'`): `[leader pid (= group
 * id), member pid]`. The member is node (its environment readable, carrying `env`). `tagged`: started at this
 * file's lane tag (lane work); otherwise at the test's own nice, as an unrelated program's would be.
 */
async function leaderless(env: Record<string, string> = {}, tagged = false): Promise<[number, number]> {
  const script = `'${process.execPath}' -e 'setTimeout(() => {}, 60000)' >/dev/null 2>&1 & echo $$ $!`;
  const sh = spawn(tagged ? "/usr/bin/nice" : "/bin/sh", tagged ? ["-n", String(TAG), "/bin/sh", "-c", script] : ["-c", script], {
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
  return [leader, member];
}

/** `ps -o ppid=` of a live pid. */
const ppidOf = (pid: number): number => Number(execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(pid)], { encoding: "utf8" }).trim());

/**
 * A lane process at this file's tag (`/usr/bin/nice`, as the host starts one) that starts `/bin/sleep 60` the way a
 * double-forking daemon does (fork, the parent exits, setsid, exec): the sleep is launchd's child, leads its own
 * group and session, and its environment cannot be read (a platform binary): Sol r10 B3's shape. Then the leader
 * itself sleeps (`stay`) or exits. `[leader, escaped]`, once the escaped one is launchd's.
 */
async function escaping(root: string, stay: boolean): Promise<[number, number]> {
  const pidfile = join(root, `escaped-${String(Date.now())}.pid`);
  const fork = `/usr/bin/perl -MPOSIX -e 'exit if fork; POSIX::setsid(); open(my $f, ">", $ARGV[0]); print $f $$; close $f; exec "/bin/sleep", "60"' '${pidfile}'`;
  const leader = spawn("/usr/bin/nice", ["-n", String(TAG), "/bin/sh", "-c", `${fork}; ${stay ? "exec /bin/sleep 60" : "exit 0"}`], { detached: true, stdio: "ignore" });
  pids.push(leader.pid as number);
  await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8") !== "");
  const escaped = Number(readFileSync(pidfile, "utf8"));
  pids.push(escaped);
  await until(() => ppidOf(escaped) === 1);
  return [leader.pid as number, escaped];
}

/** Polls a real process or file state (no event exists for another process's exit or a file write). */
const until = async (cond: () => boolean, ms = 5000): Promise<void> => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 20));
  }
};

describe("lane process record (r8 C2, r9 D1)", { timeout: 20_000 }, () => {
  it("record-then-spawn: the intent is durable before the spawn; the pid right after; the start time (UTC, whitespace collapsed) once ps reports it", async () => {
    const r = rig();
    const procs = r.procs();
    const { fd } = procs.intent("polaris", "L1", "child");
    expect(r.record("polaris")).toEqual([expect.objectContaining({ launchId: "L1", role: "child" })]);
    expect(r.record("polaris")?.[0]?.pid).toBeUndefined();
    const proc = sleeper({ fd });
    closeSync(fd);
    procs.spawned("polaris", "L1", "child", proc.pid as number);
    expect(r.record("polaris")?.[0]).toMatchObject({ pid: proc.pid });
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

  it("Sol B1: a live verified leader is reaped with its whole tree, an external in its own session and group included; only pids are signalled, each stopped before any is killed", async () => {
    const sent: string[] = [];
    const r = rig({
      signal: (pid, signal) => {
        sent.push(`${signal} ${String(pid)}`);
        process.kill(pid, signal);
      },
    });
    const pidfile = join(r.root, "external.pid");
    const omp = spawn("bun", [SHELL_OMP, "--ignore-eof", `--external-pid=${pidfile}`], { detached: true, stdio: ["pipe", "ignore", "ignore"] });
    pids.push(omp.pid as number);
    await until(() => existsSync(pidfile));
    const external = Number(readFileSync(pidfile, "utf8"));
    pids.push(external);
    const leader = omp.pid as number;
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date().toISOString(), pid: leader, start: lstart(leader), coalition: here() }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toEqual({ ok: true, stopped: [leader, external] });
    expect([alive(leader), alive(external)]).toEqual([false, false]);
    expect(sent.every((line) => !line.includes(" -"))).toBe(true);
    expect(sent.indexOf(`SIGSTOP ${String(external)}`)).toBeLessThan(sent.indexOf(`SIGKILL ${String(leader)}`));
    expect(r.record("polaris")).toBeNull();
  });

  it("a recycled pid (listed with another start time) is never signalled and is no ground for ok: refused, its entry kept", async () => {
    const r = rig();
    const recycled = sleeper();
    r.write("polaris", [{ launchId: "L0", role: "child", at: new Date().toISOString(), pid: recycled.pid, start: "Thu Jan  1 00:00:00 2015" }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("recycled pid") });
    expect(alive(recycled.pid as number)).toBe(true);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("Sol B2: a truly leaderless owned group (the recorded leader gone, a member alive, no recorded end) is refused with zero signals", async () => {
    const sent: string[] = [];
    const r = rig({ signal: (pid, signal) => sent.push(`${signal} ${String(pid)}`) });
    // Lane work: the member runs at the lane tag (its group leader was the recorded leader).
    const [leader, member] = await leaderless({}, true);
    expect(alive(member)).toBe(true);
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: leader, start: "Thu Jan  1 00:00:00 2015" }]);
    const refused = await r.procs().prove("polaris");
    expect(refused.ok).toBe(false);
    expect(sent).toEqual([]);
    expect(alive(member)).toBe(true);
    expect(r.record("polaris")).toHaveLength(1);
    // A stray: launchd's child at the lane tag; named, not signalled.
    expect(refused.ok ? [] : refused.candidates.map((orphan) => orphan.pid)).toContain(member);
  });

  it("Sol B2: a stale group 777 with an unrelated newer member 801: zero signals, refused (no group signal, no leaderless heuristic)", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 801, ppid: 1, pgid: 777, uid: UID, stat: "S", lstart: "Sat Nov 28 10:00:00 2026", comm: "/usr/bin/unrelated" },
    ]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T09:00:00.000Z", pid: 777, start: "Sat Nov 28 09:00:00 2026" }]);
    const proof = await procs.prove("polaris");
    expect(t.sent).toEqual([]);
    expect(proof.ok).toBe(false);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("Sol B2: an intent whose leader exited before its pid was published, with no tag holder, is refused (not proof that nothing it started remains)", async () => {
    const r = rig();
    const t = table(r.root, machine());
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    // The dead host's intent and tag file; the process it spawned exited (closing its tag) before its pid was written.
    closeSync(procs.intent("polaris", "L1", "seed").fd);
    const proof = await procs.prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("nothing holds its tag") });
    expect(t.sent).toEqual([]);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("Astra 2: a live leader listed as `Wed Dec  2 12:00:00 2026` (two spaces), recorded the same way, is recognized and reaped, not read as recycled", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { pid: 900, ppid: 1, pgid: 900, uid: UID, stat: "S", lstart: "Wed Dec  2 12:00:00 2026", comm: "omp" }]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-12-02T12:00:00.000Z", pid: 900, start: "Wed Dec  2 12:00:00 2026" }]);
    const proof = await procs.prove("polaris");
    expect(proof).toEqual({ ok: true, stopped: [900] });
    expect(t.sent).toEqual(["SIGSTOP 900", "SIGKILL 900"]);
    expect(r.record("polaris")).toBeNull();
  });

  it("Astra 2: ps runs with exactly LC_ALL=C and TZ=UTC0, whatever the host's TZ", async () => {
    const r = rig();
    const t = table(r.root, [...machine(), { pid: 900, ppid: 1, pgid: 900, uid: UID, stat: "S", lstart: "Wed Dec  2 12:00:00 2026", comm: "omp" }]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-12-02T12:00:00.000Z", pid: 900, start: "Wed Dec 2 12:00:00 2026" }]);
    const zone = process.env["TZ"];
    process.env["TZ"] = "America/New_York";
    try {
      await procs.prove("polaris");
    } finally {
      if (zone === undefined) delete process.env["TZ"];
      else process.env["TZ"] = zone;
    }
    const envs = t.envs();
    expect(envs.length).toBeGreaterThan(0);
    for (const env of envs) expect({ LC_ALL: env["LC_ALL"], TZ: env["TZ"] }).toEqual({ LC_ALL: "C", TZ: "UTC0" });
  });

  it("an entry its spawning host recorded as ended proves ok with zero signals and no listing", async () => {
    const sent: string[] = [];
    const r = rig({ ps: "/usr/bin/false", signal: (pid, signal) => sent.push(`${signal} ${String(pid)}`) });
    // The spawning host's own sweep at `ended` lists a quiet machine.
    const t = table(r.root, machine());
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    const { fd } = procs.intent("polaris", "L1", "child");
    closeSync(fd);
    procs.spawned("polaris", "L1", "child", 4242);
    expect(await procs.ended("polaris", "L1", "child")).toBe(true);
    expect(r.record("polaris")?.[0]?.ended).toEqual(expect.any(String));
    expect(await r.procs().prove("polaris")).toEqual({ ok: true, stopped: [] });
    expect(sent).toEqual([]);
    expect(t.sent).toEqual([]);
    expect(r.record("polaris")).toBeNull();
  });

  it("r9 beyond the tree: work that left the tree carrying the entry's token (`sh -c 'cmd &'`, now launchd's child in a group with no live leader) is reaped with the live leader's tree; an unrelated orphan is left alone", async () => {
    const r = rig();
    const leader = sleeper();
    const token = "0123456789abcdef0123456789abcdef";
    const [, escaped] = await leaderless({ [LANE_PROC_ENV]: token });
    const [, unrelated] = await leaderless({ [LANE_PROC_ENV]: "fedcba9876543210fedcba9876543210" });
    await until(() => execFileSync("/bin/ps", ["-o", "ppid=", "-p", String(escaped)], { encoding: "utf8" }).trim() === "1");
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: leader.pid, start: lstart(leader.pid as number), token, coalition: here() }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toEqual({ ok: true, stopped: expect.arrayContaining([leader.pid, escaped]) });
    expect([alive(leader.pid as number), alive(escaped), alive(unrelated)]).toEqual([false, false, true]);
    expect(r.record("polaris")).toBeNull();
  });

  it("r9 beyond the tree / r10 E3: the orderly close's `ended` reaps what carries the token; a stray (launchd's child at the lane tag, environment unreadable) keeps it open (named, never signalled), the next proof refuses, and the clearance is refused while the stray runs and passes once it is gone", async () => {
    const r = rig();
    const token = "0123456789abcdef0123456789abcdef";
    const t = table(r.root, [
      ...machine(),
      // Left by the child's `sh -c 'node … &'`: carries the token.
      { pid: 950, ppid: 1, pgid: 949, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:00:05 2026", comm: "node", env: `HOME=/x ${LANE_PROC_ENV}=${token}` },
      // Readable, another token, not at the lane tag: not the lane's.
      { pid: 960, ppid: 1, pgid: 959, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:06 2026", comm: "node", env: `HOME=/x ${LANE_PROC_ENV}=fedcba9876543210fedcba9876543210` },
      // Unreadable, adopted by launchd, but not at the lane tag: another program's, never in doubt.
      { pid: 970, ppid: 1, pgid: 969, uid: UID, stat: "S", lstart: "Sat Nov 28 12:00:07 2026", comm: "/bin/sleep" },
    ]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, start: "Sat Nov 28 12:00:00 2026", token }]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(true);
    expect(t.sent).toEqual(["SIGSTOP 950", "SIGKILL 950"]);
    expect(r.record("polaris")?.[0]?.ended).toEqual(expect.any(String));

    // A second launch whose child's `sh -c '/bin/sleep 600 &'` left a platform binary nobody can read, at the lane tag.
    t.rows.push({ pid: 980, ppid: 1, pgid: 979, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 13:00:05 2026", comm: "/bin/sleep" });
    writeFileSync(join(r.root, "table.json"), JSON.stringify(t.rows));
    r.write("polaris", [{ launchId: "L2", role: "child", at: "2026-11-28T13:00:00.000Z", pid: 901, start: "Sat Nov 28 13:00:00 2026", token: "00000000000000000000000000000002" }]);
    t.sent.length = 0;
    expect(await procs.ended("polaris", "L2", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    const refused = await procs.prove("polaris");
    expect(refused).toMatchObject({ ok: false, unaccounted: ["L2.child"] });
    expect(refused.ok ? [] : refused.candidates.map((orphan) => orphan.pid)).toEqual([980]);
    expect(await procs.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("980 (/bin/sleep") });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    // The operator stops it; the clearance sees it gone.
    t.rows.splice(
      t.rows.findIndex((row) => row.pid === 980),
      1,
    );
    writeFileSync(join(r.root, "table.json"), JSON.stringify(t.rows));
    expect(await procs.attest("polaris")).toMatchObject({ ok: true, attested: ["L2.child"] });
    expect(await procs.prove("polaris")).toEqual({ ok: true, stopped: [] });
    expect(t.sent).toEqual([]);
  });

  it("r9 beyond the tree / r10 E3: a live leader reaped at boot is no proof while a stray (launchd's child at the lane tag, environment unreadable) remains: refused, that process named and never signalled", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 900, ppid: 1, pgid: 900, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "omp", env: `HOME=/x ${LANE_PROC_ENV}=0123456789abcdef0123456789abcdef` },
      { pid: 980, ppid: 1, pgid: 979, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:30:00 2026", comm: "/bin/sleep" },
    ]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, start: "Sat Nov 28 12:00:00 2026", token: "0123456789abcdef0123456789abcdef" }]);
    const proof = await procs.prove("polaris");
    expect(proof).toMatchObject({ ok: false, reason: expect.stringContaining("lane work left the tree"), unaccounted: ["L1.child"] });
    expect(proof.ok ? [] : proof.candidates.map((orphan) => orphan.pid)).toEqual([980]);
    expect(t.sent).toEqual(["SIGSTOP 900", "SIGKILL 900"]);
    expect(r.record("polaris")).toHaveLength(1);
  });

  it("r10 E3 / r11 (spurious holds; Astra r11: an unrelated same-tag worker): another program's processes adopted by launchd, environment unreadable, started after the entry, are no doubt: below the tag (nc at 0), or in a coalition of their own whatever their nice (mdworker at 17, a hand-run job at exactly the lane tag and one above it): the reaped leader's entry is proven, none signalled", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 900, ppid: 1, pgid: 900, uid: UID, nice: LANE_NICE, stat: "S", lstart: "Sat Nov 28 12:00:00 2026", comm: "omp" },
      // nas-smb-relay's `nc` every 5 s (the host's coalition here, below the tag), an mdworker, a hand-run `nice -n 3` job and its `nice -n 4` twin.
      { pid: 970, ppid: 1, pgid: 969, uid: UID, stat: "S", lstart: "Sat Nov 28 12:30:00 2026", comm: "/usr/bin/nc" },
      { pid: 971, ppid: 1, pgid: 971, uid: UID, nice: 17, stat: "SN", lstart: "Sat Nov 28 12:31:00 2026", comm: "/System/Library/Frameworks/CoreServices.framework/mdworker_shared", coalition: OTHER },
      { pid: 972, ppid: 1, pgid: 972, uid: UID, nice: LANE_NICE, stat: "SN", lstart: "Sat Nov 28 12:32:00 2026", comm: "/bin/sleep", coalition: OTHER },
      { pid: 973, ppid: 1, pgid: 973, uid: UID, nice: LANE_NICE + 1, stat: "SN", lstart: "Sat Nov 28 12:33:00 2026", comm: "/bin/sleep", coalition: OTHER },
    ]);
    const procs = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, start: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) }]);
    expect(await procs.prove("polaris")).toEqual({ ok: true, stopped: [900] });
    expect(t.sent).toEqual(["SIGSTOP 900", "SIGKILL 900"]);
    expect(r.record("polaris")).toBeNull();
  });

  it("r11 fail closed: an entry recorded before r11 (no coalition), or a candidate whose coalition the kernel does not report, narrows nothing: every adopted process of this uid at or above the tag holds the proof, named, never signalled", async () => {
    const r = rig();
    const t = table(r.root, [
      ...machine(),
      { pid: 972, ppid: 1, pgid: 972, uid: UID, nice: LANE_NICE, stat: "SN", lstart: "Sat Nov 28 12:32:00 2026", comm: "/bin/sleep", coalition: OTHER },
      { pid: 974, ppid: 1, pgid: 974, uid: UID, nice: LANE_NICE + 2, stat: "SN", lstart: "Sat Nov 28 12:34:00 2026", comm: "/bin/sleep" },
    ]);
    const legacy = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: t.coalition });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, start: "Sat Nov 28 12:00:00 2026" }]);
    expect(await legacy.ended("polaris", "L1", "child")).toBe(false);
    const proof = await legacy.prove("polaris");
    expect(proof.ok ? [] : proof.candidates.map((orphan) => orphan.pid)).toEqual([972, 974]);
    const blind = new LaneProcs({ dir: r.dir, log: () => undefined, killMs: 200, ps: t.ps, signal: t.signal, coalition: (pid) => (pid === process.pid ? BigInt(HOST_COALITION) : null) });
    r.write("polaris", [{ launchId: "L1", role: "child", at: "2026-11-28T12:00:00.000Z", pid: 900, start: "Sat Nov 28 12:00:00 2026", coalition: String(HOST_COALITION) }]);
    const unread = await blind.prove("polaris");
    expect(unread.ok ? [] : unread.candidates.map((orphan) => orphan.pid)).toEqual([972, 974]);
    expect(t.sent).toEqual([]);
  });

  it("Sol r11 (a bystander record masks a live worker): lane work double-forked out of the tree, and a usable-looking .procs/nova.json naming that same worker by pid and start time: `ended` refuses, the proof refuses naming it, the clearance is refused while it runs; nothing signals it; once it is seen gone the clearance passes", async () => {
    const sent: string[] = [];
    const r = rig({ signal: (pid, signal) => sent.push(`${signal} ${String(pid)}`) });
    const procs = r.procs();
    closeSync(procs.intent("polaris", "L1", "child").fd);
    const [leader, escaped] = await escaping(r.root, false);
    procs.spawned("polaris", "L1", "child", leader);
    await until(() => !alive(leader));
    // Nova has no lane, no marker, no ledger entry: only this record, naming Polaris's worker.
    r.write("nova", [{ launchId: "N1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: escaped, start: lstart(escaped), token: "0123456789abcdef0123456789abcdef" }]);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    const refused = await r.procs().prove("polaris");
    expect(refused.ok ? [] : refused.candidates.map((orphan) => orphan.pid)).toEqual([escaped]);
    expect(r.record("polaris")).toHaveLength(1);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(escaped)} (`) });
    expect(alive(escaped)).toBe(true);
    expect(sent).toEqual([]);
    process.kill(escaped, "SIGKILL");
    await until(() => !alive(escaped));
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(sent).toEqual([]);
  });

  it("Astra / Sol r11 (a lower-priority worker): a shell at the lane tag starts a housekeeping sleep one increment lower in priority (nice tag+1), adopted by launchd, and exits 0: `ended` refuses, the proof refuses naming it, the clearance is refused while it runs; the kernel reports the sleep in the host's coalition; nothing signals it", async () => {
    const sent: string[] = [];
    const r = rig({ signal: (pid, signal) => sent.push(`${signal} ${String(pid)}`) });
    const procs = r.procs();
    closeSync(procs.intent("polaris", "L1", "child").fd);
    const pidfile = join(r.root, "lower.pid");
    const shell = spawn("/usr/bin/nice", ["-n", String(procs.increment()), "/bin/sh", "-c", `(/usr/bin/nice -n 1 /bin/sleep 60 </dev/null >/dev/null 2>&1 & echo $! > '${pidfile}'); exit 0`], { detached: true, stdio: "ignore" });
    pids.push(shell.pid as number);
    procs.spawned("polaris", "L1", "child", shell.pid as number);
    await until(() => existsSync(pidfile) && readFileSync(pidfile, "utf8").trim() !== "");
    const worker = Number(readFileSync(pidfile, "utf8"));
    pids.push(worker);
    await until(() => !alive(shell.pid as number) && ppidOf(worker) === 1);
    expect(Number(execFileSync("/bin/ps", ["-o", "nice=", "-p", String(worker)], { encoding: "utf8" }).trim())).toBe(TAG + 1);
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    const refused = await r.procs().prove("polaris");
    expect(refused.ok ? [] : refused.candidates.map((orphan) => orphan.pid)).toEqual([worker]);
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(worker)} (`) });
    expect(alive(worker)).toBe(true);
    expect(sent).toEqual([]);
    expect(r.record("polaris")?.[0]?.coalition).toBe(String(kernelCoalition(process.pid)));
    expect(kernelCoalition(worker)).toBe(kernelCoalition(process.pid));
  });

  it("r11 fail closed (the tag not applied: a sandbox refused setpriority, `nice` warned and exec'd anyway): a spawn found running below the tag is killed at once and its entry marked untagged; `ended` refuses, the proof refuses, and the clearance refuses for good, naming the record file", async () => {
    const r = rig();
    const procs = r.procs();
    closeSync(procs.intent("polaris", "L1", "child").fd);
    const plain = spawn("/bin/sleep", ["60"], { detached: true, stdio: "ignore" });
    pids.push(plain.pid as number);
    procs.spawned("polaris", "L1", "child", plain.pid as number);
    await until(() => r.record("polaris")?.[0]?.untagged !== undefined);
    await until(() => !alive(plain.pid as number));
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(await r.procs().prove("polaris")).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining(join(r.dir, "polaris.json")) });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
  });

  it("Sol r10 B3: lane work double-forked out of the tree (launchd's child, its own group and session, a platform binary nobody can read) while the leader still runs: the proof reaps the leader but refuses, names the escaped sleep and never signals it; the clearance is refused while it runs and passes once it is seen gone", async () => {
    const sent: string[] = [];
    const r = rig({
      signal: (pid, signal) => {
        sent.push(`${signal} ${String(pid)}`);
        process.kill(pid, signal);
      },
    });
    const [leader, escaped] = await escaping(r.root, true);
    expect(execFileSync("/bin/ps", ["-o", "ppid=,pgid=", "-p", String(escaped)], { encoding: "utf8" }).trim().split(/\s+/).map(Number)).toEqual([1, escaped]);
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: leader, start: lstart(leader), token: "0123456789abcdef0123456789abcdef", coalition: here() }]);
    const proof = await r.procs().prove("polaris");
    expect(proof).toMatchObject({ ok: false, unaccounted: ["L1.child"] });
    expect(proof.ok ? [] : proof.candidates.map((orphan) => orphan.pid)).toEqual([escaped]);
    expect([alive(leader), alive(escaped)]).toEqual([false, true]);
    expect(sent.filter((line) => line.endsWith(` ${String(escaped)}`))).toEqual([]);
    expect(r.record("polaris")).toHaveLength(1);
    const early = await r.procs().attest("polaris");
    expect(early).toMatchObject({ ok: false, reason: expect.stringContaining(`${String(escaped)} (`) });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    // The operator stops it; the test sees it gone before the clearance.
    process.kill(escaped, "SIGKILL");
    await until(() => !alive(escaped));
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: true, attested: ["L1.child"] });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true, stopped: [] });
    expect(sent.filter((line) => line.endsWith(` ${String(escaped)}`))).toEqual([]);
  });

  it("Sol/Astra r10 B3 (late close): lane work a process leaves outside its tree just before it exits keeps its entry open: `ended` refuses, the next proof names it, nothing signals it", async () => {
    const sent: string[] = [];
    const r = rig({ signal: (pid, signal) => sent.push(`${signal} ${String(pid)}`) });
    const procs = r.procs();
    closeSync(procs.intent("polaris", "L1", "child").fd);
    const [leader, escaped] = await escaping(r.root, false);
    procs.spawned("polaris", "L1", "child", leader);
    await until(() => !alive(leader));
    // Its spawning host saw it exit after an orderly close: the record of its end is refused.
    expect(await procs.ended("polaris", "L1", "child")).toBe(false);
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    const refused = await r.procs().prove("polaris");
    expect(refused.ok).toBe(false);
    expect(refused.ok ? [] : refused.candidates.map((orphan) => orphan.pid)).toEqual([escaped]);
    expect(alive(escaped)).toBe(true);
    expect(sent).toEqual([]);
  });

  it("r10 E3: a host at or above the lane tag starts nothing (its own processes could not be told from lane work); below it, the increment reaches the tag", () => {
    const r = rig();
    expect(() => new LaneProcs({ dir: r.dir, log: () => undefined, nice: 0 }).increment()).toThrow(/not below the lane tag/);
    expect(new LaneProcs({ dir: r.dir, log: () => undefined, nice: TAG }).increment()).toBe(TAG);
  });

  it("attest: refused while nothing is unaccounted or ps fails; for unaccounted entries alone, with no lane work left in the listing, it marks them ended (attestedAt) and signals nothing; another program's orphan is no lane work; the next proof is ok", async () => {
    const sent: string[] = [];
    const r = rig({ signal: (pid, signal) => sent.push(`${signal} ${String(pid)}`) });
    expect(await r.procs().attest("polaris")).toMatchObject({ ok: false });
    const [leader, member] = await leaderless();
    r.write("polaris", [{ launchId: "L1", role: "child", at: new Date(Date.now() - 60_000).toISOString(), pid: leader, start: "Thu Jan  1 00:00:00 2015", coalition: here() }]);
    const noPs = new LaneProcs({ dir: r.dir, log: () => undefined, ps: "/usr/bin/false" });
    expect(await noPs.attest("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("ps failed") });
    expect(r.record("polaris")?.[0]?.ended).toBeUndefined();
    expect(await r.procs().attest("polaris")).toEqual({ ok: true, attested: ["L1.child"] });
    expect(r.record("polaris")?.[0]).toMatchObject({ ended: expect.any(String), attestedAt: expect.any(String) });
    expect(await r.procs().prove("polaris")).toEqual({ ok: true, stopped: [] });
    expect(sent).toEqual([]);
    expect(alive(member)).toBe(true);
  });

  it("refuses when it cannot tell: ps fails, the record does not parse, a tree that will not stop, or one that outlives SIGKILL; nothing is dropped from the record", async () => {
    const live = sleeper();
    const entry = { launchId: "L1", role: "child", at: new Date().toISOString(), pid: live.pid, start: lstart(live.pid as number) };

    const noPs = rig({ ps: "/usr/bin/false" });
    noPs.write("polaris", [entry]);
    expect(await noPs.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("ps failed") });
    expect(noPs.record("polaris")).toHaveLength(1);

    const corrupt = rig();
    writeFileSync(join(corrupt.dir, "polaris.json"), "{corrupt");
    expect(await corrupt.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("does not parse") });

    const dropped: string[] = [];
    const frozenNot = rig({ signal: (pid, signal) => dropped.push(`${signal} ${String(pid)}`) });
    frozenNot.write("polaris", [entry]);
    expect(await frozenNot.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("did not hold still") });
    expect(new Set(dropped)).toEqual(new Set([`SIGSTOP ${String(live.pid)}`]));
    expect(frozenNot.record("polaris")).toHaveLength(1);

    const killed: string[] = [];
    const stubborn = rig({
      signal: (pid, signal) => {
        killed.push(`${signal} ${String(pid)}`);
        if (signal !== "SIGKILL") process.kill(pid, signal);
      },
    });
    stubborn.write("polaris", [entry]);
    expect(await stubborn.procs().prove("polaris")).toMatchObject({ ok: false, reason: expect.stringContaining("still run after SIGKILL") });
    expect(killed).toEqual([`SIGSTOP ${String(live.pid)}`, `SIGKILL ${String(live.pid)}`]);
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
