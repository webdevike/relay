// The words and photos of phone turns queued for a managed lane (PLAN §2.13 "Stacking several messages").
//
// A turn Isaac sends while his managed assistant still works on his last one is kept here until the
// lane can take it: one file per turn, `<root>/<agent>/<seq>.json` (0600, dirs 0700), written to a
// temp name, fsynced, renamed and its directory fsynced before the turn's `queued` receipt is written
// (`turn-receipts.ts`), which is the commit point; the phone's ack comes after both. The receipt says
// what happened to the turn; this file only carries what to send. A file whose receipt is not
// `queued` is finished with: removed, or moved to `<root>/returned/<agent>/` when its words and
// photos must stay for Isaac to review (a turn quoted back, or one a dead host may have written).
// A file that does not parse is renamed `<name>.bad-<iso>`, never deleted.

import { closeSync, fsyncSync, mkdirSync, openSync, readdirSync, readFileSync, renameSync, rmSync, writeSync } from "node:fs";
import { join } from "node:path";
import { AgentImage } from "@relay/protocol";
import { z } from "zod";

const QueuedFile = z.object({
  v: z.literal(1),
  agent: z.string().min(1),
  clientId: z.string().min(1),
  seq: z.number().int().nonnegative(),
  at: z.number(),
  text: z.string(),
  images: z.array(AgentImage).optional(),
});
/** One queued turn: what to send, in `seq` order per agent. */
export type QueuedTurn = Readonly<z.infer<typeof QueuedFile>>;

const NAME = /^(\d{16})\.json$/;
const fileName = (seq: number): string => `${String(seq).padStart(16, "0")}.json`;

function fsyncDir(dir: string): void {
  const fd = openSync(dir, "r");
  try {
    fsyncSync(fd);
  } finally {
    closeSync(fd);
  }
}

export class TurnQueueFiles {
  constructor(
    private readonly root: string,
    private readonly log: (line: string) => void,
  ) {}

  private dir(agent: string): string {
    return join(this.root, agent);
  }

  private file(turn: Pick<QueuedTurn, "agent" | "seq">): string {
    return join(this.dir(turn.agent), fileName(turn.seq));
  }

  /** Every readable queued file of `agent`, oldest first; temp leftovers are removed, unreadable files set aside. */
  read(agent: string): QueuedTurn[] {
    const dir = this.dir(agent);
    let names: string[];
    try {
      names = readdirSync(dir);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === "ENOENT") return [];
      throw error;
    }
    const turns: QueuedTurn[] = [];
    for (const name of names) {
      const path = join(dir, name);
      // A temp file never got its rename, so never its receipt: that turn was never acked.
      if (name.endsWith(".tmp")) {
        rmSync(path, { force: true });
        continue;
      }
      if (!NAME.test(name)) continue;
      let parsed: z.SafeParseReturnType<unknown, QueuedTurn> | null = null;
      try {
        parsed = QueuedFile.safeParse(JSON.parse(readFileSync(path, "utf8")));
      } catch {
        parsed = null;
      }
      if (parsed?.success === true && parsed.data.agent === agent) {
        turns.push(parsed.data);
        continue;
      }
      const aside = `${path}.bad-${new Date().toISOString().replace(/[:.]/g, "-")}`;
      try {
        renameSync(path, aside);
      } catch {
        // left in place; it is read (and set aside) again next time
      }
      this.log(`turn queue: ${path} is not a queued turn; kept as ${aside}`);
    }
    return turns.sort((a, b) => a.seq - b.seq);
  }

  /** Writes `turn` durably (file and directory fsynced); throws when it is not on disk. */
  write(turn: QueuedTurn): void {
    const dir = this.dir(turn.agent);
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const path = this.file(turn);
    const tmp = `${path}.tmp`;
    const fd = openSync(tmp, "w", 0o600);
    try {
      writeSync(fd, JSON.stringify(turn));
      fsyncSync(fd);
    } finally {
      closeSync(fd);
    }
    renameSync(tmp, path);
    fsyncDir(dir);
  }

  /**
   * Done with `turn`'s file. `keep`: moved to `returned/<agent>/` for review (its path answered, or
   * null when it could not be moved and was left in place); else removed (null). Never throws.
   */
  finish(turn: QueuedTurn, keep: boolean): string | null {
    const path = this.file(turn);
    try {
      if (!keep) {
        rmSync(path, { force: true });
        return null;
      }
      const into = join(this.root, "returned", turn.agent);
      mkdirSync(into, { recursive: true, mode: 0o700 });
      const kept = join(into, fileName(turn.seq));
      renameSync(path, kept);
      return kept;
    } catch (error) {
      this.log(`turn queue: could not ${keep ? "keep" : "remove"} ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return null;
    }
  }
}
