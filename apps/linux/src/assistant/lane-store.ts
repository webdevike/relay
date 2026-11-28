// A managed assistant lane on disk: `<assistants dir>/<id>.lane.json`, next to the herdr-era record
// `<id>.json` (`store.ts`). The file is the lane's marker and its record: the lane is managed (the host
// runs it as its own `omp --mode rpc-ui` child) while the file exists and child-env.json `lanes` names
// it, or while the host's ownership ledger (`lanes-owned.json`, below) lists it. Only the host writes it,
// only inside a lane operation; the rollover job only checks that it exists and never parses it. A file the host cannot read holds
// that lane alone (`held`); it never turns the lane back into a herdr lane. Backing out writes the
// herdr record first, then renames the lane file to `<id>.lane.returned-<iso>.json`, kept for
// inspection, so a crash in between leaves the lane managed and the backout can simply run again.
// Both are fsync'd (file and directory) before the backout reports `returned`; a lane file that went
// missing during the backout is not a hand-back on its own: `retire` then writes the tombstone itself
// from the record the backout recovered, so a restart and the job see the hand-back either way.
// `write` throws on a failed write or rename (ENOSPC, EACCES): the caller holds that lane (`lane.ts`).

import { chmodSync, closeSync, existsSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { z } from "zod";
import { type AssistantRecord, FileAssistantStore } from "./store";

/** The last rollover the host ran for this lane (C2): `fresh` is answered only when this window's line was admitted. */
const LastRollover = z.object({
  /** The job's window start (ISO): one night's rollover. */
  window: z.string().min(1),
  at: z.string().min(1),
  result: z.enum(["rolled", "pending", "failed", "held"]),
  /** omp's admission of the rollover line: seen, not known (written, unanswered), or not taken. */
  line: z.enum(["admitted", "unknown", "failed"]),
  detail: z.string().optional(),
});
export type LastRollover = z.infer<typeof LastRollover>;

const LaneRecord = z.object({
  v: z.literal(1),
  /** The live session's transcript, or its launch directory until omp has written the file. */
  sessionFile: z.string().min(1).optional(),
  /** Earlier contexts, oldest first: the herdr-era history at the flip, then each managed session. */
  history: z.array(z.string().min(1)),
  /** Set when the host stopped launching this lane (an unclean close, a failed seed); only an operator clears it. */
  held: z.object({ reason: z.string().min(1), at: z.string().min(1) }).optional(),
  lastRollover: LastRollover.optional(),
});
export type LaneRecord = z.infer<typeof LaneRecord>;

/** What reading a lane file found: no file (not managed), a record, or a file that does not parse (managed and held). */
export type LaneRead =
  | { readonly kind: "absent" }
  | { readonly kind: "ok"; readonly record: LaneRecord }
  | { readonly kind: "invalid"; readonly reason: string };

export function lanePath(dir: string, id: string): string {
  return join(dir, `${id}.lane.json`);
}

/** fsyncs `path` (a file, or a directory after a rename or create in it). */
export function syncPath(path: string): void {
  const fd = openSync(path, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

function writeAtomic(path: string, data: string): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.tmp-${process.pid}`;
  writeFileSync(tmp, data, { mode: 0o600 });
  chmodSync(tmp, 0o600);
  syncPath(tmp);
  renameSync(tmp, path);
  syncPath(dirname(path));
}

export class LaneStore {
  constructor(readonly dir: string) {}

  path(id: string): string {
    return lanePath(this.dir, id);
  }

  /** The ids that have a lane file, managed or held; a file name that is not `<id>.lane.json` is ignored. */
  ids(): string[] {
    let names: string[];
    try {
      names = readdirSync(this.dir);
    } catch {
      return [];
    }
    return names
      .filter((name) => name.endsWith(".lane.json"))
      .map((name) => name.slice(0, -".lane.json".length))
      .filter((id) => /^[a-z0-9][a-z0-9-]*$/.test(id));
  }

  exists(id: string): boolean {
    return existsSync(this.path(id));
  }

  read(id: string): LaneRead {
    const path = this.path(id);
    if (!existsSync(path)) return { kind: "absent" };
    let raw: string;
    try {
      raw = readFileSync(path, "utf8");
    } catch (error) {
      return { kind: "invalid", reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` };
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      return { kind: "invalid", reason: "not JSON" };
    }
    const parsed = LaneRecord.safeParse(json);
    if (!parsed.success)
      return { kind: "invalid", reason: parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ") };
    return { kind: "ok", record: parsed.data };
  }

  write(id: string, record: LaneRecord): void {
    writeAtomic(this.path(id), `${JSON.stringify(LaneRecord.parse(record), null, 2)}\n`);
  }

  /**
   * Renames the lane file out of the way (the lane is no longer managed) and returns the tombstone's
   * path, durably. A lane file that is gone (deleted during the backout) is not taken as handed back:
   * the tombstone is written from `record` instead (`restored`), so a restart and the job both find
   * it; with no `record` that is an error, never a silent success.
   */
  retire(id: string, at: Date, record?: LaneRecord): { readonly path: string; readonly restored: boolean } {
    const to = join(this.dir, `${id}.lane.returned-${at.toISOString().replace(/[:.]/g, "-")}.json`);
    try {
      renameSync(this.path(id), to);
      syncPath(this.dir);
      return { path: to, restored: false };
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
    }
    if (record === undefined) throw new Error(`${id}.lane.json is missing; nothing to retire`);
    writeAtomic(to, `${JSON.stringify(LaneRecord.parse(record), null, 2)}\n`);
    return { path: to, restored: true };
  }
}

/** Saves the herdr-era record of `id` and fsyncs it and its directory: the hand-back's first durable write. */
export function saveHerdrDurably(dir: string, id: string, record: AssistantRecord): void {
  herdrStore(dir, id).save(record);
  syncPath(join(dir, `${id}.json`));
  syncPath(dir);
}

/** The herdr-era record of `id` (`<dir>/<id>.json`), through the host's own store so the bytes match what it always wrote. */
export function herdrStore(dir: string, id: string): FileAssistantStore {
  return new FileAssistantStore(join(dir, `${id}.json`));
}

/** `history` with `file` appended once (absent or already present: unchanged). */
export function withHistory(history: readonly string[], file: string | undefined): string[] {
  if (file === undefined || history.includes(file)) return [...history];
  return [...history, file];
}

/** The lane record a flip starts from: the herdr record's history plus its live file, no pointer (the next launch seeds from the newest). */
export function laneFromHerdr(record: AssistantRecord | null): LaneRecord {
  return { v: 1, history: withHistory(record?.history ?? [], record?.sessionFile) };
}

// The host's ownership ledger (C1): `<assistantsDir>/lanes-owned.json`, `{"v":1,"owned":{"<id>":{"since":"<iso>"}}}`.
// Only the host writes it (tmp + fsync + rename + dir fsync): an id is added before a flip first publishes its
// lane file and removed only after a durable return (herdr record and tombstone fsync'd). An owned lane stays
// managed whatever child-env.json `lanes` says later (held while it does not positively name it). A valid entry is
// the only recovery authority for an id `lanes` excludes: its lane file, launch dir or process record alone is a
// stray, and so is any of them while the ledger cannot be read (r9 D3). `since` is the ownership's generation: a
// backout tombstone older than it is an earlier flip's return, never this one's. The rollover job reads it, never writes it.

export const OWNED_LEDGER = "lanes-owned.json";

/** r10 E1: a stamp is a generation only as the host writes it (`toISOString`); anything else makes the whole ledger invalid. */
const IsoStamp = z.string().refine((stamp) => {
  const at = new Date(stamp);
  return Number.isFinite(at.getTime()) && at.toISOString() === stamp;
}, "is not an ISO-8601 UTC timestamp as the host writes it");

const OwnedLedger = z
  .object({
    v: z.literal(1),
    owned: z.record(z.string().regex(/^[a-z0-9][a-z0-9-]*$/), z.object({ since: IsoStamp }).strict()),
  })
  .strict();
type OwnedLedger = z.infer<typeof OwnedLedger>;

/**
 * What reading the ledger found: the owned ids with when each was taken (`since`, ms), no ledger yet, or one
 * that cannot be read or parsed (fail closed).
 */
export type OwnedRead =
  | { readonly kind: "ok"; readonly owned: Set<string>; readonly since: ReadonlyMap<string, number> }
  | { readonly kind: "absent" }
  | { readonly kind: "invalid"; readonly reason: string };

function parseOwned(assistantsDir: string): { readonly kind: "ok"; readonly ledger: OwnedLedger } | { readonly kind: "absent" } | { readonly kind: "invalid"; readonly reason: string } {
  let raw: string;
  try {
    raw = readFileSync(join(assistantsDir, OWNED_LEDGER), "utf8");
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return { kind: "absent" };
    return { kind: "invalid", reason: `unreadable: ${error instanceof Error ? error.message : String(error)}` };
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { kind: "invalid", reason: "not JSON" };
  }
  const parsed = OwnedLedger.safeParse(json);
  if (!parsed.success) return { kind: "invalid", reason: parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ") };
  return { kind: "ok", ledger: parsed.data };
}

export function readOwnedLedger(assistantsDir: string): OwnedRead {
  const read = parseOwned(assistantsDir);
  if (read.kind !== "ok") return read;
  const entries = Object.entries(read.ledger.owned);
  return { kind: "ok", owned: new Set(entries.map(([id]) => id)), since: new Map(entries.map(([id, entry]) => [id, Date.parse(entry.since)])) };
}

/**
 * Records `id` as host-owned (`owned`) or not, durably; unchanged when it already is. Throws on a failed
 * write, and on a ledger that cannot be read (never overwritten: other entries would be lost).
 */
export function setOwned(assistantsDir: string, id: string, owned: boolean, at: Date): void {
  const read = parseOwned(assistantsDir);
  if (read.kind === "invalid") throw new Error(`${OWNED_LEDGER} is ${read.reason}`);
  const entries = read.kind === "ok" ? { ...read.ledger.owned } : {};
  if (id in entries === owned) return;
  if (owned) entries[id] = { since: at.toISOString() };
  else delete entries[id];
  writeAtomic(join(assistantsDir, OWNED_LEDGER), `${JSON.stringify(OwnedLedger.parse({ v: 1, owned: entries }), null, 2)}\n`);
}
