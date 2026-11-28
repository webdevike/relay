// Durable host-side stacking (PLAN §2.13 "Stacking several messages", §9 Q10): Isaac's turns sent while a
// managed lane works on his last one are acked as queued, kept on disk under the turn receipts (same
// clientId semantics: receipt before ack, at most once, across a host replacement) and delivered one
// prompt per message, in order, each once the lane finished the one before.
import { mkdtempSync, readdirSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { AssistantMessage } from "@relay/protocol";
import { AckFailure, IndeterminateAck } from "../src/seams";
import { type AssistantLaneHooks, AssistantService, type AssistantServiceDeps } from "../src/assistant/service";
import { TurnReceipts } from "../src/assistant/turn-receipts";

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const receiptsPath = (): string => {
  const dir = mkdtempSync(join(tmpdir(), "relay-stacking-"));
  dirs.push(dir);
  return join(dir, "omp-lanes", "turn-receipts.jsonl");
};
const settle = async (): Promise<void> => {
  for (let index = 0; index < 20; index += 1) await new Promise((resolve) => setImmediate(resolve));
};

/**
 * The lane as contract 5 has it, across host replacements: one unfinished user input; the next is
 * refused "still working" with nothing written. `finish` is omp's `prompt_result` for it.
 */
function polarisLane() {
  const state = {
    managed: true,
    unfinished: false,
    held: false,
    /** The next write hangs (omp took the bytes, never answered): the host dies there. */
    hang: false,
    submits: [] as { text: string; images: number }[],
    herdr: [] as string[],
  };
  const hooks: AssistantLaneHooks = {
    managed: () => state.managed,
    sessionOf: () => null,
    record: () => null,
    submit: (_id, text, kind, images) => {
      if (!state.managed) return Promise.reject(new AckFailure({ code: "agent_not_found", message: "polaris is not a managed lane" }));
      if (state.held) return Promise.reject(new AckFailure({ code: "agent_launch_failed", message: "Polaris is paused (held); nothing was sent." }));
      if (kind === "user" && state.unfinished)
        return Promise.reject(new AckFailure({ code: "agent_cannot_respond", message: "Polaris is still working on your last message; send this once it replies." }));
      state.submits.push({ text, images: images?.length ?? 0 });
      if (kind === "user") state.unfinished = true;
      if (state.hang) return new Promise<void>(() => undefined);
      return Promise.resolve();
    },
    close: () => Promise.resolve(),
    flipping: () => false,
    everManaged: () => true,
    wouldWait: (_id, _text, _images, queued) => state.managed && (queued || state.unfinished),
    free: () => state.managed && !state.unfinished && !state.held,
  };
  return { state, hooks };
}

/** One host process's thread over the shared lane and receipts file; host rows are collected. */
function host(path: string, lane: ReturnType<typeof polarisLane>) {
  const rows: AssistantMessage[] = [];
  const nova = new AssistantService({
    agent: { id: "polaris", title: "Polaris" },
    lanes: lane.hooks,
    receipts: new TurnReceipts(path),
    log: () => undefined,
    clock: { now: () => 0, after: () => () => undefined },
    agents: {
      sessions: [{ id: "pane-1", kind: "assistant", assistant: "polaris", status: "idle", title: "Polaris", provider: "omp" }],
      reply: (_sessionId: string, text: string) => {
        lane.state.herdr.push(text);
        return Promise.resolve();
      },
    },
    sessionFile: () => null,
    holder: () => null,
    store: { load: () => null, save: () => undefined },
    agentHome: null,
  } as unknown as AssistantServiceDeps);
  vi.spyOn(nova, "hostRow").mockImplementation((row) => {
    rows.push(row);
  });
  /** omp finished the lane's current turn: the lane says it moved (`Lanes` → provider `sessions` change). */
  const finish = async (): Promise<void> => {
    lane.state.unfinished = false;
    nova.observe({ kind: "sessions" });
    await settle();
  };
  return { nova, rows, finish };
}
const texts = (lane: ReturnType<typeof polarisLane>): string[] => lane.state.submits.map((submit) => submit.text);

describe("stacking on a managed lane", () => {
  it("stack 3 while Polaris works: each acked at once as queued, then delivered once each, in order, one per finished turn", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const h = host(path, lane);
    await h.nova.turn("first", undefined, "c0");
    await h.nova.turn("second", undefined, "c1");
    await h.nova.turn("third", undefined, "c2");
    await h.nova.turn("fourth", [{ data: "aGk=", mimeType: "image/png" }], "c3");
    expect(texts(lane)).toEqual(["first"]);
    const queued = h.rows.filter((row) => row.role === "card" && row.title === "Queued");
    expect(queued.map((row) => row.text)).toEqual([
      expect.stringContaining("“second”"),
      expect.stringContaining("“third”"),
      expect.stringContaining("“fourth”"),
    ]);
    expect(queued[0]?.text).toContain("when Polaris finishes");
    const receipts = new TurnReceipts(path);
    expect(["c1", "c2", "c3"].map((id) => receipts.get("polaris", id)?.state)).toEqual(["queued", "queued", "queued"]);
    await h.finish();
    expect(texts(lane)).toEqual(["first", "second"]);
    await h.finish();
    expect(texts(lane)).toEqual(["first", "second", "third"]);
    await h.finish();
    expect(lane.state.submits).toEqual([
      { text: "first", images: 0 },
      { text: "second", images: 0 },
      { text: "third", images: 0 },
      { text: "fourth", images: 1 },
    ]);
    await h.finish();
    expect(texts(lane)).toHaveLength(4);
    const after = new TurnReceipts(path);
    expect(["c1", "c2", "c3"].map((id) => after.get("polaris", id)?.state)).toEqual(["delivered", "delivered", "delivered"]);
  });

  it("host killed mid-queue: the replacement delivers the queued turns once, in order; the turn being written when it died is quoted as unknown, never sent again", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const first = host(path, lane);
    await first.nova.turn("first", undefined, "c0");
    await first.nova.turn("second", undefined, "c1");
    await first.nova.turn("third", undefined, "c2");
    await first.nova.turn("fourth", undefined, "c3");
    // omp finished "first"; "second" is written and the host dies before omp answers it.
    lane.state.hang = true;
    await first.finish();
    expect(texts(lane)).toEqual(["first", "second"]);
    // The replacement host: a fresh lane (the old child died with its host), same files.
    lane.state.hang = false;
    lane.state.unfinished = false;
    const second = host(path, lane);
    await settle();
    const unknown = second.rows.filter((row) => row.role === "error");
    expect(unknown).toHaveLength(1);
    expect(unknown[0]?.text).toContain("“second”");
    expect(texts(lane)).toEqual(["first", "second", "third"]);
    await second.finish();
    await second.finish();
    expect(texts(lane)).toEqual(["first", "second", "third", "fourth"]);
    // A third host after it delivered everything: nothing again.
    lane.state.unfinished = false;
    const third = host(path, lane);
    await settle();
    await third.finish();
    expect(texts(lane)).toEqual(["first", "second", "third", "fourth"]);
    const receipts = new TurnReceipts(path);
    expect(["c1", "c2", "c3"].map((id) => receipts.get("polaris", id)?.state)).toEqual(["unknown", "delivered", "delivered"]);
    await expect(third.nova.turn("second", undefined, "c1", true)).rejects.toBeInstanceOf(IndeterminateAck);
  });

  it("host killed with turns only queued: the replacement delivers them after its relaunch, once", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const first = host(path, lane);
    await first.nova.turn("first", undefined, "c0");
    await first.nova.turn("second", undefined, "c1");
    await first.nova.turn("third", undefined, "c2");
    lane.state.unfinished = false;
    const second = host(path, lane);
    await settle();
    await second.finish();
    expect(texts(lane)).toEqual(["first", "second", "third"]);
  });

  it("retry of the same clientId while queued (retry:true or plain, on this host or the next) acks from its receipt; one delivery", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const first = host(path, lane);
    await first.nova.turn("first", undefined, "c0");
    await first.nova.turn("second", undefined, "c1");
    await first.nova.turn("second", undefined, "c1", true);
    await first.nova.turn("second", undefined, "c1");
    const second = host(path, lane);
    await second.nova.turn("second", undefined, "c1", true);
    await second.nova.turn("second", undefined, "c1");
    expect(first.rows.filter((row) => row.title === "Queued")).toHaveLength(1);
    await second.finish();
    await second.finish();
    expect(texts(lane)).toEqual(["first", "second"]);
    await second.nova.turn("second", undefined, "c1", true);
    expect(texts(lane)).toEqual(["first", "second"]);
  });

  it("backout with a queue: nothing lost; the queued turns go to the herdr pane once each, in order", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const h = host(path, lane);
    await h.nova.turn("first", undefined, "c0");
    await h.nova.turn("second", undefined, "c1");
    await h.nova.turn("third", undefined, "c2");
    // The operator backs Polaris out while it works (`returned`): the lane is herdr from the next event.
    lane.state.managed = false;
    lane.state.unfinished = false;
    h.nova.observe({ kind: "sessions" });
    await settle();
    expect(texts(lane)).toEqual(["first"]);
    expect(lane.state.herdr).toEqual(["second", "third"]);
    h.nova.observe({ kind: "sessions" });
    await settle();
    expect(lane.state.herdr).toEqual(["second", "third"]);
    const receipts = new TurnReceipts(path);
    expect(["c1", "c2"].map((id) => receipts.get("polaris", id)?.state)).toEqual(["delivered", "delivered"]);
  });

  it("a held lane keeps its queue (nothing quoted, nothing sent) until it is released", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const h = host(path, lane);
    await h.nova.turn("first", undefined, "c0");
    await h.nova.turn("second", undefined, "c1");
    lane.state.held = true;
    await h.finish();
    expect(texts(lane)).toEqual(["first"]);
    expect(h.rows.filter((row) => row.role === "error")).toEqual([]);
    lane.state.held = false;
    await h.finish();
    expect(texts(lane)).toEqual(["first", "second"]);
  });

  it("Isaac's stop (abort, /exit, /new) quotes every queued turn back and sends none of them", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const h = host(path, lane);
    await h.nova.turn("first", undefined, "c0");
    await h.nova.turn("second", undefined, "c1");
    await h.nova.turn("third", [{ data: "aGk=", mimeType: "image/png" }], "c2");
    h.nova.returnQueue("you stopped Polaris");
    await h.finish();
    expect(texts(lane)).toEqual(["first"]);
    const back = h.rows.filter((row) => row.title === "Not sent");
    expect(back.map((row) => row.text)).toEqual([expect.stringContaining("“second”"), expect.stringContaining("“third”")]);
    expect(back[1]?.text).toContain("1 picture");
    const receipts = new TurnReceipts(path);
    expect(["c1", "c2"].map((id) => receipts.get("polaris", id)?.state)).toEqual(["refused", "refused"]);
    // Pictures of a turn quoted back stay on disk for review.
    expect(readdirSync(join(path, "..", "turn-queue", "returned", "polaris"))).toHaveLength(2);
  });

  it("a job line is refused while Isaac's turns are queued, so it never jumps the queue", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const h = host(path, lane);
    await h.nova.turn("first", undefined, "c0");
    await h.nova.turn("second", undefined, "c1");
    lane.state.unfinished = false;
    await expect(h.nova.say("build done")).rejects.toMatchObject({ error: { code: "agent_cannot_respond" } });
  });

  it("a turn without a clientId (the desktop) is refused while Isaac's turns are queued, so it never jumps the queue", async () => {
    const path = receiptsPath();
    const lane = polarisLane();
    const h = host(path, lane);
    await h.nova.turn("first", undefined, "c0");
    await h.nova.turn("second", undefined, "c1");
    // The lane is free for an instant before the queue's loop takes it: a desktop turn then must still wait its turn.
    lane.state.unfinished = false;
    await expect(h.nova.turn("from the desktop")).rejects.toMatchObject({
      error: { code: "agent_cannot_respond", message: "Polaris is still working on your last message; send this once it replies." },
    });
    expect(texts(lane)).toEqual(["first"]);
    await h.finish();
    expect(texts(lane)).toEqual(["first", "second"]);
  });
});
