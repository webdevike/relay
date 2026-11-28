// The per-assistant transfer lock (contract 1): a kernel lock on the stable inode
// `<assistantsDir>/<id>.transfer.lock`, opened with O_EXLOCK | O_NONBLOCK (darwin). The host's flip
// and backout and the rollover job each take it before deciding anything about the lane and hold
// it until their last write for that lane, so a flip and a legacy job run never act on one
// assistant at once. The kernel drops it when the holder closes the fd or dies, so there is no
// stale lock to reclaim and the file is never unlinked (unlinking would let a second opener lock a
// new inode while the first still holds the old one). Its content (`<pid> <iso> <holder>\n`) is
// diagnostics only: nothing reads it to decide. A file left by an older holder (or an empty one
// from a crash right after the open) is simply opened and locked.

import { closeSync, constants, ftruncateSync, openSync, readFileSync, writeSync } from "node:fs";
import { join } from "node:path";

export type TransferHolder = "host-flip" | "host-backout" | "job";

/** darwin's `O_EXLOCK` (`<fcntl.h>`): take an exclusive flock(2) on open; with O_NONBLOCK, EAGAIN when held. */
const O_EXLOCK = 0x20;

export function transferLockPath(dir: string, id: string): string {
  return join(dir, `${id}.transfer.lock`);
}

/** Taken: `release` closes the fd (the kernel drops the lock). Busy: someone else holds it (`by` says who, as the file says). */
export type TransferLock = { readonly ok: true; readonly release: () => void } | { readonly ok: false; readonly by: string };

/** Takes the transfer lock of `id`; never waits. Errors other than "held" (an unwritable dir, a non-darwin host) are thrown. */
export function takeTransferLock(dir: string, id: string, holder: TransferHolder, now: () => number = Date.now): TransferLock {
  if (process.platform !== "darwin") throw new Error("the transfer lock needs macOS (O_EXLOCK); managed lanes are macOS-only");
  const path = transferLockPath(dir, id);
  let fd: number;
  try {
    fd = openSync(path, constants.O_RDWR | constants.O_CREAT | O_EXLOCK | constants.O_NONBLOCK, 0o600);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code !== "EAGAIN" && code !== "EWOULDBLOCK") throw error;
    let by: string;
    try {
      by = readFileSync(path, "utf8").trim() || "a holder that wrote nothing yet";
    } catch {
      by = "a holder whose note can't be read";
    }
    return { ok: false, by };
  }
  try {
    // Diagnostics only: the lock is the fd's, whatever this write manages.
    ftruncateSync(fd, 0);
    writeSync(fd, `${String(process.pid)} ${new Date(now()).toISOString()} ${holder}\n`);
  } catch {
    // the lock is held all the same
  }
  let released = false;
  return {
    ok: true,
    release: () => {
      if (released) return;
      released = true;
      closeSync(fd);
    },
  };
}
