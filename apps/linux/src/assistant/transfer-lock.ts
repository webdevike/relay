// The per-assistant transfer lock (contract C3): `<assistantsDir>/<id>.transfer.lock`, created with
// O_EXCL, content `<pid> <iso> <holder>\n`. The host's flip and backout and the rollover job each
// take it before deciding anything about the lane and hold it until their last write for that lane,
// so a flip and a legacy job run never act on one assistant at once. A lock is reclaimed only when
// the pid in it is dead; one whose content does not parse is never reclaimed (whoever wrote it may
// still run): the operator removes it.

import { closeSync, openSync, readFileSync, unlinkSync, writeSync } from "node:fs";
import { join } from "node:path";

export type TransferHolder = "host-flip" | "host-backout" | "job";

export function transferLockPath(dir: string, id: string): string {
  return join(dir, `${id}.transfer.lock`);
}

function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === "EPERM";
  }
}

/** Taken: `release` unlinks it (only while it is still this one). Busy: someone else holds it (`by` says who, as the file says). */
export type TransferLock = { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly by: string };

/** Takes the transfer lock of `id`; never waits. Errors other than "exists" (an unwritable dir) are thrown. */
export function takeTransferLock(dir: string, id: string, holder: TransferHolder, now: () => number = Date.now): TransferLock {
  const path = transferLockPath(dir, id);
  const content = `${String(process.pid)} ${new Date(now()).toISOString()} ${holder}\n`;
  for (let attempt = 0; attempt < 2; attempt += 1) {
    let fd: number;
    try {
      fd = openSync(path, "wx", 0o600);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
      let held: string;
      try {
        held = readFileSync(path, "utf8");
      } catch (readError) {
        if ((readError as NodeJS.ErrnoException).code === "ENOENT") continue; // released meanwhile
        throw readError;
      }
      const pid = Number.parseInt(held.split(" ")[0] ?? "", 10);
      if (!Number.isInteger(pid) || pid <= 0) return { ok: false, by: `unreadable lock ${path} (${JSON.stringify(held.slice(0, 80))})` };
      if (pid === process.pid || alive(pid)) return { ok: false, by: held.trim() };
      try {
        // The holder is dead: its lock is reclaimed once, then taken like a fresh one.
        if (readFileSync(path, "utf8") === held) unlinkSync(path);
      } catch {
        // gone already, or replaced: the next attempt decides
      }
      continue;
    }
    try {
      writeSync(fd, content);
    } finally {
      closeSync(fd);
    }
    let released = false;
    return {
      ok: true,
      release: () => {
        if (released) return;
        released = true;
        try {
          if (readFileSync(path, "utf8") === content) unlinkSync(path);
        } catch {
          // already gone
        }
      },
    };
  }
  return { ok: false, by: `lock ${path} kept changing` };
}
