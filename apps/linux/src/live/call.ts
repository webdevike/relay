// One GPT-Live call with an assistant. The phone's audio goes straight to OpenAI over WebRTC; the
// host only creates the session (on the API key or the ChatGPT plan, `LiveApi`; no credential
// leaves the Mini) and is the brain behind it. It attaches to the session's sideband and,
// whenever the voice delegates, hands Isaac's words since
// the last delegation to the assistant's normal thread as a voice turn (`voiceTurn`, exactly like
// a turn on the local call), so they land in the chat and in the one memory thread. Each reply the
// assistant settles goes back as commentary for the voice to say in its own words.
//
//   connecting -> listening <-> thinking -> ... -> ended
//
// The voice starts with a short brief only (`liveBrief`: Isaac lately, open threads, the last few
// turns, the time), never the thread. It handles small talk, the time and quick general facts
// itself; anything that needs facts about Isaac, memory, the web, or an action is delegated (see
// `liveInstructions`): GPT-Live knows none of it, so answering by itself would mean guessing.

import { MAX_LIVE_CALL_MS, type AgentSession, type LiveState, type ServerMessage } from "@relay/protocol";
import { SILENCE_MARKER } from "../assistant/service";
import { spokenPartComplete, voiceTurn } from "../assistant/voice";
import { human } from "../host-config";
import { plainSpeech } from "../call/speech";
import type { AgentProviderChange } from "../seams";
import type { SessionClock } from "../session";
import { estimatedTokens, liveBrief } from "./brief";
import type { LiveApi, LiveEvent, Sideband } from "./openai";

/** A delegation waits at most this long for the transcript to reach the moment it was made. */
export const TRANSCRIPT_WAIT_MS = 700;
/** A turn the agent never starts working on within this long stops holding the call in `thinking`. */
export const TURN_START_GRACE_MS = 20_000;
/** After `session.close`, how long to wait for `session.closed` (final usage) before dropping the sideband. */
export const CLOSE_WAIT_MS = 3_000;
/** One append carries at most 500 tokens; replies are cut to this many characters. */
export const MAX_COMMENTARY_CHARS = 1_600;
/** While the assistant works, how often the voice is told how long it has been at it. */
export const TICK_MS = 20_000;
/** Isaac's transcript pausing this long (clock ms) starts a new utterance; the voice gets the time then. */
export const UTTERANCE_GAP_MS = 1_500;
/** The voice's transcript pausing this long (session ms) ends a stretch of its speech. */
export const VOICE_RUN_GAP_MS = 800;
/** A stretch of the voice's speech this long answered Isaac (shorter is a backchannel like "mm-hm"). */
export const VOICE_ANSWER_WORDS = 3;
/** The voice's latest stretches of speech kept, to find the question Isaac is answering. */
export const VOICE_RUNS_KEPT = 8;

/** The assistant thread a live call talks to. */
export interface LiveThread {
  readonly id: string;
  readonly title: string;
  /** The agent's live omp session, when it runs. */
  session(): AgentSession | undefined;
  /** Delivers `text` as Isaac's next turn, starting the agent first if needed. */
  turn(text: string): Promise<void>;
  /** The thread's rows as the chat shows them, oldest first. */
  rows(): Promise<readonly { readonly role: string; readonly text: string }[]>;
  /** The assistant's thread memory (`thread.md`), or null when it has none. */
  memory(): Promise<string | null>;
}

export interface LiveCallDeps {
  readonly callId: string;
  readonly thread: LiveThread;
  readonly api: LiveApi;
  /** GPT-Live voice name, e.g. "marin". */
  readonly voice: string;
  /** Sends a frame to the phone that started the call (dropped once its socket is gone). */
  readonly send: (message: ServerMessage) => void;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
  /**
   * Whether a call that never went live tells the phone to fall back to its local call (default
   * true). The ChatGPT-plan lane says false: its failure is Isaac's to see, never a quiet switch.
   */
  readonly fallback?: boolean;
  /** The call could not go live: `reason` says why (before `onEnded`). */
  readonly onUnavailable?: (reason: string) => void;
  /** Called once, after the call has ended. */
  readonly onEnded: () => void;
}

/** The current time as the voice is told it, in the host's time zone (Isaac's). */
export function clockLine(at: number): string {
  const when = new Intl.DateTimeFormat("en-US", { weekday: "long", month: "long", day: "numeric", year: "numeric", hour: "numeric", minute: "2-digit" }).format(at);
  return `The time is now ${when}.`;
}

/** Short lines the voice may say while the assistant's answer is still pending, all first person. */
export const WAIT_FILLERS = ["Checking on that.", "Give me a sec.", "One moment.", "Let me look.", "Still looking."] as const;

/** A filler other than `last`, so two in a row never match; `n` picks among the rest. */
export function pickFiller(last: string | null, n: number): string {
  const pool = WAIT_FILLERS.filter((line) => line !== last);
  return pool[Math.abs(Math.trunc(n)) % pool.length] ?? WAIT_FILLERS[0];
}

/** The voice's prompt: it IS the assistant, speaking in first person; the assistant's thinking happens behind it. */
export function liveInstructions(title: string): string {
  const who = human();
  return [
    `You are ${title}, ${who}'s personal assistant, on a live call he started from his iPhone. Speak as ${title} in the first person ("I", "me", "my"). Never refer to ${title} in the third person, and never say "she", "he", "her", "the assistant" or "${title} is..." about yourself. Never call yourself a voice model or mention a backend, a delegate or a second system.`,
    `You know ${who}, his projects, his notes and memory, his calendar, email and files, and you can look things up on the web and take actions, but only by checking first: you have just a short background brief and cannot see or do anything directly. You are told the current time as the call goes on: answer what time, day or date it is yourself from the latest time you were told.`,
    "Handle greetings, small talk, 'hold on', questions about what he meant, and quick general-knowledge facts you are sure of (a definition, a unit conversion, simple math) yourself.",
    `Delegate everything else: anything about ${who}, his work, plans, messages, files or memory, the status of anything in the brief, anything current or on the web, and any action. While you wait, stay quiet unless the wait gets long; then say one short first-person line such as ${WAIT_FILLERS.map((line) => `"${line}"`).join(", ")}. Vary them and never say the same line twice in a row. Never say "she's still on it" or "${title} is working on it"; say "I'm still on it" if ${who} asks. Never guess or make up an answer.`,
    `When the result arrives, say it directly in your own words, first person, keeping names and numbers exact. Start with the answer itself, never with a filler like "Okay" or "One moment". Be warm, relaxed and brief: one or two short sentences a turn. If ${who} talks over you, stop and listen.`,
  ].join("\n\n");
}

interface Heard {
  readonly text: string;
  readonly startMs: number;
  readonly endMs: number;
}

/** Transcript pieces as one line of words. */
function spoken(pieces: readonly Heard[]): string {
  return pieces
    .map((piece) => piece.text)
    .join("")
    .replace(/\s+/g, " ")
    .trim();
}

export class LiveCall {
  readonly id: string;
  private state: LiveState | null = null;
  private stateText: string | undefined;
  private ended = false;
  private sideband: Sideband | null = null;
  private startedAt = 0;
  /**
   * Isaac's transcript so far, and how much of it is dealt with: handed to the assistant, or
   * answered by the voice itself (anything it said of VOICE_ANSWER_WORDS or more words).
   */
  private readonly heard: Heard[] = [];
  private handedOver = 0;
  /** The voice's current stretch of speech on the session timeline: its words so far, and their text. */
  private voiceRun = { startMs: 0, endMs: -Infinity, words: 0, text: "" };
  private readonly voiceRuns: { readonly startMs: number; text: string }[] = [];
  /** How much of `heard` the last delegation covered: what came before is settled for good. */
  private delegatedUpTo = 0;
  private greeted = false;
  /** When Isaac's transcript last grew (clock ms); a longer gap starts a new utterance. */
  private lastHeardAt = -Infinity;
  private transcriptWaiters: (() => void)[] = [];
  /** The delegation replies answer: the newest one. */
  private delegation: string | null = null;
  /** Set by the first delegation; replies only count from then on. */
  private talking = false;
  private awaiting = false;
  private sawWorking = false;
  private turnAt = 0;
  private turnSeq = 0;
  private replied = false;
  /** Replies already handed to the voice, and rows that were in the thread before the call talked. */
  private readonly said = new Set<string>();
  private readonly ignored = new Set<string>();
  private cancelGrace: (() => void) | null = null;
  private cancelCap: (() => void) | null = null;
  private closing: (() => void) | null = null;
  private cancelTick: (() => void) | null = null;
  private lastClock = "";
  private lastFiller: string | null = null;
  private fillerCount = 0;

  constructor(private readonly deps: LiveCallDeps) {
    this.id = deps.callId;
  }

  get agent(): string {
    return this.deps.thread.id;
  }

  /** Creates the session from the phone's `offer`, answers it, and attaches to the sideband. */
  async start(offer: string): Promise<void> {
    this.startedAt = this.deps.clock.now();
    this.setState("connecting");
    const [rows, memory] = await Promise.all([this.deps.thread.rows().catch(() => []), this.deps.thread.memory().catch(() => null)]);
    const input = liveBrief(this.deps.thread.title, memory, rows, clockLine(this.deps.clock.now()));
    const instructions = liveInstructions(this.deps.thread.title);
    let created: { sessionId: string; answer: string };
    try {
      created = await this.deps.api.create({ instructions, voice: this.deps.voice, input }, offer);
    } catch (error) {
      this.unavailable(`GPT-Live unavailable: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.deps.log(`live ${this.id}: session ${created.sessionId} for ${this.deps.thread.title} created in ${String(this.deps.clock.now() - this.startedAt)} ms (startup context ~${String(estimatedTokens(input.map((message) => message.text)))} tokens, instructions ~${String(estimatedTokens([instructions]))})`);
    if (!this.ended) this.deps.send({ t: "live.answer", callId: this.id, agent: this.agent, sessionId: created.sessionId, sdp: created.answer });
    let sideband: Sideband;
    try {
      sideband = await this.deps.api.attach(created.sessionId, {
        event: (event) => {
          this.event(event);
        },
        closed: (reason) => {
          this.sideband = null;
          this.end(reason);
        },
      });
    } catch (error) {
      this.unavailable(`no sideband: ${error instanceof Error ? error.message : String(error)}`);
      return;
    }
    this.sideband = sideband;
    if (this.ended) {
      // The phone hung up while the sideband was opening: close the session it may never join.
      this.close();
      return;
    }
    this.deps.log(`live ${this.id}: sideband attached at +${String(this.deps.clock.now() - this.startedAt)} ms`);
    // The greeting is in the startup input too; the docs ask for it once more after
    // `session.started` (see `event`), which the sideband also gets.
    this.cancelCap = this.deps.clock.after(MAX_LIVE_CALL_MS, () => {
      this.end(`call reached ${String(MAX_LIVE_CALL_MS / 60_000)} minutes`);
    });
    this.lastClock = clockLine(this.deps.clock.now());
    this.tick();
    this.setState("listening");
  }

  /**
   * Every TICK_MS while the assistant works: how long it has been at it, as quiet context the
   * voice uses if Isaac asks.
   */
  private tick(): void {
    this.cancelTick = this.deps.clock.after(TICK_MS, () => {
      const sideband = this.sideband;
      if (this.ended || sideband === null) return;
      const now = this.deps.clock.now();
      if (this.awaiting && this.delegation !== null) {
        const filler = pickFiller(this.lastFiller, this.fillerCount);
        this.fillerCount += 1;
        this.lastFiller = filler;
        sideband.send({ type: "session.thinking.append", event_id: `${this.id}-progress-${String(now)}`, delegation_id: this.delegation, content: `I have been checking for ${String(Math.round((now - this.turnAt) / 1000))} s so far. Background note, in my own first person. If Isaac is waiting in silence you may say "${filler}"; otherwise say nothing about it. Never prefix the real answer with it.` });
      }
      this.tick();
    });
  }

  /** The call never went live: hangs up with `reason`. */
  private unavailable(reason: string): void {
    if (this.ended) return;
    this.deps.onUnavailable?.(reason);
    this.end(reason, this.deps.fallback ?? true);
  }

  /** Hangs up (the phone, its socket gone for good, or a failure with `error`). */
  end(error?: string, fallback = false): void {
    if (this.ended) return;
    this.ended = true;
    this.cancelGrace?.();
    this.cancelCap?.();
    this.cancelTick?.();
    for (const wake of this.transcriptWaiters) wake();
    this.transcriptWaiters = [];
    this.close();
    this.deps.log(`live ${this.id}: ended after ${String(Math.round((this.deps.clock.now() - this.startedAt) / 1000))} s${error === undefined ? "" : ` (${error})`}`);
    this.deps.send({ t: "live.state", callId: this.id, agent: this.agent, state: "ended", ...(error === undefined ? {} : { error }), ...(fallback ? { fallback } : {}) });
    this.state = "ended";
    this.deps.onEnded();
  }

  /** Closes the session through the sideband, waiting a moment for its final usage. */
  private close(): void {
    const sideband = this.sideband;
    if (sideband === null) return;
    sideband.send({ type: "session.close", event_id: `${this.id}-close` });
    const cancel = this.deps.clock.after(CLOSE_WAIT_MS, () => {
      this.closing = null;
      sideband.close();
    });
    this.closing = () => {
      cancel();
      sideband.close();
    };
  }

  /** Every provider change; the call picks out its agent's session. */
  observe(change: AgentProviderChange): void {
    if (this.ended) return;
    const session = this.deps.thread.session();
    if (session === undefined) return;
    if (change.kind === "sessions") {
      if (!this.awaiting) return;
      if (session.status === "working" || session.status === "needs_permission") {
        this.sawWorking = true;
        return;
      }
      if (this.sawWorking) this.turnDone();
      return;
    }
    if (change.kind === "message" && change.sessionId === session.id) {
      this.reply(change.id, change.text, !change.streaming);
      return;
    }
    if (change.kind === "conversation" && change.sessionId === session.id) {
      for (const message of change.appended) {
        if (message.role === "assistant") this.reply(message.id, message.text, message.streaming !== true);
      }
    }
  }

  private event(event: LiveEvent): void {
    switch (event.type) {
      case "session.input_transcript.delta": {
        const delta = typeof event["delta"] === "string" ? event["delta"] : "";
        const startMs = typeof event["start_ms"] === "number" ? event["start_ms"] : 0;
        const endMs = typeof event["end_ms"] === "number" ? event["end_ms"] : startMs;
        const now = this.deps.clock.now();
        // A new utterance: refresh the time while Isaac talks, so "what time is it" later in the
        // call is answered right. Appended between his turns it made the voice announce the time.
        if (now - this.lastHeardAt >= UTTERANCE_GAP_MS) {
          const line = clockLine(now);
          if (line !== this.lastClock) {
            this.lastClock = line;
            this.sideband?.send({ type: "session.thinking.append", event_id: `${this.id}-clock-${String(now)}`, delegation_id: null, content: `${line} Background note; only use it if Isaac asks about the time.` });
          }
        }
        this.lastHeardAt = now;
        this.heard.push({ text: delta, startMs, endMs });
        for (const wake of this.transcriptWaiters) wake();
        this.transcriptWaiters = [];
        return;
      }
      case "session.output_transcript.delta": {
        // What Isaac said before the voice answered him itself is dealt with: a later delegation
        // hands over only what came after.
        const delta = typeof event["delta"] === "string" ? event["delta"] : "";
        const startMs = typeof event["start_ms"] === "number" ? event["start_ms"] : 0;
        const endMs = typeof event["end_ms"] === "number" ? event["end_ms"] : startMs;
        if (startMs - this.voiceRun.endMs > VOICE_RUN_GAP_MS) {
          this.voiceRun = { startMs, endMs, words: 0, text: "" };
          this.voiceRuns.push(this.voiceRun);
          if (this.voiceRuns.length > VOICE_RUNS_KEPT) this.voiceRuns.shift();
        }
        this.voiceRun.endMs = endMs;
        this.voiceRun.text += delta;
        this.voiceRun.words += delta.split(/\s+/).filter((word) => word !== "").length;
        if (this.voiceRun.words >= VOICE_ANSWER_WORDS) {
          const runStart = this.voiceRun.startMs;
          // Words Isaac started before the voice answered belong to that answer; words he began
          // while it spoke (talking over it) are still open.
          const after = this.heard.findIndex((piece) => piece.startMs >= runStart);
          this.handedOver = Math.max(this.handedOver, after === -1 ? this.heard.length : after);
        }
        return;
      }
      case "session.started":
        this.deps.log(`live ${this.id}: GPT-Live started the session at +${String(this.deps.clock.now() - this.startedAt)} ms`);
        if (!this.greeted) {
          this.greeted = true;
          this.sideband?.send({ type: "session.commentary.append", event_id: `${this.id}-greet`, delegation_id: null, content: `Greet Isaac now as ${this.deps.thread.title} in at most four words, then pause and listen.` });
        }
        return;
      case "session.delegation.created": {
        const delegation = event["delegation"];
        const id = typeof delegation === "object" && delegation !== null && "id" in delegation && typeof delegation.id === "string" ? delegation.id : null;
        const offset = typeof event["offset_ms"] === "number" ? event["offset_ms"] : 0;
        if (id !== null) void this.delegate(id, offset);
        return;
      }
      case "session.closed": {
        const usage = event["usage"];
        const seconds = typeof usage === "object" && usage !== null && "seconds" in usage && typeof usage.seconds === "number" ? usage.seconds : null;
        this.deps.log(`live ${this.id}: session closed (${typeof event["reason"] === "string" ? event["reason"] : "no reason"})${seconds === null ? "" : `, ${String(seconds)} s billed`}`);
        if (this.closing !== null) {
          this.closing();
          this.closing = null;
        } else {
          this.sideband?.close();
        }
        this.sideband = null;
        this.end();
        return;
      }
      case "error":
        this.deps.log(`live ${this.id}: GPT-Live error ${JSON.stringify(event["error"] ?? event).slice(0, 400)}`);
        return;
      default:
        return;
    }
  }

  /** The voice asked for help: Isaac's words not yet dealt with go to the assistant. */
  private async delegate(id: string, offsetMs: number): Promise<void> {
    const asked = this.deps.clock.now();
    // Taken now: the voice's acknowledgement that follows must not mark these words as answered.
    const from = this.handedOver;
    // The words that led to the delegation can arrive just after it.
    while (!this.ended && (this.heard.at(-1)?.endMs ?? 0) < offsetMs && this.deps.clock.now() - asked < TRANSCRIPT_WAIT_MS) {
      const { promise, resolve } = Promise.withResolvers<undefined>();
      const wake = (): void => {
        resolve(undefined);
      };
      this.transcriptWaiters.push(wake);
      const cancel = this.deps.clock.after(TRANSCRIPT_WAIT_MS - (this.deps.clock.now() - asked), wake);
      await promise;
      cancel();
    }
    const sideband = this.sideband;
    if (this.ended || sideband === null) return;
    const text = spoken(this.heard.slice(from));
    const request = this.withQuestion(text, from);
    this.handedOver = this.heard.length;
    this.delegatedUpTo = this.heard.length;
    this.delegation = id;
    if (text === "") {
      this.deps.log(`live ${this.id}: delegation ${id} with no words heard`);
      sideband.send({ type: "session.thinking.append", event_id: `${id}-empty`, delegation_id: id, content: "No request reached the assistant; ask Isaac to say it again." });
      return;
    }
    this.talking = true;
    this.awaiting = true;
    this.sawWorking = false;
    this.replied = false;
    const turn = (this.turnSeq += 1);
    this.turnAt = this.deps.clock.now();
    this.deps.log(`live ${this.id}: delegation ${id} "${request.replace(/\n/g, " / ")}" (transcript wait ${String(this.turnAt - asked)} ms)`);
    this.setState("thinking", text);
    this.cancelGrace?.();
    this.cancelGrace = this.deps.clock.after(TURN_START_GRACE_MS, () => {
      this.cancelGrace = null;
      if (this.awaiting && !this.sawWorking) this.turnDone();
    });
    try {
      await this.deps.thread.turn(voiceTurn(request));
    } catch (error) {
      // A newer delegation owns the call now; a hung-up call ignores this (setState and the closed sideband are no-ops).
      if (turn !== this.turnSeq) return;
      const message = error instanceof Error ? error.message : String(error);
      this.deps.log(`live ${this.id}: turn not delivered: ${message}`);
      sideband.send({ type: "session.commentary.append", event_id: `${id}-failed`, delegation_id: id, content: `${this.deps.thread.title} could not be reached just now (${message.slice(0, 200)}). Say so briefly.` });
      this.turnDone();
    }
  }

  /**
   * Isaac's `text` (his words from `heard[from]` on) as the request the assistant gets. When the
   * voice had just asked him something ("Today or tomorrow?"), his words answer that question and
   * mean nothing alone: the request then carries the exchange since the last delegation.
   */
  private withQuestion(text: string, from: number): string {
    const answerAt = this.heard[from]?.startMs ?? Infinity;
    const asked = this.voiceRuns.filter((run) => run.startMs < answerAt).at(-1);
    const question = asked?.text.replace(/\s+/g, " ").trim() ?? "";
    if (text === "" || asked === undefined || !question.endsWith("?")) return text;
    const before = spoken(this.heard.slice(this.delegatedUpTo, from).filter((piece) => piece.startMs < asked.startMs));
    return [...(before === "" ? [] : [`Isaac: ${before}`]), `You (on the call): ${question}`, `Isaac: ${text}`].join("\n");
  }

  private turnDone(): void {
    this.awaiting = false;
    this.cancelGrace?.();
    this.cancelGrace = null;
    this.setState("listening");
  }

  /** A reply row of the assistant's: once its spoken part is final, the voice gets it to say. */
  private reply(id: string, text: string, settled: boolean): void {
    if (this.ignored.has(id) || this.said.has(id)) return;
    if (!this.talking) {
      this.ignored.add(id);
      return;
    }
    if (!settled && !spokenPartComplete(text)) return;
    this.said.add(id);
    if (text.trim() === SILENCE_MARKER) return;
    const spoken = plainSpeech(text, false).slice(0, MAX_COMMENTARY_CHARS);
    if (spoken === "" || this.sideband === null || this.delegation === null) return;
    if (!this.replied) {
      this.replied = true;
      this.deps.log(`live ${this.id}: first reply handed to the voice at +${String(this.deps.clock.now() - this.turnAt)} ms`);
    }
    this.sideband.send({ type: "session.commentary.append", event_id: `${id}-say`, delegation_id: this.delegation, content: spoken });
  }

  /** Tells the phone where the call stands again (it reconnected with `live.resume`). */
  resendState(): void {
    if (this.ended || this.state === null) return;
    const text = this.stateText;
    this.deps.send({ t: "live.state", callId: this.id, agent: this.agent, state: this.state, ...(text === undefined ? {} : { text }) });
  }

  private setState(state: LiveState, text?: string): void {
    if (this.ended || (state === this.state && text === this.stateText)) return;
    this.state = state;
    this.stateText = text;
    this.deps.send({ t: "live.state", callId: this.id, agent: this.agent, state, ...(text === undefined ? {} : { text }) });
  }
}
