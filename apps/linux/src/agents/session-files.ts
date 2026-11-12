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
import { join } from "node:path";
import type { SessionFile } from "@relay/protocol";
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
  ) {}
  /** Every top-level transcript of every store, newest first; recent ones with their subagent files. */
  list(): SessionFile[] {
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
  /** The direct `.jsonl`/`.md` files of a transcript's subagent folder. */
  private subs(folder: string): NonNullable<SessionFile["subs"]> {
    const out: NonNullable<SessionFile["subs"]> = [];
    for (const file of entries(folder)) {
      if (!file.isFile() || !segment(file.name) || !SUB_FILE.test(file.name)) continue;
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
  /**
   * Whether a transcript `keep` takes (by its top-level file name; a subagent's by its session's)
   * names blob `hash` (omp writes an image as `blob:sha256:<hash>`): which chats a blob shows in.
   */
  mentions(hash: string, keep: (name: string) => boolean): boolean {
    if (!HASH.test(hash)) return false;
    const token = `sha256:${hash}`;
    const names = (path: string): boolean => {
      if (lstat(path)?.isFile() !== true) return false;
      try {
        return readFileSync(path).includes(token);
      } catch {
        // Gone between the listing and the read.
        return false;
      }
    };
    // A session's subagent folder, its subagents' own folders below.
    const folder = (path: string, depth: number): boolean =>
      depth > 0 &&
      entries(path).some((entry) => segment(entry.name) && (entry.isDirectory() ? folder(join(path, entry.name), depth - 1) : entry.isFile() && entry.name.endsWith(".jsonl") && names(join(path, entry.name))));
    for (const profile of this.profiles()) {
      const sessionsDir = join(this.agentDir(profile), "sessions");
      for (const dir of entries(sessionsDir)) {
        if (!dir.isDirectory() || !segment(dir.name)) continue;
        for (const file of entries(join(sessionsDir, dir.name))) {
          if (!file.isFile() || !segment(file.name) || !file.name.endsWith(".jsonl") || !keep(file.name)) continue;
          const path = join(sessionsDir, dir.name, file.name);
          if (names(path) || folder(path.slice(0, -".jsonl".length), 8)) return true;
        }
      }
    }
    return false;
  }
  /** The transcript of omp session `id` (`<stamp>_<id>.jsonl`) in any store; null when none exists. */
  fileForSessionId(id: string): SessionLocation | null {
    const suffix = `_${id}.jsonl`;
    const file = this.list().find((entry) => entry.name.endsWith(suffix));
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
}
