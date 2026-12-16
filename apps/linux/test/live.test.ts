import { describe, expect, it } from "vitest";
import { LIVE_RECONNECT_GRACE_MS, type AgentSession, type ServerMessage } from "@relay/protocol";
import { voiceNote } from "../src/assistant/voice";
import { estimatedTokens, headline, liveBrief, memoryBrief, recentTurns } from "../src/live/brief";
import { clockLine, CLOSE_WAIT_MS, liveInstructions, LiveCall, pickFiller, TICK_MS, TRANSCRIPT_WAIT_MS, WAIT_FILLERS, type LiveThread } from "../src/live/call";
import { openAiKey, sessionBody, type LiveApi, type LiveEvent, type LiveSessionConfig, type SidebandEvents } from "../src/live/openai";
import { LiveService } from "../src/live/service";
import type { FrameSink } from "../src/seams";
import type { VoiceEngineSelector } from "../src/voice/engines";
import type { SessionClock } from "../src/session";

const VOICE_NOTE = voiceNote();

class FakeClock implements SessionClock {
  private timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  private current = 1_000;
  now(): number {
    return this.current;
  }
  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.current + ms, fn, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }
  advance(ms: number): void {
    this.current += ms;
    const due = this.timers.filter((timer) => !timer.cancelled && timer.at <= this.current);
    this.timers = this.timers.filter((timer) => !due.includes(timer));
    for (const timer of due) timer.fn();
  }
}

class FakeApi implements LiveApi {
  config: LiveSessionConfig | null = null;
  offer: string | null = null;
  events: SidebandEvents | null = null;
  readonly sent: Record<string, unknown>[] = [];
  sidebandClosed = false;
  failCreate: Error | null = null;
  create(config: LiveSessionConfig, offer: string): Promise<{ sessionId: string; answer: string }> {
    if (this.failCreate !== null) return Promise.reject(this.failCreate);
    this.config = config;
    this.offer = offer;
    return Promise.resolve({ sessionId: "live_1", answer: "v=0 answer" });
  }
  attach(_sessionId: string, events: SidebandEvents): Promise<{ send: (event: Record<string, unknown>) => void; close: () => void }> {
    this.events = events;
    return Promise.resolve({
      send: (event) => this.sent.push({ ...event }),
      close: () => {
        this.sidebandClosed = true;
      },
    });
  }
  emit(event: LiveEvent): void {
    this.events?.event(event);
  }
  commentary(): string[] {
    return this.sent.filter((event) => event["type"] === "session.commentary.append").map((event) => String(event["content"]));
  }
}

class FakeThread implements LiveThread {
  readonly id = "nova";
  readonly title = "Nova";
  readonly turns: string[] = [];
  status: AgentSession["status"] = "idle";
  failTurn: Error | null = null;
  session(): AgentSession {
    return { id: "s-1", provider: "omp", title: "Nova", projectPath: "/Users/ike/Eva", status: this.status, lastActivity: "", lastActivityAt: 1, canRespond: true, kind: "assistant", assistant: "nova" };
  }
  turn(text: string): Promise<void> {
    if (this.failTurn !== null) return Promise.reject(this.failTurn);
    this.turns.push(text);
    return Promise.resolve();
  }
  rows(): Promise<{ role: string; text: string }[]> {
    return Promise.resolve([
      { role: "user", text: "Remind me about the dentist" },
      { role: "status", text: "job line" },
      { role: "assistant", text: "Done, Thursday at 9." },
    ]);
  }
  memory(): Promise<string | null> {
    return Promise.resolve("# Thread memory\n\n## About Isaac lately\n- 2026-10-23 Isaac lives in Plainfield, CT.\n\n## Tracking\n- 2026-10-29 Dentist moved to Thursday. Details follow.\n\n## Promised\n- (none)\n");
  }
}

async function settle(): Promise<void> {
  for (let i = 0; i < 50; i += 1) await Promise.resolve();
}

async function started(): Promise<{ call: LiveCall; api: FakeApi; thread: FakeThread; clock: FakeClock; sent: ServerMessage[]; ended: () => boolean }> {
  const api = new FakeApi();
  const thread = new FakeThread();
  const clock = new FakeClock();
  const sent: ServerMessage[] = [];
  let ended = false;
  const call = new LiveCall({
    callId: "l1",
    thread,
    api,
    voice: "marin",
    send: (message) => sent.push(message),
    clock,
    log: () => undefined,
    onEnded: () => {
      ended = true;
    },
  });
  await call.start("v=0 offer");
  return { call, api, thread, clock, sent, ended: () => ended };
}

function heard(api: FakeApi, words: string[], fromMs = 0): void {
  words.forEach((delta, index) => {
    api.emit({ type: "session.input_transcript.delta", delta, start_ms: fromMs + index * 200, end_ms: fromMs + (index + 1) * 200 });
  });
}

describe("live call", () => {
  it("creates the session from the phone's offer with a short brief, answers it, and greets once GPT-Live starts it", async () => {
    const h = await started();
    expect(h.api.offer).toBe("v=0 offer");
    expect(h.api.config?.voice).toBe("marin");
    expect(h.api.config?.instructions).toContain("You are Nova");
    expect(h.api.config?.input.map((message) => message.role)).toEqual(["developer", "user", "assistant", "developer", "developer"]);
    expect(h.api.config?.input[0]?.text).toContain("- 2026-10-29 Dentist moved to Thursday.");
    expect(h.sent).toEqual([
      { t: "live.state", callId: "l1", agent: "nova", state: "connecting" },
      { t: "live.answer", callId: "l1", agent: "nova", sessionId: "live_1", sdp: "v=0 answer" },
      { t: "live.state", callId: "l1", agent: "nova", state: "listening" },
    ]);
    expect(h.api.commentary()).toEqual([]);
    h.api.emit({ type: "session.started", session: { id: "live_1" } });
    h.api.emit({ type: "session.started", session: { id: "live_1" } });
    expect(h.api.sent).toEqual([expect.objectContaining({ type: "session.commentary.append", event_id: "l1-greet", delegation_id: null })]);
  });

  it("hands Isaac's words to the thread as a voice turn and the settled reply back as commentary", async () => {
    const h = await started();
    heard(h.api, [" What's", " on my", " calendar?"]);
    h.api.emit({ type: "session.delegation.created", offset_ms: 600, delegation: { id: "item_1", type: "delegation", target: "client" } });
    await settle();
    expect(h.thread.turns).toEqual([`${VOICE_NOTE}\nWhat's on my calendar?`]);
    expect(h.sent.at(-1)).toEqual({ t: "live.state", callId: "l1", agent: "nova", state: "thinking", text: "What's on my calendar?" });
    h.thread.status = "working";
    h.call.observe({ kind: "sessions" });
    h.call.observe({ kind: "message", sessionId: "s-1", id: "m1", text: "You have **two** things", streaming: true });
    expect(h.api.commentary()).toHaveLength(0);
    h.call.observe({ kind: "message", sessionId: "s-1", id: "m1", text: "You have **two** things: [dentist](https://x.y) at 9.\n[[details]]\n- 09:00 dentist", streaming: true });
    expect(h.api.commentary().at(-1)).toBe("You have two things: dentist at 9.");
    expect(h.api.sent.at(-1)).toMatchObject({ delegation_id: "item_1" });
    h.call.observe({ kind: "message", sessionId: "s-1", id: "m1", text: "You have two things: dentist at 9.\n[[details]]\n- 09:00 dentist", streaming: false });
    expect(h.api.commentary()).toHaveLength(1);
    h.thread.status = "idle";
    h.call.observe({ kind: "sessions" });
    expect(h.sent.at(-1)).toEqual({ t: "live.state", callId: "l1", agent: "nova", state: "listening" });
  });

  it("waits briefly for words that arrive after the delegation, and only sends what is new", async () => {
    const h = await started();
    heard(h.api, [" Hey", " Nova,"]);
    h.api.emit({ type: "session.delegation.created", offset_ms: 800, delegation: { id: "item_1", type: "delegation", target: "client" } });
    await settle();
    expect(h.thread.turns).toEqual([]);
    heard(h.api, [" what", " time"], 400);
    await settle();
    expect(h.thread.turns).toEqual([`${VOICE_NOTE}\nHey Nova, what time`]);
    heard(h.api, [" Thanks"], 2_000);
    h.api.emit({ type: "session.delegation.created", offset_ms: 9_000, delegation: { id: "item_2", type: "delegation", target: "client" } });
    h.clock.advance(TRANSCRIPT_WAIT_MS);
    await settle();
    expect(h.thread.turns.at(-1)).toBe(`${VOICE_NOTE}\nThanks`);
  });

  it("ignores rows that were in the thread before the call delegated", async () => {
    const h = await started();
    h.call.observe({ kind: "message", sessionId: "s-1", id: "old", text: "Earlier reply.", streaming: false });
    expect(h.api.commentary()).toHaveLength(0);
  });

  it("tells the voice when the thread cannot be reached", async () => {
    const h = await started();
    h.thread.failTurn = new Error("agent_launch_failed");
    heard(h.api, [" Hi"]);
    h.api.emit({ type: "session.delegation.created", offset_ms: 200, delegation: { id: "item_1", type: "delegation", target: "client" } });
    await settle();
    expect(h.api.commentary().at(-1)).toContain("could not be reached");
    expect(h.sent.at(-1)).toMatchObject({ state: "listening" });
  });

  it("closes the session on hang-up and drops the sideband after final usage or a timeout", async () => {
    const h = await started();
    h.call.end();
    expect(h.api.sent.at(-1)).toMatchObject({ type: "session.close" });
    expect(h.sent.at(-1)).toEqual({ t: "live.state", callId: "l1", agent: "nova", state: "ended" });
    expect(h.ended()).toBe(true);
    expect(h.api.sidebandClosed).toBe(false);
    h.clock.advance(CLOSE_WAIT_MS);
    expect(h.api.sidebandClosed).toBe(true);
  });

  it("ends when OpenAI closes the session", async () => {
    const h = await started();
    h.api.emit({ type: "session.closed", reason: "peer_disconnected", usage: { seconds: 42 } });
    expect(h.ended()).toBe(true);
    expect(h.api.sidebandClosed).toBe(true);
  });

  it("falls back to the local call when GPT-Live refuses the session", async () => {
    const api = new FakeApi();
    api.failCreate = new Error("GPT-Live 401: bad key");
    const sent: ServerMessage[] = [];
    const call = new LiveCall({ callId: "l1", thread: new FakeThread(), api, voice: "marin", send: (m) => sent.push(m), clock: new FakeClock(), log: () => undefined, onEnded: () => undefined });
    await call.start("v=0");
    expect(sent.at(-1)).toEqual({ t: "live.state", callId: "l1", agent: "nova", state: "ended", error: "GPT-Live unavailable: GPT-Live 401: bad key", fallback: true });
  });

  it("while the thread works, tells the voice how long it has been at it", async () => {
    const h = await started();
    heard(h.api, [" Plan", " my", " week"]);
    h.api.emit({ type: "session.delegation.created", offset_ms: 600, delegation: { id: "item_1", type: "delegation", target: "client" } });
    await settle();
    h.thread.status = "working";
    h.call.observe({ kind: "sessions" });
    h.clock.advance(TICK_MS);
    const thinking = h.api.sent.filter((event) => event["type"] === "session.thinking.append");
    expect(thinking).toContainEqual(expect.objectContaining({ delegation_id: "item_1", content: expect.stringContaining("I have been checking for 20 s so far.") }));
    const content = (thinking[0] as { content: string }).content;
    expect(content).not.toMatch(/Nova is|\bshe\b/i);
    const first = WAIT_FILLERS.find((line) => content.includes(`"${line}"`));
    expect(first).toBeDefined();
    h.clock.advance(TICK_MS);
    const second = (h.api.sent.filter((event) => event["type"] === "session.thinking.append").at(-1) as { content: string }).content;
    expect(second).not.toContain(`"${first ?? ""}"`);
  });

  it("speaks as the assistant in first person and never narrates her in third", () => {
    const text = liveInstructions("Nova");
    expect(text).toContain("You are Nova");
    expect(text).toContain("first person");
    expect(text).not.toMatch(/herself|she knows|speak for Nova|Nova is still on it(?!")/);
  });

  it("never picks the same wait filler twice in a row", () => {
    let last: string | null = null;
    for (let n = 0; n < 40; n += 1) {
      const next = pickFiller(last, n);
      expect(next).not.toBe(last);
      expect(WAIT_FILLERS).toContain(next);
      last = next;
    }
  });

  it("gives the voice the time when Isaac starts talking in a new minute, not while he is mid-sentence", async () => {
    const h = await started();
    const clockAppends = (): number => h.api.sent.filter((event) => event["type"] === "session.thinking.append" && event["delegation_id"] === null).length;
    heard(h.api, [" Hi"]);
    expect(clockAppends()).toBe(0);
    h.clock.advance(61_000);
    heard(h.api, [" what"]);
    expect(clockAppends()).toBe(1);
    h.clock.advance(500);
    heard(h.api, [" time"]);
    expect(clockAppends()).toBe(1);
  });

  it("hands over only the words the voice did not answer itself", async () => {
    const h = await started();
    heard(h.api, [" What", " time", " is", " it?"]);
    h.api.emit({ type: "session.output_transcript.delta", delta: " It's", start_ms: 1_000, end_ms: 1_200 });
    h.api.emit({ type: "session.output_transcript.delta", delta: " three twenty.", start_ms: 1_200, end_ms: 1_600 });
    heard(h.api, [" And", " my", " calendar?"], 3_000);
    h.api.emit({ type: "session.delegation.created", offset_ms: 3_600, delegation: { id: "item_1", type: "delegation", target: "client" } });
    // The acknowledgement starts before the transcript wait ends; it must not swallow the request.
    h.api.emit({ type: "session.output_transcript.delta", delta: " One sec, checking.", start_ms: 3_700, end_ms: 4_200 });
    await settle();
    expect(h.thread.turns).toEqual([`${VOICE_NOTE}\nAnd my calendar?`]);
  });

  it("hands over the voice's question with the answer that only makes sense with it", async () => {
    const h = await started();
    heard(h.api, [" What's", " on my", " calendar?"]);
    h.api.emit({ type: "session.output_transcript.delta", delta: " Today or", start_ms: 1_000, end_ms: 1_200 });
    h.api.emit({ type: "session.output_transcript.delta", delta: " tomorrow?", start_ms: 1_200, end_ms: 1_500 });
    heard(h.api, [" Tomorrow."], 3_000);
    h.api.emit({ type: "session.delegation.created", offset_ms: 3_200, delegation: { id: "item_1", type: "delegation", target: "client" } });
    await settle();
    expect(h.thread.turns).toEqual([`${VOICE_NOTE}\nIsaac: What's on my calendar?\nYou (on the call): Today or tomorrow?\nIsaac: Tomorrow.`]);
    expect(h.sent.at(-1)).toMatchObject({ state: "thinking", text: "Tomorrow." });
    // The next request starts fresh: the earlier exchange went with the last delegation.
    h.api.emit({ type: "session.output_transcript.delta", delta: " Anything else?", start_ms: 6_000, end_ms: 6_400 });
    heard(h.api, [" Yes,", " email", " Sam."], 7_000);
    h.api.emit({ type: "session.delegation.created", offset_ms: 7_600, delegation: { id: "item_2", type: "delegation", target: "client" } });
    await settle();
    expect(h.thread.turns.at(-1)).toBe(`${VOICE_NOTE}\nYou (on the call): Anything else?\nIsaac: Yes, email Sam.`);
  });
});

describe("live session setup", () => {
  it("seeds the voice with a capped brief, the last turns, the time and a greeting", () => {
    const input = liveBrief(
      "Nova",
      "## About Isaac lately\n- 2026-10-23 Isaac lives in Plainfield, CT.\n## Tracking\n- 2026-10-20 Old thing.\n- 2026-10-30 New **thing** shipped in `relay` main. More detail.\n## Promised\n- (none)\n## Recent\n- Nova: ignored\n",
      [
        { role: "user", text: "a" },
        { role: "card", text: "x" },
        { role: "assistant", text: "(nothing to report)" },
        { role: "assistant", text: "Here is [the link](https://x.y)." },
      ],
      clockLine(Date.UTC(2026, 9, 28, 19, 7)),
    );
    expect(input.map((message) => message.role)).toEqual(["developer", "user", "assistant", "developer", "developer"]);
    expect(input[0]?.text).toBe(
      [
        "Background from Nova's notes, only so you know what Isaac means. These may be out of date: for their status or details, delegate.",
        "About Isaac:",
        "- 2026-10-23 Isaac lives in Plainfield, CT.",
        "Open threads, newest first:",
        "- 2026-10-30 New thing shipped in relay main.",
        "- 2026-10-20 Old thing.",
      ].join("\n"),
    );
    expect(input[2]?.text).toBe("Here is the link.");
    expect(input[3]?.text).toMatch(/^The time is now Wednesday, October 28, 2026 at \d{1,2}:07 [AP]M\.$/);
    expect(sessionBody({ instructions: "i", voice: "marin", input })["input"]).toContainEqual({ type: "message", role: "assistant", content: [{ type: "output_text", text: "Here is the link." }] });
  });

  it("keeps the startup input around 600 tokens however long the thread and its memory are", () => {
    const long = "word ".repeat(400);
    const memory = ["## About Isaac lately", ...Array.from({ length: 30 }, (_, i) => `- 2026-10-${String(10 + (i % 20))} ${long}`), "## Tracking", ...Array.from({ length: 200 }, () => `- 2026-10-30 ${long}`), "## Promised", ...Array.from({ length: 20 }, () => `- ${long}`)].join("\n");
    const rows = Array.from({ length: 500 }, (_, i) => ({ role: i % 2 === 0 ? "user" : "assistant", text: long }));
    const input = liveBrief("Nova", memory, rows, clockLine(Date.UTC(2026, 9, 30, 15, 0)));
    expect(recentTurns(rows)).toHaveLength(4);
    expect(estimatedTokens(input.map((message) => message.text))).toBeLessThanOrEqual(650);
    expect(headline(`- 2026-10-30 ${long}`).length).toBeLessThanOrEqual(110);
    expect(memoryBrief("Nova", null)).toBeNull();
    expect(memoryBrief("Nova", "## Promised\n- (none)\n")).toBeNull();
  });

  it("reads the key from the environment, else the agent home's secrets file", () => {
    expect(openAiKey(null, { OPENAI_API_KEY: " sk-env " })).toBe("sk-env");
    expect(openAiKey(null, {})).toBeNull();
  });

  it("answers live.start with fallback when the host has no key", () => {
    const sent: ServerMessage[] = [];
    const sink: FrameSink = {
      send: (message) => {
        sent.push(message);
      },
      close: () => undefined,
    };
    const service = new LiveService({ thread: () => new FakeThread(), engines: gptEngines(null), voice: () => "marin", clock: new FakeClock(), log: () => undefined });
    service.receive(sink, { t: "live.start", callId: "l1", agent: "nova", sdp: "v=0" });
    expect(sent).toEqual([{ t: "live.state", callId: "l1", agent: "nova", state: "ended", error: "No OpenAI key on this host", fallback: true }]);
  });
});

interface FakePhone {
  readonly sink: FrameSink;
  readonly sent: ServerMessage[];
}

function gptEngines(api: LiveApi | null): VoiceEngineSelector {
  return { select: () => ({ id: "gpt-live", transport: "webrtc-sideband", api }) };
}

describe("live call without its phone", () => {
  function phone(): FakePhone {
    const sent: ServerMessage[] = [];
    return { sent, sink: { send: (message) => sent.push(message), close: () => undefined } };
  }

  async function calling(): Promise<{ service: LiveService; api: FakeApi; clock: FakeClock; first: FakePhone }> {
    const api = new FakeApi();
    const clock = new FakeClock();
    const service = new LiveService({ thread: () => new FakeThread(), engines: gptEngines(api), voice: () => "marin", clock, log: () => undefined });
    const first = phone();
    service.receive(first.sink, { t: "live.start", callId: "l1", agent: "nova", sdp: "v=0" });
    await settle();
    return { service, api, clock, first };
  }

  it("ends the call and closes the GPT-Live session when the phone's socket stays gone past the grace", async () => {
    const h = await calling();
    h.service.drop(h.first.sink);
    h.clock.advance(LIVE_RECONNECT_GRACE_MS - 1);
    expect(h.api.sent.some((event) => event["type"] === "session.close")).toBe(false);
    h.clock.advance(1);
    expect(h.api.sent.at(-1)).toMatchObject({ type: "session.close" });
    h.clock.advance(CLOSE_WAIT_MS);
    expect(h.api.sidebandClosed).toBe(true);
    const late = phone();
    h.service.receive(late.sink, { t: "live.resume", callId: "l1", agent: "nova" });
    expect(late.sent).toEqual([{ t: "live.state", callId: "l1", agent: "nova", state: "ended", error: "The call ended while the phone was away" }]);
  });

  it("keeps the call when the phone reconnects within the grace, and reports to the new socket", async () => {
    const h = await calling();
    h.service.drop(h.first.sink);
    h.clock.advance(LIVE_RECONNECT_GRACE_MS / 2);
    const back = phone();
    h.service.receive(back.sink, { t: "live.resume", callId: "l1", agent: "nova" });
    expect(back.sent).toEqual([{ t: "live.state", callId: "l1", agent: "nova", state: "listening" }]);
    h.clock.advance(LIVE_RECONNECT_GRACE_MS * 2);
    expect(h.api.sent.some((event) => event["type"] === "session.close")).toBe(false);
    h.api.emit({ type: "session.closed", reason: "peer_disconnected", usage: { seconds: 42 } });
    expect(back.sent.at(-1)).toMatchObject({ t: "live.state", callId: "l1", state: "ended" });
    expect(h.first.sent.some((message) => message.t === "live.state" && message.state === "ended")).toBe(false);
  });

  it("ends the call on another device when a new call starts, telling that device why", async () => {
    const h = await calling();
    const desktop = phone();
    h.service.receive(desktop.sink, { t: "live.start", callId: "l2", agent: "nova", sdp: "v=0" });
    await settle();
    expect(h.first.sent.at(-1)).toEqual({ t: "live.state", callId: "l1", agent: "nova", state: "ended", error: "Call moved to another device" });
    expect(desktop.sent.some((message) => message.t === "live.state" && message.callId === "l2" && message.state === "ended")).toBe(false);
  });

  it("hangs up from a new socket, and a second drop starts a fresh grace", async () => {
    const h = await calling();
    h.service.drop(h.first.sink);
    const back = phone();
    h.service.receive(back.sink, { t: "live.resume", callId: "l1", agent: "nova" });
    h.service.drop(back.sink);
    h.clock.advance(LIVE_RECONNECT_GRACE_MS);
    expect(h.api.sent.at(-1)).toMatchObject({ type: "session.close" });

    const other = await calling();
    const fresh = phone();
    other.service.drop(other.first.sink);
    other.service.receive(fresh.sink, { t: "live.end", callId: "l1" });
    expect(other.api.sent.at(-1)).toMatchObject({ type: "session.close" });
  });
});
