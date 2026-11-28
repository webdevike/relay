// Durable receipts of the phone turns a managed lane was handed (r7 contract 4, Sol B2 / Astra 3a).
//
// A phone that never heard a turn's ack sends it again with the same `clientId` (and, from this
// round, `retry: true`). The host's command dedup and the thread's turn map live in memory, so after
// a host restart they would take an already-executed turn as new. For a managed lane the thread
// therefore appends `{agent, clientId, at, state}` here and fsyncs it **before** the input is
// written to the child, then appends the outcome. A later send of that `clientId` is answered from
// the newest line and never dispatched again, also once the lane is back on herdr (C4: the receipt
// belongs to the turn, not to the backend); a retry with no line is answered `turn_unknown`.
// Receipts never expire (r9 D2, Sol B5 / Astra 3): the phone's Try again on a stuck echo has no
// deadline while the app lives, so no age would be safe to forget a turn at.
//
// One JSON line per change in `<relayConfigDir>/omp-lanes/turn-receipts.jsonl` (0600). At startup
// (and on an operator reload, below) the file is read and the newest line per (agent, clientId)
// wins; superseded lines are compacted away by an atomic rewrite (nothing is dropped by age). A torn
// final line (no trailing newline: a crash mid-append) is skipped: its fsync never returned, so its
// turn never went out. Any other line that does not parse or validate makes the store `broken`, like
// a file that cannot be read: it answers nothing, records nothing, and the thread dispatches no phone
// turn with an id of a lane that is or ever was managed (`service.ts` `turn`: a `retry` is answered
// `turn_unknown`, a first send is refused). A receipt carries no content.
//
// Recovery of a broken store on the serving host (r10, Astra 4; no restart, no history deleted): the
// operator fixes the file (its permissions; or moves a corrupt line out to a kept copy
// `turn-receipts.jsonl.bad-<iso>`, never deleting the file), then runs `relay-host assistant
// receipts-reload` (`POST /assistant/receipts/reload`), which reads it again by the startup rules above
// and answers `reloaded`, or `broken` with the reason. Old ids keep their receipts and are answered
// from them, never dispatched again; an id whose only line was lost answers a `retry` `turn_unknown`
// (the lane is `everManaged`; nothing dispatched); a send without `retry` and without a receipt is new
// (protocol `assistant.turn`; pre-retry clients stay excluded from the canary, PLAN §8).

import { closeSync, fsyncSync, mkdirSync, openSync, readFileSync, renameSync, writeSync } from "node:fs";
import { dirname } from "node:path";
import { z } from "zod";
import type { AckFailure } from "../seams";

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
  /** Why the store could not be read at its last read (unreadable, or a line other than the final one invalid); null when it answers. */
  readonly broken: string | null;
  get(agent: string, clientId: string): TurnReceipt | undefined;
  /** Appends and fsyncs one line; throws when it is not on disk, and then remembers nothing new. */
  record(agent: string, clientId: string, state: ReceiptState, error?: AckFailure["error"]): void;
}

const keyOf = (agent: string, clientId: string): string => `${agent}\n${clientId}`;

export class TurnReceipts implements TurnReceiptStore {
  private receipts = new Map<string, TurnReceipt>();
  private brokenReason: string | null = null;

  constructor(
    private readonly path: string,
    private readonly now: () => number = Date.now,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    this.load();
  }

  /** Why the file could not be read at its last read; every `record` then fails (nothing is sent without a receipt). */
  get broken(): string | null {
    return this.brokenReason;
  }

  /**
   * The operator's reload after fixing the file (header): reads it again by the startup rules,
   * replacing everything remembered and `broken`; logs one line. Answers the broken reason, or null.
   */
  reload(): string | null {
    this.load();
    if (this.brokenReason === null) this.log(`turn receipts: reloaded ${this.path} (${String(this.receipts.size)} turns)`);
    return this.brokenReason;
  }

  private load(): void {
    const path = this.path;
    const log = this.log;
    this.receipts = new Map();
    this.brokenReason = null;
    let text: string;
    try {
      text = readFileSync(path, "utf8");
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
      this.brokenReason = `cannot read ${path} (${error instanceof Error ? error.message : String(error)})`;
      log(`turn receipts: ${this.brokenReason}; phone turns of lanes ever managed are refused until it is fixed`);
      return;
    }
    const lines = text.split("\n");
    // The segment after the last newline: empty, or a torn final line, skipped.
    const torn = lines.pop() !== "";
    let kept = 0;
    for (const [index, line] of lines.entries()) {
      if (line.trim() === "") continue;
      kept += 1;
      let parsed: z.SafeParseReturnType<unknown, z.infer<typeof Receipt>> | null = null;
      try {
        parsed = Receipt.safeParse(JSON.parse(line));
      } catch {
        parsed = null;
      }
      if (parsed?.success !== true) {
        this.receipts.clear();
        this.brokenReason = `line ${String(index + 1)} of ${path} is not a receipt`;
        log(`turn receipts: ${this.brokenReason}; phone turns of lanes ever managed are refused until it is fixed`);
        return;
      }
      this.receipts.set(keyOf(parsed.data.agent, parsed.data.clientId), parsed.data as TurnReceipt);
    }
    if (!torn && kept === this.receipts.size) return;
    // Superseded lines or a torn tail: rewrite the newest line per turn, atomically. A failed rewrite keeps the old file,
    // which still answers; but a torn tail left in place would merge with the next append into an invalid middle line.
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
      const reason = error instanceof Error ? error.message : String(error);
      if (torn) {
        this.receipts.clear();
        this.brokenReason = `cannot rewrite the torn final line of ${path} (${reason})`;
        log(`turn receipts: ${this.brokenReason}; phone turns of lanes ever managed are refused until it is fixed`);
      } else log(`turn receipts: cannot compact ${path}: ${reason}`);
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
