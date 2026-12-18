// `share <folder>`: a read-only snapshot of a folder under ~/Eva/work, packed into one blob drop
// (layout in @relay/protocol folder-drop.ts) for the `files` widget. Taken at share time; the card
// never reads the disk.
//
// What goes in: the files git would show (`git ls-files --cached --others --exclude-standard`, so
// .gitignore holds) when the folder is in a repo, else a walk that does the same for each nested
// repo it meets. Never `secrets/`, `.git/`, `node_modules/`, `.env*`, `*.pem`, `*.key`, `id_*` (and
// `*.p12`/`*.pfx`), nor anything whose real path leaves ~/Eva/work. Text files and common images
// are included up to FOLDER_MAX_FILE_BYTES each and FOLDER_MAX_TOTAL_BYTES in all; anything else
// is listed with its size only.

import { spawnSync } from "node:child_process";
import { existsSync, lstatSync, readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { basename, extname, join, relative, sep } from "node:path";
import { FOLDER_IMAGE_TYPES, folderHeader, type FolderEntry, type FolderManifest } from "@relay/protocol";

export const FOLDER_MAX_FILE_BYTES = 512 * 1024;
export const FOLDER_MAX_TOTAL_BYTES = 20 * 1024 * 1024;
export const FOLDER_MAX_FILES = 5000;

const BLOCKED_DIRS: Readonly<Record<string, true>> = { secrets: true, ".git": true, node_modules: true };

/** Whether a "/"-separated path is one a snapshot must never hold. */
function blocked(path: string): boolean {
  const parts = path.split("/");
  if (parts.some((part) => BLOCKED_DIRS[part] === true)) return true;
  const name = (parts[parts.length - 1] ?? "").toLowerCase();
  return name.startsWith(".env") || name.startsWith("id_") || /\.(pem|key|p12|pfx)$/.test(name);
}

/** A path under `parent` (both real), or null when it is outside; "/"-separated. */
function inside(parent: string, path: string): string | null {
  const rel = relative(parent, path);
  if (rel === "") return "";
  if (rel.startsWith("..") || rel.startsWith(sep) || /^[a-zA-Z]:/.test(rel)) return null;
  return rel.split(sep).join("/");
}

/** The files git shows in `dir` (tracked plus untracked, not ignored), relative to it; null outside a repo. */
function gitFiles(dir: string): string[] | null {
  const run = spawnSync("git", ["-C", dir, "ls-files", "-z", "--cached", "--others", "--exclude-standard"], {
    encoding: "utf8",
    maxBuffer: 256 * 1024 * 1024,
    stdio: ["ignore", "pipe", "ignore"],
  });
  if (run.status !== 0) return null;
  return run.stdout.split("\0").filter((path) => path !== "");
}

/** Every file below `dir` (no symlinked folders), handing each nested repo to git. */
function walk(dir: string, prefix: string, out: string[]): void {
  for (const name of readdirSync(dir).sort()) {
    const rel = prefix + name;
    if (blocked(rel)) continue;
    const path = join(dir, name);
    const stat = lstatSync(path);
    if (!stat.isDirectory()) {
      out.push(rel);
      continue;
    }
    const listed = existsSync(join(path, ".git")) ? gitFiles(path) : null;
    if (listed === null) walk(path, `${rel}/`, out);
    else for (const file of listed) out.push(`${rel}/${file}`);
  }
}

/** The folder's files, "/"-separated and sorted: git's view inside a repo, else a walk. */
function listFiles(dir: string): string[] {
  // An empty answer also means the folder sits in a repo that ignores it (all of ~/Eva/work is
  // ignored by Eva's own repo): walk it instead.
  const listed = gitFiles(dir);
  const files = listed !== null && listed.length > 0 ? listed : [];
  if (files.length === 0) walk(dir, "", files);
  return files.filter((path) => !blocked(path)).sort();
}

/** UTF-8 text with no NUL byte. */
function isText(bytes: Uint8Array): boolean {
  if (bytes.subarray(0, 8000).includes(0)) return false;
  try {
    new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    return true;
  } catch {
    return false;
  }
}

export interface FolderSnapshot {
  readonly manifest: FolderManifest;
  /** The whole blob: header, manifest, file bytes. */
  readonly bytes: Uint8Array;
}

/** Why `path` can't be shared as a folder; thrown by `snapshotFolder`. */
export class FolderRefused extends Error {}

/**
 * Snapshots folder `path`, which must resolve (symlinks too) to a folder under `shareRoot`
 * (default ~/Eva/work). `home` is what the manifest's `root` is shown relative to.
 */
export function snapshotFolder(path: string, shareRoot = join(homedir(), "Eva", "work"), home = join(homedir(), "Eva")): FolderSnapshot {
  const root = realpathSync(shareRoot);
  const dir = realpathSync(path);
  const within = inside(root, dir);
  if (within === null || !statSync(dir).isDirectory())
    throw new FolderRefused(`share: only folders under ${shareRoot} can be shared (${dir} is not)`);
  if (within !== "" && blocked(within)) throw new FolderRefused(`share: ${dir} is a private folder`);

  const listed = listFiles(dir);
  const files: FolderEntry[] = [];
  const chunks: Buffer[] = [];
  let stored = 0;
  for (const rel of listed.slice(0, FOLDER_MAX_FILES)) {
    let real: string;
    try {
      real = realpathSync(join(dir, rel));
    } catch {
      continue; // tracked but deleted, or a dangling link
    }
    const fromRoot = inside(root, real);
    if (fromRoot === null || blocked(fromRoot)) continue;
    const stat = statSync(real);
    if (!stat.isFile()) continue;
    const size = stat.size;
    const mime = FOLDER_IMAGE_TYPES[extname(rel).toLowerCase()];
    if (size > FOLDER_MAX_FILE_BYTES) {
      files.push({ path: rel, size, kind: "large" });
      continue;
    }
    const raw = readFileSync(real);
    const body = mime !== undefined ? Buffer.from(raw.toString("base64"), "utf8") : isText(raw) ? raw : null;
    if (body === null) {
      files.push({ path: rel, size, kind: "binary" });
      continue;
    }
    if (stored + body.length > FOLDER_MAX_TOTAL_BYTES) {
      files.push({ path: rel, size, kind: "omitted" });
      continue;
    }
    files.push({ path: rel, size, kind: mime === undefined ? "text" : "image", offset: stored, length: body.length, ...(mime === undefined ? {} : { mime }) });
    chunks.push(body);
    stored += body.length;
  }
  const shown = inside(realpathSync(home), dir);
  const manifest: FolderManifest = {
    v: 1,
    name: basename(dir),
    root: shown ?? dir,
    createdAt: Date.now(),
    files,
    truncated: Math.max(0, listed.length - FOLDER_MAX_FILES),
  };
  const json = Buffer.from(JSON.stringify(manifest), "utf8");
  const bytes = Buffer.concat([Buffer.from(folderHeader(json.length), "ascii"), json, ...chunks]);
  return { manifest, bytes: new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.length) };
}
