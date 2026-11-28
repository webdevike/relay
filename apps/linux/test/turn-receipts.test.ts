import { chmodSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { TurnReceipts } from "../src/assistant/turn-receipts";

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

// r7 contract 4: `{clientId, at, state}` appended (fsync'd, 0600) before the child gets the turn. r9 D2: never pruned by age.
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

  it("keeps receipts of any age across a restart, compacting to the newest line per turn and skipping a torn final line", () => {
    const dir = tempDir();
    const path = join(dir, "turn-receipts.jsonl");
    const day = 24 * 60 * 60_000;
    const now = 10 * day;
    writeFileSync(
      path,
      [
        { agent: "nova", clientId: "old", at: now - 25 * 60 * 60_000, state: "delivered" },
        { agent: "nova", clientId: "c1", at: now - 10, state: "pending" },
        { agent: "nova", clientId: "c1", at: now - 5, state: "unknown" },
      ]
        .map((line) => JSON.stringify(line))
        .join("\n") + '\n{"agent":"nova","clientId":"torn","at":',
    );
    const receipts = new TurnReceipts(path, () => now);
    expect(receipts.broken).toBeNull();
    expect(receipts.get("nova", "old")?.state).toBe("delivered");
    expect(receipts.get("nova", "torn")).toBeUndefined();
    expect(receipts.get("nova", "c1")?.state).toBe("unknown");
    expect(lines(path)).toEqual([
      { agent: "nova", clientId: "old", at: now - 25 * 60 * 60_000, state: "delivered" },
      { agent: "nova", clientId: "c1", at: now - 5, state: "unknown" },
    ]);
    // A month later, still there; the next append lands on a clean line.
    const later = new TurnReceipts(path, () => now + 30 * day);
    expect(later.get("nova", "old")?.state).toBe("delivered");
    later.record("nova", "c2", "delivered");
    expect(new TurnReceipts(path, () => now + 30 * day).get("nova", "c2")?.state).toBe("delivered");
  });

  it("is broken by an invalid line that is not the final one: answers and records nothing, and leaves the file as it was", () => {
    for (const bad of ["garbage", JSON.stringify({ agent: "nova", clientId: "x", at: 1, state: "maybe" })]) {
      const path = join(tempDir(), "turn-receipts.jsonl");
      const text = `${JSON.stringify({ agent: "nova", clientId: "c1", at: 1, state: "delivered" })}\n${bad}\n${JSON.stringify({ agent: "nova", clientId: "c1", at: 2, state: "delivered" })}\n`;
      writeFileSync(path, text);
      const logged: string[] = [];
      const receipts = new TurnReceipts(path, Date.now, (line) => logged.push(line));
      expect(receipts.broken).toMatch(/line 2/);
      expect(receipts.get("nova", "c1")).toBeUndefined();
      expect(() => {
        receipts.record("nova", "c3", "pending");
      }).toThrow(/unreadable/);
      expect(readFileSync(path, "utf8")).toBe(text);
      expect(logged).toHaveLength(1);
    }
  });

  it("is broken by a file it may not read (mode 000)", () => {
    const path = join(tempDir(), "turn-receipts.jsonl");
    writeFileSync(path, `${JSON.stringify({ agent: "nova", clientId: "c1", at: 1, state: "delivered" })}\n`);
    chmodSync(path, 0o000);
    const receipts = new TurnReceipts(path);
    expect(receipts.broken).toMatch(/cannot read/);
    expect(() => {
      receipts.record("nova", "c2", "pending");
    }).toThrow(/unreadable/);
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
    expect(logged.some((line) => line.includes("are refused until it is fixed"))).toBe(true);
  });

  // r10 (Astra 4): the operator's reload on the serving host reads the fixed file by the startup rules.
  it("reload clears broken once the file is fixed: an unreadable file after chmod 600, a corrupt middle line after it is moved to a kept copy", () => {
    const unreadable = join(tempDir(), "turn-receipts.jsonl");
    writeFileSync(unreadable, `${JSON.stringify({ agent: "polaris", clientId: "c1", at: 1, state: "delivered" })}\n`);
    chmodSync(unreadable, 0o000);
    const logged: string[] = [];
    const first = new TurnReceipts(unreadable, Date.now, (line) => logged.push(line));
    expect(first.broken).toMatch(/cannot read/);
    chmodSync(unreadable, 0o600);
    logged.length = 0;
    expect(first.reload()).toBeNull();
    expect(first.broken).toBeNull();
    expect(logged).toEqual([expect.stringMatching(/reloaded/)]);
    expect(first.get("polaris", "c1")?.state).toBe("delivered");
    first.record("polaris", "c2", "pending");
    expect(new TurnReceipts(unreadable).get("polaris", "c2")?.state).toBe("pending");

    const corrupt = join(tempDir(), "turn-receipts.jsonl");
    const good = [JSON.stringify({ agent: "polaris", clientId: "a", at: 1, state: "delivered" }), JSON.stringify({ agent: "polaris", clientId: "z", at: 3, state: "unknown" })];
    writeFileSync(corrupt, `${good[0] ?? ""}\ngarbage\n${good[1] ?? ""}\n`);
    const second = new TurnReceipts(corrupt);
    expect(second.broken).toMatch(/line 2/);
    writeFileSync(`${corrupt}.bad-2026-11-28T00:00:00.000Z`, "garbage\n");
    writeFileSync(corrupt, `${good.join("\n")}\n`);
    expect(second.reload()).toBeNull();
    expect(second.get("polaris", "a")?.state).toBe("delivered");
    expect(second.get("polaris", "z")?.state).toBe("unknown");
    expect(second.get("polaris", "lost")).toBeUndefined();
  });

  it("reload of a file still broken stays broken, remembers nothing and records nothing; a reload that breaks a working store drops what it knew", () => {
    const path = join(tempDir(), "turn-receipts.jsonl");
    const text = `${JSON.stringify({ agent: "polaris", clientId: "c1", at: 1, state: "delivered" })}\ngarbage\n${JSON.stringify({ agent: "polaris", clientId: "c2", at: 2, state: "delivered" })}\n`;
    writeFileSync(path, text);
    const receipts = new TurnReceipts(path);
    expect(receipts.reload()).toMatch(/line 2/);
    expect(receipts.broken).toMatch(/line 2/);
    expect(receipts.get("polaris", "c1")).toBeUndefined();
    expect(() => {
      receipts.record("polaris", "c3", "pending");
    }).toThrow(/unreadable/);
    expect(readFileSync(path, "utf8")).toBe(text);

    const working = join(tempDir(), "turn-receipts.jsonl");
    const store = new TurnReceipts(working);
    store.record("polaris", "c1", "delivered");
    chmodSync(working, 0o000);
    expect(store.reload()).toMatch(/cannot read/);
    expect(store.get("polaris", "c1")).toBeUndefined();
    expect(() => {
      store.record("polaris", "c2", "pending");
    }).toThrow(/unreadable/);
    chmodSync(working, 0o600);
  });

  // Stacking (PLAN §2.13): the words go to disk before the `queued` receipt; a rollback reads a queued line as pending.
  it("queues a turn as words on disk then a `pending`+`queued` line, which an older host reads as pending", () => {
    const path = join(tempDir(), "omp-lanes", "turn-receipts.jsonl");
    const store = new TurnReceipts(path, () => 5);
    const turn = store.enqueue("polaris", "c1", "also this", [{ mimeType: "image/png", data: "aGk=" }]);
    expect(lines(path)).toEqual([{ agent: "polaris", clientId: "c1", at: 5, state: "pending", queued: true }]);
    const dir = join(path, "..", "turn-queue", "polaris");
    expect(readdirSync(dir)).toEqual([`${String(turn.seq).padStart(16, "0")}.json`]);
    expect(statSync(join(dir, readdirSync(dir)[0] ?? "")).mode & 0o777).toBe(0o600);
    const again = new TurnReceipts(path, () => 6);
    expect(again.get("polaris", "c1")?.state).toBe("queued");
    expect(again.queue("polaris")).toEqual([{ v: 1, agent: "polaris", clientId: "c1", seq: turn.seq, at: 5, text: "also this", images: [{ mimeType: "image/png", data: "aGk=" }] }]);
    expect(again.recover("polaris")).toEqual({ interrupted: [], lost: [] });
  });

  it("a replaced host's queue: queued stays, pending is interrupted (never queued again), an outcome or no receipt removes the file, a queued receipt without words is lost, a bad file is set aside", () => {
    const path = join(tempDir(), "omp-lanes", "turn-receipts.jsonl");
    const first = new TurnReceipts(path, () => 10);
    first.enqueue("polaris", "kept", "kept");
    first.enqueue("polaris", "writing", "writing");
    first.record("polaris", "writing", "pending");
    first.enqueue("polaris", "sent", "sent");
    first.record("polaris", "sent", "delivered");
    const gone = first.enqueue("polaris", "gone", "gone");
    const dir = join(path, "..", "turn-queue", "polaris");
    rmSync(join(dir, `${String(gone.seq).padStart(16, "0")}.json`));
    // A file whose receipt never got written (the host died between them: never acked), and one that does not parse.
    writeFileSync(join(dir, "9999999999999998.json"), JSON.stringify({ v: 1, agent: "polaris", clientId: "unacked", seq: 9_999_999_999_999_998, at: 1, text: "unacked" }));
    writeFileSync(join(dir, "9999999999999999.json"), "{torn");
    const second = new TurnReceipts(path, () => 20);
    expect(second.queue("polaris").map((turn) => turn.clientId)).toEqual(["kept"]);
    const found = second.recover("polaris");
    expect(found.interrupted.map((turn) => turn.clientId)).toEqual(["writing"]);
    expect(found.lost).toEqual(["gone"]);
    expect(second.recover("polaris")).toEqual({ interrupted: [], lost: [] });
    const left = readdirSync(dir);
    expect(left.filter((name) => name.endsWith(".json"))).toHaveLength(2);
    expect(left.some((name) => name.startsWith("9999999999999999.json.bad-"))).toBe(true);
    const writing = found.interrupted[0];
    if (writing === undefined) throw new Error("no interrupted turn");
    expect(second.finish(writing, true)).toContain(join("turn-queue", "returned", "polaris"));
  });
});
