/**
 * Folder drops: a read-only snapshot of a folder an agent shared (`relay-linux share <dir>`), kept by
 * the host as one ordinary blob drop and drawn by the `files` widget. Nothing live: the card only
 * ever reads the snapshot taken at share time.
 *
 * Layout of the blob:
 *   1. a 32-byte ASCII header, `relay-folder 1 <manifest byte length, 16 digits>\n`;
 *   2. the manifest (`FolderManifest`) as JSON;
 *   3. the included files' bytes, each at its entry's `offset` counted from the end of the manifest.
 * Text files are stored as UTF-8 and images as base64 text, so every range a client reads decodes as
 * text. A client reads the header, then the manifest, then one file when it is opened, each with an
 * HTTP `Range` request (the host's `/drops` and the desktop's `relay-media:` both answer 206).
 */
import { z } from "zod";

/** The blob's media type; its drop name ends in `FOLDER_DROP_EXT`. */
export const FOLDER_DROP_MIME = "application/vnd.relay.folder";
export const FOLDER_DROP_EXT = ".relayfolder";
export const FOLDER_HEADER_BYTES = 32;
const HEADER = /^relay-folder 1 (\d{16})\n$/;

/** Image types a snapshot keeps (as base64) and the cards draw; every other non-text file is `binary`. */
export const FOLDER_IMAGE_TYPES: Readonly<Record<string, string>> = {
  ".png": "image/png",
  ".jpg": "image/jpeg",
  ".jpeg": "image/jpeg",
  ".gif": "image/gif",
  ".webp": "image/webp",
};

export const FolderEntry = z.object({
  /** "/"-separated, relative to the shared folder. */
  path: z.string().min(1),
  /** The file's size on disk in bytes. */
  size: z.number().int().nonnegative(),
  /**
   * `text`: UTF-8 in the blob. `image`: base64 in the blob (`mime` says its type). `large`: over the
   * per-file cap, not included. `binary`: neither text nor a kept image type, not included.
   * `omitted`: past the snapshot's total size cap, not included.
   */
  kind: z.enum(["text", "image", "large", "binary", "omitted"]),
  offset: z.number().int().nonnegative().optional(),
  /** Bytes stored in the blob (base64 length for an image). */
  length: z.number().int().nonnegative().optional(),
  mime: z.string().optional(),
});
export type FolderEntry = z.infer<typeof FolderEntry>;

export const FolderManifest = z.object({
  v: z.literal(1),
  /** The folder's own name, the card's title by default. */
  name: z.string(),
  /** Where it was taken, shown under the title (`work/texo-solid`). */
  root: z.string(),
  createdAt: z.number(),
  files: z.array(FolderEntry),
  /** Files left out past the snapshot's file-count cap. */
  truncated: z.number().int().nonnegative(),
});
export type FolderManifest = z.infer<typeof FolderManifest>;

/** The header for a manifest of `manifestBytes` UTF-8 bytes. */
export function folderHeader(manifestBytes: number): string {
  return `relay-folder 1 ${String(manifestBytes).padStart(16, "0")}\n`;
}

/** The manifest's byte length from a blob's first `FOLDER_HEADER_BYTES`; null when it is not a folder snapshot. */
export function parseFolderHeader(text: string): number | null {
  const match = HEADER.exec(text);
  return match?.[1] === undefined ? null : Number(match[1]);
}

/** Bytes `start` to `end` (inclusive) of a folder drop, decoded as UTF-8. */
export type FolderRangeReader = (start: number, end: number) => Promise<string>;

/** A snapshot whose manifest has been read: `base` is where the file bytes start. */
export interface OpenFolder {
  readonly manifest: FolderManifest;
  readonly base: number;
}

/** A folder drop's manifest, read with two ranges (header, then manifest). */
export async function readFolderManifest(read: FolderRangeReader): Promise<OpenFolder> {
  const length = parseFolderHeader(await read(0, FOLDER_HEADER_BYTES - 1));
  if (length === null) throw new Error("Not a folder snapshot");
  const json: unknown = JSON.parse(await read(FOLDER_HEADER_BYTES, FOLDER_HEADER_BYTES + length - 1));
  return { manifest: FolderManifest.parse(json), base: FOLDER_HEADER_BYTES + length };
}

/** One included file's stored text (an image's base64); throws for an entry the snapshot left out. */
export async function readFolderFile(read: FolderRangeReader, folder: OpenFolder, entry: FolderEntry): Promise<string> {
  if (entry.offset === undefined || entry.length === undefined) throw new Error(`${entry.path} is not in the snapshot`);
  if (entry.length === 0) return "";
  const start = folder.base + entry.offset;
  return read(start, start + entry.length - 1);
}

/** A `FolderRangeReader` over http(s) (or any scheme `fetch` serves with byte ranges). */
export function fetchRangeReader(url: string): FolderRangeReader {
  return async (start, end) => {
    const response = await fetch(url, { headers: { range: `bytes=${String(start)}-${String(end)}` } });
    if (response.status === 404) throw new Error("This snapshot is no longer on the host");
    if (response.status !== 206) throw new Error(`The host answered ${String(response.status)}`);
    return response.text();
  };
}

/** A folder or file in the card's tree. A folder has `children` (folders first, then by name). */
export interface FolderNode {
  readonly name: string;
  readonly path: string;
  readonly entry?: FolderEntry;
  readonly children?: readonly FolderNode[];
}

/** The manifest's files as a tree, folders first, each level sorted by name. */
export function folderTree(files: readonly FolderEntry[]): FolderNode[] {
  interface Dir {
    dirs: Map<string, Dir>;
    files: FolderEntry[];
  }
  const root: Dir = { dirs: new Map(), files: [] };
  for (const entry of files) {
    const parts = entry.path.split("/");
    let dir = root;
    for (const part of parts.slice(0, -1)) {
      let next = dir.dirs.get(part);
      if (next === undefined) {
        next = { dirs: new Map(), files: [] };
        dir.dirs.set(part, next);
      }
      dir = next;
    }
    dir.files.push(entry);
  }
  const byName = (a: string, b: string) => a.localeCompare(b, undefined, { sensitivity: "base", numeric: true });
  const build = (dir: Dir, prefix: string): FolderNode[] => [
    ...[...dir.dirs.entries()]
      .sort(([a], [b]) => byName(a, b))
      .map(([name, child]) => ({ name, path: prefix + name, children: build(child, `${prefix}${name}/`) })),
    ...dir.files
      .map((entry) => ({ name: entry.path.slice(prefix.length), path: entry.path, entry }))
      .sort((a, b) => byName(a.name, b.name)),
  ];
  return build(root, "");
}

/** The highlighter language hint for a file: its extension (`tsx`), or `dockerfile`/`makefile`; "" for none. */
export function folderLanguageOf(path: string): string {
  const name = path.slice(path.lastIndexOf("/") + 1).toLowerCase();
  if (name === "dockerfile" || name.startsWith("dockerfile.")) return "dockerfile";
  if (name === "makefile" || name === "gnumakefile") return "makefile";
  const dot = name.lastIndexOf(".");
  return dot <= 0 ? "" : name.slice(dot + 1);
}

/** Markdown files offer a rendered view beside the code. */
export function isFolderMarkdown(path: string): boolean {
  return /\.(md|markdown|mdx)$/i.test(path);
}

/** Human size: `812 B`, `14.2 KB`, `3.1 MB`. */
export function folderSize(bytes: number): string {
  if (bytes < 1024) return `${String(bytes)} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`;
}

/** What a file that is not in the snapshot says in place of its contents. */
export function folderEntryNote(entry: FolderEntry): string | null {
  switch (entry.kind) {
    case "large":
      return `Too large to include (${folderSize(entry.size)}).`;
    case "binary":
      return `Binary file (${folderSize(entry.size)}), not included.`;
    case "omitted":
      return "Left out: the snapshot reached its size limit.";
    case "text":
    case "image":
      return null;
  }
}
