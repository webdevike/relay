// Astra 5: every herdr CLI call is bounded. A herdr that hangs is killed at its bound; a close it
// never answered reads `unknown` (it may or may not be closing), a process-info that never came is a
// refusal. Run against a stand-in `herdr` script that never answers.
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { closeHerdrPane, herdrPaneProcesses, runHerdr } from "../src/agents/herdr";
import { AckFailure } from "../src/seams";

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

/** A `herdr` that records its pid, then hangs (or answers `reply` at once). */
function fakeHerdr(reply?: string): { bin: string; pidFile: string } {
  const root = mkdtempSync(join(tmpdir(), "herdr-"));
  roots.push(root);
  const bin = join(root, "herdr");
  const pidFile = join(root, "pid");
  writeFileSync(bin, reply === undefined ? `#!/bin/sh\necho $$ > "${pidFile}"\nexec sleep 30\n` : `#!/bin/sh\necho '${reply}'\n`);
  chmodSync(bin, 0o755);
  return { bin, pidFile };
}

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("herdr CLI bounds (Astra 5)", { timeout: 10_000 }, () => {
  it("a hanging `herdr pane close` is killed at its bound and answers unknown, not success or failure", async () => {
    const herdr = fakeHerdr();
    const t0 = Date.now();
    expect(await closeHerdrPane("p1", 1_500, herdr.bin)).toBe("unknown");
    expect(Date.now() - t0).toBeLessThan(4_000);
    const pid = Number(readFileSync(herdr.pidFile, "utf8"));
    await expect.poll(() => alive(pid)).toBe(false);
  });

  it("a hanging `herdr pane process-info` is killed at its bound and refuses", async () => {
    const herdr = fakeHerdr();
    const t0 = Date.now();
    await expect(herdrPaneProcesses("p1", 1_500, herdr.bin)).rejects.toBeInstanceOf(AckFailure);
    expect(Date.now() - t0).toBeLessThan(4_000);
    expect(existsSync(herdr.pidFile)).toBe(true);
    const pid = Number(readFileSync(herdr.pidFile, "utf8"));
    await expect.poll(() => alive(pid)).toBe(false);
  });

  it("an answering herdr still works: close confirmed, process-info parsed", async () => {
    expect(await closeHerdrPane("p1", 2_000, fakeHerdr('{"result":{}}').bin)).toBe("closed");
    expect(await herdrPaneProcesses("p1", 2_000, fakeHerdr('{"result":{"process_info":{"foreground_processes":[{"pid":42}]}}}').bin)).toEqual([42]);
    await expect(runHerdr(fakeHerdr('{"error":{"code":"pane_not_found","message":"no pane p1"}}').bin, ["pane", "close", "p1"], 2_000)).rejects.toThrow("no pane p1");
  });
});
