// The per-assistant transfer lock (contract 1, `src/assistant/transfer-lock.ts`): a kernel lock on a
// stable inode, shared by the host and the rollover job; no stale reclaim, never unlinked.
import { type ChildProcess, spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { takeTransferLock, transferLockPath } from "../src/assistant/transfer-lock";
import { holdTransferLock, tryTransferLock } from "./fixtures/transfer-lock-holder";

const roots: string[] = [];
const procs: ChildProcess[] = [];

afterEach(() => {
  for (const proc of procs.splice(0)) proc.kill("SIGKILL");
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

function dir(): string {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "tlock-")));
  roots.push(root);
  return root;
}

async function deadPid(): Promise<number> {
  const proc = spawn("true");
  await new Promise((res) => proc.once("exit", res));
  return proc.pid as number;
}

describe("transfer lock (contract 1)", { timeout: 20_000 }, () => {
  it("Sol B3 / Astra 5 former race: a dead holder's file and six contenders at once (another host, jobs): exactly one holds it; the host is busy", async () => {
    const root = dir();
    const path = transferLockPath(root, "polaris");
    // What two reclaimers used to race over: a lock file naming a holder that is dead.
    writeFileSync(path, `${String(await deadPid())} 2026-11-28T05:30:00.000Z job\n`);
    const attempts = await Promise.allSettled(Array.from({ length: 6 }, () => holdTransferLock(path, procs)));
    const winners = attempts.filter((attempt) => attempt.status === "fulfilled");
    expect(winners).toHaveLength(1);
    expect(attempts.filter((attempt) => attempt.status === "rejected").map((attempt) => String((attempt as PromiseRejectedResult).reason))).toEqual(
      Array.from({ length: 5 }, () => "Error: lock holder said busy"),
    );
    const host = takeTransferLock(root, "polaris", "host-flip");
    expect(host).toMatchObject({ ok: false, by: expect.stringContaining(" job") });
    // The file is the same inode all along: nobody unlinked it.
    expect(existsSync(path)).toBe(true);
  });

  it("a holder killed with SIGKILL frees it: the next take succeeds with no reclaim step, and the file stays", async () => {
    const root = dir();
    const path = transferLockPath(root, "polaris");
    const job = await holdTransferLock(path, procs);
    expect(takeTransferLock(root, "polaris", "host-backout").ok).toBe(false);
    job.kill("SIGKILL");
    await new Promise((res) => job.once("exit", res));
    const host = takeTransferLock(root, "polaris", "host-backout");
    expect(host.ok).toBe(true);
    expect(readFileSync(path, "utf8")).toMatch(new RegExp(`^${String(process.pid)} \\S+ host-backout\\n$`));
    // Held by this host: the job is busy; released: the job takes it, and the file was never removed.
    expect(await tryTransferLock(path)).toBe("busy");
    if (host.ok) {
      host.release();
      host.release(); // idempotent: the fd is closed once
    }
    expect(existsSync(path)).toBe(true);
    expect(await tryTransferLock(path)).toBe("locked");
  });

  it("partial creation cannot wedge it: an empty file (a crash between open and note) or garbage is simply locked", async () => {
    const root = dir();
    const path = transferLockPath(root, "polaris");
    for (const left of ["", "not a pid\n", "\u0000\u0000"]) {
      writeFileSync(path, left);
      const lock = takeTransferLock(root, "polaris", "host-flip");
      expect(lock.ok).toBe(true);
      if (lock.ok) lock.release();
    }
  });

  it("one host process cannot take it twice (flip vs backout): the second open is busy until the first fd closes", () => {
    const root = dir();
    const first = takeTransferLock(root, "polaris", "host-flip");
    expect(first.ok).toBe(true);
    expect(takeTransferLock(root, "polaris", "host-backout")).toMatchObject({ ok: false, by: expect.stringContaining("host-flip") });
    if (first.ok) first.release();
    const second = takeTransferLock(root, "polaris", "host-backout");
    expect(second.ok).toBe(true);
    if (second.ok) second.release();
  });

  it("refuses off macOS rather than pretend to lock", () => {
    const platform = Object.getOwnPropertyDescriptor(process, "platform");
    Object.defineProperty(process, "platform", { value: "linux" });
    try {
      expect(() => takeTransferLock(dir(), "polaris", "job")).toThrow(/macOS/);
    } finally {
      if (platform !== undefined) Object.defineProperty(process, "platform", platform);
    }
  });
});
