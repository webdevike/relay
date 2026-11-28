// The record of every process the host starts for a managed lane (D1): the `omp --mode rpc-ui` child and
// each seed (`recap.ts`). Record-then-spawn: before a spawn its entry is written (fsync'd) to
// `<sessionsRoot>/.procs/<id>.json` and a tag file is opened that the spawned process inherits as fd 3;
// right after the spawn its pid is written. Who the process is comes from the process itself (r12): its
// launcher (`launcher()`) writes its birth record (its pid, nice and `ps -o lstart=`) to the tag file before
// it execs anything of the lane, and the host copies it into the entry (`born`) when it first reads it. A
// host that dies at any point leaves an entry whose process (if it ran anything) has written its birth record.
//
// A lane's work is a process tree, not a process group: omp's embedded shell puts every external in its own
// session and group, as a direct child of omp. An entry's live, verified leader (the pid and start time of its
// birth record, listed now) owns its closure: itself and every process that descends from it by ppid in one
// listing, across groups and sessions. No process group is ever signalled; every signal names a pid seen in the
// listing just taken, with the start time it was first seen with. A pid the host read after the spawn is no
// identity (it may already be another process's, r12): nothing is ever signalled on it.
// Reaping is freeze, then kill: SIGSTOP every member, list again, stop the members new to the tree, until a
// listing shows no new member and every member stopped (bounded rounds), then SIGKILL every member and see
// them gone. Every `ps` runs with env exactly `{ LC_ALL: "C", TZ: "UTC0" }`, and start times are compared with
// their whitespace collapsed, so the same process always reads the same.
//
// `prove(id)` is `ok` only when every entry is accounted for: a live verified leader whose tree it reaped, or
// an entry marked `ended`. `ended` is written only by the host that spawned the process, from its own spawn
// handle seeing the exit after an orderly close (`lane.ts`: the leader frozen while its descendants are
// reaped, then the close ladder, reaping what appears while the leader lives) or a seed's own exit or tree
// reap, or by the operator's `attest`. Anything else (a leader gone or recycled with no recorded end: a crash, a stop from
// outside) refuses: nothing is signalled for that entry, and the refusal names the candidate orphans (below).
// The operator clears such entries with `attest` (`relay-host assistant lane-procs-checked`) once nothing
// recorded is alive and the listing shows no lane work left; that never signals. An entry with no birth record
// (r12: its launch refused itself below the tag, was stopped before its check, never started, or was recorded by
// a host before r12) is unresolved: refused by `ended`, the proof and `attest` alike, never signalled; only the
// operator's hand clears it.
// A pid listed with another start time is a recycled one: never signalled, never by itself grounds for `ok`.
//
// The record lives outside every lane dir (`.procs` is no assistant id), so writing it never makes a lane
// dir look newer than a hand-back (the rollover job and `holdOrphans` read lane-dir mtimes).
//
// Beyond the tree (r9 integration): every recorded process is spawned with `RELAY_LANE_PROC=<token>` (a
// random token per entry, written in the intent), which omp passes to every external and every external
// passes on. A process whose environment carries a recorded token is that entry's work wherever it now
// hangs (`bash -c 'cmd &'` leaves `cmd` adopted by launchd; a daemon's double fork): it is frozen and
// killed with the tree. macOS does not show other processes the environment of a platform binary
// (`/bin/sleep`), so the token cannot be read everywhere.
//
// The lane tag (r10 E3, r12): every recorded process is started at nice `LANE_NICE`, the host itself below it.
// Every process it starts inherits that nice through fork, exec, setsid and being adopted by launchd, and no
// process of this uid can lower it again (`setpriority` needs root); it can only raise it. The process tags itself
// and checks itself before it runs anything of the lane (`launcher()`): `/usr/bin/nice` sets the tag and execs
// `/bin/dash`, still the same pid, which reads its own nice; below the tag (a sandbox that refused `setpriority`:
// `nice` warns and execs anyway) it exits `LAUNCH_REFUSED` having run nothing, with no birth record. So a birth
// record is the process's own word that everything it starts carries the tag; nothing of the lane ever ran
// untagged, and the host never signals a pid to find out.
// The host's coalition (r11): macOS puts every process in the resource coalition of whoever started it,
// through fork, exec, setsid and being adopted by launchd, and only root can spawn into another one
// (`posix_spawnattr_setcoalition_np` as this uid: EPERM). The host is its launchd job's coalition member, so
// all lane work, wherever it now hangs, is in the coalition the entry recorded at its intent.
// So lane work that left the tree is a process of this uid adopted by launchd (ppid 1), in the entry's
// coalition, at the lane tag **or above**, started after the entry's intent: a **stray**. Every one of those
// facts is the kernel's, none can be undone by the process, and no record names an exception (r11: another id's
// `.procs` record exempts nothing). A process started before the earliest judged entry's intent (r12) descends
// from none of its launches (a start time is the fork's), so it is no stray of them: a bystander that was already
// running never holds the lane. Any stray makes the proof (and the orderly close's `ended`) refuse: it is named,
// never signalled (it could be another lane's or a hand-run `nice`), and the operator's clearance is refused
// while one runs. Being named is no ownership: the operator stops only what is positively the lane's work.
// What the Mini runs for itself is in other coalitions (mdbulkimport 17, an app's own jobs) or below the tag (the
// host's own coalition: RelayHost, its XPC service, dns-sd, the voice workers, at 0) and is never a candidate.
// When a coalition cannot be read (an entry from a host before r11, a platform without them) the coalition
// narrows nothing: every adopted process of this uid at or above the tag started after the intent is a stray.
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
  /** The operator's clearance (`attest`): its leader was gone and a listing showed no lane work left (no stray, no token carrier). */
  readonly attestedAt?: string;
}

export type ProcSignal = "SIGSTOP" | "SIGCONT" | "SIGKILL";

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
  /** Test seams: the `ps` executable, how a signal is sent, the wait after SIGKILL, the lane tag (default `LANE_NICE`), a pid's coalition (default `coalitionOf`). */
  readonly ps?: string;
  readonly signal?: (pid: number, signal: ProcSignal) => void;
  readonly killMs?: number;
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

/**
 * `ok`: every entry of the lane is accounted for (`stopped`: what this proof had to reap). Otherwise why;
 * `unaccounted` (entry keys) is set when the only reason is entries with no live leader and no recorded end.
 */
export type Proof =
  | { readonly ok: true; readonly stopped: readonly number[] }
  | { readonly ok: false; readonly reason: string; readonly unaccounted?: readonly string[]; readonly candidates: readonly Orphan[] };

/** The bound after SIGKILL (the close ladder's 2 s). */
export const REAP_KILL_MS = 2_000;
/** Freeze rounds before a tree that keeps changing is refused. */
const FREEZE_ROUNDS = 20;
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

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** A `ps -o lstart=` time under `TZ=UTC0` (`Sat Nov 28 17:34:48 2026`) in ms; NaN when it does not read as one. */
export function startedMs(start: string): number {
  const [, month, day, time, year] = normalStart(start).split(" ");
  const [h, m, s] = (time ?? "").split(":").map(Number);
  const at = MONTHS.indexOf(month ?? "");
  return at === -1 ? Number.NaN : Date.UTC(Number(year), at, Number(day), h ?? Number.NaN, m ?? Number.NaN, s ?? Number.NaN);
}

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
  /** Pids a reap of this host is freezing or killing now: a concurrent proof of another lane does not count them as strays. */
  private readonly reaping = new Set<number>();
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

  /** `id`'s record has an entry, or cannot be read: a proof of it would have to look at (and might signal) processes. */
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

  /** The token entry (`launchId`, `role`) of `id` was spawned with; undefined when the record cannot say. */
  token(id: string, launchId: string, role: ProcRole): string | undefined {
    const read = this.read(id);
    return read.ok ? read.entries.find((entry) => entry.launchId === launchId && entry.role === role)?.token : undefined;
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
   * The spawning host saw its own process exit, after an orderly close or (a seed) by itself or after its
   * tree was reaped. What still carries the entry's token (work that left the tree) is reaped first; then
   * the entry is marked `ended` (durable), so the next proof needs no listing for it. Not marked (the
   * lane's next proof refuses it) when the process has no birth record (r12: it may have run below the tag, so
   * no listing could show what it left), that sweep fails, or a stray (lane-tagged work adopted by launchd,
   * r10 E3: left between the last poll of the close and the exit included) is listed. True once marked.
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
      const rows = await this.rows();
      const tokens = entry.token === undefined ? [] : [entry.token];
      const left = carriers(rows, await this.envs(), tokens);
      if (left.length > 0) {
        const reaped = await this.reap(left.map((row) => row.pid), rows, null, tokens);
        if (!reaped.ok) return fail(reaped.reason);
        this.deps.log(`assistant ${id}: stopped ${reaped.killed.join(", ")}: work ${role} ${launchId} left outside its tree`);
      }
      const doubt = (await this.strays([entry])).strays;
      if (doubt.length > 0) return fail(`a process that may be its work left the tree and still runs: ${named(doubt.map(orphan))}`);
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

  /** Every recorded process of `id` accounted for (live trees reaped), or why not. One proof per lane at a time. */
  prove(id: string): Promise<Proof> {
    return this.chained(id, () => this.proveNow(id));
  }

  /**
   * The operator's clearance: accepted only when the proof (which reaps every live verified leader) refuses
   * for unaccounted entries alone, none of them lacks a birth record (r12: what it may have run below the tag
   * no listing can show), **and** its listing shows no lane work left: no stray and no carrier of an
   * unaccounted entry's token (r10 E3: the stop is seen, not attested). A refusal names what still runs; being
   * named is no ownership, so it tells the operator to stop only what is positively the lane's work. Those
   * entries are then marked `ended` with `attestedAt`. Never signals anything the proof would not.
   */
  attest(id: string): Promise<{ readonly ok: true; readonly attested: readonly string[] } | { readonly ok: false; readonly reason: string }> {
    return this.chained(id, async () => {
      const proof = await this.proveNow(id);
      if (proof.ok) return { ok: false, reason: "nothing is unaccounted for: the lane's processes are proven" };
      if (proof.unaccounted === undefined) return { ok: false, reason: proof.reason };
      const keys = new Set(proof.unaccounted);
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason };
      const unknown = read.entries.filter((entry) => keys.has(key(entry)) && !("pid" in this.birth(id, entry))).map(key);
      if (unknown.length > 0)
        return {
          ok: false,
          reason: `${unknown.join(", ")} never reported passing ${unknown.length === 1 ? "its" : "their"} own lane-tag check (no birth record), so no listing can show what ${unknown.length === 1 ? "it" : "they"} may have left: the host cannot clear ${unknown.length === 1 ? "it" : "them"} and signalled nothing. Find by hand whether anything of this lane runs (a launch refused below the tag ran nothing: its log says "below the lane tag"), stop only what is positively its work, then remove ${unknown.length === 1 ? "that entry" : "those entries"} from ${this.file(id)}`,
        };
      if (proof.candidates.length > 0)
        return {
          ok: false,
          reason: `a process that may be this lane's work still runs: ${named(proof.candidates)}; nothing was signalled. Being listed is no ownership: stop only what is positively this lane's work (a descendant of its recorded process, or carrying its ${LANE_PROC_ENV} token), never another assistant's; while any listed process runs, the lane stays held, then check again`,
        };
      const at = new Date().toISOString();
      this.update(id, (entries) => entries.map((entry) => (keys.has(key(entry)) ? { ...entry, ended: entry.ended ?? at, attestedAt: at } : entry)));
      return { ok: true, attested: [...keys] };
    });
  }

  private async proveNow(id: string): Promise<Proof> {
    let rows: Rows | null = null;
    try {
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason, candidates: [] };
      const entries = read.entries;
      if (entries.length === 0) return { ok: true, stopped: [] };
      const accounted = new Set(entries.filter((entry) => entry.ended !== undefined).map(key));
      const open = entries.filter((entry) => entry.ended === undefined);
      if (open.length === 0) {
        this.drop(id, accounted);
        return { ok: true, stopped: [] };
      }
      rows = await this.rows();
      const roots: number[] = [];
      const tokens: string[] = [];
      const leading: ProcEntry[] = [];
      const unaccounted: { readonly entry: ProcEntry; readonly why: string }[] = [];
      for (const entry of open) {
        const label = `its ${entry.role} of launch ${entry.launchId}`;
        // r12: only the process's own birth record says who it is; without one nothing is signalled for it.
        const birth = this.birth(id, entry);
        if (!("pid" in birth)) {
          unaccounted.push({ entry, why: `${label}: ${birth.why}; nothing was signalled for it` });
          continue;
        }
        const row = rows.get(birth.pid);
        if (live(row) && row.start === birth.born) {
          roots.push(birth.pid);
          leading.push(entry);
        } else
          unaccounted.push({
            entry,
            why: live(row) ? `${label}: pid ${String(birth.pid)} is now another process (a recycled pid; not signalled)` : `${label}: pid ${String(birth.pid)} is gone with no recorded end`,
          });
      }
      // A live leader's work is its tree and whatever carries its token.
      for (const entry of leading) if (entry.token !== undefined) tokens.push(entry.token);
      const reaped = roots.length === 0 ? { ok: true as const, killed: [], rows } : await this.reap(roots, rows, null, tokens);
      if (!reaped.ok) return { ok: false, reason: reaped.reason, candidates: [] };
      // A reaped leader's entry is proven only when no lane work is left outside the trees (r10 E3: no stray);
      // otherwise it stays (its leader now gone with no recorded end) for the operator to clear once it is gone.
      const seen = await this.strays(open);
      rows = seen.rows;
      const doubt = seen.strays;
      const envs = await this.envs();
      if (doubt.length === 0) for (const entry of leading) accounted.add(key(entry));
      this.drop(id, accounted);
      if (unaccounted.length === 0 && doubt.length === 0) return { ok: true, stopped: reaped.killed };
      const left = [...unaccounted.map(({ entry }) => entry), ...(doubt.length === 0 ? [] : leading)];
      const candidates = merged(doubt.map(orphan), carriers(rows, envs, left.flatMap((entry) => (entry.token === undefined ? [] : [entry.token]))).map(orphan));
      const whys = [
        ...unaccounted.map(({ why }) => why),
        ...(doubt.length === 0 ? [] : [`its work was stopped, but a process that may be its work left the tree and still runs (adopted by launchd in the host's coalition, at or above the lane tag, nice ${String(this.nice)}, started after its launch)`]),
      ];
      return {
        ok: false,
        reason: `${whys.join("; ")}; candidate orphans: ${candidates.length === 0 ? "none" : named(candidates)}`,
        unaccounted: left.map(key),
        candidates,
      };
    } catch (error) {
      return { ok: false, reason: (error as Error).message, candidates: [] };
    }
  }

  /**
   * The host's own live child `leader` (its spawn handle has not seen it exit): its descendants, and what
   * carries its `token` outside its tree, are reaped while it is frozen, then it is thawed; it is never
   * killed here. `ifAny`: nothing is signalled (and no environment read) when the first listing shows no
   * descendant (the polls while its close ladder runs; `ended` sweeps the token after its exit). `gone`:
   * the leader was not listed alive (it is exiting), so nothing below it could be looked at.
   */
  async reapBelow(leader: number, ifAny = false, token?: string): Promise<{ readonly ok: true; readonly killed: readonly number[] } | { readonly ok: false; readonly reason: string; readonly gone: boolean }> {
    try {
      const rows = await this.rows();
      if (!live(rows.get(leader))) return { ok: false, reason: `${String(leader)} is not running`, gone: true };
      if (ifAny && ![...rows.values()].some((row) => row.ppid === leader && live(row))) return { ok: true, killed: [] };
      const reaped = await this.reap([leader], rows, leader, token === undefined ? [] : [token]);
      return reaped.ok ? { ok: true, killed: reaped.killed } : { ...reaped, gone: false };
    } catch (error) {
      return { ok: false, reason: (error as Error).message, gone: false };
    }
  }

  /** The host's own live process `root` (a seed it must stop), everything below it and what carries its `token`: frozen, then killed. True once all are seen gone. */
  async reapTree(root: number, token?: string): Promise<boolean> {
    try {
      const rows = await this.rows();
      if (!live(rows.get(root))) return false;
      const reaped = await this.reap([root], rows, null, token === undefined ? [] : [token]);
      if (!reaped.ok) this.deps.log(`lane procs: the tree of ${String(root)} could not be reaped (${reaped.reason})`);
      return reaped.ok;
    } catch (error) {
      this.deps.log(`lane procs: the tree of ${String(root)} could not be reaped (${(error as Error).message})`);
      return false;
    }
  }

  /**
   * Freeze, then kill: the closure of `roots` and of every process carrying one of `tokens` (by ppid, in
   * the listings taken each round) is stopped until a listing shows no new member and every member
   * stopped; then every member except `spare` is killed and seen gone; `spare` (frozen with the rest) is
   * thawed whatever happens. Refuses (signalling nothing more) when the tree would include the host or one
   * of its ancestors, does not settle within `FREEZE_ROUNDS`, or outlives SIGKILL.
   */
  private async reap(roots: readonly number[], first: Rows, spare: number | null, tokens: readonly string[] = []): Promise<{ readonly ok: true; readonly killed: readonly number[]; readonly rows: Rows } | { readonly ok: false; readonly reason: string }> {
    const host = lineage(first, process.pid);
    // Each member with the start time it was first seen with: a pid listed later with another one is gone.
    const members = new Map<number, string>();
    for (const pid of roots) {
      const row = first.get(pid);
      if (live(row)) members.set(pid, row.start);
    }
    let rows = first;
    let froze = false;
    // Every pid this reap ever counted in (`reaping`, for concurrent proofs), released when it ends.
    const marked = new Set<number>();
    try {
      for (let round = 0; ; round += 1) {
        for (const [pid, start] of members) if (!same(rows.get(pid), start)) members.delete(pid);
        if (tokens.length > 0) for (const row of carriers(rows, await this.envs(), tokens)) if (!members.has(row.pid)) members.set(row.pid, row.start);
        // Grow by ppid to a fixed point: Map order keeps parents ahead of their children.
        for (let grew = true; grew; ) {
          grew = false;
          for (const row of rows.values())
            if (live(row) && !members.has(row.pid) && members.has(row.ppid)) {
              members.set(row.pid, row.start);
              grew = true;
            }
        }
        for (const pid of members.keys()) {
          marked.add(pid);
          this.reaping.add(pid);
        }
        const reserved = [...members.keys()].filter((pid) => pid <= 1 || host.has(pid));
        if (reserved.length > 0) return { ok: false, reason: `the lane's process tree would include the host or its parents (${reserved.join(", ")}); nothing more was signalled` };
        const moving = [...members.keys()].filter((pid) => !rows.get(pid)?.stat.startsWith("T"));
        if (moving.length === 0) break;
        if (round === FREEZE_ROUNDS)
          return { ok: false, reason: `the lane's process tree did not hold still (${moving.join(", ")} not stopped after ${String(FREEZE_ROUNDS)} rounds)` };
        for (const pid of moving) this.send(pid, "SIGSTOP");
        froze = true;
        rows = await this.rows();
      }
      const victims = [...members.keys()].filter((pid) => pid !== spare);
      for (const pid of victims) this.send(pid, "SIGKILL");
      const until = performance.now() + (this.deps.killMs ?? REAP_KILL_MS);
      for (;;) {
        rows = await this.rows();
        const left = victims.filter((pid) => same(rows.get(pid), members.get(pid) as string));
        if (left.length === 0) return { ok: true, killed: victims, rows };
        if (performance.now() >= until) return { ok: false, reason: `process${left.length === 1 ? "" : "es"} ${left.join(", ")} still run after SIGKILL` };
        await sleep(POLL_MS);
      }
    } finally {
      for (const pid of marked) this.reaping.delete(pid);
      if (froze && spare !== null) this.send(spare, "SIGCONT");
    }
  }

  private send(pid: number, signal: ProcSignal): void {
    try {
      if (this.deps.signal === undefined) process.kill(pid, signal);
      else this.deps.signal(pid, signal);
    } catch (error) {
      // ESRCH: gone meanwhile; anything else shows up on the next listing.
      if ((error as NodeJS.ErrnoException).code !== "ESRCH") this.deps.log(`lane procs: ${signal} to ${String(pid)} failed: ${(error as Error).message}`);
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
   * Strays (r10 E3, r11, r12): lane work outside every tree with a live parent: this uid's processes adopted by
   * launchd (ppid 1), at the lane tag or above, in a coalition one of `judged` (or the host now) is in, started
   * after the earliest of `judged` was recorded. The host and anything below a live process are never one, nor a
   * pid a concurrent reap of this host holds (read **before** the listing it judges, taken here and returned with
   * the strays: a reap that ends meanwhile has already seen its pids gone). No `.procs` record exempts anything
   * (r11): a record is the host's word, not the kernel's, and another lane's adopted child started after this
   * lane's launch holds this proof until its own reaps it. A coalition that cannot be read (a pid's, or an entry
   * recorded before r11) narrows nothing. A process started before every judged intent (r12; `ps` start times
   * are whole seconds, so a full second before) cannot descend from any of those launches: never a stray of them,
   * whatever its nice or coalition.
   */
  private async strays(judged: readonly ProcEntry[]): Promise<{ readonly rows: Rows; readonly strays: Row[] }> {
    const uid = process.getuid?.() ?? -1;
    const busy = new Set(this.reaping);
    const own = this.coalitionOf(process.pid);
    const coalitions = own === null || judged.some((entry) => entry.coalition === undefined) ? null : new Set([own, ...judged.map((entry) => BigInt(entry.coalition as string))]);
    const since = Math.min(...judged.map((entry) => Date.parse(entry.at)));
    const rows = await this.rows();
    const strays = [...rows.values()].filter((row) => {
      if (!live(row) || row.ppid !== 1 || row.uid !== uid || row.nice < this.nice || row.pid === process.pid || busy.has(row.pid) || this.reaping.has(row.pid)) return false;
      if (startedMs(row.start) + 1000 <= since) return false;
      if (coalitions === null) return true;
      const coalition = this.coalitionOf(row.pid);
      return coalition === null || coalitions.has(coalition);
    });
    return { rows, strays };
  }

  private coalitionOf(pid: number): bigint | null {
    return (this.deps.coalition ?? coalitionOf)(pid);
  }

  /**
   * Each listed process's environment as `ps -E` appends it to its command line (the `-E` listing minus
   * the plain one); null when it cannot be read (other users', platform binaries'), is empty, or the two
   * listings disagree (the process changed in between).
   */
  private async envs(): Promise<Map<number, string | null>> {
    const [plain, full] = await Promise.all([this.ps(["-A", "-ww", "-o", "pid=,command="]), this.ps(["-A", "-E", "-ww", "-o", "pid=,command="])]);
    const lines = (out: string): Map<number, string> => {
      const map = new Map<number, string>();
      for (const line of out.split("\n")) {
        const match = /^\s*(\d+) (.*)$/.exec(line);
        if (match !== null) map.set(Number(match[1]), match[2] as string);
      }
      return map;
    };
    const bare = lines(plain);
    const out = new Map<number, string | null>();
    for (const [pid, command] of lines(full)) {
      const base = bare.get(pid);
      out.set(pid, base !== undefined && command.length > base.length && command.startsWith(base) ? command.slice(base.length) : null);
    }
    return out;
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

/** `row` is still the process first seen with `start`. */
function same(row: Row | undefined, start: string): boolean {
  return live(row) && row.start === start;
}

/** `pid` and every ancestor of it in `rows`. */
function lineage(rows: Rows, pid: number): Set<number> {
  const out = new Set<number>();
  for (let at: number | undefined = pid; at !== undefined && at > 0 && !out.has(at); at = rows.get(at)?.ppid) out.add(at);
  return out;
}

/** A row as the operator sees it. */
function orphan(row: Row): Orphan {
  return { pid: row.pid, pgid: row.pgid, start: row.start, command: row.command };
}

/** Live processes (never the host) whose environment carries one of `tokens` as `LANE_PROC_ENV`. */
function carriers(rows: Rows, envs: ReadonlyMap<number, string | null>, tokens: readonly string[]): Row[] {
  if (tokens.length === 0) return [];
  const marks = tokens.map((token) => ` ${LANE_PROC_ENV}=${token} `);
  const out: Row[] = [];
  for (const [pid, env] of envs) {
    const row = rows.get(pid);
    if (env !== null && pid !== process.pid && live(row) && marks.some((mark) => `${env} `.includes(mark))) out.push(row);
  }
  return out;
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
