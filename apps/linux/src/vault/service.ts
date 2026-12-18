// The ticket vault for Relay Desktops on other Macs (protocol vault.ts): eCard ticket folders and
// legacy ledgers live in this Mac's Eva root, so a thin client reads them through `vault.req`.
// Only the vault's tree is served (work/ecard ticket folders, work/items ledgers, the Agents
// board's files); git worktrees inside a ticket folder, dot paths and node_modules never are. A
// folder watch tells watching desktops which tickets changed and whether the board did.

import { createHash } from "node:crypto";
import { existsSync, watch, type Dirent, type FSWatcher } from "node:fs";
import { readFile, readdir, realpath, stat } from "node:fs/promises";
import { isAbsolute, join, relative, sep } from "node:path";
import {
  MAX_VAULT_BOARD_FILE_BYTES,
  MAX_VAULT_FILE_BYTES,
  type VaultBoardFile,
  type VaultContent,
  type VaultEntry,
  type VaultReq,
  type VaultRes,
} from "@relay/protocol";
import {
  ECARD_DIR,
  ITEMS_DIR,
  TICKET_KEY,
  byName,
  changedKey,
  readSummary,
  readTicket,
  type VaultSummary,
} from "./read";

export type VaultResult = Omit<VaultRes, "t" | "rid">;

/** What a session needs of the vault. */
export interface VaultRelaying {
  /** Answers one request. Never throws. */
  handle(req: VaultReq): Promise<VaultResult>;
  /** Set by the server: these tickets changed (`keys`), and the Agents board's files did (`board`). */
  onChange: ((keys: string[], board: boolean) => void) | null;
}

export interface VaultServiceDeps {
  /** Eva's root. */
  readonly root: string;
  readonly log: (line: string) => void;
  /** How long the folder watch waits for a burst of writes to settle (tests pass less). */
  readonly debounceMs?: number;
}

/** The files the Agents board reads per assistant folder. */
const AGENT_FILES = new Set(["thread.md", "followups.json", "sessions.json", "auto-work.json", "tracking.json"]);

const MIME: Record<string, string> = {
  png: "image/png",
  jpg: "image/jpeg",
  jpeg: "image/jpeg",
  gif: "image/gif",
  webp: "image/webp",
  svg: "image/svg+xml",
  avif: "image/avif",
};

/** A `work/items` file the board reads as a ledger: `<stem>.md`, the stem without `.` or a leading `_`. */
const isItemsLedger = (name: string): boolean =>
  name.endsWith(".md") && !name.slice(0, -3).includes(".") && !name.startsWith("_");

/** A path outside the vault's tree, or inside a worktree. */
const OUTSIDE = "Not in the ticket vault.";

function refuse(code: NonNullable<VaultRes["code"]>, error: string): VaultResult {
  return { ok: false, code, error };
}

/** An Eva-relative path's segments, or null when it is absolute, leaves the root or is malformed. */
function segments(p: string | undefined): string[] | null {
  if (p === undefined || p.includes("\0") || p.includes("\\") || isAbsolute(p)) return null;
  if (p === "") return [];
  const parts = p.split("/");
  return parts.some((s) => s === "" || s === "." || s === "..") ? null : parts;
}

export class VaultService implements VaultRelaying {
  onChange: ((keys: string[], board: boolean) => void) | null = null;
  private readonly pendingKeys = new Set<string>();
  private pendingBoard = false;
  private watchers: FSWatcher[] = [];
  private timer: Timer | undefined;
  private rootReal: Promise<string> | null = null;

  constructor(private readonly deps: VaultServiceDeps) {}

  /** The assistants' folders: work/eva/agents, else work/agents. */
  private agentsDir(): string {
    const eva = join(this.deps.root, "work", "eva", "agents");
    return existsSync(eva) ? eva : join(this.deps.root, "work", "agents");
  }

  /** Starts the folder watches on the vault's folders that exist. */
  start(): void {
    const dirs: [string, boolean][] = [
      [join(this.deps.root, ECARD_DIR), true],
      // Ledgers sit right in work/items; its worktrees need no watch.
      [join(this.deps.root, ITEMS_DIR), false],
      [this.agentsDir(), true],
    ];
    for (const [dir, recursive] of dirs) {
      if (!existsSync(dir)) continue;
      try {
        this.watchers.push(
          watch(dir, { recursive }, (_event, name) => {
            if (name !== null) this.changed(join(dir, name));
          }),
        );
      } catch (error) {
        this.deps.log(
          `vault: cannot watch ${dir}: ${error instanceof Error ? error.message : String(error)}`,
        );
      }
    }
  }

  stop(): void {
    clearTimeout(this.timer);
    this.timer = undefined;
    for (const w of this.watchers) w.close();
    this.watchers = [];
  }

  async handle(req: VaultReq): Promise<VaultResult> {
    try {
      return await this.run(req);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException | null)?.code;
      if (code === "ENOENT" || code === "ENOTDIR") return refuse("not-found", "No such file.");
      this.deps.log(
        `vault: ${req.op} ${req.key ?? req.path ?? ""} failed: ${error instanceof Error ? error.message : String(error)}`,
      );
      return refuse("internal", error instanceof Error ? error.message : String(error));
    }
  }

  private async run(req: VaultReq): Promise<VaultResult> {
    const root = this.deps.root;
    switch (req.op) {
      case "summaries": {
        const tickets: VaultSummary[] = [];
        for (const key of req.keys ?? []) {
          const summary = readSummary(root, key);
          if (summary !== null) tickets.push(summary);
        }
        return { ok: true, tickets };
      }
      case "ticket": {
        if (req.key === undefined) return refuse("invalid", "A ticket needs its key.");
        const ticket = readTicket(root, req.key);
        return ticket === null
          ? refuse("not-found", `${req.key} has no ledger.`)
          : { ok: true, ticket };
      }
      case "list": {
        const parts = segments(req.path);
        if (parts === null) return refuse("invalid", OUTSIDE);
        return this.list(parts);
      }
      case "read": {
        const parts = segments(req.path);
        if (parts === null || !this.readable(parts)) return refuse("invalid", OUTSIDE);
        const abs = join(root, ...parts);
        if (!(await this.inside(abs))) return refuse("invalid", OUTSIDE);
        return { ok: true, content: await this.content(abs) };
      }
      case "board":
        return { ok: true, files: await this.board(req.have ?? {}) };
    }
  }

  /** Whether `abs` (resolved) stays under Eva's root. Throws ENOENT for a missing path. */
  private async inside(abs: string): Promise<boolean> {
    this.rootReal ??= realpath(this.deps.root);
    const base = await this.rootReal;
    const real = await realpath(abs);
    return real === base || real.startsWith(base + sep);
  }

  /** Whether a ticket folder's top entry `name` is a git worktree (holds `.git`). */
  private worktree(key: string, name: string): boolean {
    return existsSync(join(this.deps.root, ECARD_DIR, key, name, ".git"));
  }

  /** A ticket folder or below, never a worktree, a dot path or node_modules. */
  private inTicket(parts: string[]): boolean {
    const [work, ecard, key, top] = parts;
    if (work !== "work" || ecard !== "ecard" || key === undefined || !TICKET_KEY.test(key))
      return false;
    if (parts.slice(3).some((s) => s.startsWith(".") || s === "node_modules")) return false;
    return top === undefined || !this.worktree(key, top);
  }

  /** A file `read` serves: a work/items ledger, or a file inside a ticket folder. */
  private readable(parts: string[]): boolean {
    const [work, folder, name] = parts;
    if (parts.length === 3 && work === "work" && folder === "items" && name !== undefined)
      return name.endsWith(".md") && !name.startsWith(".");
    return parts.length >= 4 && this.inTicket(parts);
  }

  private async list(parts: string[]): Promise<VaultResult> {
    const root = this.deps.root;
    const path = parts.join("/");
    const entry = (name: string, kind: VaultEntry["kind"]): VaultEntry => ({
      name,
      path: path === "" ? name : `${path}/${name}`,
      kind,
    });
    if (parts.length === 0)
      return { ok: true, entries: existsSync(join(root, "work")) ? [entry("work", "dir")] : [] };
    if (path === "work")
      return {
        ok: true,
        entries: ["ecard", "items"]
          .filter((name) => existsSync(join(root, "work", name)))
          .map((name) => entry(name, "dir")),
      };
    // A ticket folder itself: its worktrees are left out.
    const ticket = parts.length === 3 ? parts[2] : undefined;
    const listable = path === ECARD_DIR || path === ITEMS_DIR || this.inTicket(parts);
    if (!listable && !this.readable(parts)) return refuse("invalid", OUTSIDE);
    const abs = join(root, ...parts);
    if (!(await this.inside(abs))) return refuse("invalid", OUTSIDE);
    // The desktop reads this exact text as its own not-a-folder.
    if (!(await stat(abs)).isDirectory()) return refuse("invalid", "Not a folder.");
    if (!listable) return refuse("invalid", OUTSIDE);
    const dirs: VaultEntry[] = [];
    const files: VaultEntry[] = [];
    for (const d of await readdir(abs, { withFileTypes: true })) {
      if (d.name.startsWith(".") || d.name === "node_modules") continue;
      const kind = await this.kindOf(abs, d);
      if (kind === null) continue;
      if (path === ECARD_DIR) {
        if (kind === "dir" && TICKET_KEY.test(d.name)) dirs.push(entry(d.name, kind));
      } else if (path === ITEMS_DIR) {
        if (kind === "file" && d.name.endsWith(".md")) files.push(entry(d.name, kind));
      } else if (kind === "dir") {
        if (ticket === undefined || !this.worktree(ticket, d.name)) dirs.push(entry(d.name, kind));
      } else files.push(entry(d.name, kind));
    }
    const order = (a: VaultEntry, b: VaultEntry): number => byName.compare(a.name, b.name);
    return { ok: true, entries: [...dirs.sort(order), ...files.sort(order)] };
  }

  /** A listed entry's kind, following a symlink; null for anything else. */
  private async kindOf(dir: string, d: Dirent): Promise<VaultEntry["kind"] | null> {
    if (d.isDirectory()) return "dir";
    if (d.isFile()) return "file";
    if (!d.isSymbolicLink()) return null;
    try {
      const info = await stat(join(dir, d.name));
      return info.isDirectory() ? "dir" : info.isFile() ? "file" : null;
    } catch {
      return null;
    }
  }

  private async content(abs: string): Promise<VaultContent> {
    const info = await stat(abs);
    if (!info.isFile()) throw Object.assign(new Error("Not a file."), { code: "ENOENT" });
    if (info.size > MAX_VAULT_FILE_BYTES) return { kind: "too-large", size: info.size };
    const bytes = await readFile(abs);
    const ext = /\.([a-z0-9]+)$/i.exec(abs)?.[1]?.toLowerCase();
    const mime = ext === undefined ? undefined : MIME[ext];
    if (mime !== undefined)
      return {
        kind: "image",
        mime,
        data: bytes.toString("base64"),
        mtimeMs: info.mtimeMs,
        size: bytes.length,
      };
    let text: string;
    try {
      text = new TextDecoder("utf-8", { fatal: true }).decode(bytes);
    } catch {
      return { kind: "binary", size: bytes.length };
    }
    if (text.slice(0, 8000).includes("\0")) return { kind: "binary", size: bytes.length };
    return {
      kind: "text",
      text,
      mtimeMs: info.mtimeMs,
      size: bytes.length,
      hash: createHash("sha1").update(bytes).digest("hex"),
    };
  }

  /** Every file the Agents board reads, Eva-relative; text only when `have` lacks its mtime. */
  private async board(have: Record<string, number>): Promise<VaultBoardFile[]> {
    const root = this.deps.root;
    const names = async (dir: string): Promise<Dirent[]> => {
      try {
        return await readdir(dir, { withFileTypes: true });
      } catch {
        return [];
      }
    };
    const candidates: string[] = [];
    for (const d of await names(join(root, ITEMS_DIR)))
      if (!d.isDirectory() && isItemsLedger(d.name)) candidates.push(join(root, ITEMS_DIR, d.name));
    for (const d of await names(join(root, ECARD_DIR)))
      if (d.isDirectory() && TICKET_KEY.test(d.name))
        candidates.push(join(root, ECARD_DIR, d.name, `${d.name}.md`));
    const agents = this.agentsDir();
    for (const d of await names(agents))
      if (d.isDirectory() && !d.name.startsWith("."))
        for (const file of AGENT_FILES) candidates.push(join(agents, d.name, file));
    const files = await Promise.all(
      candidates.map(async (abs): Promise<VaultBoardFile | null> => {
        try {
          const info = await stat(abs);
          if (!info.isFile()) return null;
          const path = relative(root, abs).split(sep).join("/");
          if (have[path] === info.mtimeMs || info.size > MAX_VAULT_BOARD_FILE_BYTES)
            return { path, mtimeMs: info.mtimeMs };
          return { path, mtimeMs: info.mtimeMs, text: await readFile(abs, "utf8") };
        } catch {
          return null;
        }
      }),
    );
    return files.filter((f) => f !== null);
  }

  /** Queues a watched change at `abs` for the next debounced `onChange`. */
  private changed(abs: string): void {
    const key = changedKey(this.deps.root, abs);
    const board = this.isBoardFile(abs);
    if (key === null && !board) return;
    if (key !== null) this.pendingKeys.add(key);
    if (board) this.pendingBoard = true;
    this.timer ??= setTimeout(() => {
      this.flush();
    }, this.deps.debounceMs ?? 300);
  }

  /** A ledger, or one of an assistant folder's board files. */
  private isBoardFile(abs: string): boolean {
    const parts = relative(this.deps.root, abs).split(sep);
    const [work, folder, name, file] = parts;
    if (work === "work" && name !== undefined) {
      if (parts.length === 3 && folder === "items") return isItemsLedger(name);
      if (parts.length === 4 && folder === "ecard")
        return TICKET_KEY.test(name) && file === `${name}.md`;
    }
    const agent = relative(this.agentsDir(), abs).split(sep);
    const [assistant, agentFile] = agent;
    return (
      agent.length === 2 &&
      assistant !== undefined &&
      !assistant.startsWith(".") &&
      agentFile !== undefined &&
      AGENT_FILES.has(agentFile)
    );
  }

  private flush(): void {
    this.timer = undefined;
    const keys = [...this.pendingKeys];
    const board = this.pendingBoard;
    this.pendingKeys.clear();
    this.pendingBoard = false;
    this.onChange?.(keys, board);
  }
}
