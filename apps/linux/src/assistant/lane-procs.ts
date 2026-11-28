// The record of every process the host starts for a managed lane (D1): the `omp --mode rpc-ui` child and
// each seed (`recap.ts`). Record-then-spawn: before a spawn its entry is written (fsync'd) to
// `<sessionsRoot>/.procs/<id>.json` and a tag file is opened that the spawned process inherits as fd 3;
// right after the spawn its pid is written. Who the process is comes from the process itself (r12): its
// launcher (`launcher()`) writes its birth record (its pid, nice and `ps -o lstart=`) to the tag file before
// it execs anything of the lane, and the host copies it into the entry (`born`) when it first reads it. A
// host that dies at any point leaves an entry whose process (if it ran anything) has written its birth record.
//
// Nothing here signals anything (r13). The host's only signal authority is its spawn handles (`signalOwn`,
// `agents/omp-rpc.ts`): its own direct child, and only while that child is unreaped. Never the child's process
// group (r14, Astra r14 1): a group is no ownership, since a daemon the child started in it can run a worker for
// another client there. A listing, a pid, a start time, a coalition, a process group, an environment or a record
// only names candidates and holds the lane, never grounds for a signal: a pid read in a listing may be another
// process's by the time a signal names it, and no check closes that gap. What it costs: whatever the child leaves
// behind (what stays in its group after it exits; work that left the group: omp's shell puts each external in its
// own session, a double fork), a child left running by a host that died, and a recycled pid all hold the lane,
// named, for the operator to stop by hand or to keep (below).
//
// `prove(id)` is `ok` only when every entry is accounted for: marked `ended`, with its birth record. `ended` is
// written only by the host that spawned the process, from its own spawn handle seeing the exit and a listing
// that shows no lane work left (below), or by the operator's `attest`. Anything else holds, nothing signalled: a
// recorded leader listed alive (its birth pid and start: no spawn handle of this host), a leader gone with no
// recorded end (a crash, a stop from outside), a recycled pid, an entry with no birth record (r12: its launch
// refused itself below the tag, was stopped before its check, never started, or was recorded by a host before
// r12; such an entry's `ended` is no evidence either, r13). The operator clears gone leaders with `attest`
// (`relay-host assistant lane-procs-checked`) once the listing shows no lane work left; an entry with no birth
// record only by hand.
//
// The operator's keep (r14, Astra r14 2): a named process the operator found to be positively not the lane's work
// (another client's job, a shared daemon serving others, an unrelated program at the tag) need not be stopped or
// waited for. `attest` with `keep` (its pids and one reason) accepts it only for processes that listing names at
// that moment, never for a recorded leader, and only when nothing else is named. Each keep is appended to
// `<id>.kept.jsonl` (pid, start, command, pgid, reason, time: the audit, never rewritten) and from then on that
// process (that pid with that start time) is no candidate of the lane while it runs, so the backout's own seed and
// proof pass beside it. A keep never signals, and is never inferred: only the operator writes one.
//
// The record lives outside every lane dir (`.procs` is no assistant id), so writing it never makes a lane
// dir look newer than a hand-back (the rollover job and `holdOrphans` read lane-dir mtimes).
//
// Every recorded process is spawned with `RELAY_LANE_PROC=<token>` (a random token per entry, written in the
// intent), which omp passes to every external and every external passes on: the operator's by-hand check finds
// lane work by it. The host reads no environment (r13: a `ps -E` line is text, no identity).
//
// The lane tag (r10 E3, r12): every recorded process is started at nice `LANE_NICE`, the host itself below it.
// Every process it starts inherits that nice through fork, exec, setsid and being adopted by launchd, and no
// process of this uid can lower it again (`setpriority` needs root); it can only raise it. The process tags itself
// and checks itself before it runs anything of the lane (`launcher()`): `/usr/bin/nice` sets the tag and execs
// `/bin/dash`, still the same pid, which reads its own nice; below the tag (a sandbox that refused `setpriority`:
// `nice` warns and execs anyway) it exits `LAUNCH_REFUSED` having run nothing, with no birth record. So a birth
// record is the process's own word that everything it starts carries the tag; nothing of the lane ever ran
// untagged.
// The host's coalition (r11): macOS puts every process in the resource coalition of whoever started it,
// through fork, exec, setsid and being adopted by launchd, and only root can spawn into another one
// (`posix_spawnattr_setcoalition_np` as this uid: EPERM). The host is its launchd job's coalition member, so
// all lane work, wherever it now hangs, is in the coalition the entry recorded at its intent.
// So lane work that left the tree is a process of this uid adopted by launchd (ppid 1), in the entry's
// coalition, at the lane tag **or above**: a **stray**. Every one of those facts is the kernel's, none can be
// undone by the process, and no record names an exception (r11: another id's `.procs` record exempts nothing).
// No clock decides (r13: the r12 born-before exemption is gone; a wall clock can step back): in the host's
// coalition only lane work runs at the tag (the host and its other children run below it; another assistant's
// work is in herdr's coalition), so an older stray is earlier lane work and holds too.
// What stays in a recorded leader's group (r14): every live process whose process group id is the leader's birth
// pid, whatever its parent, nice, coalition or uid (a worker a daemon in the group started for another client has
// the daemon as its parent: no stray). While a group has a member the kernel gives its id to no new process, so
// this is the leader's group, or (only once the leader and every member are gone and its pid was reused) a later
// process's group: named either way, never signalled. Since the host signals only the leader, these are what a
// close leaves when they do not exit with it.
// Any stray or group member makes the proof and `ended` refuse: it is named, never signalled, and the operator's
// clearance is refused while one runs unless the operator keeps it. Being named is no ownership: the operator stops
// only what is positively the lane's work and keeps only what is positively not.
// What the Mini runs for itself is in other coalitions (mdbulkimport 17, an app's own jobs) or below the tag (the
// host's own coalition: RelayHost, its XPC service, dns-sd, the voice workers, at 0) and is never a candidate.
// When a coalition cannot be read (an entry from a host before r11, a platform without them) the coalition
// narrows nothing: every adopted process of this uid at or above the tag is a stray.
// Residual: work handed to launchd or another daemon (`open`, `launchctl`, XPC) runs in that job's coalition
// at its priority, and is not seen.

import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { closeSync, constants, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { getPriority } from "node:os";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import type * as BunFfiModule from "bun:ffi";

type BunFfi = typeof BunFfiModule;

export type ProcRole = "child" | "seed";

/** One process the host started for a lane: `pid`/`born` are absent until known (an intent). */
export interface ProcEntry {
  readonly launchId: string;
  readonly role: ProcRole;
  /** When the entry was written (ISO). */
  readonly at: string;
  readonly pid?: number;
  /** `ps -o lstart=` of `pid` as the process reported it itself before its exec (its birth record, r12; C locale, UTC, whitespace collapsed). */
  readonly born?: string;
  /** A start time a host before r12 read with `ps` after the spawn: no identity (that pid may already have been another process's). */
  readonly start?: string;
  /** The value of `RELAY_LANE_PROC` the process was spawned with (absent in records of a base-era host). */
  readonly token?: string;
  /** The host's resource coalition at the intent, which every process the entry started stays in (absent: before r11). */
  readonly coalition?: string;
  /** When the spawning host saw it exit after an orderly close (or the operator cleared it, `attestedAt`), ISO. */
  readonly ended?: string;
  /** The operator's clearance (`attest`): its leader was gone and a listing showed no lane work left (no stray, no live recorded leader). */
  readonly attestedAt?: string;
}

/** The environment variable every recorded process (and all it starts) carries its entry's token in. */
export const LANE_PROC_ENV = "RELAY_LANE_PROC";

/** The lane tag (r10 E3): the nice every recorded process is started at; nothing of this uid can lower it. */
export const LANE_NICE = 3;

/** The exit status of a launch that refused itself before running anything of the lane (`launcher()`, r12). */
export const LAUNCH_REFUSED = 125;

export interface LaneProcsDeps {
  /** `<sessionsRoot>/.procs`. */
  readonly dir: string;
  readonly log: (line: string) => void;
  /** Test seams: the `ps` executable, how long `ended` waits for lane work to leave the listing (default `SETTLE_MS`), the lane tag (default `LANE_NICE`), a pid's coalition (default `coalitionOf`). */
  readonly ps?: string;
  readonly settleMs?: number;
  readonly nice?: number;
  readonly coalition?: (pid: number) => bigint | null;
}

/** A process the refusal names for the operator to look at (never signalled). */
export interface Orphan {
  readonly pid: number;
  readonly pgid: number;
  readonly start: string;
  readonly command: string;
}

/** The operator's keep (r14): named processes positively not the lane's work, left running; `reason` is required. */
export interface Keep {
  readonly pids: readonly number[];
  readonly reason: string;
}

/**
 * `ok`: every entry of the lane is accounted for (ended, with its birth record). Otherwise why; `unaccounted`
 * (entry keys): the entries not accounted for, which the operator's `attest` may clear once nothing is named.
 */
export type Proof =
  | { readonly ok: true }
  | { readonly ok: false; readonly reason: string; readonly unaccounted?: readonly string[]; readonly candidates: readonly Orphan[] };

/** How long `ended` waits for what the process leaves (its group's members, exiting after it) to leave the listing. */
export const SETTLE_MS = 3_000;
const POLL_MS = 100;
const TOOL_MS = 5_000;
/** The only environment `ps` runs with: the same process always reads the same, whatever the host's locale or zone. */
const PS_ENV = { LC_ALL: "C", TZ: "UTC0" } as const;
/** An entry's token: 128 random bits, hex. */
const TOKEN = /^[0-9a-f]{32}$/;

interface Row {
  readonly pid: number;
  readonly ppid: number;
  readonly pgid: number;
  readonly uid: number;
  /** NaN when `ps` does not print a number for it. */
  readonly nice: number;
  readonly stat: string;
  readonly start: string;
  readonly command: string;
}

type Rows = Map<number, Row>;

const key = (entry: { readonly launchId: string; readonly role: ProcRole }): string => `${entry.launchId}.${entry.role}`;

/** A start time as compared: whitespace collapsed (`ps` pads one-digit days). */
export const normalStart = (start: string): string => start.trim().split(/\s+/).join(" ");

/**
 * The launcher's script (`LaneProcs.launcher`, r12), run by `/bin/dash` as the process `/usr/bin/nice` just tagged
 * (same pid, `$$`): its own nice and start time from `ps` (fd 3 closed for it); below `tag`, or when `ps` or the
 * write fails, exit `LAUNCH_REFUSED` with nothing of the lane run; otherwise its birth record `<pid> <nice>
 * <lstart>` to fd 3, fd 3 closed, and exec of the lane's argv (`"$@"`) with exactly the environment the host
 * composed: dash exports only the PWD it sets itself (the host composes none; `/bin/sh` is bash, which also
 * exports SHLVL), so that is unset first.
 */
function selfCheck(tag: number): string {
  const refused = String(LAUNCH_REFUSED);
  return [
    `t=$(LC_ALL=C TZ=UTC0 /bin/ps -o nice=,lstart= -p $$ 3>&-) || exit ${refused}`,
    'n=${t#"${t%%[! ]*}"}; n=${n%% *}',
    `[ "$n" -ge ${String(tag)} ] 2>/dev/null || { printf 'relay lane: runs at nice %s, below the lane tag ${String(tag)} (setpriority refused?): nothing of the lane was started\\n' "$n" >&2; exit ${refused}; }`,
    `printf '%s %s\\n' $$ "$t" >&3 || exit ${refused}`,
    "exec 3>&-",
    "unset PWD",
    'exec "$@"',
  ].join("\n");
}

export class LaneProcs {
  private readonly chains = new Map<string, Promise<unknown>>();
  /** The lane tag every recorded process is started at. */
  readonly nice: number;

  constructor(private readonly deps: LaneProcsDeps) {
    this.nice = deps.nice ?? LANE_NICE;
  }

  /**
   * The `nice -n` increment that starts a process of this host at the lane tag. Throws when the host itself
   * runs at or above the tag: its other processes could not be told from lane work, so nothing is started.
   */
  increment(): number {
    const own = getPriority();
    if (own >= this.nice) throw new Error(`the host runs at nice ${String(own)}, not below the lane tag ${String(this.nice)}: lane work could not be told apart`);
    return this.nice - own;
  }

  /**
   * The argv prefix every recorded process is started through (r12): the process tags itself
   * (`/usr/bin/nice -n <increment>` execs `/bin/dash`, same pid), checks its own nice, and runs the lane's argv
   * (appended, after `relay-lane` as `$0`) only at the tag or above, after writing its birth record to fd 3
   * (the tag file, then closed: the lane's code never holds it). Otherwise it exits `LAUNCH_REFUSED` having run
   * nothing. Throws as `increment` does.
   */
  launcher(): string[] {
    return ["/usr/bin/nice", "-n", String(this.increment()), "/bin/dash", "-c", selfCheck(this.nice), "relay-lane"];
  }

  private file(id: string): string {
    return join(this.deps.dir, `${id}.json`);
  }

  private tag(id: string, entry: { readonly launchId: string; readonly role: ProcRole }): string {
    return join(this.deps.dir, `${id}.${key(entry)}.tag`);
  }

  /** The operator's keeps of `id` (r14): appended, one JSON line each, never rewritten. */
  private keptFile(id: string): string {
    return join(this.deps.dir, `${id}.kept.jsonl`);
  }

  /** `<pid> <start>` of each process the operator kept for `id`. A line that does not parse keeps nothing (that process holds). */
  private kept(id: string): ReadonlySet<string> {
    let text: string;
    try {
      text = readFileSync(this.keptFile(id), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return new Set();
      throw new Error(`${this.keptFile(id)} is unreadable (${(error as Error).message})`);
    }
    const out = new Set<string>();
    for (const line of text.split("\n")) {
      try {
        const one = JSON.parse(line) as { pid?: unknown; start?: unknown };
        if (Number.isInteger(one.pid) && typeof one.start === "string") out.add(`${String(one.pid)} ${one.start}`);
      } catch {
        // not a keep
      }
    }
    return out;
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

  /** `id`'s record has an entry, or cannot be read: a proof of it would have to look at processes. */
  recorded(id: string): boolean {
    const read = this.read(id);
    return !read.ok || read.entries.length > 0;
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
      const raw = parsed.procs as { launchId?: unknown; role?: unknown; at?: unknown; pid?: unknown; born?: unknown; start?: unknown; token?: unknown; coalition?: unknown; ended?: unknown }[];
      for (const entry of raw)
        if (
          typeof entry.launchId !== "string" ||
          (entry.role !== "child" && entry.role !== "seed") ||
          typeof entry.at !== "string" ||
          (entry.pid !== undefined && !Number.isInteger(entry.pid)) ||
          (entry.born !== undefined && typeof entry.born !== "string") ||
          (entry.start !== undefined && typeof entry.start !== "string") ||
          (entry.token !== undefined && (typeof entry.token !== "string" || !TOKEN.test(entry.token))) ||
          (entry.coalition !== undefined && (typeof entry.coalition !== "string" || !/^[1-9][0-9]*$/.test(entry.coalition))) ||
          (entry.ended !== undefined && typeof entry.ended !== "string")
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

  /** Entries of `keys` leave the record (proven), with their tag files. */
  private drop(id: string, keys: ReadonlySet<string>): void {
    if (keys.size === 0) return;
    this.update(id, (entries) => entries.filter((entry) => !keys.has(key(entry))));
    for (const name of keys) rmSync(join(this.deps.dir, `${id}.${name}.tag`), { force: true });
  }

  /**
   * Before a spawn: the entry, with its token and the host's coalition (which the process will be in), is
   * durable and the tag file open for the process's birth record (`launcher()`). The caller passes `fd` to the
   * spawned process (its fd 3) and `token` in its environment (`LANE_PROC_ENV`), and closes its own copy of
   * `fd` after the spawn. Throws (nothing recorded) when it cannot.
   */
  intent(id: string, launchId: string, role: ProcRole): { readonly fd: number; readonly token: string } {
    const token = randomBytes(16).toString("hex");
    const coalition = this.coalitionOf(process.pid);
    const entry: ProcEntry = { launchId, role, at: new Date().toISOString(), token, ...(coalition === null ? {} : { coalition: String(coalition) }) };
    this.update(id, (entries) => [...entries.filter((other) => key(other) !== key(entry)), entry]);
    return { fd: openSync(this.tag(id, entry), constants.O_WRONLY | constants.O_CREAT | constants.O_TRUNC, 0o600), token };
  }

  /**
   * Right after the spawn: its pid (durable). Nothing is listed or signalled here (r12): a pid read after the
   * spawn may already be another process's; who the process is comes only from its own birth record. A failed
   * write is logged: the birth record still names it.
   */
  spawned(id: string, launchId: string, role: ProcRole, pid: number): void {
    try {
      this.update(id, (entries) => entries.map((entry) => (entry.launchId === launchId && entry.role === role ? { ...entry, pid } : entry)));
    } catch (error) {
      this.deps.log(`assistant ${id}: could not record ${role} pid ${String(pid)} (${(error as Error).message}); its birth record still names it`);
    }
  }

  /**
   * Who `entry`'s process is (r12): the pid and start time it reported itself, at the lane tag or above, before
   * its exec (`born`; read from its tag file and copied into the entry the first time), or why that is unknown:
   * no birth record (its launch refused itself below the tag, was stopped before it wrote one, or never started),
   * a record of a host before r12 (a start time the host read, no identity), or one that names another pid than
   * the spawn's. Unknown is never grounds for a signal, nor for `ended` or a clearance.
   */
  private birth(id: string, entry: ProcEntry): { readonly pid: number; readonly born: string } | { readonly why: string } {
    if (entry.born !== undefined && entry.pid !== undefined) return { pid: entry.pid, born: normalStart(entry.born) };
    let text = "";
    try {
      text = readFileSync(this.tag(id, entry), "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") return { why: `its birth record is unreadable (${(error as Error).message})` };
    }
    const parts = text.trim().split(/\s+/);
    const pid = Number(parts[0]);
    if (parts.length !== 7 || !Number.isInteger(pid) || pid <= 1 || !(Number(parts[1]) >= this.nice))
      return {
        why:
          entry.start !== undefined
            ? "it was recorded by a host before r12 (a start time read after the spawn, not reported by the process): who it is cannot be told"
            : `it has no birth record: it never reported passing its own lane-tag check${entry.pid === undefined ? "" : ` as pid ${String(entry.pid)}`} (it refused itself below the tag before running anything, was stopped before its check, or never started)`,
      };
    if (entry.pid !== undefined && entry.pid !== pid) return { why: `its birth record names pid ${String(pid)}, not the spawned ${String(entry.pid)}: who it is cannot be told` };
    const born = parts.slice(2).join(" ");
    try {
      this.update(id, (entries) => entries.map((other) => (key(other) === key(entry) ? { ...other, pid, born } : other)));
    } catch (error) {
      this.deps.log(`assistant ${id}: the birth of ${key(entry)} (pid ${String(pid)}) could not be copied into the record (${(error as Error).message}); its tag file still has it`);
    }
    return { pid, born };
  }

  /**
   * The spawning host's own handle saw its process exit (after an orderly close, a stop through the handle, or
   * by itself). The entry is marked `ended` (durable) once a listing shows no lane work left: nothing left in its
   * group (r14) and no stray (r10 E3: lane-tagged work adopted by launchd), waiting up to `SETTLE_MS` for what
   * exits after it to leave the listing; a process the operator kept (r14) is no lane work. Not marked (the lane's
   * next proof refuses it) when the process has no birth record (r12: it may have run below the tag, so no listing
   * could show what it left), the listing fails, or something it may have left still runs then: named, never
   * signalled. True once marked.
   */
  async ended(id: string, launchId: string, role: ProcRole): Promise<boolean> {
    const fail = (why: string): false => {
      this.deps.log(`assistant ${id}: ${role} ${launchId} is not recorded as ended (${why}); the lane's next proof refuses it`);
      return false;
    };
    const read = this.read(id);
    if (!read.ok) return fail(read.reason);
    const entry = read.entries.find((other) => other.launchId === launchId && other.role === role);
    if (entry === undefined) return fail("its entry is not in the record");
    const birth = this.birth(id, entry);
    if (!("pid" in birth)) return fail(birth.why);
    try {
      const until = performance.now() + (this.deps.settleMs ?? SETTLE_MS);
      for (;;) {
        const doubt = await this.leftovers(id, [birth.pid], [entry]);
        if (doubt.length === 0) break;
        if (performance.now() >= until) return fail(`a process that may be its work outlived it (in its group, or adopted by launchd at the lane tag) and still runs: ${named(doubt.map(orphan))}; nothing was signalled`);
        await sleep(POLL_MS);
      }
    } catch (error) {
      return fail((error as Error).message);
    }
    const at = new Date().toISOString();
    try {
      this.update(id, (entries) => entries.map((other) => (other.launchId === launchId && other.role === role && other.ended === undefined ? { ...other, ended: at } : other)));
    } catch (error) {
      return fail(`the record could not be written: ${(error as Error).message}`);
    }
    return true;
  }

  /** The spawn threw: no process exists for this intent. */
  forget(id: string, launchId: string, role: ProcRole): void {
    try {
      this.update(id, (entries) => entries.filter((entry) => !(entry.launchId === launchId && entry.role === role)));
      rmSync(this.tag(id, { launchId, role }), { force: true });
    } catch (error) {
      this.deps.log(`assistant ${id}: could not drop the intent of ${role} ${launchId} (${(error as Error).message}); the next proof refuses it`);
    }
  }

  /** Runs `work` after every earlier proof or attestation of `id`: one at a time per lane. */
  private chained<T>(id: string, work: () => Promise<T>): Promise<T> {
    const run = (this.chains.get(id) ?? Promise.resolve()).then(work);
    this.chains.set(
      id,
      run.catch(() => undefined),
    );
    return run;
  }

  /** Every recorded process of `id` accounted for, or why not (nothing signalled either way). One proof per lane at a time. */
  prove(id: string): Promise<Proof> {
    return this.chained(id, () => this.proveNow(id));
  }

  /**
   * The operator's clearance: accepted only when the proof refuses for entries none of which lacks a birth
   * record (r12: what it may have run below the tag no listing can show) **and** its listing names nothing
   * unkept: no recorded leader alive, nothing left in a leader's group, no stray (r10 E3: the stop is seen, not
   * attested). r14: `keep` names processes of that listing the operator found positively not the lane's work; they
   * are left running and recorded (`<id>.kept.jsonl`, with the reason), so they name the lane no longer. A recorded
   * leader is never kept, a pid the listing does not name is refused, and nothing is kept unless the clearance
   * passes. A refusal names what still runs; being named is no ownership. Those entries are then marked `ended`
   * with `attestedAt`. Never signals.
   */
  attest(id: string, keep?: Keep): Promise<{ readonly ok: true; readonly attested: readonly string[]; readonly kept: readonly Orphan[] } | { readonly ok: false; readonly reason: string }> {
    return this.chained(id, async () => {
      const pids = new Set(keep?.pids ?? []);
      if (pids.size > 0 && keep?.reason.trim() === "") return { ok: false, reason: "a keep needs the reason the operator found it is not this lane's work; nothing was kept or signalled" };
      const proof = await this.proveNow(id);
      if (proof.ok) return { ok: false, reason: `nothing is unaccounted for: the lane's processes are proven${pids.size > 0 ? "; nothing was kept" : ""}` };
      if (proof.unaccounted === undefined) return { ok: false, reason: proof.reason };
      const keys = new Set(proof.unaccounted);
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason };
      const births = read.entries.filter((entry) => keys.has(key(entry))).map((entry) => ({ entry, birth: this.birth(id, entry) }));
      const unknown = births.filter(({ birth }) => !("pid" in birth)).map(({ entry }) => key(entry));
      if (unknown.length > 0)
        return {
          ok: false,
          reason: `${unknown.join(", ")} never reported passing ${unknown.length === 1 ? "its" : "their"} own lane-tag check (no birth record), so no listing can show what ${unknown.length === 1 ? "it" : "they"} may have left: the host cannot clear ${unknown.length === 1 ? "it" : "them"} and signalled nothing. Find by hand whether anything of this lane runs (a launch refused below the tag ran nothing: its log says "below the lane tag"), stop only what is positively its work, then remove ${unknown.length === 1 ? "that entry" : "those entries"} from ${this.file(id)}`,
        };
      const own = proof.candidates.filter((one) => pids.has(one.pid) && births.some(({ birth }) => "pid" in birth && birth.pid === one.pid && birth.born === one.start));
      if (own.length > 0)
        return { ok: false, reason: `${named(own)} ${own.length === 1 ? "is" : "are"} this lane's own recorded process (its birth pid and start time): never kept; stop it, then check again. Nothing was kept or signalled` };
      const absent = [...pids].filter((pid) => !proof.candidates.some((one) => one.pid === pid));
      if (absent.length > 0)
        return { ok: false, reason: `--keep ${absent.join(", ")}: no process this check names now (it names ${proof.candidates.length === 0 ? "none" : named(proof.candidates)}); nothing was kept or signalled` };
      const kept = proof.candidates.filter((one) => pids.has(one.pid));
      const left = proof.candidates.filter((one) => !pids.has(one.pid));
      if (left.length > 0)
        return {
          ok: false,
          reason: `a process that may be this lane's work still runs: ${named(left)}; nothing was signalled${kept.length > 0 ? " or kept" : ""}. Being listed is no ownership: stop only what is positively this lane's work (its recorded process, a descendant of it, or carrying its ${LANE_PROC_ENV} token), never another assistant's; keep running only what is positively not (another client's job, a shared daemon, an unrelated program): relay-host assistant lane-procs-checked --agent ${id} --keep <pid> --reason <why>. While any listed process runs unkept, the lane stays held; then check again`,
        };
      const at = new Date().toISOString();
      if (kept.length > 0) this.keep(id, kept, (keep as Keep).reason.trim(), [...keys], at);
      this.update(id, (entries) => entries.map((entry) => (keys.has(key(entry)) ? { ...entry, ended: entry.ended ?? at, attestedAt: at } : entry)));
      return { ok: true, attested: [...keys], kept };
    });
  }

  /** Appends the operator's keeps of `id` (durable) before the clearance that relies on them is written. */
  private keep(id: string, kept: readonly Orphan[], reason: string, entries: readonly string[], at: string): void {
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.keptFile(id), "a", 0o600);
    try {
      writeFileSync(fd, kept.map((one) => `${JSON.stringify({ at, pid: one.pid, start: one.start, pgid: one.pgid, command: one.command, reason, entries })}\n`).join(""));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Each entry accounted for (`ended` with its birth record: dropped from the record), or the lane holds with
   * every other entry named and why, and what may be its work (`leftovers`). Signals nothing: a recorded leader
   * listed alive is no spawn handle of this host (a host that died left it, or its pid is another process's now),
   * so it is named for the operator.
   */
  private async proveNow(id: string): Promise<Proof> {
    try {
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason, candidates: [] };
      const accounted = new Set<string>();
      const running: Row[] = [];
      // Birth pids whose group may still have members: a leader alive, or gone (not one whose pid another process has now: then its group is gone too).
      const leaders: number[] = [];
      const unaccounted: { readonly entry: ProcEntry; readonly why: string }[] = [];
      let rows: Rows | null = null;
      for (const entry of read.entries) {
        const label = `its ${entry.role} of launch ${entry.launchId}`;
        // r12: only the process's own birth record says who it is; r13: without one, a recorded end is no evidence either.
        const birth = this.birth(id, entry);
        if (!("pid" in birth)) {
          unaccounted.push({ entry, why: `${label}: ${birth.why}${entry.ended === undefined ? "" : ` (its end recorded at ${entry.ended} is no evidence without it)`}; nothing was signalled for it` });
          continue;
        }
        if (entry.ended !== undefined) {
          accounted.add(key(entry));
          continue;
        }
        rows ??= await this.rows();
        const row = rows.get(birth.pid);
        if (live(row) && row.start === birth.born) {
          running.push(row);
          leaders.push(birth.pid);
          unaccounted.push({ entry, why: `${label}: pid ${String(birth.pid)} still runs with no recorded end (not signalled: no spawn handle of this host holds it)` });
        } else if (live(row)) unaccounted.push({ entry, why: `${label}: pid ${String(birth.pid)} is now another process (a recycled pid; not signalled)` });
        else {
          leaders.push(birth.pid);
          unaccounted.push({ entry, why: `${label}: pid ${String(birth.pid)} is gone with no recorded end` });
        }
      }
      this.drop(id, accounted);
      if (unaccounted.length === 0) return { ok: true };
      const left = unaccounted.map(({ entry }) => entry);
      const candidates = merged(running.map(orphan), (await this.leftovers(id, leaders, left)).map(orphan));
      return {
        ok: false,
        reason: `${unaccounted.map(({ why }) => why).join("; ")}; candidate orphans: ${candidates.length === 0 ? "none" : named(candidates)}`,
        unaccounted: left.map(key),
        candidates,
      };
    } catch (error) {
      return { ok: false, reason: (error as Error).message, candidates: [] };
    }
  }

  /** Every process (pid, ppid, group, uid, nice, state, normalized start, command); rejects when `ps` cannot say. */
  private async rows(): Promise<Rows> {
    const out = await this.ps(["-A", "-o", "pid=,ppid=,pgid=,uid=,nice=,stat=,lstart=,comm="]);
    const rows: Rows = new Map();
    for (const line of out.split("\n")) {
      const parts = line.trim().split(/\s+/);
      if (parts.length < 11) continue;
      const [pid, ppid, pgid, uid, nice] = parts.slice(0, 5).map(Number) as [number, number, number, number, number];
      if (![pid, ppid, pgid, uid].every(Number.isInteger)) continue;
      rows.set(pid, { pid, ppid, pgid, uid, nice, stat: parts[5] as string, start: parts.slice(6, 11).join(" "), command: parts.slice(11).join(" ") });
    }
    if (rows.size === 0) throw new Error("ps listed no processes");
    return rows;
  }

  /**
   * What may be lane work `judged` left (r14): every live member of a group whose id is one of `leaders` (their
   * birth pids), and every stray (r10 E3, r11, r13): lane work outside every tree with a live parent, this uid's
   * processes adopted by launchd (ppid 1), at the lane tag or above, in a coalition one of `judged` (or the host
   * now) is in. The host is never one, nor a process the operator kept for `id` (that pid with that start time).
   * No `.procs` record exempts anything (r11): a record is the host's word, not the kernel's. A coalition that
   * cannot be read (a pid's, or an entry recorded before r11) narrows nothing. No start time exempts anything
   * (r13): a wall clock can step back, and in the host's coalition only lane work runs at the tag.
   */
  private async leftovers(id: string, leaders: readonly number[], judged: readonly ProcEntry[]): Promise<Row[]> {
    const uid = process.getuid?.() ?? -1;
    const own = this.coalitionOf(process.pid);
    const coalitions = own === null || judged.some((entry) => entry.coalition === undefined) ? null : new Set([own, ...judged.map((entry) => BigInt(entry.coalition as string))]);
    const kept = this.kept(id);
    const rows = await this.rows();
    return [...rows.values()].filter((row) => {
      if (!live(row) || row.pid === process.pid || kept.has(`${String(row.pid)} ${row.start}`)) return false;
      if (leaders.includes(row.pgid)) return true;
      if (row.ppid !== 1 || row.uid !== uid || row.nice < this.nice) return false;
      if (coalitions === null) return true;
      const coalition = this.coalitionOf(row.pid);
      return coalition === null || coalitions.has(coalition);
    });
  }

  private coalitionOf(pid: number): bigint | null {
    return (this.deps.coalition ?? coalitionOf)(pid);
  }

  private ps(args: string[]): Promise<string> {
    const { promise, resolve, reject } = Promise.withResolvers<string>();
    execFile(this.deps.ps ?? "/bin/ps", args, { env: { ...PS_ENV }, timeout: TOOL_MS, killSignal: "SIGKILL", maxBuffer: 16 * 1024 * 1024 }, (error, stdout) => {
      if (error !== null) reject(new Error(`ps failed (${error.message.split("\n")[0] ?? ""})`));
      else resolve(stdout);
    });
    return promise;
  }
}

/** A process that can still run: listed and not a zombie. */
function live(row: Row | undefined): row is Row {
  return row !== undefined && !row.stat.startsWith("Z");
}

/** A row as the operator sees it. */
function orphan(row: Row): Orphan {
  return { pid: row.pid, pgid: row.pgid, start: row.start, command: row.command };
}

/** Candidate lists joined, each pid once. */
function merged(...lists: (readonly Orphan[])[]): Orphan[] {
  const out = new Map<number, Orphan>();
  for (const list of lists) for (const one of list) if (!out.has(one.pid)) out.set(one.pid, one);
  return [...out.values()];
}

function named(list: readonly Orphan[]): string {
  return list.map((one) => `${String(one.pid)} (${one.command}, started ${one.start})`).join(", ");
}

/** `proc_pidinfo(pid, PROC_PIDCOALITIONINFO, …)`, loaded once; null where there is none (not Bun on macOS). */
let pidinfo: ((pid: number, flavor: number, arg: bigint, buffer: NodeJS.TypedArray, size: number) => number) | null | undefined;
const PROC_PIDCOALITIONINFO = 20;
/** `struct proc_pidcoalitioninfo`: `coalition_id[COALITION_NUM_TYPES]` (resource, jetsam), then three reserved words. */
const COALITION_INFO_BYTES = 40;

/**
 * The resource coalition `pid` is in (r11), as the kernel reports it to a process of the same uid; null when
 * it does not say (the pid is gone or another uid's, or this is not Bun on macOS). The id is never reused
 * while a member lives.
 */
export function coalitionOf(pid: number): bigint | null {
  if (pidinfo === undefined) {
    pidinfo = null;
    if (process.platform === "darwin" && process.versions["bun"] !== undefined) {
      // Required here, not imported: the unit tests load this module under Node, which has no `bun:ffi`.
      const ffi = require("bun:ffi") as BunFfi;
      const { proc_pidinfo } = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
        proc_pidinfo: { args: [ffi.FFIType.i32, ffi.FFIType.i32, ffi.FFIType.u64, ffi.FFIType.ptr, ffi.FFIType.i32], returns: ffi.FFIType.i32 },
      }).symbols;
      pidinfo = (target, flavor, arg, buffer, size) => proc_pidinfo(target, flavor, arg, ffi.ptr(buffer), size);
    }
  }
  if (pidinfo === null) return null;
  const info = new BigUint64Array(COALITION_INFO_BYTES / 8);
  if (pidinfo(pid, PROC_PIDCOALITIONINFO, 0n, info, COALITION_INFO_BYTES) !== COALITION_INFO_BYTES) return null;
  const resource = info[0] ?? 0n;
  return resource === 0n ? null : resource;
}
