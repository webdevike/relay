import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { RECEIPT_TTL_MS, TurnReceipts } from "../src/assistant/turn-receipts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "relay-turn-receipts-"));
  dirs.push(dir);
  return dir;
};
const lines = (path: string): unknown[] => readFileSync(path, "utf8").trim().split("\n").map((line) => JSON.parse(line) as unknown);

// r7 contract 4: `{clientId, at, state}` appended (fsync'd, 0600) before the child gets the turn, pruned > 24 h at startup.
describe("TurnReceipts", () => {
  it("appends one line per change, newest wins, and a new store on the same file answers the same", () => {
    const path = join(tempDir(), "omp-lanes", "turn-receipts.jsonl");
    const now = 1_000_000;
    const first = new TurnReceipts(path, () => now);
    first.record("nova", "c1", "pending");
    first.record("nova", "c1", "delivered");
    first.record("nova", "c2", "refused", { code: "agent_cannot_respond", message: "busy" });
    expect(lines(path)).toEqual([
      { agent: "nova", clientId: "c1", at: now, state: "pending" },
      { agent: "nova", clientId: "c1", at: now, state: "delivered" },
      { agent: "nova", clientId: "c2", at: now, state: "refused", error: { code: "agent_cannot_respond", message: "busy" } },
    ]);
    expect(statSync(path).mode & 0o777).toBe(0o600);
    const second = new TurnReceipts(path, () => now);
    expect(second.get("nova", "c1")?.state).toBe("delivered");
    expect(second.get("nova", "c2")).toMatchObject({ state: "refused", error: { message: "busy" } });
    expect(second.get("astra", "c1")).toBeUndefined();
  });

  it("drops receipts older than a day and a torn last line at startup, rewriting the newest line per turn", () => {
    const dir = tempDir();
    const path = join(dir, "turn-receipts.jsonl");
    const now = 10 * RECEIPT_TTL_MS;
    writeFileSync(
      path,
      [
        { agent: "nova", clientId: "old", at: now - RECEIPT_TTL_MS - 1, state: "delivered" },
        { agent: "nova", clientId: "c1", at: now - 10, state: "pending" },
        { agent: "nova", clientId: "c1", at: now - 5, state: "unknown" },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + '\n{"agent":"nova","clientId":"torn","at":',
    );
    const receipts = new TurnReceipts(path, () => now);
    expect(receipts.get("nova", "old")).toBeUndefined();
    expect(receipts.get("nova", "torn")).toBeUndefined();
    expect(receipts.get("nova", "c1")?.state).toBe("unknown");
    expect(lines(path)).toEqual([{ agent: "nova", clientId: "c1", at: now - 5, state: "unknown" }]);
  });

  it("refuses every record when the file exists but cannot be read, and records nothing", () => {
    const path = join(tempDir(), "turn-receipts.jsonl");
    // A directory where the file should be: reading it fails, and so does appending.
    mkdirSync(path);
    const logged: string[] = [];
    const receipts = new TurnReceipts(path, Date.now, (line) => logged.push(line));
    expect(() => {
      receipts.record("nova", "c1", "pending");
    }).toThrow(/unreadable/);
    expect(receipts.get("nova", "c1")).toBeUndefined();
    expect(logged.some((line) => line.includes("managed turns are refused"))).toBe(true);
  });
});
