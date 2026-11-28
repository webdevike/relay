import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ServerMessage } from "@relay/protocol";
import { REACTION_NOTE_DELAY_MS, REPLY_COOLDOWN_MS, REPLY_DEBOUNCE_MS, ReactionService, reactionNote, replyReactionsFromEnv, type ReactionFeedback } from "../src/reactions/service";
import type { SessionClock } from "../src/session";
import { AckFailure, IndeterminateAck } from "../src/seams";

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

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Drains the microtasks a note delivery runs through (the fake `note` answers at once). */
async function flush(): Promise<void> {
  for (let tick = 0; tick < 5; tick += 1) await Promise.resolve();
}

function setup(options: { sessions?: Record<string, string>; takes?: (sessionId: string) => boolean; replies?: Record<string, string>; managed?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-reactions-"));
  dirs.push(dir);
  const clock = new FakeClock();
  const sent: ServerMessage[] = [];
  const notes: [string, string][] = [];
  const turns: [string, string][] = [];
  const state = { busy: false, failTurn: false, unknownTurn: false, holdTurn: false };
  /** Turns written while `holdTurn`: settled by the test. */
  const held: { resolve: () => void; reject: (error: unknown) => void }[] = [];
  const sessions: Record<string, string> = { ...options.sessions };
  const logged: string[] = [];
  const make = (): ReactionService =>
    new ReactionService({
      path: join(dir, "relay", "reactions.json"),
      feedbackPath: (agent) => join(dir, "agents", agent, "reactions.jsonl"),
      broadcast: (message) => sent.push(message),
      session: (thread) => sessions[thread] ?? null,
      note: (sessionId, text) => {
        notes.push([sessionId, text]);
        return Promise.resolve(options.takes?.(sessionId) ?? true);
      },
      clock,
      log: (line) => logged.push(line),
      ...(options.replies === undefined
        ? {}
        : {
            reply: {
              emojis: options.replies,
              busy: () => state.busy,
              managed: () => options.managed === true,
              turn: (thread: string, text: string) => {
                if (state.failTurn) return Promise.reject(new Error("launch failed"));
                if (state.holdTurn) {
                  turns.push([thread, text]);
                  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Promise<void> resolver
                  const { promise, resolve, reject } = Promise.withResolvers<void>();
                  held.push({ resolve, reject });
                  return promise;
                }
                if (state.unknownTurn) {
                  turns.push([thread, text]);
                  return Promise.reject(new IndeterminateAck({ code: "agent_cannot_respond", message: "did not confirm in time; check the thread" }));
                }
                turns.push([thread, text]);
                return Promise.resolve();
              },
            },
          }),
    });
  return { dir, clock, sent, notes, turns, state, held, sessions, logged, make, service: make() };
}

describe("reactionNote", () => {
  it("says what changed since the last note, oldest bubble first, and that no answer is needed", () => {
    const long = "x".repeat(100);
    const note = reactionNote(
      { "assistant@30": { emoji: "👍", excerpt: "Shipped it." }, "user@10": { emoji: "❤️", excerpt: "thanks" }, "assistant@50": { emoji: "😂", excerpt: "same" } },
      { "assistant@30": { emoji: "👎", excerpt: "Shipped it.", at: 1 }, "assistant@20": { emoji: "❓", excerpt: long, at: 1 }, "assistant@50": { emoji: "😂", excerpt: "same", at: 1 } },
    );
    expect(note.split("\n")).toEqual([
      '[Isaac removed his ❤️ reaction from his own message: "thanks"]',
      `[Isaac reacted ❓ to your message: "${"x".repeat(80)}…"]`,
      '[Isaac reacted 👎 to your message: "Shipped it."]',
      "(Reactions are quiet feedback from Isaac: take them into account, no need to answer them.)",
    ]);
    expect(reactionNote({ "user@1": { emoji: "👍", excerpt: "a" } }, { "user@1": { emoji: "👍", excerpt: "a", at: 2 } })).toBe("");
  });
});

describe("replyReactionsFromEnv", () => {
  it("defaults to ❓ only, takes a list, and ignores emojis with no instruction", () => {
    expect(Object.keys(replyReactionsFromEnv(undefined))).toEqual(["❓"]);
    expect(Object.keys(replyReactionsFromEnv("❓, 👎,🔥"))).toEqual(["❓", "👎"]);
    expect(replyReactionsFromEnv("")).toEqual({});
  });
});

describe("reply-worthy reactions", () => {
  const replies = replyReactionsFromEnv(undefined);
  const THREAD = "assistant:nova";
  const QUIET_NOTE_TAIL = "(Reactions are quiet feedback";

  it("starts a turn for ❓ on an assistant bubble, once, and not also as a quiet note", async () => {
    const { service, clock, turns, notes } = setup({ sessions: { [THREAD]: "nova-1" }, replies });
    service.set(THREAD, "assistant@5", "❓", "A long answer");
    expect(turns).toEqual([]);
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toEqual([[THREAD, '[Isaac reacted ❓ to your message: "A long answer"] He is confused by it: re-explain it shorter and simpler.']]);
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes).toEqual([]);
  });

  it("keeps 👍 quiet, and ❓ on his own bubble or in a session thread", async () => {
    const { service, clock, turns, notes } = setup({ sessions: { [THREAD]: "nova-1", "session:s1": "s1" }, replies });
    service.set(THREAD, "assistant@5", "👍", "ok");
    service.set(THREAD, "user@6", "❓", "mine");
    service.set("session:s1", "assistant@7", "❓", "x");
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(turns).toEqual([]);
    expect(notes).toHaveLength(2);
  });

  it("is not live for 👎 until it is in the set", () => {
    const { service, clock, turns } = setup({ replies });
    service.set(THREAD, "assistant@5", "👎", "meh");
    clock.advance(REPLY_DEBOUNCE_MS);
    expect(turns).toEqual([]);
    const on = setup({ replies: replyReactionsFromEnv("❓,👎") });
    on.service.set(THREAD, "assistant@5", "👎", "meh");
    on.clock.advance(REPLY_DEBOUNCE_MS);
    expect(on.turns).toHaveLength(1);
  });

  it("does not fire when the reaction is taken back inside the debounce, and fires once after a toggle", async () => {
    const { service, clock, turns } = setup({ replies });
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS - 1);
    service.clear(THREAD, "assistant@5");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toEqual([]);
    service.set(THREAD, "assistant@5", "❓", "a");
    service.clear(THREAD, "assistant@5");
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toHaveLength(1);
  });

  it("does not fire again for the same emoji on the same bubble soon after, but does later or for another bubble", async () => {
    const { service, clock, turns } = setup({ replies });
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    service.clear(THREAD, "assistant@5");
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toHaveLength(1);
    service.set(THREAD, "assistant@9", "❓", "b");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toHaveLength(2);
    service.clear(THREAD, "assistant@5");
    clock.advance(REPLY_COOLDOWN_MS);
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toHaveLength(3);
  });

  it("waits out a turn in progress, then starts its own, without a quiet note in between", async () => {
    const { service, clock, turns, notes, state } = setup({ sessions: { [THREAD]: "nova-1" }, replies });
    state.busy = true;
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REACTION_NOTE_DELAY_MS);
    service.observe({ kind: "sessions" });
    await flush();
    expect(turns).toEqual([]);
    expect(notes).toEqual([]);
    state.busy = false;
    service.observe({ kind: "sessions" });
    await flush();
    expect(turns).toHaveLength(1);
    service.observe({ kind: "sessions" });
    await flush();
    expect(turns).toHaveLength(1);
    expect(notes).toEqual([]);
  });

  it("falls back to a quiet note when the turn cannot start", async () => {
    const { service, clock, turns, notes, state } = setup({ sessions: { [THREAD]: "nova-1" }, replies });
    state.failTurn = true;
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(turns).toEqual([]);
    expect(notes).toHaveLength(1);
    expect(notes[0]?.[1]).toContain("[Isaac reacted ❓ to your message");
    expect(notes[0]?.[1]).toContain(QUIET_NOTE_TAIL);
  });

  it("adds no quiet note after a turn whose outcome is unknown, now or with the thread's next note (Astra 6c)", async () => {
    const { service, clock, turns, notes, state, logged } = setup({ sessions: { [THREAD]: "nova-1" }, replies });
    state.unknownTurn = true;
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(turns).toHaveLength(1);
    expect(notes).toEqual([]);
    expect(logged.some((line) => line.includes("unconfirmed") && line.includes("no quiet note"))).toBe(true);
    // A later quiet reaction's note carries only itself, not the ❓ whose turn may be running.
    service.set(THREAD, "assistant@9", "👍", "b");
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes).toHaveLength(1);
    expect(notes[0]?.[1]).toContain('[Isaac reacted 👍 to your message: "b"]');
    expect(notes[0]?.[1]).not.toContain("❓");
    // Nor does it fire again inside the cooldown.
    service.clear(THREAD, "assistant@5");
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    expect(turns).toHaveLength(1);
  });

  // Astra 4, managed lanes only (Decision 7): while the first turn's write is unresolved, sessions changes fire nothing again and note nothing.
  it("fires one turn to a managed lane while its write is pending through sessions changes; after it, an unknown ending notes nothing and the owning refusal one note", async () => {
    for (const ending of ["unknown", "refused"] as const) {
      const { service, clock, turns, notes, state, held } = setup({ sessions: { [THREAD]: "nova-1" }, replies, managed: true });
      state.holdTurn = true;
      service.set(THREAD, "assistant@5", "❓", "a");
      clock.advance(REPLY_DEBOUNCE_MS);
      await flush();
      expect(turns).toHaveLength(1);
      // The session list moves (the turn starting, another device) while the write is still out.
      service.observe({ kind: "sessions" });
      service.observe({ kind: "sessions" });
      clock.advance(REACTION_NOTE_DELAY_MS);
      await flush();
      expect(turns).toHaveLength(1);
      expect(notes).toEqual([]);
      // A busy refusal of a second attempt would have been the quiet note; there is no second attempt.
      held[0]?.reject(
        ending === "unknown"
          ? new IndeterminateAck({ code: "agent_cannot_respond", message: "did not confirm in time; check the thread" })
          : new AckFailure({ code: "agent_cannot_respond", message: "Nova is still working on your last message; send this once it replies" }),
      );
      await flush();
      service.observe({ kind: "sessions" });
      clock.advance(REACTION_NOTE_DELAY_MS);
      await flush();
      expect(turns).toHaveLength(1);
      // The owning attempt's definite refusal falls back to exactly one note; an unknown one to none.
      expect(notes).toHaveLength(ending === "unknown" ? 0 : 1);
    }
  });

  it("says nothing more when a managed lane's pending turn's reaction was taken back before it failed", async () => {
    const { service, clock, turns, notes, state, held, logged } = setup({ sessions: { [THREAD]: "nova-1" }, replies, managed: true });
    state.holdTurn = true;
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    service.clear(THREAD, "assistant@5");
    held[0]?.reject(new AckFailure({ code: "agent_cannot_respond", message: "busy" }));
    await flush();
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(turns).toHaveLength(1);
    expect(notes).toEqual([]);
    expect(logged.some((line) => line.includes("the reaction changed meanwhile, no note"))).toBe(true);
  });

  it("fires a herdr assistant's pending reaction turn again on a sessions change, as before the canary (Decision 7)", async () => {
    const { service, clock, turns, state } = setup({ sessions: { [THREAD]: "nova-1" }, replies });
    state.holdTurn = true;
    service.set(THREAD, "assistant@5", "❓", "a");
    clock.advance(REPLY_DEBOUNCE_MS);
    await flush();
    service.observe({ kind: "sessions" });
    await flush();
    expect(turns).toHaveLength(2);
  });
});

describe("ReactionService", () => {
  it("sets, replaces and clears one reaction per bubble, sending the thread to every device each time", () => {
    const { service, sent } = setup();
    expect(service.set("assistant:astra", "assistant@5", "👍", "Done.")).toBe(true);
    expect(service.set("assistant:astra", "assistant@5", "👍", "Done.")).toBe(false);
    expect(service.set("assistant:astra", "assistant@5", "❤️", "Done.")).toBe(true);
    expect(service.snapshot("assistant:astra")).toEqual({ "assistant@5": { isaac: { emoji: "❤️", excerpt: "Done.", at: 1_000 } } });
    expect(service.clear("assistant:astra", "assistant@5")).toBe(true);
    expect(service.clear("assistant:astra", "assistant@5")).toBe(false);
    expect(service.snapshot("assistant:astra")).toEqual({});
    expect(sent).toEqual([
      { t: "reactions.snapshot", thread: "assistant:astra", reactions: { "assistant@5": { isaac: { emoji: "👍", excerpt: "Done.", at: 1_000 } } } },
      { t: "reactions.snapshot", thread: "assistant:astra", reactions: { "assistant@5": { isaac: { emoji: "❤️", excerpt: "Done.", at: 1_000 } } } },
      { t: "reactions.snapshot", thread: "assistant:astra", reactions: {} },
    ]);
  });

  it("keeps reactions across a restart in a private file", () => {
    const { service, make, dir } = setup();
    service.set("session:s1", "user@7", "‼️", "ship it");
    const file = join(dir, "relay", "reactions.json");
    expect(statSync(file).mode & 0o777).toBe(0o600);
    expect(make().snapshot("session:s1")).toEqual({ "user@7": { isaac: { emoji: "‼️", excerpt: "ship it", at: 1_000 } } });
  });

  it("logs a 👎 or ❓ on an assistant's reply in its thread as feedback, nothing else", () => {
    const { service, dir } = setup();
    service.set("assistant:astra", "assistant@1761580800000", "👎", "Here is the plan");
    service.set("assistant:astra", "assistant@1761580800000", "👍", "Here is the plan");
    service.set("assistant:astra", "assistant@1761580900000", "❓", "Why X?");
    service.set("assistant:astra", "user@1761580800000", "👎", "mine");
    service.set("session:s1", "assistant@1761580800000", "👎", "not an assistant thread");
    const lines = readFileSync(join(dir, "agents", "astra", "reactions.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as ReactionFeedback);
    expect(lines).toEqual([
      { at: new Date(1_000).toISOString(), agent: "astra", reaction: "👎", signal: "thumbs-down", message: { at: "2025-10-27T16:00:00.000Z", excerpt: "Here is the plan" } },
      { at: new Date(1_000).toISOString(), agent: "astra", reaction: "❓", signal: "question", message: { at: "2025-10-27T16:01:40.000Z", excerpt: "Why X?" } },
    ]);
    expect(existsSync(join(dir, "agents", "session"))).toBe(false);
  });

  it("tells the thread's session once the reactions settle, as one quiet note, never before", async () => {
    const { service, clock, notes } = setup({ sessions: { "assistant:astra": "astra-1" } });
    service.set("assistant:astra", "assistant@5", "👍", "Done.");
    clock.advance(REACTION_NOTE_DELAY_MS - 1);
    service.set("assistant:astra", "assistant@5", "❤️", "Done.");
    service.set("assistant:astra", "user@3", "😂", "lol");
    clock.advance(REACTION_NOTE_DELAY_MS - 1);
    expect(notes).toEqual([]);
    clock.advance(1);
    await flush();
    expect(notes).toEqual([["astra-1", '[Isaac reacted 😂 to his own message: "lol"]\n[Isaac reacted ❤️ to your message: "Done."]\n(Reactions are quiet feedback from Isaac: take them into account, no need to answer them.)']]);
    // A take-back after the note is its own line; nothing else repeats.
    service.clear("assistant:astra", "user@3");
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes[1]).toEqual(["astra-1", '[Isaac removed his 😂 reaction from his own message: "lol"]\n(Reactions are quiet feedback from Isaac: take them into account, no need to answer them.)']);
    // Reacting and taking it back before the note goes out says nothing.
    service.set("assistant:astra", "assistant@9", "👍", "ok");
    service.clear("assistant:astra", "assistant@9");
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes).toHaveLength(2);
  });

  it("holds the note while no session runs the thread and hands it to the next one, even after a restart", async () => {
    const { service, clock, notes, sessions, make } = setup();
    service.set("session:s1", "assistant@5", "👍", "Done.");
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes).toEqual([]);
    const restarted = make();
    sessions["session:s1"] = "s1";
    restarted.observe({ kind: "sessions" });
    await flush();
    expect(notes.map(([session]) => session)).toEqual(["s1"]);
    restarted.observe({ kind: "sessions" });
    await flush();
    expect(notes).toHaveLength(1);
  });

  it("does not ask a session that turned a note down again, but asks the next one", async () => {
    const { service, clock, notes, sessions } = setup({ sessions: { "assistant:nova": "old" }, takes: (session) => session !== "old" });
    service.set("assistant:nova", "assistant@5", "❓", "Hmm");
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    service.observe({ kind: "sessions" });
    await flush();
    expect(notes.map(([session]) => session)).toEqual(["old"]);
    sessions["assistant:nova"] = "new";
    service.observe({ kind: "sessions" });
    await flush();
    expect(notes.map(([session]) => session)).toEqual(["old", "new"]);
    service.observe({ kind: "sessions" });
    await flush();
    expect(notes).toHaveLength(2);
  });
  it("keeps an assistant's reaction beside Isaac's on the same bubble, quietly: no note, no feedback", async () => {
    const { service, clock, notes, dir } = setup({ sessions: { "assistant:astra": "astra-1" } });
    service.set("assistant:astra", "user@7", "👍", "ship it");
    expect(service.set("assistant:astra", "user@7", "❤️", "ship it", "astra")).toBe(true);
    expect(service.set("assistant:astra", "user@7", "❤️", "ship it", "astra")).toBe(false);
    service.set("assistant:astra", "assistant@9", "👎", "reply", "astra");
    expect(service.snapshot("assistant:astra")).toEqual({
      "user@7": { isaac: { emoji: "👍", excerpt: "ship it", at: 1_000 }, astra: { emoji: "❤️", excerpt: "ship it", at: 1_000 } },
      "assistant@9": { astra: { emoji: "👎", excerpt: "reply", at: 1_000 } },
    });
    expect(existsSync(join(dir, "agents", "astra", "reactions.jsonl"))).toBe(false);
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes).toEqual([["astra-1", '[Isaac reacted 👍 to his own message: "ship it"]\n(Reactions are quiet feedback from Isaac: take them into account, no need to answer them.)']]);
    expect(service.clear("assistant:astra", "user@7", "astra")).toBe(true);
    expect(service.snapshot("assistant:astra")["user@7"]).toEqual({ isaac: { emoji: "👍", excerpt: "ship it", at: 1_000 } });
    clock.advance(REACTION_NOTE_DELAY_MS);
    await flush();
    expect(notes).toHaveLength(1);
  });

  it("reads a file from before reactors as Isaac's reactions", () => {
    const { dir, make } = setup();
    mkdirSync(join(dir, "relay"), { recursive: true });
    writeFileSync(join(dir, "relay", "reactions.json"), JSON.stringify({ threads: { "session:s1": { "user@1": { emoji: "👍", excerpt: "a", at: 5 } } }, told: {} }));
    expect(make().snapshot("session:s1")).toEqual({ "user@1": { isaac: { emoji: "👍", excerpt: "a", at: 5 } } });
  });
});
