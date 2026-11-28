// omp chat transcripts and image blobs under the host's omp dir (`~/.omp`), read raw for paired
// devices. Each store is an omp agent dir: the default `agent/` and every named profile's
// `profiles/<profile>/agent/`. In each: `sessions/<dir>/<name>.jsonl` (top-level transcripts) and
// `blobs/<sha256>[.<ext>]`. Subagent transcripts nest in folders below
// (`sessions/<dir>/<session stem>[/<subagent stem>...]/<name>.jsonl`, each with its `<name>.md`
// result once it finished); they are read by naming that folder path as `parent`. The list carries
// a recent transcript's direct subagent files (`subs`) so a device can show its subagents.
// Every request names single path segments, and symlinks are refused, so nothing outside those
// dirs is ever opened.
import { closeSync, lstatSync, openSync, readdirSync, readFileSync, readSync, type Dirent, type Stats } from "node:fs";
import { homedir } from "node:os";
import { join, relative, sep } from "node:path";
import type { SessionFile } from "@relay/protocol";
import { z } from "zod";
import { type LaneStore, herdrStore, withHistory } from "../assistant/lane-store";
import { OMP_CHANGE_LOG } from "@relay/protocol/omp-files";
/** Largest raw slice one `session.chunk` carries (base64 on the wire). */
export const MAX_SESSION_CHUNK = 256 * 1024;
/** A transcript written this recently lists its subagent files. */
export const SUBS_RECENT_MS = 2 * 24 * 60 * 60 * 1000;
/** What a subagent folder holds that a device reads: transcripts and their result notes. */
const SUB_FILE = /\.(?:jsonl|md)$/;
const HASH = /^[0-9a-f]{64}$/;
/** omp stores a blob as `<hash>` or `<hash>.<ext>`. */
const BLOB_NAMES = ["", ".png", ".jpg", ".jpeg", ".webp", ".gif"];
const BLOB_MIME: readonly [string, (bytes: Buffer) => boolean][] = [
  ["image/png", (b) => b.subarray(0, 4).toString("hex") === "89504e47"],
  ["image/jpeg", (b) => b.subarray(0, 3).toString("hex") === "ffd8ff"],
  ["image/gif", (b) => b.subarray(0, 4).toString("latin1") === "GIF8"],
  ["image/webp", (b) => b.subarray(8, 12).toString("latin1") === "WEBP"],
];
export interface SessionChunk {
  readonly data: string;
  readonly size: number;
}
export interface Blob {
  readonly mime: string;
  readonly data: string;
}
/** A transcript found by session id: its store's `profile` (absent for the default store) and absolute path. */
export interface SessionLocation {
  readonly profile?: string;
  readonly path: string;
}
/** A single, non-dot path segment. */
function segment(value: string): boolean {
  return value.length > 0 && !value.startsWith(".") && !value.includes("/") && !value.includes("\\") && !value.includes("\0");
}
/**
 * A managed assistant lane's transcripts (`<relay config>/omp-sessions/<id>/<launchId>/<name>.jsonl`): the
 * host's own `omp --mode rpc-ui` children write there, outside every omp store. ONE read-only allowlist for
 * managed AND returned history: the files the thread's records name (the herdr record `<id>.json`, whose
 * history holds the managed era after a backout, each returned tombstone `<id>.lane.returned-<iso>.json`,
 * then the live lane record `<id>.lane.json`), and only when they sit exactly at that depth under
 * `sessionsRoot`. Listed and read like a store's transcripts, under a synthetic
 * `dir` of `managed~<id>~<position in the thread's merged record order>~<launchId>` (position keeps the
 * thread's order for a device that has only this list, and is the same before and after a backout). Never a
 * resume source: `fileForSessionId` skips them.
 */
export interface ManagedLanes {
  readonly sessionsRoot: string;
  /** Each managed or returned thread's recorded transcripts, oldest first. */
  readonly threads: () => readonly { readonly id: string; readonly files: readonly string[] }[];
}
const RETURNED_RECORD = /^([a-z0-9][a-z0-9-]*)\.lane\.returned-.+\.json$/;
/** The pointer fields every record flavour (lane file, tombstone, herdr record) shares; anything else is ignored. */
const Pointers = z.object({ history: z.array(z.string().min(1)).default([]), sessionFile: z.string().min(1).optional() });
function pointersOf(path: string): { history: string[]; sessionFile?: string | undefined } | null {
  try {
    const parsed = Pointers.safeParse(JSON.parse(readFileSync(path, "utf8")));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}
function namesIn(dir: string): string[] {
  try {
    return readdirSync(dir);
  } catch {
    return [];
  }
}
/**
 * The transcripts a thread's records name, oldest first, each once: the herdr record's `history` and live
 * file (after a backout it holds the managed era), then every returned tombstone's (by name, so by time),
 * then the live lane record's `history` and `sessionFile`. Before omp wrote its file `sessionFile` is the
 * launch directory, not a transcript: skipped. The one reader of these records, for Artifacts and the allowlist.
 */
export function laneTranscripts(store: Pick<LaneStore, "read" | "dir">, id: string): string[] {
  if (!MANAGED_PART.test(id)) return [];
  const herdr = herdrStore(store.dir, id).load();
  const files: string[] = herdr === null ? [] : withHistory(herdr.history, herdr.sessionFile);
  for (const name of namesIn(store.dir).filter((n) => RETURNED_RECORD.exec(n)?.[1] === id).sort()) {
    const tomb = pointersOf(join(store.dir, name));
    if (tomb !== null) files.push(...withHistory(tomb.history, tomb.sessionFile));
  }
  const read = store.read(id);
  if (read.kind === "ok") files.push(...withHistory(read.record.history, read.record.sessionFile));
  return [...new Set(files)].filter((file) => file.endsWith(".jsonl"));
}
/** `ManagedLanes` over a host's records: every id with a lane file, a returned tombstone or a launch directory under `sessionsRoot`. */
export function managedLanesOf(store: Pick<LaneStore, "read" | "ids" | "dir">, sessionsRoot: string): ManagedLanes {
  return {
    sessionsRoot,
    threads: () => {
      const ids = new Set(store.ids());
      for (const name of namesIn(store.dir)) {
        const id = RETURNED_RECORD.exec(name)?.[1];
        if (id !== undefined) ids.add(id);
      }
      for (const entry of entries(sessionsRoot)) if (entry.isDirectory() && /^[a-z0-9][a-z0-9-]*$/.test(entry.name)) ids.add(entry.name);
      return [...ids].map((id) => ({ id, files: laneTranscripts(store, id) }));
    },
  };
}
interface ManagedFile {
  readonly dir: string;
  readonly name: string;
  readonly path: string;
  readonly launchDir: string;
  readonly id: string;
  readonly launchId: string;
}
const MANAGED_PART = /^[A-Za-z0-9][A-Za-z0-9-]*$/;
const MANAGED_DIR = /^managed~([A-Za-z0-9][A-Za-z0-9-]*)~\d+~([A-Za-z0-9][A-Za-z0-9-]*)$/;
function lstat(path: string): Stats | null {
  try {
    return lstatSync(path);
  } catch {
    return null;
  }
}
function entries(dir: string): Dirent[] {
  try {
    return readdirSync(dir, { withFileTypes: true });
  } catch {
    return [];
  }
}
export class SessionFiles {
  constructor(
    private readonly ompDir: string = join(homedir(), ".omp"),
    private readonly now: () => number = Date.now,
    /** Managed assistant lanes' transcripts, listed and read beside the stores'; null on a host with none. */
    private readonly managed: ManagedLanes | null = null,
  ) {}
  /** Every top-level transcript of every store and every managed lane record, newest first; recent ones with their subagent files. */
  list(): SessionFile[] {
    const recent = this.now() - SUBS_RECENT_MS;
    const files = this.storeList();
    for (const file of this.managedFiles()) {
      const stats = lstat(file.path);
      if (stats === null) continue;
      const subs = stats.mtimeMs >= recent ? this.subs(join(file.launchDir, file.name.slice(0, -".jsonl".length))) : [];
      files.push({ dir: file.dir, name: file.name, size: stats.size, mtime: stats.mtimeMs, ...(subs.length > 0 && { subs }) });
    }
    return files.sort((a, b) => b.mtime - a.mtime);
  }
  /** The omp stores' top-level transcripts, newest first (never a managed lane's: only these can be resumed). */
  private storeList(): SessionFile[] {
    const files: SessionFile[] = [];
    const recent = this.now() - SUBS_RECENT_MS;
    for (const profile of this.profiles()) {
      const sessionsDir = join(this.agentDir(profile), "sessions");
      const store = profile === undefined ? {} : { profile };
      for (const dir of entries(sessionsDir)) {
        if (!dir.isDirectory() || !segment(dir.name)) continue;
        for (const file of entries(join(sessionsDir, dir.name))) {
          if (!file.isFile() || !segment(file.name) || !file.name.endsWith(".jsonl")) continue;
          const stats = lstat(join(sessionsDir, dir.name, file.name));
          if (stats === null) continue;
          const subs = stats.mtimeMs >= recent ? this.subs(join(sessionsDir, dir.name, file.name.slice(0, -".jsonl".length))) : [];
          files.push({ ...store, dir: dir.name, name: file.name, size: stats.size, mtime: stats.mtimeMs, ...(subs.length > 0 && { subs }) });
        }
      }
    }
    return files.sort((a, b) => b.mtime - a.mtime);
  }
  /** The transcripts the lane records name that sit at `<root>/<id>/<launchId>/<name>.jsonl` as regular files: the managed allowlist. */
  private managedFiles(): ManagedFile[] {
    const managed = this.managed;
    if (managed === null) return [];
    const out: ManagedFile[] = [];
    const seen = new Set<string>();
    for (const { id, files } of managed.threads()) {
      files.forEach((file, position) => {
        if (seen.has(file)) return;
        const parts = relative(managed.sessionsRoot, file).split(sep);
        const [lane, launchId, name] = parts;
        if (parts.length !== 3 || lane !== id || launchId === undefined || name === undefined) return;
        if (!MANAGED_PART.test(id) || !MANAGED_PART.test(launchId) || !segment(name) || !name.endsWith(".jsonl")) return;
        const launchDir = join(managed.sessionsRoot, id, launchId);
        if (lstat(join(managed.sessionsRoot, id))?.isDirectory() !== true || lstat(launchDir)?.isDirectory() !== true) return;
        if (lstat(file)?.isFile() !== true) return;
        seen.add(file);
        out.push({ dir: `managed~${id}~${String(position)}~${launchId}`, name, path: file, launchDir, id, launchId });
      });
    }
    return out;
  }
  /** The direct `.jsonl`/`.md` files of a transcript's subagent folder (not omp's change journal). */
  private subs(folder: string): NonNullable<SessionFile["subs"]> {
    const out: NonNullable<SessionFile["subs"]> = [];
    for (const file of entries(folder)) {
      if (!file.isFile() || !segment(file.name) || !SUB_FILE.test(file.name) || file.name === OMP_CHANGE_LOG) continue;
      const stats = lstat(join(folder, file.name));
      if (stats !== null) out.push({ name: file.name, size: stats.size, mtime: stats.mtimeMs });
    }
    return out;
  }
  /** Raw bytes from `offset`, at most `limit` and `MAX_SESSION_CHUNK`; null when the file is not an allowed transcript. */
  read(profile: string | undefined, dir: string, name: string, offset: number, limit = MAX_SESSION_CHUNK, parent?: string): SessionChunk | null {
    const path = this.transcript(profile, dir, name, parent);
    if (path === null) return null;
    const fd = openSync(path, "r");
    try {
      const size = lstatSync(path).size;
      const buffer = Buffer.alloc(Math.max(0, Math.min(limit, MAX_SESSION_CHUNK, size - offset)));
      const read = readSync(fd, buffer, 0, buffer.length, offset);
      return { data: buffer.subarray(0, read).toString("base64"), size };
    } finally {
      closeSync(fd);
    }
  }
  /** The blob stored under `hash` (with or without an extension) in any store; null when there is none. */
  blob(hash: string): Blob | null {
    if (!HASH.test(hash)) return null;
    for (const profile of this.profiles()) {
      const blobsDir = join(this.agentDir(profile), "blobs");
      const path = BLOB_NAMES.map((ext) => join(blobsDir, hash + ext)).find((p) => lstat(p)?.isFile() === true);
      if (path === undefined) continue;
      const bytes = readFileSync(path);
      const mime = BLOB_MIME.find(([, matches]) => matches(bytes))?.[0] ?? "application/octet-stream";
      return { mime, data: bytes.toString("base64") };
    }
    return null;
  }
  /** The transcript of omp session `id` (`<stamp>_<id>.jsonl`) in any store; null when none exists. */
  fileForSessionId(id: string): SessionLocation | null {
    const suffix = `_${id}.jsonl`;
    const file = this.storeList().find((entry) => entry.name.endsWith(suffix));
    if (file === undefined) return null;
    const path = join(this.agentDir(file.profile), "sessions", file.dir, file.name);
    return file.profile === undefined ? { path } : { profile: file.profile, path };
  }
  /** `undefined` (the default store) followed by every named profile that has an agent dir. */
  private profiles(): (string | undefined)[] {
    const named = entries(join(this.ompDir, "profiles"))
      .filter((entry) => entry.isDirectory() && segment(entry.name) && lstat(this.agentDir(entry.name))?.isDirectory() === true)
      .map((entry) => entry.name);
    return [undefined, ...named];
  }
  private agentDir(profile: string | undefined): string {
    return profile === undefined ? join(this.ompDir, "agent") : join(this.ompDir, "profiles", profile, "agent");
  }
  private transcript(profile: string | undefined, dir: string, name: string, parent?: string): string | null {
    const folders = parent === undefined ? [] : parent.split("/");
    // A subagent's result note (`.md`) is read like its transcript; top-level files are transcripts only.
    const allowed = parent === undefined ? name.endsWith(".jsonl") : SUB_FILE.test(name);
    if (!segment(dir) || !segment(name) || !allowed || !folders.every(segment)) return null;
    if (profile === undefined && MANAGED_DIR.test(dir)) return this.managedTranscript(dir, name, folders);
    if (profile !== undefined && (!segment(profile) || lstat(join(this.ompDir, "profiles", profile))?.isDirectory() !== true)) return null;
    const agentDir = this.agentDir(profile);
    if (lstat(agentDir)?.isDirectory() !== true || lstat(join(agentDir, "sessions"))?.isDirectory() !== true) return null;
    let folder = join(agentDir, "sessions", dir);
    if (lstat(folder)?.isDirectory() !== true) return null;
    for (const part of folders) {
      folder = join(folder, part);
      if (lstat(folder)?.isDirectory() !== true) return null;
    }
    const path = join(folder, name);
    return lstat(path)?.isFile() === true ? path : null;
  }
  /** A listed managed transcript (`name` at the top, or below the folder of an allowlisted transcript's stem); null for anything else. */
  private managedTranscript(dir: string, name: string, folders: readonly string[]): string | null {
    const [, id, launchId] = MANAGED_DIR.exec(dir) ?? [];
    const files = this.managedFiles().filter((file) => file.id === id && file.launchId === launchId);
    if (folders.length === 0) return files.find((file) => file.name === name)?.path ?? null;
    const top = files.find((file) => file.name === `${folders[0] ?? ""}.jsonl`);
    if (top === undefined) return null;
    let folder = top.launchDir;
    for (const part of folders) {
      folder = join(folder, part);
      if (lstat(folder)?.isDirectory() !== true) return null;
    }
    const path = join(folder, name);
    return lstat(path)?.isFile() === true ? path : null;
  }
}
