// Sol SF failure-bound / Sol B6 runtime: across a host replacement, an EOF-refusing child and an in-flight
// seed are positively gone (real processes), and the replacement host serves and backs the lane out
// itself; no host restart is the inverse. The host is `fixtures/lane-host.ts` (the real `Lanes`).
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";

const HOST = join(__dirname, "fixtures/lane-host.ts");
const roots: string[] = [];
const pids: number[] = [];

afterEach(() => {
  for (const pid of pids.splice(0)) {
    try {
      process.kill(pid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

/** Runs the host stand-in; `lines` collects its JSON lines, `exited` resolves with its exit code. */
function host(root: string, mode: "serve" | "replace"): { proc: ChildProcess; lines: Record<string, unknown>[]; next: (has: string) => Promise<Record<string, unknown>>; exited: Promise<number | null> } {
  const proc = spawn("bun", [HOST, root, mode], { stdio: ["ignore", "pipe", "inherit"] });
  pids.push(proc.pid as number);
  const lines: Record<string, unknown>[] = [];
  const waiters: (() => void)[] = [];
  let buffer = "";
  proc.stdout?.setEncoding("utf8");
  proc.stdout?.on("data", (chunk: string) => {
    buffer += chunk;
    for (let nl = buffer.indexOf("\n"); nl !== -1; nl = buffer.indexOf("\n")) {
      lines.push(JSON.parse(buffer.slice(0, nl)) as Record<string, unknown>);
      buffer = buffer.slice(nl + 1);
    }
    for (const wake of waiters.splice(0)) wake();
  });
  const exited = new Promise<number | null>((resolve) => proc.once("exit", (code) => resolve(code)));
  const next = async (has: string): Promise<Record<string, unknown>> => {
    for (;;) {
      const line = lines.find((entry) => has in entry);
      if (line !== undefined) return line;
      const { promise, resolve } = Promise.withResolvers<undefined>();
      waiters.push(() => resolve(undefined));
      const ended = await Promise.race([promise.then(() => false), exited.then(() => true)]);
      if (ended && lines.find((entry) => has in entry) === undefined) throw new Error(`host exited without "${has}": ${JSON.stringify(lines)}`);
    }
  };
  return { proc, lines, next, exited };
}

describe("host replacement (Sol SF failure-bound)", { timeout: 40_000 }, () => {
  it("an EOF-refusing child and an in-flight seed die with the host's SIGTERM shutdown; the replacement host launches fresh and backs the lane out with no restart", async () => {
    const root = realpathSync(mkdtempSync(join(tmpdir(), "lane-host-")));
    roots.push(root);
    const first = host(root, "serve");
    const iris = Number((await first.next("iris"))["iris"]);
    const seed = Number((await first.next("seed"))["seed"]);
    await first.next("ready");
    pids.push(iris, seed);
    expect(alive(iris)).toBe(true);
    expect(alive(seed)).toBe(true);

    first.proc.kill("SIGTERM");
    expect(await first.exited).toBe(0);
    expect(first.lines).toContainEqual({ shutdown: "done" });
    // Positive death, seen after the host is gone: nothing of it can still write.
    expect(alive(iris)).toBe(false);
    expect(alive(seed)).toBe(false);

    const second = host(root, "replace");
    const fresh = Number((await second.next("iris"))["iris"]);
    pids.push(fresh);
    expect(fresh).not.toBe(iris);
    expect(await second.next("backout")).toMatchObject({ backout: "returned" });
    expect(await second.exited).toBe(0);
    expect(alive(fresh)).toBe(false);
  });
});
