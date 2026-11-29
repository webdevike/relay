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
// waited for. `attest` with `keep` (the processes and one reason) accepts it only for processes that listing names at
// that moment, never for a recorded leader, and only when nothing else is named. Each keep is appended to
// `<id>.kept.jsonl` (the audit, never rewritten) and from then on that process instance is no candidate of the lane
// while it runs, so the backout's own seed and proof pass beside it. A keep never signals, and is never inferred:
// only the operator writes one.
// r15 (Sol r15): a keep names the process instance the operator inspected, never a pid alone: `<pid>@<kernel
// birth>` (`sec.µs`, the kernel's own start time of that process: `kernelBirthOf`), as the check printed it. The
// clearance compares it with the instance its own fresh listing holds at that pid before it writes the keep or any
// end; another process at that pid by then (a recycled slot, however the operator saw it) refuses, nothing kept,
// nothing ended. The kept line and the exemption are that instance too (pid, start second and kernel birth).
// r15 (Astra r15): the spawning host also records its own child's kernel birth (`spawned`, read while the child is
// unreaped), so a recorded leader listed with the same pid and start second is told from another process born in
// that second. Without that birth (a host that died between the spawn and that write) such a match is unresolved:
// named and held, the refusal says so and never tells the operator to stop it; once the operator verified by hand
// that it is not the lane's process, `attest` with `stale` (that instance and the evidence) takes the leader as
// gone (a recycled pid: its group went with it), records that in `<id>.kept.jsonl`, and clears as usual: every
// other candidate still holds unless gone or kept.
// r16 (Sol and Astra r16): every process a check judges, names or offers comes from one observation (`observe`):
// its kernel birth, a listing, its coalition, its kernel birth again; its command, group, start and instance are
// that process's only when both births agree in the listed second. A pid that changed hands while it was read is
// named unverified (no instance: nothing to keep or recover, no "stop it"; check again), and the stop advice for a
// recorded leader is given only for the very instance the check judged it on.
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
  /** r15: the kernel birth (`sec.µs`, `kernelBirthOf`) of `pid` as the spawning host read it from its own unreaped child right after the spawn (absent: that host died first, or a host before r15). */
  readonly kernelBirth?: string;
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
  /** Test seams: the `ps` executable, how long `ended` waits for lane work to leave the listing (default `SETTLE_MS`), the lane tag (default `LANE_NICE`), a pid's coalition (default `coalitionOf`), a pid's kernel birth (default `kernelBirthOf`), how many checks a clearance takes before it answers busy (default `QUIET_TRIES`). */
  readonly ps?: string;
  readonly settleMs?: number;
  readonly nice?: number;
  readonly coalition?: (pid: number) => bigint | null;
  readonly kernelBirth?: (pid: number) => string | null;
  readonly quietTries?: number;
}

/** A process the refusal names for the operator to look at (never signalled). */
export interface Orphan {
  readonly pid: number;
  readonly pgid: number;
  readonly start: string;
  readonly command: string;
  /**
   * r15: `<pid>@<kernel birth>` (what a keep or a stale recovery names); r16: every other field is from the same
   * process, read between two kernel births of that pid that agree (`observe`). Null when the kernel does not say,
   * or (r16, `unverified`) when the pid changed hands while the check read it.
   */
  readonly instance: string | null;
  /** r16: why no instance is given: who holds the pid could not be verified during this check (check again; act on nothing it shows). */
  readonly unverified?: string;
}

/** A process instance as the check prints it and the operator names it back (r15): `<pid>@<kernel birth, sec.µs>`. */
export const INSTANCE = /^([1-9][0-9]*)@([0-9]+\.[0-9]{6})$/;

/**
 * The operator's call at a clearance: `keep` (r14) named processes positively not the lane's work, left running;
 * `stale` (r15) the processes found by hand not to be the recorded leader whose pid and start second they hold. Each
 * an instance (`INSTANCE`) as the check printed it; `reason` is required with either.
 */
export interface Clearance {
  readonly keep: readonly string[];
  readonly stale: readonly string[];
  readonly reason: string;
}

/** A recorded leader listed alive at its birth pid and start second: `own` when its kernel birth is the spawn's, else unresolved (r15). */
export interface LeaderMatch {
  readonly key: string;
  readonly pid: number;
  readonly own: boolean;
  /** r16: the instance this check saw at the pid (the one `own` was judged on); null when the kernel did not say. */
  readonly instance: string | null;
}

/**
 * `ok`: every entry of the lane is accounted for (ended, with its birth record). Otherwise why; `unaccounted`
 * (entry keys): the entries not accounted for, which the operator's `attest` may clear once nothing is named;
 * `matches`: recorded leaders listed alive; `recovered`: the processes a stale recovery took as not the leader (r17,
 * r18: neither for a pid that did not read as one process throughout the proof; it is a candidate with no instance);
 * `doubted` (r18): why each pid the proof relies on did not read as one process throughout it: `attest` acts on none
 * of this proof (nothing kept, recovered or ended), only a fresh check can.
 */
export type Proof =
  | { readonly ok: true }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly unaccounted?: readonly string[];
      readonly candidates: readonly Orphan[];
      readonly matches?: readonly LeaderMatch[];
      readonly recovered?: readonly Orphan[];
      readonly doubted?: readonly string[];
    };

/** How long `ended` waits for what the process leaves (its group's members, exiting after it) to leave the listing. */
export const SETTLE_MS = 3_000;
const POLL_MS = 100;
/** r19: how many checks a clearance takes, `POLL_MS` apart, for one that is quiescent (`LaneProcs.leftovers`) before it answers busy. */
const QUIET_TRIES = 8;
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

/** r18: every listing and every kernel-birth read one proof made, in order (`conflicts` reconciles each pid across all of them). */
interface Ledger {
  readonly listings: Rows[];
  readonly births: Map<number, (string | null)[]>;
}

/**
 * One pid as one check saw it (r16): `seen` when the kernel birth read before a listing and the one read after it
 * agree and fall in the second the listing shows: the row, and the coalition read between them, are that instance's
 * (a pid is never another process's and then this one's again). `unverified` when they differ, or one is missing:
 * the row may be another process's (`why`); `unreadable` when the kernel says nothing both times (no instance, as
 * r15). `gone` when the listing shows no live process at the pid: the one listed before has exited.
 */
type Observed =
  | { readonly kind: "seen"; readonly row: Row; readonly instance: string; readonly coalition: bigint | null }
  | { readonly kind: "unverified" | "unreadable"; readonly row: Row; readonly why: string }
  | { readonly kind: "gone" };

/** Who an entry's process is (`LaneProcs.birth`): its birth pid and start, with the spawn's kernel birth when recorded (r15); or why that is unknown. */
type Birth = { readonly pid: number; readonly born: string; readonly kernel?: string } | { readonly why: string };

const key = (entry: { readonly launchId: string; readonly role: ProcRole }): string => `${entry.launchId}.${entry.role}`;

/** A start time as compared: whitespace collapsed (`ps` pads one-digit days). */
export const normalStart = (start: string): string => start.trim().split(/\s+/).join(" ");

const MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];

/** The epoch second of a start time as `ps` prints it under `PS_ENV` (`Sat Nov 28 12:01:00 2026`, UTC); NaN when it is not one. */
function startSecond(start: string): number {
  const [, month, day, time, year] = normalStart(start).split(" ");
  const [h, m, s] = (time ?? "").split(":").map(Number);
  const at = MONTHS.indexOf(month ?? "");
  return at < 0 ? Number.NaN : Date.UTC(Number(year), at, Number(day), h ?? Number.NaN, m ?? Number.NaN, s ?? Number.NaN) / 1000;
}

/** A kernel birth (`sec.µs`) that falls in the second `start` names. */
const sameSecond = (birth: string, start: string): boolean => Number(birth.split(".")[0]) === startSecond(start);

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

  /** The instance (`<pid>@<kernel birth>`, r15) of each process the operator kept for `id`. A line that is no r15 keep keeps nothing (that process holds). */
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
        const one = JSON.parse(line) as { kind?: unknown; instance?: unknown };
        if (one.kind === "keep" && typeof one.instance === "string" && INSTANCE.test(one.instance)) out.add(one.instance);
      } catch {
        // not a keep
      }
    }
    return out;
  }

  /**
   * Each of `pids` from one check (r16, Sol and Astra r16): its kernel birth, then a fresh listing and its
   * coalition, then its kernel birth again. The row and coalition are the instance's only when both births agree
   * and fall in the row's start second: a pid holds one process at a time and never goes back to an earlier one,
   * so the listing between them saw that process. Two separate reads (the listing, then a birth) could join one
   * process's command, group and start to another's birth born in the same second. r18: every birth read and the
   * listing go into `ledger` (one proof's every reading, `conflicts`). Nothing is signalled.
   */
  private async observe(pids: readonly number[], ledger?: Ledger): Promise<Map<number, Observed>> {
    const out = new Map<number, Observed>();
    if (pids.length === 0) return out;
    const read = this.deps.kernelBirth ?? kernelBirthOf;
    const birthOf = (pid: number): string | null => {
      const birth = read(pid);
      ledger?.births.set(pid, [...(ledger.births.get(pid) ?? []), birth]);
      return birth;
    };
    const before = new Map(pids.map((pid) => [pid, birthOf(pid)] as const));
    const rows = await this.rows(ledger);
    const coalitions = new Map(pids.map((pid) => [pid, this.coalitionOf(pid)] as const));
    for (const pid of pids) {
      const first = before.get(pid) ?? null;
      const last = birthOf(pid);
      const row = rows.get(pid);
      if (!live(row)) out.set(pid, { kind: "gone" });
      else if (first === null && last === null) out.set(pid, { kind: "unreadable", row, why: "kernel birth unreadable: cannot be kept" });
      else if (first === null || first !== last || !sameSecond(first, row.start))
        out.set(pid, {
          kind: "unverified",
          row,
          why: `pid ${String(pid)} changed hands while this check read it (kernel birth ${first ?? "none"}, then ${last ?? "none"}): who it is is not verified; act on nothing shown for it, check again`,
        });
      else out.set(pid, { kind: "seen", row, instance: `${String(pid)}@${first}`, coalition: coalitions.get(pid) ?? null });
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
      const raw = parsed.procs as { launchId?: unknown; role?: unknown; at?: unknown; pid?: unknown; born?: unknown; start?: unknown; token?: unknown; coalition?: unknown; kernelBirth?: unknown; ended?: unknown }[];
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
          (entry.kernelBirth !== undefined && (typeof entry.kernelBirth !== "string" || !/^[0-9]+\.[0-9]{6}$/.test(entry.kernelBirth))) ||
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
   * Right after the spawn: its pid and (r15) its kernel birth, durable. Called in the spawn's own tick, before the
   * handle's event loop can reap the child: the pid is still this host's own child (alive or a zombie), so its
   * kernel birth is that child's, which exec keeps. Nothing is listed or signalled here (r12): who the process is
   * comes from its own birth record; the kernel birth only tells it from another process later listed at its pid in
   * the same second. A failed write is logged: the birth record still names it.
   */
  spawned(id: string, launchId: string, role: ProcRole, pid: number): void {
    const birth = (this.deps.kernelBirth ?? kernelBirthOf)(pid);
    try {
      this.update(id, (entries) => entries.map((entry) => (entry.launchId === launchId && entry.role === role ? { ...entry, pid, ...(birth === null ? {} : { kernelBirth: birth }) } : entry)));
    } catch (error) {
      this.deps.log(`assistant ${id}: could not record ${role} pid ${String(pid)} (${(error as Error).message}); its birth record still names it`);
    }
  }

  /**
   * Who `entry`'s process is (r12): the pid and start time it reported itself, at the lane tag or above, before
   * its exec (`born`; read from its tag file and copied into the entry the first time), with (r15) the kernel
   * birth its spawning host read, or why that is unknown: no birth record (its launch refused itself below the tag,
   * was stopped before it wrote one, or never started), a record of a host before r12 (a start time the host read,
   * no identity), one that names another pid than the spawn's, or a kernel birth in another second. Unknown is never
   * grounds for a signal, nor for `ended` or a clearance.
   */
  private birth(id: string, entry: ProcEntry): Birth {
    const own = (pid: number, born: string): Birth =>
      entry.kernelBirth === undefined
        ? { pid, born }
        : sameSecond(entry.kernelBirth, born)
          ? { pid, born, kernel: entry.kernelBirth }
          : { why: `its birth record (started ${born}) and the kernel birth its host read at the spawn (${entry.kernelBirth}) disagree: who it is cannot be told` };
    if (entry.born !== undefined && entry.pid !== undefined) return own(entry.pid, normalStart(entry.born));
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
    return own(pid, born);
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
        const { found: doubt } = await this.leftovers(id, [birth.pid], [entry], new Set([birth.pid]));
        if (doubt.length === 0) break;
        if (performance.now() >= until) return fail(`a process that may be its work outlived it (in its group, or adopted by launchd at the lane tag) and still runs: ${named(doubt)}; nothing was signalled`);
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
   * are left running and recorded (`<id>.kept.jsonl`, with the reason), so they name the lane no longer. r15: each
   * named as the instance the operator inspected, which must be the instance this listing holds at that pid (Sol
   * r15); `stale` names a process holding a recorded leader's pid and start second that no kernel birth tells from
   * it (Astra r15), which the operator found by hand not to be it: that leader is taken as gone. A recorded leader
   * (own or unresolved) is never kept, an instance the listing does not hold is refused, and nothing is kept,
   * recovered or ended unless the clearance passes. A refusal names what still runs; being named is no ownership.
   * Those entries are then marked `ended` with `attestedAt`. Never signals.
   */
  attest(id: string, call?: Clearance): Promise<{ readonly ok: true; readonly attested: readonly string[]; readonly kept: readonly Orphan[]; readonly stale: readonly Orphan[] } | { readonly ok: false; readonly reason: string }> {
    return this.chained(id, async () => {
      const keeps = [...new Set(call?.keep ?? [])];
      const stales = [...new Set(call?.stale ?? [])];
      const nothing = "nothing was kept, recovered or signalled";
      if (keeps.length + stales.length > 0 && (call?.reason ?? "").trim() === "") return { ok: false, reason: `a keep or a stale recovery needs the reason (what the operator found the process is); ${nothing}` };
      const bare = [...keeps, ...stales].filter((one) => !INSTANCE.test(one));
      if (bare.length > 0)
        return { ok: false, reason: `${bare.join(", ")}: name each process as the check printed it, <pid>@<kernel birth> (a pid alone may be another process by now); ${nothing}` };
      // r19: only a quiescent check may clear, keep or recover; one that saw this lane's processes change is taken again, a bounded number of times.
      const tries = this.deps.quietTries ?? QUIET_TRIES;
      let proof = await this.proveNow(id, new Set(stales));
      for (let n = 1; n < tries && !proof.ok && (proof.doubted ?? []).length > 0; n++) {
        await sleep(POLL_MS);
        proof = await this.proveNow(id, new Set(stales));
      }
      if (proof.ok) return { ok: false, reason: `nothing is unaccounted for: the lane's processes are proven${keeps.length + stales.length > 0 ? `; ${nothing}` : ""}` };
      if (proof.unaccounted === undefined) return { ok: false, reason: proof.reason };
      // r18: a check that did not read a pid it relies on as one process throughout clears nothing, keeps nothing, recovers nothing.
      if ((proof.doubted ?? []).length > 0) return { ok: false, reason: `busy, retry: this lane's processes changed while ${String(tries)} checks in a row read them: ${(proof.doubted ?? []).join("; ")}. ${nothing}, and nothing was ended` };
      const keys = new Set(proof.unaccounted);
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason };
      const unknown = read.entries.filter((entry) => keys.has(key(entry)) && !("pid" in this.birth(id, entry))).map(key);
      if (unknown.length > 0)
        return {
          ok: false,
          reason: `${unknown.join(", ")} never reported passing ${unknown.length === 1 ? "its" : "their"} own lane-tag check (no birth record), so no listing can show what ${unknown.length === 1 ? "it" : "they"} may have left: the host cannot clear ${unknown.length === 1 ? "it" : "them"} and signalled nothing. Find by hand whether anything of this lane runs (a launch refused below the tag ran nothing: its log says "below the lane tag"), stop only what is positively its work, then remove ${unknown.length === 1 ? "that entry" : "those entries"} from ${this.file(id)}`,
        };
      const matches = proof.matches ?? [];
      const recovered = proof.recovered ?? [];
      const pidOf = (instance: string): number => Number(instance.split("@")[0]);
      const at = (pid: number): Orphan | undefined => proof.candidates.find((one) => one.pid === pid);
      const now = (pid: number): string => {
        const one = at(pid);
        return one === undefined ? "no process this check names" : named([one]);
      };
      // r16 (Astra r16): advice about a recorded leader ("stop it", the stale recovery) only for the very instance this
      // check judged it on; any other instance at that pid is no longer what the operator inspected: check again.
      // r17: a pid this check could not verify (`unverified`) gets no advice at all, only that.
      for (const stale of stales.filter((one) => !recovered.some((done) => done.instance === one))) {
        const match = matches.find((one) => one.pid === pidOf(stale));
        return {
          ok: false,
          reason:
            at(pidOf(stale))?.unverified !== undefined
              ? `--stale ${stale}: ${now(pidOf(stale))}. ${nothing}`
              : match?.own === true && match.instance === stale
                ? `--stale ${stale}: pid ${String(match.pid)} is this lane's own recorded process (its pid, start second and kernel birth are the spawn's): never stale; stop it, then check again. ${nothing}`
                : match !== undefined
                  ? `--stale ${stale}: pid ${String(match.pid)} now holds ${now(match.pid)}, not the process you inspected; check again. ${nothing}`
                  : `--stale ${stale}: no unresolved recorded leader at pid ${String(pidOf(stale))} in this check (--stale is only for a process holding a recorded leader's pid and start second that no kernel birth tells from it); it names ${proof.candidates.length === 0 ? "none" : named(proof.candidates)}. ${nothing}`,
        };
      }
      const leaders = matches.filter((one) => one.instance !== null && keeps.includes(one.instance));
      if (leaders.some((one) => one.own))
        return { ok: false, reason: `${named(leaders.filter((one) => one.own).flatMap((one) => at(one.pid) ?? []))}: this lane's own recorded process (its pid, start second and kernel birth are the spawn's): never kept; stop it, then check again. ${nothing}` };
      if (leaders.length > 0)
        return { ok: false, reason: `${named(leaders.flatMap((one) => at(one.pid) ?? []))} ${MATCH} Never kept: ${recovery(id)} ${nothing}` };
      const absent = keeps.filter((keep) => at(pidOf(keep)) === undefined);
      if (absent.length > 0)
        return { ok: false, reason: `--keep ${absent.join(", ")}: no process this check names now (it names ${proof.candidates.length === 0 ? "none" : named(proof.candidates)}); ${nothing}` };
      const moved = keeps.filter((keep) => at(pidOf(keep))?.instance !== keep);
      if (moved.length > 0)
        return {
          ok: false,
          reason: `--keep ${moved.join(", ")}: not the process this check names at ${moved.length === 1 ? "that pid" : "those pids"} now (${moved.map((keep) => now(pidOf(keep))).join("; ")}): the process you inspected is gone or its pid is another's; check again. ${nothing}`,
        };
      const kept = proof.candidates.filter((one) => one.instance !== null && keeps.includes(one.instance));
      const left = proof.candidates.filter((one) => !kept.includes(one));
      if (left.length > 0) {
        const unresolved = left.filter((one) => matches.some((match) => !match.own && match.pid === one.pid));
        return {
          ok: false,
          reason: `a process that may be this lane's work still runs: ${named(left)}; ${nothing}.${unresolved.length === 0 ? "" : ` ${named(unresolved)} ${MATCH} ${recovery(id)}`} Being listed is no ownership: stop only what is positively this lane's work (its recorded process, a descendant of it, or carrying its ${LANE_PROC_ENV} token), never another assistant's; keep running only what is positively not (another client's job, a shared daemon, an unrelated program): relay-host assistant lane-procs-checked --agent ${id} --keep <pid>@<kernel birth> --reason <why>, naming each process as this check printed it. While any listed process runs unkept, the lane stays held; then check again`,
        };
      }
      const when = new Date().toISOString();
      const reason = (call?.reason ?? "").trim();
      this.audit(id, [...recovered.map((one) => ({ kind: "stale" as const, one })), ...kept.map((one) => ({ kind: "keep" as const, one }))], reason, [...keys], when);
      this.update(id, (entries) => entries.map((entry) => (keys.has(key(entry)) ? { ...entry, ended: entry.ended ?? when, attestedAt: when } : entry)));
      return { ok: true, attested: [...keys], kept, stale: recovered };
    });
  }

  /** Appends the operator's keeps and stale recoveries of `id` (durable) before the clearance that relies on them is written. */
  private audit(id: string, lines: readonly { readonly kind: "keep" | "stale"; readonly one: Orphan }[], reason: string, entries: readonly string[], at: string): void {
    if (lines.length === 0) return;
    mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
    const fd = openSync(this.keptFile(id), "a", 0o600);
    try {
      writeFileSync(fd, lines.map(({ kind, one }) => `${JSON.stringify({ kind, at, pid: one.pid, instance: one.instance, start: one.start, pgid: one.pgid, command: one.command, reason, entries })}\n`).join(""));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
  }

  /**
   * Each entry accounted for (`ended` with its birth record: dropped from the record), or the lane holds with
   * every other entry named and why, and what may be its work (`leftovers`). Signals nothing: a recorded leader
   * listed alive is no spawn handle of this host (a host that died left it, or its pid is another process's now),
   * so it is named for the operator. r15: listed at its birth pid and start second, it is the leader only when its
   * kernel birth is the one its spawning host recorded; another kernel birth is a recycled pid; with none recorded
   * it is unresolved (named, held, never "stop it"), unless `stale` (the clearance's recovery) names that instance.
   * r17: a leader reading that saw its slot change holds (unverified) before its row's start says anything. r18: every
   * listing and kernel-birth read of the proof goes into one ledger; a pid it relies on (an open entry's birth pid, a
   * candidate, a recovery, or a pid any of its listings selects) that did not read as one process throughout
   * (`conflicts`) has no instance, no match and no recovery here, is named held, and the proof is `doubted`: the
   * clearance acts on nothing in it.
   */
  private async proveNow(id: string, stale: ReadonlySet<string> = new Set()): Promise<Proof> {
    try {
      const read = this.read(id);
      if (!read.ok) return { ok: false, reason: read.reason, candidates: [] };
      const accounted = new Set<string>();
      const running: Orphan[] = [];
      // Birth pids whose group may still have members: a leader alive, or gone (not one whose pid another process has now: then its group is gone too).
      const leaders: number[] = [];
      const matches: LeaderMatch[] = [];
      const recovered: Orphan[] = [];
      const unaccounted: { readonly entry: ProcEntry; readonly why: string }[] = [];
      // r18: the birth pid of each open entry, by entry key.
      const born = new Map<string, number>();
      const ledger: Ledger = { listings: [], births: new Map() };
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
        rows ??= await this.rows(ledger);
        born.set(key(entry), birth.pid);
        const row = rows.get(birth.pid);
        const pid = String(birth.pid);
        // r16: a slot the listing shows at the recorded start second is judged, named and offered from one observation.
        const seen = live(row) && row.start === birth.born ? (await this.observe([birth.pid], ledger)).get(birth.pid) : undefined;
        if (seen === undefined ? !live(row) : seen.kind === "gone") {
          leaders.push(birth.pid);
          unaccounted.push({ entry, why: `${label}: pid ${pid} is gone with no recorded end` });
        } else if (seen?.kind === "unverified") {
          // r17 (Astra r17 2): before the row's start is believed: the row may be another process's, so it settles nothing.
          running.push(shown(seen));
          leaders.push(birth.pid);
          unaccounted.push({ entry, why: `${label}: ${seen.why} (not signalled)` });
        } else if (seen === undefined || seen.kind === "gone" || seen.row.start !== birth.born)
          unaccounted.push({ entry, why: `${label}: pid ${pid} is now another process (a recycled pid; not signalled)` });
        else {
          const now = shown(seen);
          const spawn = birth.kernel === undefined ? undefined : `${pid}@${birth.kernel}`;
          if (spawn !== undefined && now.instance !== null && now.instance !== spawn)
            unaccounted.push({ entry, why: `${label}: pid ${pid} is now another process (started in the recorded second, but ${now.instance} is not the spawn's ${spawn}: a recycled pid; not signalled)` });
          else if (spawn !== undefined && now.instance === spawn) {
            running.push(now);
            leaders.push(birth.pid);
            matches.push({ key: key(entry), pid: birth.pid, own: true, instance: spawn });
            unaccounted.push({ entry, why: `${label}: pid ${pid} still runs with no recorded end (${spawn}, the spawn's kernel birth; not signalled: no spawn handle of this host holds it)` });
          } else if (spawn === undefined && now.instance !== null && stale.has(now.instance)) {
            recovered.push(now);
            unaccounted.push({ entry, why: `${label}: the operator found ${now.instance}, at its pid and start second, not its process (--stale): its leader is taken as gone` });
          } else {
            running.push(now);
            leaders.push(birth.pid);
            matches.push({ key: key(entry), pid: birth.pid, own: false, instance: now.instance });
            unaccounted.push({
              entry,
              why: `${label}: pid ${pid} runs with the recorded start second, ${spawn === undefined ? "but its host recorded no kernel birth at the spawn (it died before writing it, or predates r15)" : `but its kernel birth cannot be read now (the spawn's: ${spawn})`}: ${UNRESOLVED} (not signalled)`,
            });
          }
        }
      }
      this.drop(id, accounted);
      if (unaccounted.length === 0) return { ok: true };
      const left = unaccounted.map(({ entry }) => entry);
      const relied = new Set(born.values());
      // r18/r19: one verdict for every pid the proof relies on or its listings select, over every reading in order, after the closing listing.
      const { found: rest, doubted: conflict } = await this.leftovers(id, leaders, left, relied, ledger);
      const candidates = held(merged(running, rest, recovered.filter((one) => conflict.has(one.pid))), conflict, ledger, (row) => relied.has(row.pid));
      const doubted = [...conflict.values()];
      return {
        ok: false,
        reason: `${unaccounted.map(({ entry, why }) => {
          const pid = born.get(key(entry));
          return pid !== undefined && conflict.has(pid) ? `its ${entry.role} of launch ${entry.launchId}: ${conflict.get(pid) ?? ""} (not signalled)` : why;
        }).join("; ")}; candidate orphans: ${candidates.length === 0 ? "none" : named(candidates)}`,
        unaccounted: left.map(key),
        candidates,
        matches: matches.filter((one) => !conflict.has(one.pid)),
        recovered: recovered.filter((one) => !conflict.has(one.pid)),
        ...(doubted.length === 0 ? {} : { doubted }),
      };
    } catch (error) {
      return { ok: false, reason: (error as Error).message, candidates: [] };
    }
  }

  /** Every process (pid, ppid, group, uid, nice, state, normalized start, command); rejects when `ps` cannot say. r18: appended to `ledger`. */
  private async rows(ledger?: Ledger): Promise<Rows> {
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
    ledger?.listings.push(rows);
    return rows;
  }

  /**
   * What may be lane work `judged` left (r14): every live member of a group whose id is one of `leaders` (their
   * birth pids), and every stray (r10 E3, r11, r13): lane work outside every tree with a live parent, this uid's
   * processes adopted by launchd (ppid 1), at the lane tag or above, in a coalition one of `judged` (or the host
   * now) is in. The host is never one, nor a process the operator kept for `id` (that instance, r15: pid and kernel birth).
   * No `.procs` record exempts anything (r11): a record is the host's word, not the kernel's. A coalition that
   * cannot be read (a pid's, or an entry recorded before r11) narrows nothing. No start time exempts anything
   * (r13): a wall clock can step back, and in the host's coalition only lane work runs at the tag. r16: each process
   * the listing selects is observed once more (`observe`) and judged, exempted and named as that instance: one
   * that exited meanwhile is no candidate; one whose pid changed hands while it was read is named unverified (it
   * holds, with no instance to keep or recover). r18: its listings and birth reads join `ledger` (the proof's, or
   * this call's own). r19: then a closing listing, and the verdict of `unsettled` over every reading in order:
   * each pid it names (a pid `relied` on or one any listing selects) is shown held, whatever its last reading said,
   * and `doubted` says why. Only a call whose `doubted` is empty may certify an end, give stop advice or accept a
   * keep or a recovery.
   */
  private async leftovers(
    id: string,
    leaders: readonly number[],
    judged: readonly ProcEntry[],
    relied: ReadonlySet<number> = new Set(),
    ledger: Ledger = { listings: [], births: new Map() },
  ): Promise<{ readonly found: Orphan[]; readonly doubted: Map<number, string> }> {
    const kept = this.kept(id);
    const selected = this.selector(leaders, judged);
    const pick = (row: Row): boolean => selected(row, () => this.coalitionOf(row.pid));
    const listed = [...(await this.rows(ledger)).values()].filter(pick);
    const seen = await this.observe(listed.map((row) => row.pid), ledger);
    const out: Orphan[] = [];
    for (const row of listed) {
      const one = seen.get(row.pid);
      if (one === undefined || one.kind === "gone") continue;
      if (one.kind === "seen" && (kept.has(one.instance) || !selected(one.row, () => one.coalition))) continue;
      out.push(shown(one));
    }
    await this.rows(ledger);
    const doubted = unsettled(ledger, relied, pick, new Set(listed.map((row) => row.pid)));
    return { found: held(out, doubted, ledger, (row) => relied.has(row.pid) || pick(row)), doubted };
  }

  /** Whether a row is in a group of `leaders` or a stray of `judged` (`leftovers`); `coalition` is read only when needed. */
  private selector(leaders: readonly number[], judged: readonly ProcEntry[]): (row: Row, coalition: () => bigint | null) => boolean {
    const uid = process.getuid?.() ?? -1;
    const own = this.coalitionOf(process.pid);
    const coalitions = own === null || judged.some((entry) => entry.coalition === undefined) ? null : new Set([own, ...judged.map((entry) => BigInt(entry.coalition as string))]);
    return (row, coalition) => {
      if (!live(row) || row.pid === process.pid) return false;
      if (leaders.includes(row.pgid)) return true;
      if (row.ppid !== 1 || row.uid !== uid || row.nice < this.nice) return false;
      if (coalitions === null) return true;
      const one = coalition();
      return one === null || coalitions.has(one);
    };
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

/** Candidate lists joined, each pid once. */
function merged(...lists: (readonly Orphan[])[]): Orphan[] {
  const out = new Map<number, Orphan>();
  for (const list of lists) for (const one of list) if (!out.has(one.pid)) out.set(one.pid, one);
  return [...out.values()];
}

/**
 * r18 (Sol r18, Astra r18): each pid that did not read as one process across every listing and kernel-birth read of
 * `ledger`, with why: two live listings that differ in command, parent, group, uid, nice or start; two kernel
 * births; or a kernel birth outside a live listing's start second. Before any filter: what a later reading showed
 * is never dropped because its row stopped qualifying. A pid listed live in some listings and not (or as a zombie)
 * in others is no conflict by itself: a process exits, or one starts, while the check reads; any other process
 * at that pid in a live listing is a difference between live listings, and `ps` names an exiting process
 * `(<name>)`, which is the same command.
 */
function conflicts(ledger: Ledger): Map<number, string> {
  const out = new Map<number, string>();
  const pids = new Set([...ledger.births.keys(), ...ledger.listings.flatMap((rows) => [...rows.keys()])]);
  for (const pid of pids) {
    const rows = ledger.listings.flatMap((listing) => {
      const row = listing.get(pid);
      return live(row) ? [row] : [];
    });
    const births = [...new Set((ledger.births.get(pid) ?? []).filter((birth) => birth !== null))];
    const first = rows[0];
    const one =
      rows.every((row) => first !== undefined && sameCommand(row.command, first.command) && row.ppid === first.ppid && row.pgid === first.pgid && row.uid === first.uid && Object.is(row.nice, first.nice) && row.start === first.start) &&
      births.length <= 1 &&
      births.every((birth) => rows.every((row) => sameSecond(birth, row.start)));
    if (!one)
      out.set(
        pid,
        `pid ${String(pid)} did not read as one process throughout this check (listed as ${[...new Set(rows.map((row) => `${row.command} (parent ${String(row.ppid)}, group ${String(row.pgid)}, uid ${String(row.uid)}, nice ${String(row.nice)}, started ${row.start})`))].join(", then ")}; kernel birth ${births.length === 0 ? "unread" : births.join(", then ")}): who it is is not verified; act on nothing shown for it, check again`,
      );
  }
  return out;
}

/**
 * r19 (Sol r19, Astra r19; Nova: quiescence, not more cases): each pid of `ledger` that keeps one check from being
 * acted on, with why. A pid matters when the check relies on it (`relied`: a recorded leader's birth pid) or a live
 * listing has it `eligible` (a group member or a stray). It is unsettled when:
 * - its readings disagree (`conflicts`, r18);
 * - it is relied on and was not in one state throughout: live in every listing, or gone (absent or a zombie) in
 *   every listing. Live then gone retires what an earlier listing showed (the old instance, match or recovery);
 *   gone then live is another process at that pid;
 * - the last two listings (complete `ps -A` snapshots, the second taken after everything else was read) differ for
 *   it: present in one only, or with another command, parent, group, uid, nice, state or start;
 * - it is eligible and live in the closing listing but `scanned` (the pids the first group and stray listing
 *   selected, the ones judged) lacks it: it appeared while the check read, so nothing judged it.
 * A quiescent check has none: its last two listings agree on every eligible pid, so what it judged is what runs.
 */
function unsettled(ledger: Ledger, relied: ReadonlySet<number>, eligible: (row: Row) => boolean, scanned: ReadonlySet<number>): Map<number, string> {
  const out = new Map<number, string>();
  const add = (pid: number, why: string): void => {
    if (!out.has(pid)) out.set(pid, `pid ${String(pid)} ${why}: act on nothing shown for it, check again`);
  };
  const shownAs = (row: Row | undefined): string =>
    row === undefined ? "not listed" : `${live(row) ? "" : "zombie "}${row.command} (parent ${String(row.ppid)}, group ${String(row.pgid)}, uid ${String(row.uid)}, nice ${String(row.nice)}, started ${row.start})`;
  const matters = (pid: number): boolean =>
    relied.has(pid) ||
    ledger.listings.some((listing) => {
      const row = listing.get(pid);
      return live(row) && eligible(row);
    });
  for (const [pid, why] of conflicts(ledger)) if (matters(pid)) out.set(pid, why);
  for (const pid of relied) {
    const states = ledger.listings.map((listing) => live(listing.get(pid)));
    if (states.some((state) => state !== states[0]))
      add(pid, `was not one process throughout this check (${states.map((state) => (state ? "running" : "gone")).join(", then ")}${states.slice(states.indexOf(false)).includes(true) ? ": gone, then running again is another process at that pid" : ""})`);
  }
  const [before, closing] = ledger.listings.slice(-2);
  if (before !== undefined && closing !== undefined) {
    for (const pid of new Set([...before.keys(), ...closing.keys()])) {
      if (!matters(pid)) continue;
      const [a, b] = [shownAs(before.get(pid)), shownAs(closing.get(pid))];
      if (a !== b) add(pid, `changed between the last two listings of this check (${a}, then ${b})`);
    }
    for (const row of closing.values()) if (live(row) && eligible(row) && !scanned.has(row.pid) && !relied.has(row.pid)) add(row.pid, `first appeared while this check read (${shownAs(row)}), so nothing judged it`);
  }
  return out;
}

/** One process's command as two listings print it: the same, or the exiting form `(<name>)` of it (`<name>`: the executable's first 16 characters, the kernel's `p_comm`). */
function sameCommand(a: string, b: string): boolean {
  if (a === b) return true;
  const named = (paren: string, full: string): boolean => {
    const inner = /^\((.+)\)$/.exec(paren)?.[1];
    return inner !== undefined && (full.split("/").at(-1) ?? "").slice(0, 16) === inner;
  };
  return named(a, b) || named(b, a);
}

/** r18: `list` with each pid of `conflict` it holds, or that `wanted` picks in a live row of `ledger`, shown held: no instance, the conflict as why. */
function held(list: readonly Orphan[], conflict: ReadonlyMap<number, string>, ledger: Ledger, wanted: (row: Row) => boolean): Orphan[] {
  const out = new Map(list.map((one) => [one.pid, one] as const));
  for (const [pid, why] of conflict) {
    const rows = ledger.listings.flatMap((listing) => {
      const row = listing.get(pid);
      return live(row) ? [row] : [];
    });
    const one = out.get(pid) ?? (rows.some(wanted) ? rows.at(-1) : undefined);
    if (one !== undefined) out.set(pid, { pid, pgid: one.pgid, start: one.start, command: one.command, instance: null, unverified: why });
  }
  return [...out.values()];
}

/** An observed process as the operator sees it (r16): every field and the instance from the one observation. */
function shown(one: Exclude<Observed, { readonly kind: "gone" }>): Orphan {
  const { pid, pgid, start, command } = one.row;
  return { pid, pgid, start, command, instance: one.kind === "seen" ? one.instance : null, ...(one.kind === "unverified" ? { unverified: one.why } : {}) };
}

function named(list: readonly Orphan[]): string {
  return list.map((one) => `${String(one.pid)} (${one.command}, started ${one.start}, ${one.instance ?? one.unverified ?? "kernel birth unreadable: cannot be kept"})`).join(", ");
}

/** Astra r15: what is said of a process holding a recorded leader's pid and start second that no kernel birth tells from it. */
const UNRESOLVED = "identity unresolved; do not signal on this match";
const MATCH = `holds the recorded leader's pid and start second, but no kernel birth tells it from another process born in that second: ${UNRESOLVED}.`;

/** The Polaris-only way out of an unresolved match (Astra r15): verify by hand, then recover the entry without touching the process. */
function recovery(id: string): string {
  return `Do not stop it on this match. Check it by hand (its command, its parent, and whether its environment carries this lane's ${LANE_PROC_ENV} token: /bin/ps -wwE -o command= -p <pid>): only a process carrying the token is this lane's work. If it is positively not this lane's process, recover the entry and leave it running: relay-host assistant lane-procs-checked --agent ${id} --stale <pid>@<kernel birth> --reason <what you found> (every other process this check names must still be gone or kept).`;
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

/** `sysctl({CTL_KERN, KERN_PROC, KERN_PROC_PID, pid})`, loaded once; null where there is none (not Bun on macOS). */
let procSysctl: ((mib: Int32Array, buffer: Uint8Array, size: BigUint64Array) => number) | null | undefined;
/** `struct kinfo_proc` (arm64/x86_64): `kp_proc.p_starttime` (`timeval`: `tv_sec` i64, `tv_usec` i32) at 0, `kp_proc.p_pid` at 40. */
const KINFO_PROC_BYTES = 648;

/**
 * The kernel's birth of `pid` (r15): its start time to the microsecond (`sec.µs`, the `p_starttime` `ps` prints to
 * the second as `lstart`), which exec keeps and no other process of this boot shares with that pid; null when the
 * kernel does not say (the pid is gone, or this is not Bun on macOS). Any process, any uid: what `ps` reads too.
 */
export function kernelBirthOf(pid: number): string | null {
  if (procSysctl === undefined) {
    procSysctl = null;
    if (process.platform === "darwin" && process.versions["bun"] !== undefined) {
      // Required here, not imported: the unit tests load this module under Node, which has no `bun:ffi`.
      const ffi = require("bun:ffi") as BunFfi;
      const { sysctl } = ffi.dlopen("/usr/lib/libSystem.B.dylib", {
        sysctl: { args: [ffi.FFIType.ptr, ffi.FFIType.u32, ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.ptr, ffi.FFIType.u64], returns: ffi.FFIType.i32 },
      }).symbols;
      procSysctl = (mib, buffer, size) => sysctl(ffi.ptr(mib), mib.length, ffi.ptr(buffer), ffi.ptr(size), null, 0);
    }
  }
  if (procSysctl === null || !Number.isInteger(pid) || pid <= 0) return null;
  const buffer = new Uint8Array(KINFO_PROC_BYTES);
  const size = new BigUint64Array([BigInt(KINFO_PROC_BYTES)]);
  if (procSysctl(new Int32Array([1, 14, 1, pid]), buffer, size) !== 0 || size[0] !== BigInt(KINFO_PROC_BYTES)) return null;
  const view = new DataView(buffer.buffer);
  if (view.getInt32(40, true) !== pid) return null;
  const sec = view.getBigInt64(0, true);
  const usec = view.getInt32(8, true);
  return sec > 0n && usec >= 0 && usec < 1_000_000 ? `${String(sec)}.${String(usec).padStart(6, "0")}` : null;
}
