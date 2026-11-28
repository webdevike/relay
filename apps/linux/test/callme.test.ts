import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { AgentSession, GuestEntry } from "@relay/protocol";
import type { PushMessage } from "../src/push/notifier";
import type { SessionClock } from "../src/session";
import { CallMeError, CallMeService, type CallMeDeps } from "../src/callme/service";
import { AckFailure, IndeterminateAck } from "../src/seams";

/** Timers that run only when the test advances time. */
class ManualClock implements SessionClock {
  private at = 0;
  private timers: { due: number; fn: () => void }[] = [];
  now(): number {
    return this.at;
  }
  after(ms: number, fn: () => void): () => void {
    const timer = { due: this.at + ms, fn };
    this.timers.push(timer);
    return () => {
      this.timers = this.timers.filter((t) => t !== timer);
    };
  }
  advance(ms: number): void {
    const end = this.at + ms;
    for (;;) {
      const next = this.timers.filter((t) => t.due <= end).sort((a, b) => a.due - b.due)[0];
      if (next === undefined) break;
      this.timers = this.timers.filter((t) => t !== next);
      this.at = next.due;
      next.fn();
    }
    this.at = end;
  }
}

function session(id: string, status: AgentSession["status"], extra: Partial<AgentSession> = {}): AgentSession {
  return { id, provider: "omp", title: id, projectPath: "/x", status, lastActivity: "", lastActivityAt: 0, canRespond: true, ...extra };
}

let dir: string;
let runs: string;
let clock: ManualClock;
let sessions: AgentSession[];
let pushes: Omit<PushMessage, "to">[];
let cards: GuestEntry[];

function writeRun(id: string, state: string, extra: Record<string, unknown> = {}): void {
  writeFileSync(join(runs, `${id}.json`), JSON.stringify({ id, owner: "nova", title: `Run ${id}`, state, ...extra }));
}

/** How the thread takes a background line, and whether its card can go in (`cardPosted`) or its write fails (`cardError`). */
let say: (text: string) => Promise<void>;
let said: string[];
let cardPosted: boolean;
let cardError: Error | null;
/** Whether Nova runs as a managed lane (`CallMeDeps.managed`). */
let novaManaged: boolean;
let logs: string[];

function service(path: string | null = null): CallMeService {
  const deps: CallMeDeps = {
    thread: (agent) =>
      agent === "nova"
        ? {
            id: "nova",
            title: "Nova",
            sessionId: () => "nova-session",
            say: (text) => {
              said.push(text);
              return say(text);
            },
          }
        : undefined,
    sessions: () => sessions,
    card: (_sessionId, _content, entry) => {
      cards.push(entry);
      return cardError === null ? Promise.resolve(cardPosted) : Promise.reject(cardError);
    },
    managed: (agent) => agent === "nova" && novaManaged,
    push: (message) => pushes.push(message),
    runs,
    human: "Isaac",
    path,
    timing: { ringMs: 60_000, maxWaitMs: 3_600_000, pollMs: 1_000 },
    clock,
    log: (line) => logs.push(line),
  };
  return new CallMeService(deps);
}

const rings = (): Omit<PushMessage, "to">[] => pushes.filter((push) => push.title?.endsWith("is calling") === true);
/** Lets the card's and the thread line's promise chains run. */
async function settled(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "callme-"));
  runs = join(dir, "runs");
  mkdirSync(runs);
  clock = new ManualClock();
  sessions = [session("nova-session", "working", { kind: "assistant", assistant: "nova" })];
  pushes = [];
  cards = [];
  say = () => Promise.resolve();
  said = [];
  cardPosted = true;
  cardError = null;
  novaManaged = false;
  logs = [];
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("call me when it's done", () => {
  it("attaches to the assistant's one running run and rings with its result when it finishes", async () => {
    writeRun("r1", "running");
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the waterfall options" });
    expect(request.target).toEqual({ kind: "run", id: "r1", title: "Run r1" });
    expect(cards.at(-1)?.work).toMatchObject({ id: `call:${request.id}`, state: "working" });
    clock.advance(5_000);
    expect(rings()).toHaveLength(0);

    const transcript = join(dir, "t.jsonl");
    writeFileSync(transcript, `${JSON.stringify({ type: "message", message: { role: "assistant", content: [{ type: "text", text: "Option B is cheapest." }] } })}\n`);
    writeRun("r1", "done", { sessionFile: transcript });
    clock.advance(1_000);
    expect(rings()).toHaveLength(1);
    expect(rings()[0]?.data).toMatchObject({ callRequest: request.id, agent: "nova" });

    const opener = calls.answer(request.id, "nova");
    expect(opener?.greeting).toBe("Hey Isaac, the thing you asked for is done: the waterfall options. Want any follow-ups?");
    expect(opener?.brief).toContain("Option B is cheapest.");
    expect(calls.list("nova", true)[0]?.state).toBe("connected");
    // Answered once: a second tap is an ordinary call.
    expect(calls.answer(request.id, "nova")).toBeNull();
  });

  it("asks the assistant to pick when several runs are going, and never asks Isaac", async () => {
    writeRun("r1", "running");
    writeRun("r2", "running");
    const calls = service();
    await expect(calls.add({ agent: "nova", about: "it" })).rejects.toBeInstanceOf(CallMeError);
    const picked = await calls.add({ agent: "nova", about: "it", on: "run:r2" });
    expect(picked.target).toMatchObject({ kind: "run", id: "r2" });
  });

  it("with no run going, waits for this turn, its background jobs and subagents", async () => {
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the summary", session: "nova-session" });
    expect(request.target).toMatchObject({ kind: "session", id: "nova-session" });
    sessions = [session("nova-session", "idle", { backgroundJobs: [{ id: "bg_1", type: "bash", label: "build", state: "running", startedAt: 0 }] })];
    calls.observeSessions();
    sessions = [session("nova-session", "idle"), session("child", "working", { parentId: "nova-session" })];
    calls.observeSessions();
    clock.advance(0);
    expect(rings()).toHaveLength(0);
    sessions = [session("nova-session", "idle", { lastActivity: "Summary sent" })];
    calls.observeSessions();
    expect(rings()).toHaveLength(1);
  });

  it("missed: one missed-call push and the result on the thread card, the ring withdrawn", async () => {
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the CI build", on: "manual" });
    expect(calls.settle(request.id, { status: "failed", result: "2 tests failed" })).toBe(true);
    clock.advance(60_000);
    const missed = pushes.filter((push) => push.title === "Missed call from Nova");
    expect(missed).toHaveLength(1);
    expect(missed[0]?.body).toBe("The CI build: didn't finish. 2 tests failed");
    expect(pushes.some((push) => "withdraw" in push.data && push.data.withdraw === `call:${request.id}`)).toBe(true);
    expect(cards.at(-1)).toMatchObject({ text: "Missed call. The CI build: didn't finish. 2 tests failed", work: { state: "done" } });
    clock.advance(10 * 60_000);
    expect(rings()).toHaveLength(1);
  });

  it("never mind the call: cancel takes it off the thread and nothing rings", async () => {
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the deploy", on: "manual" });
    expect(calls.cancel("nova", undefined)).toEqual([request.id]);
    expect(calls.settle(request.id, { status: "done", result: "" })).toBe(false);
    expect(rings()).toHaveLength(0);
    expect(cards.at(-1)).toMatchObject({ text: "Call cancelled: the deploy", work: { state: "failed" } });
  });

  it("keeps waiting across a host restart", async () => {
    const path = join(dir, "call-requests.json");
    writeRun("r1", "running");
    const first = service(path);
    const request = await first.add({ agent: "nova", about: "the render" });
    first.stop();
    const second = service(path);
    await second.resume();
    expect(second.list("nova", false).map((open) => open.id)).toEqual([request.id]);
    writeRun("r1", "done");
    clock.advance(1_000);
    expect(rings()).toHaveLength(1);
  });

  // Astra parity (Call Me): a busy managed lane refuses a background line; the urgent nudge must not vanish.
  it("pushes a missed call's thread line to Isaac when the busy assistant refuses it, and only then", async () => {
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the CI build", on: "manual" });
    cardPosted = false;
    say = () => Promise.reject(new AckFailure({ code: "agent_cannot_respond", message: "Nova is busy; nothing was sent" }));
    calls.settle(request.id, { status: "failed", result: "2 tests failed" });
    clock.advance(60_000);
    await settled();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Tell Isaac: Missed call. The CI build: didn't finish. 2 tests failed");
    const surfaced = pushes.filter((push) => push.body?.startsWith("Nova could not be told:") === true);
    expect(surfaced).toHaveLength(1);
    expect(surfaced[0]).toMatchObject({ title: "Nova", body: "Nova could not be told: Missed call. The CI build: didn't finish. 2 tests failed", data: { assistant: true, agent: "nova" } });
  });

  it("leaves a thread line whose outcome is unknown at that: no push, no second line (Astra 6c)", async () => {
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the CI build", on: "manual" });
    cardPosted = false;
    say = () => Promise.reject(new IndeterminateAck({ code: "agent_cannot_respond", message: "did not confirm in time; check the thread" }));
    calls.settle(request.id, { status: "failed", result: "2 tests failed" });
    clock.advance(60_000);
    await settled();
    expect(said).toHaveLength(1);
    expect(pushes.filter((push) => push.body?.includes("could not be told") === true)).toEqual([]);
    expect(logs.some((line) => line.includes("unconfirmed"))).toBe(true);
  });

  // Astra 4, managed lanes only (Decision 7): a guest card written to the bridge whose ACK never came may be in the thread;
  // a triggering line as well would be a second effect.
  it("sends no thread line after a managed lane's missed-call card whose bridge ACK was lost or whose session dropped mid-write", async () => {
    novaManaged = true;
    for (const error of [
      new AckFailure({ code: "internal", message: "omp session did not answer guest within 10000 ms" }),
      new AckFailure({ code: "agent_not_found", message: "omp session disconnected" }),
    ]) {
      cards = [];
      said = [];
      const calls = service();
      const request = await calls.add({ agent: "nova", about: "the CI build", on: "manual" });
      cardError = error;
      calls.settle(request.id, { status: "failed", result: "2 tests failed" });
      clock.advance(60_000);
      await settled();
      expect(cards.filter((card) => card.work?.state === "done")).toHaveLength(1);
      expect(said).toEqual([]);
      expect(pushes.filter((push) => push.body?.includes("could not be told") === true)).toEqual([]);
      expect(logs.some((line) => line.includes("card not confirmed") && line.includes("no thread line"))).toBe(true);
      cardError = null;
    }
  });

  it("still sends a herdr assistant's thread line after its card write failed, as before the canary (Decision 7)", async () => {
    const calls = service();
    const request = await calls.add({ agent: "nova", about: "the CI build", on: "manual" });
    cardError = new AckFailure({ code: "internal", message: "omp session did not answer guest within 10000 ms" });
    calls.settle(request.id, { status: "failed", result: "2 tests failed" });
    clock.advance(60_000);
    await settled();
    expect(said).toHaveLength(1);
    expect(said[0]).toContain("Tell Isaac: Missed call. The CI build: didn't finish. 2 tests failed");
    expect(logs.some((line) => line.includes("card not posted: omp session did not answer guest within 10000 ms"))).toBe(true);
  });
});
