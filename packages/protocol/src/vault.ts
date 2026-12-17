// ---------------------------------------------------------------------------------------------
// The ticket vault served by the host: eCard ticket folders (`work/ecard/ENG-n/`) and legacy
// ledgers (`work/items/ENG-n.md`) live in the Mini's Eva root, so a desktop on another Mac (a thin
// client) reads them through `vault.req {rid, op}`, answered by `vault.res` with the same rid:
//
// - `summaries {keys}`: each ticket's stage strip (`tickets`); keys without a ledger are left out.
// - `ticket {key}`: one ticket's ledger, seven stages with their files, and proof (`ticket`).
// - `list {path}`: a folder of the vault's tree (`entries`): `work`, `work/ecard`, a ticket folder
//   and anything below it, `work/items` (ledgers only). Git worktrees inside a ticket folder are
//   never listed nor read.
// - `read {path}`: one file of that tree (`content`): text, an image's bytes (base64), or why not.
// - `board {have}`: what the Agents board reads (every ledger and each assistant's thread.md,
//   followups.json, sessions.json, auto-work.json), Eva-relative with mtimes (`files`); a file
//   whose mtime the desktop already holds (`have`) comes without its text.
//
// The shapes of `tickets` and `ticket` are Relay Desktop's vault contract (@evaos/contract
// vault.ts); the desktop checks them. A socket that sent `vault.watch` gets `vault.changed` when a
// ticket's ledger, stage or proof files change (`keys`), and `board: true` when a file `board`
// answers with changed. Only sent to a host whose `welcome.features` has VAULT_FEATURE.
// ---------------------------------------------------------------------------------------------

import { z } from "zod";

export const VAULT_FEATURE = "vault";

/** A file read through `read` at most this many bytes (images before base64). */
export const MAX_VAULT_FILE_BYTES = 8 * 1024 * 1024;
/** A `board` file's text at most this many bytes; a larger one comes without text. */
export const MAX_VAULT_BOARD_FILE_BYTES = 2 * 1024 * 1024;

export const VaultRid = z.string().min(1).max(64);
export const VaultTicketKey = z
  .string()
  .regex(/^[A-Z][A-Z0-9]*-\d{1,7}$/)
  .max(40);
/** Eva-relative, `/`-separated, never absolute, never `..`. */
export const VaultPath = z.string().max(4096);

export const VaultOp = z.enum(["summaries", "ticket", "list", "read", "board"]);
export type VaultOp = z.infer<typeof VaultOp>;

export const VaultReq = z.object({
  t: z.literal("vault.req"),
  rid: VaultRid,
  op: VaultOp,
  keys: z.array(VaultTicketKey).max(100).optional(),
  key: VaultTicketKey.optional(),
  path: VaultPath.optional(),
  /** `board`: the mtime (ms) the desktop holds per Eva-relative path. */
  have: z.record(z.number()).optional(),
});
export type VaultReq = z.infer<typeof VaultReq>;

export const VaultEntry = z.object({
  name: z.string().max(1024),
  /** Eva-relative. */
  path: VaultPath,
  kind: z.enum(["file", "dir"]),
});
export type VaultEntry = z.infer<typeof VaultEntry>;

export const VaultContent = z.discriminatedUnion("kind", [
  z.object({
    kind: z.literal("text"),
    text: z.string(),
    mtimeMs: z.number(),
    size: z.number().int().nonnegative(),
    /** sha1 hex of the bytes. */
    hash: z.string().max(128),
  }),
  z.object({
    kind: z.literal("image"),
    mime: z.string().max(100),
    /** The bytes, base64. */
    data: z.string(),
    mtimeMs: z.number(),
    size: z.number().int().nonnegative(),
  }),
  z.object({ kind: z.literal("binary"), size: z.number().int().nonnegative() }),
  z.object({ kind: z.literal("too-large"), size: z.number().int().nonnegative() }),
]);
export type VaultContent = z.infer<typeof VaultContent>;

export const VaultBoardFile = z.object({
  /** Eva-relative. */
  path: VaultPath,
  mtimeMs: z.number(),
  /** Absent when `have` already held this mtime, or the file is over MAX_VAULT_BOARD_FILE_BYTES. */
  text: z.string().optional(),
});
export type VaultBoardFile = z.infer<typeof VaultBoardFile>;

export const VaultRes = z.object({
  t: z.literal("vault.res"),
  rid: VaultRid,
  ok: z.boolean(),
  code: z.enum(["not-found", "invalid", "too-large", "internal"]).optional(),
  error: z.string().max(2000).optional(),
  /** `summaries`: @evaos/contract VaultSummary objects. */
  tickets: z.array(z.unknown()).max(100).optional(),
  /** `ticket`: an @evaos/contract VaultTicket. */
  ticket: z.unknown().optional(),
  entries: z.array(VaultEntry).max(5000).optional(),
  content: VaultContent.optional(),
  files: z.array(VaultBoardFile).max(5000).optional(),
});
export type VaultRes = z.infer<typeof VaultRes>;

/** Frames a desktop sends. */
export const VaultClientFrames = [VaultReq, z.object({ t: z.literal("vault.watch") })] as const;

/** Frames the host sends. */
export const VaultServerFrames = [
  VaultRes,
  z.object({
    t: z.literal("vault.changed"),
    keys: z.array(z.string().max(40)).max(500),
    board: z.boolean(),
  }),
] as const;
