// Durable receipts of the phone turns a managed lane was handed (r7 contract 4, Sol B2 / Astra 3a).
//
// A phone that never heard a turn's ack sends it again with the same `clientId` (and, from this
// round, `retry: true`). The host's command dedup and the thread's turn map live in memory, so after
// a host restart they would take an already-executed turn as new. For a managed lane the thread
// therefore appends `{agent, clientId, at, state}` here and fsyncs it **before** the input is
// written to the child, then appends the outcome. A later send of that `clientId` is answered from
// the newest line and never dispatched again, also once the lane is back on herdr (C4: the receipt
// belongs to the turn, not to the backend); a retry with no line is answered `turn_unknown`.
// A send answered from a receipt writes it again, so its retention runs from the phone's latest
// send: the phone resends on its own only within minutes (`apps/mobile/src/connection/commands.ts`:
// 45 s ack, 120 s queued per socket, 10 min unconfirmed), but its Try again on a stuck echo has no
// deadline while the app lives.
//
// One JSON line per change in `<relayConfigDir>/omp-lanes/turn-receipts.jsonl` (0600). At startup
// the file is read once, the newest line per (agent, clientId) wins, and lines older than
// `RECEIPT_TTL_MS` are dropped by an atomic rewrite. A torn last line (a crash mid-append) is
// skipped: its fsync never returned, so its turn never went out. A receipt carries no content.

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { AckFailure } from "../seams";

/** How long a receipt answers a send again, from its newest line (written again by every answered send); older lines are pruned at startup. */
export const RECEIPT_TTL_MS = 24 * 60 * 60_000;

/**
 * `pending`: recorded before the write to the child, no outcome since (the host may have died
 * mid-write); `delivered`: the lane took it; `unknown`: written, taking it never observed;
 * `refused`: refused before anything was written (`error` is the refusal).
 */
export type ReceiptState = "pending" | "delivered" | "unknown" | "refused";

const Receipt = z.object({
  agent: z.string().min(1),
  clientId: z.string().min(1),
  at: z.number(),
  state: z.enum(["pending", "delivered", "unknown", "refused"]),
  error: z.object({ code: z.string(), message: z.string() }).optional(),
});
export type TurnReceipt = Readonly<z.infer<typeof Receipt>> & { readonly error?: AckFailure["error"] };

/** What a managed thread needs of the receipts. */
export interface TurnReceiptStore {
  get(agent: string, clientId: string): TurnReceipt | undefined;
  /** Appends and fsyncs one line; throws when it is not on disk, and then remembers nothing new. */
  record(agent: string, clientId: string, state: ReceiptState, error?: AckFailure["error"]): void;
}

const keyOf = (agent: string, clientId: string): string => `${agent}\n${clientId}`;

export class TurnReceipts implements TurnReceiptStore {
  private readonly receipts = new Map<string, TurnReceipt>();
  /** Why the file could not be read at startup; every `record` then fails (nothing is sent without a receipt). */
  private readonly broken: string | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.broken = error instanceof Error ? error.message : String(error);
      log(`turn receipts: cannot read ${path} (${this.broken}); managed turns are refused until it is readable`);
      return;
    }
    const cutoff = now() - RECEIPT_TTL_MS;
    let lines = 0;
    for (const line of text.split("\n")) {
      if (line.trim() === "") continue;
      lines += 1;
      let parsed: z.SafeParseReturnType<unknown, z.infer<typeof Receipt>>;
      try {
        parsed = Receipt.safeParse(JSON.parse(line));
      } catch {
        continue;
      }
      if (parsed.success) this.receipts.set(keyOf(parsed.data.agent, parsed.data.clientId), parsed.data as TurnReceipt);
    }
    for (const [key, receipt] of this.receipts) if (receipt.at < cutoff) this.receipts.delete(key);
    if (lines === this.receipts.size) return;
    // Pruned or superseded lines: rewrite the newest line per turn, atomically. A failed rewrite keeps the old file, which still answers.
    const tmp = `${path}.tmp`;
    try {
      const fd = openSync(tmp, "w", 0o600);
      try {
        writeSync(fd, [...this.receipts.values()].map((receipt) => `${JSON.stringify(receipt)}\n`).join(""));
        fsyncSync(fd);
      } finally {
        closeSync(fd);
      }
      renameSync(tmp, path);
    } catch (error) {
      log(`turn receipts: cannot prune ${path}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  get(agent: string, clientId: string): TurnReceipt | undefined {
    return this.receipts.get(keyOf(agent, clientId));
  }

  record(agent: string, clientId: string, state: ReceiptState, error?: AckFailure["error"]): void {
    if (this.broken !== null) throw new Error(`turn receipts unreadable: ${this.broken}`);
    const receipt: TurnReceipt = { agent, clientId, at: this.now(), state, ...(error === undefined ? {} : { error: { code: error.code, message: error.message } }) };
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const fd = openSync(this.path, "a", 0o600);
    try {
      writeSync(fd, `${JSON.stringify(receipt)}\n`);
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    this.receipts.set(keyOf(agent, clientId), receipt);
  }
}
