// The record of every process the host starts for a managed lane (C2): the `omp --mode rpc-ui` child and
// each seed (`recap.ts`), each spawned as the leader of its own process group. Record-then-spawn: before a
// spawn its entry is written (fsync'd) to `<sessionsRoot>/.procs/<id>.json` and a tag file is opened that
// the spawned process inherits as fd 3; right after the spawn its pid (= its group id) is written, then its
// start time (`ps -o lstart=`). A host that dies at any point leaves either an entry with the identity, or
// an intent whose process (if it started) still holds the tag file, which `lsof` names.
//
// `prove(id)` is the only way an entry leaves the record: every recorded group must be seen gone. It reaps
// what still runs (SIGTERM to the group, a bounded wait, SIGKILL, a bounded wait, a fresh look) and refuses
// when it cannot tell: `ps` or `lsof` failed, the record does not parse, a member of a group whose leader is
// gone started before that leader, the group would include the host, or something outlived SIGKILL. It never
// signals a pid whose start time differs from the record (a recycled pid; its group is then someone else's).
// A group whose leader is gone is still ours while it has members: the kernel never hands out a pid that is
// in use as a process-group or session id (xnu `bsd/kern/kern_fork.c`, the "Find an unused PID" loop).
//
// The record lives outside every lane dir (`.procs` is no assistant id), so writing it never makes a lane
// dir look newer than a hand-back (the rollover job and `holdOrphans` read lane-dir mtimes).
//
// Limits: a descendant that leaves the group (setsid, setpgid) is not found. Process environments are not
// readable for other processes on macOS (`ps -E` and KERN_PROCARGS2 omit them), so an environment tag could
// not find it either; the tag file only finds the leader that inherited it.

import { execFile } from "node:child_process";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";

export type ProcRole = "child" | "seed";

/** One process the host started for a lane: `pid`/`pgid`/`start` are absent until known (an intent). */
export interface ProcEntry {
  readonly launchId: string;
  readonly role: ProcRole;
  /** When the entry was written (ISO). */
  readonly at: string;
  readonly pid?: number;
  readonly pgid?: number;
  /** `ps -o lstart=` of `pid` (C locale). */
  readonly start?: string;
}

export interface LaneProcsDeps {
  /** `<sessionsRoot>/.procs`. */
  readonly dir: string;
  readonly log: (line: string) => void;
  /** Test seams: the `ps` and `lsof` executables, how a signal is sent, and the reap's two waits. */
  readonly ps?: string;
  readonly lsof?: string;
  readonly signal?: (target: number, signal: "SIGTERM" | "SIGKILL") => void;
  readonly termMs?: number;
  readonly killMs?: number;
}

/** `ok`: nothing the host recorded for the lane still runs (`stopped`: what this proof had to signal). */
export type Proof = { readonly ok: true; readonly stopped: readonly number[] } | { readonly ok: false; readonly reason: string };

/** The reap's waits: SIGTERM to SIGKILL, SIGKILL to the last look (the close ladder's 3 s and 2 s). */
export const REAP_TERM_MS = 3_000;
export const REAP_KILL_MS = 2_000;
const POLL_MS = 100;
const TOOL_MS = 5_000;

interface Row {
  readonly pid: number;
  readonly pgid: number;
  readonly stat: string;
  readonly start: string;
}

const key = (entry: { readonly launchId: string; readonly role: ProcRole }): string => `${entry.launchId}.${entry.role}`;

export class LaneProcs {
  private readonly chains = new Map<string, Promise<unknown>>();

  constructor(private readonly deps: LaneProcsDeps) {}

  private file(id: string): string {
    return join(this.deps.dir, `${id}.json`);
  }

  private tag(id: string, entry: { readonly launchId: string; readonly role: ProcRole }): string {
    return join(this.deps.dir, `${id}.${key(entry)}.tag`);
  }

  /** Ids with a record on disk (each may have entries to prove). */
  ids(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.deps.dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    return names.flatMap((name) => (/^[a-z0-9][a-z0-9-]*\.json$/.test(name) ? [name.slice(0, -".json".length)] : []));
  }

  private read(id: string): { readonly ok: true; readonly entries: ProcEntry[] } | { readonly ok: false; readonly reason: string } {
    let text: string;
    try {
      text = readFileSync(this.file(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return { ok: true, entries: [] };
      return { ok: false, reason: `${this.file(id)} is unreadable (${(error as Error).message})` };
    }
    try {
      const parsed = JSON.parse(text) as { v?: unknown; procs?: unknown };
      if (parsed.v !== 1 || !Array.isArray(parsed.procs)) throw new Error("not a v1 record");
      const raw = parsed.procs as { launchId?: unknown; role?: unknown; pid?: unknown; start?: unknown }[];
      for (const entry of raw)
        if (
          typeof entry.launchId !== "string" ||
          (entry.role !== "child" && entry.role !== "seed") ||
          (entry.pid !== undefined && !Number.isInteger(entry.pid)) ||
          (entry.start !== undefined && typeof entry.start !== "string")
        )
          throw new Error("an entry is malformed");
      return { ok: true, entries: raw as ProcEntry[] };
    } catch (error) {
      return { ok: false, reason: `${this.file(id)} does not parse (${(error as Error).message})` };
    }
  }

  /** The record as `entries` (none: the file is removed); tmp + fsync + rename + dir fsync. Throws when it cannot. */
  private write(id: string, entries: readonly ProcEntry[]): void {
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    const file = this.file(id);
    if (entries.length === 0) rmSync(file, { force: true });
    else {
      const tmp = `${file}.${String(process.pid)}.tmp`;
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeFileSync(fd, `${JSON.stringify({ v: 1, procs: entries })}\n`);
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, file);
    }
    const dir = openSync(this.deps.dir, "r");
    try {
      fsyncSync(dir);
    } finally {
      closeSync(dir);
    }
  }

  /** Read-modify-write with no await in between, so concurrent updates on the host loop never lose an entry. */
  private update(id: string, change: (entries: ProcEntry[]) => ProcEntry[]): void {
    const read = this.read(id);
    if (!read.ok) throw new Error(read.reason);
    this.write(id, change(read.entries));
  }

  /**
   * Before a spawn: the entry is durable and the tag file open. The caller passes `fd` to the spawned
   * process (its fd 3) and closes its own copy after the spawn. Throws (nothing recorded) when it cannot.
   */
  intent(id: string, launchId: string, role: ProcRole): { readonly fd: number } {
    const entry: ProcEntry = { launchId, role, at: new Date().toISOString() };
    this.update(id, (entries) => [...entries.filter((other) => key(other) !== key(entry)), entry]);
    return { fd: openSync(this.tag(id, entry), constants.O_RDONLY | constants.O_CREAT, 0o600) };
  }

  /** Right after the spawn: pid and group now (durable), the start time once `ps` reports it. A failed write is logged: the intent still finds it. */
  spawned(id: string, launchId: string, role: ProcRole, pid: number): void {
    const match = (entry: ProcEntry): boolean => entry.launchId === launchId && entry.role === role;
    try {
      this.update(id, (entries) => entries.map((entry) => (match(entry) ? { ...entry, pid, pgid: pid } : entry)));
    } catch (error) {
      this.deps.log(`assistant ${id}: could not record ${role} pid ${String(pid)} (${(error as Error).message}); its tag file still names it`);
      return;
    }
    void this.ps(["-o", "lstart=", "-p", String(pid)])
      .then((out) => {
        const start = out.trim();
        if (start === "") return;
        this.update(id, (entries) => entries.map((entry) => (match(entry) && entry.pid === pid ? { ...entry, start } : entry)));
      })
      .catch((error: unknown) => {
        this.deps.log(`assistant ${id}: start time of ${role} ${String(pid)} not recorded (${(error as Error).message})`);
      });
  }

  /** The spawn threw: no process exists for this intent. */
  forget(id: string, launchId: string, role: ProcRole): void {
    try {
      this.update(id, (entries) => entries.filter((entry) => !(entry.launchId === launchId && entry.role === role)));
      rmSync(this.tag(id, { launchId, role }), { force: true });
    } catch (error) {
      this.deps.log(`assistant ${id}: could not drop the intent of ${role} ${launchId} (${(error as Error).message}); the next proof clears it`);
    }
  }

  /** Every recorded process of `id` seen gone (reaped if need be), or why that cannot be proven. One proof per lane at a time. */
  prove(id: string): Promise<Proof> {
    const run = (this.chains.get(id) ?? Promise.resolve()).then(() => this.proveNow(id));
    this.chains.set(
      id,
      run.catch(() => undefined),
    );
    return run;
  }

  private async proveNow(id: string): Promise<Proof> {
    try {
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason };
      const entries = read.entries;
      if (entries.length === 0) return { ok: true, stopped: [] };
      const stopped = new Set<number>();
      for (const signal of ["SIGTERM", "SIGKILL", null] as const) {
        const found = await this.members(id, entries);
        if ("reason" in found) return { ok: false, reason: found.reason };
        if (found.pids.length === 0) {
          this.update(id, (now) => now.filter((entry) => !entries.some((proven) => key(proven) === key(entry))));
          for (const entry of entries) rmSync(this.tag(id, entry), { force: true });
          return { ok: true, stopped: [...stopped] };
        }
        if (signal === null) return { ok: false, reason: `process${found.pids.length === 1 ? "" : "es"} ${found.pids.join(", ")} still run after SIGKILL` };
        for (const pgid of found.groups) this.send(-pgid, signal);
        for (const pid of found.loners) this.send(pid, signal);
        for (const pid of found.pids) stopped.add(pid);
        await this.waitGone(found.pids, signal === "SIGTERM" ? (this.deps.termMs ?? REAP_TERM_MS) : (this.deps.killMs ?? REAP_KILL_MS));
      }
      throw new Error("the reap ended without a verdict");
    } catch (error) {
      return { ok: false, reason: (error as Error).message };
    }
  }

  private send(target: number, signal: "SIGTERM" | "SIGKILL"): void {
    try {
      if (this.deps.signal === undefined) process.kill(target, signal);
      else this.deps.signal(target, signal);
    } catch (error) {
      // ESRCH: gone meanwhile; anything else shows up as still running on the next look.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") this.deps.log(`lane procs: ${signal} to ${String(target)} failed: ${(error as Error).message}`);
    }
  }

  private async waitGone(pids: readonly number[], ms: number): Promise<void> {
    const until = performance.now() + ms;
    while (performance.now() < until) {
      await sleep(POLL_MS);
      const rows = await this.rows().catch(() => null);
      if (rows !== null && pids.every((pid) => !live(rows.get(pid)))) return;
    }
  }

  /**
   * What of `entries` still runs: groups to signal (a verified leader's, or a leaderless one whose members all
   * started after the recorded leader) and lone tag holders outside their own group; or why it cannot be told.
   */
  private async members(id: string, entries: readonly ProcEntry[]): Promise<{ groups: number[]; loners: number[]; pids: number[] } | { reason: string }> {
    const rows = await this.rows();
    const host = rows.get(process.pid)?.pgid;
    const groups = new Set<number>();
    const loners = new Set<number>();
    for (const entry of entries) {
      const pid = entry.pid;
      if (entry.start === undefined) {
        // An intent, or a pid whose start time was never written: who holds its tag file is who it is.
        const holders = await this.holders(this.tag(id, entry));
        for (const holder of holders) {
          const row = rows.get(holder);
          // The host holds a tag only between an intent and its spawn: never its own target.
          if (row === undefined || holder === process.pid) continue;
          if (row.pgid === holder) groups.add(holder);
          else loners.add(holder);
        }
        // A recorded pid that runs without the tag is a recycled one: not ours.
        if (pid === undefined || holders.includes(pid) || rows.has(pid)) continue;
      }
      if (pid === undefined) continue;
      const pgid = entry.pgid ?? pid;
      const leader = rows.get(pid);
      if (leader !== undefined) {
        // A recycled pid: our group ended before it was handed out again; whatever runs as it is not ours.
        if (leader.start !== entry.start) continue;
        groups.add(pgid);
        continue;
      }
      // The leader is gone; its group lives on only while it has members (its id is not handed out meanwhile).
      const left = [...rows.values()].filter((row) => row.pgid === pgid && live(row));
      if (left.length === 0) continue;
      const recordedStart = entry.start;
      const before = recordedStart === undefined ? [] : left.filter((row) => Date.parse(row.start) < Date.parse(recordedStart));
      if (before.length > 0) return { reason: `group ${String(pgid)} has members (${before.map((row) => row.pid).join(", ")}) that started before its recorded leader; not ours, so it cannot be proven gone` };
      groups.add(pgid);
    }
    if (host !== undefined && groups.has(host)) return { reason: `a recorded group is the host's own (${String(host)})` };
    const pids = [...rows.values()].filter((row) => live(row) && (groups.has(row.pgid) || loners.has(row.pid))).map((row) => row.pid);
    return { groups: [...groups], loners: [...loners], pids };
  }

  /** Every process (pid, group, state, start); rejects when `ps` cannot say. */
  private async rows(): Promise<Map<number, Row>> {
    const out = await this.ps(["-A", "-o", "pid=,pgid=,stat=,lstart="]);
    const rows = new Map<number, Row>();
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 8) continue;
      const [pid, pgid, stat, ...start] = parts as [string, string, string, ...string[]];
      rows.set(Number(pid), { pid: Number(pid), pgid: Number(pgid), stat, start: start.join(" ") });
    }
    if (rows.size === 0) throw new Error("ps listed no processes");
    return rows;
  }

  private ps(args: string[]): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    const env: Record<string, string> = { LC_ALL: "C" };
    if (process.env["TZ"] !== undefined) env["TZ"] = process.env["TZ"];
    execFile(this.deps.ps ?? "/bin/ps", args, { env, timeout: TOOL_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      // `ps -p` of a pid that is gone exits 1 with nothing: no start time, not a failure of the listing.
      if (error !== null && !(args.includes("-p") && stdout === "")) reject(new Error(`ps failed (${error.message.split("\n")[0] ?? ""})`));
      else resolve(stdout);
    });
    return promise;
  }

  /** Pids holding `file` open (`lsof -t`); none when nothing does; rejects when lsof cannot say. */
  private holders(file: string): Promise<number[]> {
    const { promise, resolve, reject } = Promise.withResolvers<number[]>();
    execFile(this.deps.lsof ?? "/usr/sbin/lsof", ["-t", "--", file], { timeout: TOOL_MS, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
      const pids = stdout
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line !== "");
      if (pids.some((pid) => !/^\d+$/.test(pid))) reject(new Error(`lsof answered ${JSON.stringify(stdout.slice(0, 120))}`));
      else if (error === null) resolve(pids.map(Number));
      // lsof exits 1 with nothing on either stream when no process has the file open (or it does not exist).
      else if (error.code === 1 && stdout === "" && stderr.trim() === "") resolve([]);
      else reject(new Error(`lsof on ${file} failed (${error.killed ? "no answer in time" : stderr.trim().slice(0, 200) || error.message})`));
    });
    return promise;
  }
}

/** A process that can still run: listed and not a zombie. */
function live(row: Row | undefined): boolean {
  return row !== undefined && !row.stat.startsWith("Z");
}
