import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  type ActivityItem,
  type AgentImage,
  type AgentMessage,
  type AgentSession,
  type AssistantMessage,
  type AssistantPortrait,
  MAX_ASK_LABEL,
  OpenAsk,
  type ProfileAuth,
  type ServerMessage,
} from "@relay/protocol";
import { z } from "zod";
import type { LaunchOptions } from "../src/agents/herdr";
import { parseSessionRows } from "../src/agents/transcript";
import { turnErrorOf } from "../src/agents/turn-error";
import { liveVoiceFor, loadRegistry, RegistryError } from "../src/assistant/registry";
import { handleAssistantAsks, handleAssistantSay } from "../src/assistant/http";
import {
  assistantStatus,
  backgroundOf,
  type AssistantLaneHooks,
  AssistantService,
  AssistantThreads,
  lastReplyOf,
  MAX_LAST_REPLY,
  REGISTER_TIMEOUT_MS,
  SNAPSHOT_DEBOUNCE_MS,
  statusPrefix,
  toAssistantMessages,
} from "../src/assistant/service";
import { MAX_REPLIES, MAX_REPLY_CHARS, splitBubbleReplies, splitReplies } from "../src/assistant/replies";
import type { FillSpawn } from "../src/assistant/signin";
import { AskStore } from "../src/assistant/ask-store";
import {
  defaultAssistantPath,
  FileAssistantStore,
  type AssistantRecord,
} from "../src/assistant/store";
import { voiceTurn } from "../src/assistant/voice";
import type { PushMessage } from "../src/push/notifier";
import { AckFailure, type AgentProvider, IndeterminateAck } from "../src/seams";
import type { SessionClock } from "../src/session";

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

const ASTRA = { id: "astra", title: "Astra" };
const NOVA = { id: "nova", title: "Nova" };
const STATUS_PREFIX = statusPrefix("Astra");
const ASTRA_ENV = {
  env: { RELAY_ASSISTANT: "astra", RELAY_ASSISTANT_TITLE: "Astra" },
  label: "Astra",
};
const astra = (status: AgentSession["status"]): AgentSession => ({
  id: "eva-1",
  provider: "omp",
  title: "Astra",
  projectPath: "/home/ike/Eva",
  status,
  lastActivity: "",
  lastActivityAt: 1,
  canRespond: true,
  kind: "assistant",
  assistant: "astra",
});
const nova = (status: AgentSession["status"]): AgentSession => ({
  id: "nova-1",
  provider: "omp",
  title: "Nova",
  projectPath: "/home/ike/Eva",
  status,
  lastActivity: "",
  lastActivityAt: 1,
  canRespond: true,
  kind: "assistant",
  assistant: "nova",
});
const other: AgentSession = {
  id: "s1",
  provider: "omp",
  title: "relay",
  projectPath: "/w/relay",
  status: "working",
  lastActivity: "",
  lastActivityAt: 2,
  canRespond: true,
  kind: "manual",
};
/** What `GET /assistant/asks` answers. */
const ListedAsks = z.object({ asks: z.array(OpenAsk.extend({ agent: z.string() })) });

/** Just enough of the provider: the session list, a conversation per session, and recorded replies. */
type FakeProvider = AgentProvider & {
  sessions: AgentSession[];
  transcript: AgentMessage[];
  novaTranscript: AgentMessage[];
  replies: [string, string, boolean][];
  replyImages: (readonly AgentImage[] | undefined)[];
};

function fakeProvider(): FakeProvider {
  const unsupported = (): never => {
    throw new Error("not used here");
  };
  return {
    id: "omp",
    isAvailable: true,
    onChange: null,
    sessions: [],
    transcript: [],
    novaTranscript: [],
    replies: [],
    replyImages: [],
    start: () => undefined,
    conversation(sessionId) {
      return Promise.resolve(
        sessionId === "eva-1"
          ? this.transcript
          : sessionId === "nova-1"
            ? this.novaTranscript
            : null,
      );
    },
    reply(sessionId, text, submit, images) {
      this.replies.push([sessionId, text, submit]);
      this.replyImages.push(images);
      return Promise.resolve();
    },
    note: unsupported,
    launch: unsupported,
    options: unsupported,
    image: unsupported,
    configure: unsupported,
    abort: unsupported,
    end: unsupported,
    answerAsk: unsupported,
    cancelAsk: unsupported,
    pendingAsk: () => null,
    decideApproval: unsupported,
    pendingApproval: () => null,
    gate: null,
    runGate: unsupported,
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** Writes an omp session file: one `message` entry per given message. */
function transcriptFile(dir: string, name: string, messages: Record<string, unknown>[]): string {
  const file = join(dir, name);
  writeFileSync(
    file,
    messages.map((message) => JSON.stringify({ type: "message", message })).join("\n"),
  );
  return file;
}

/** A fake `eva-browser.ts fill`: records argv, cwd and stdin, then exits with `exit` after writing `stderr`. */
function fakeFill(outcome: { exit: number; stderr?: string } = { exit: 0 }) {
  const runs: { argv: readonly string[]; cwd: string; stdin: string }[] = [];
  const spawn: FillSpawn = (argv, cwd) => {
    const run = { argv, cwd, stdin: "" };
    runs.push(run);
    return {
      stdin: {
        write: (chunk) => {
          run.stdin += chunk;
        },
        end: () => undefined,
      },
      stderr: new Response(outcome.stderr ?? "").body ?? new ReadableStream(),
      exited: Promise.resolve(outcome.exit),
      kill: () => undefined,
    };
  };
  return { runs, spawn };
}

/** What a second harness shares with the first: agent home, provider, phones and the push recorder. */
interface Shared {
  readonly home: string;
  readonly agents: FakeProvider;
  readonly files: Map<string, string>;
  readonly tokens: Map<string, string>;
  readonly pushes: PushMessage[];
  readonly clock: FakeClock;
}

interface HarnessOptions {
  agent?: {
    id: string;
    title: string;
    scope?: string;
    avatar?: string;
    portrait?: AssistantPortrait;
    external?: true;
    profile?: "personal" | "work";
    model?: string;
  };
  /** Run beside another harness's thread. */
  beside?: Shared;
  prime?: string;
  remembered?: string;
  history?: string[];
  agentHome?: null;
  launchFails?: boolean;
  /** Replaces the launcher's answer (e.g. one that settles long after the registration deadline). */
  launch?: () => Promise<void>;
  fill?: { exit: number; stderr?: string };
  /** Settles the bridge's reconnect grace; default already over. */
  reconnected?: Promise<void>;
  /** The thread's open asks; default an in-memory store whose `since` is the fake clock's start (1000). */
  asks?: AskStore;
  /** The host's activity list; default none. */
  activity?: () => readonly ActivityItem[];
  /** The profiles' sign-ins as the monitor reads them; default none. */
  auth?: (profile: string | undefined, provider: string | undefined) => ProfileAuth | undefined;
  /** The host's managed lanes as the thread sees them; default none. */
  lanes?: AssistantLaneHooks;
}

function harness(options: HarnessOptions = {}) {
  const agent = options.agent ?? ASTRA;
  const beside = options.beside;
  const home = beside?.home ?? mkdtempSync(join(tmpdir(), "eva-home-"));
  if (beside === undefined) dirs.push(home);
  if (options.prime !== undefined) {
    mkdirSync(join(home, ".omp", "assistant", "agents", agent.id), { recursive: true });
    writeFileSync(join(home, ".omp", "assistant", "agents", agent.id, "prime.md"), options.prime);
  }
  const storePath = join(home, `${agent.id}.json`);
  const store = new FileAssistantStore(storePath);
  if (options.remembered !== undefined || options.history !== undefined)
    store.save({
      ...(options.remembered === undefined ? {} : { sessionFile: options.remembered }),
      history: options.history ?? [],
    });
  const agents = beside?.agents ?? fakeProvider();
  const files = beside?.files ?? new Map<string, string>();
  const launches: LaunchOptions[] = [];
  const tokens =
    beside?.tokens ??
    new Map([
      ["phone-1", "ExponentPushToken[one]"],
      ["phone-2", "ExponentPushToken[two]"],
    ]);
  const viewing = new Set<string>();
  const pushes: PushMessage[] = beside?.pushes ?? [];
  const broadcasts: ServerMessage[] = [];
  const logs: string[] = [];
  const clock = beside?.clock ?? new FakeClock();
  const fill = fakeFill(options.fill);
  const closed: string[] = [];
  const asks = options.asks ?? new AskStore(null, () => clock.now());
  const service = new AssistantService({
    agent,
    agents,
    launch: (launchOptions) => {
      launches.push(launchOptions);
      if (options.launch !== undefined) return options.launch();
      return options.launchFails === true
        ? Promise.reject(
            new AckFailure({ code: "agent_launch_failed", message: "herdr is not installed" }),
          )
        : Promise.resolve();
    },
    sessionFile: (sessionId) => files.get(sessionId) ?? null,
    holder: (file) => agents.sessions.find((session) => files.get(session.id) === file) ?? null,
    close: (sessionId) => {
      closed.push(sessionId);
      agents.sessions = agents.sessions.filter((session) => session.id !== sessionId);
      service.observe({ kind: "sessions" });
      return Promise.resolve();
    },
    reconnected: () => options.reconnected ?? Promise.resolve(),
    agentHome: options.agentHome === null ? null : home,
    store,
    asks,
    ...(options.activity === undefined ? {} : { activity: options.activity }),
    ...(options.auth === undefined ? {} : { auth: options.auth }),
    ...(options.lanes === undefined ? {} : { lanes: options.lanes }),
    tokens: {
      tokens: () => tokens,
      unregister: (deviceId) => {
        tokens.delete(deviceId);
      },
    },
    sender: {
      send: (messages) => {
        pushes.push(...messages);
        return Promise.resolve(messages.map(() => ({ ok: true as const })));
      },
    },
    broadcast: (message) => {
      broadcasts.push(message);
    },
    isViewing: (deviceId) => viewing.has(deviceId),
    clock,
    log: (line) => logs.push(line),
    spawn: fill.spawn,
  });
  /** The agent registers: the provider lists its session (beside the others already listed) and reports the change. */
  const register = (status: AgentSession["status"], sessionFile?: string): void => {
    const session = agent.id === "nova" ? nova(status) : astra(status);
    agents.sessions = [
      ...agents.sessions.filter((listed) => listed.id !== session.id && listed.id !== other.id),
      other,
      session,
    ];
    if (sessionFile !== undefined) files.set(session.id, sessionFile);
    service.observe({ kind: "sessions" });
  };
  const remembered = (): AssistantRecord | null => store.load();
  return {
    home,
    storePath,
    service,
    agents,
    files,
    launches,
    tokens,
    viewing,
    pushes,
    broadcasts,
    logs,
    clock,
    register,
    remembered,
    fills: fill.runs,
    closed,
    asks,
  };
}

const flush = (): Promise<void> => {
  // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Promise<void> resolver
  const { promise, resolve } = Promise.withResolvers<void>();
  setImmediate(resolve);
  return promise;
};

describe("toAssistantMessages", () => {
  it("keeps user and assistant rows, shows job lines as status rows, and drops tool rows, system rows and the prime", () => {
    const rows: AgentMessage[] = [
      { id: "p", role: "user", text: "You are Astra.", at: 1 },
      { id: "u1", role: "user", text: "morning", at: 2 },
      { id: "a1", role: "assistant", text: "", at: 3, streaming: true },
      { id: "t1", role: "tool", text: "ls", at: 4, tool: { name: "bash", summary: "ls" } },
      { id: "s1", role: "system", text: "injected", at: 5 },
      { id: "j1", role: "user", text: `${STATUS_PREFIX}furry-drop finished`, at: 6 },
      { id: "a2", role: "assistant", text: "The furry-drop run is done.", at: 7 },
      { id: "u2", role: "user", text: "You are Astra.", at: 8 },
    ];
    expect(toAssistantMessages(rows, "You are Astra.", STATUS_PREFIX)).toEqual([
      { id: "u1", role: "user", text: "morning", at: 2 },
      { id: "j1", role: "status", text: `${STATUS_PREFIX}furry-drop finished`, at: 6 },
      { id: "a2", role: "assistant", text: "The furry-drop run is done.", at: 7 },
      { id: "u2", role: "user", text: "You are Astra.", at: 8 },
    ]);
    expect(toAssistantMessages(rows.slice(0, 1), null, STATUS_PREFIX)).toEqual([
      { id: "p", role: "user", text: "You are Astra.", at: 1 },
    ]);
  });

  it("hides the pre-registry Eva and Astra primes and shows their job prefixes as status rows from stored history", () => {
    const rows: AgentMessage[] = [
      {
        id: "p",
        role: "user",
        text: "You are Eva, Isaac's personal assistant, in your one continuous thread with him.",
        at: 1,
      },
      { id: "j", role: "user", text: "[From Eva's background jobs] old heartbeat", at: 2 },
      { id: "k", role: "user", text: "[From Astra's background jobs] old heartbeat", at: 3 },
      { id: "u", role: "user", text: "hello Astra", at: 4 },
    ];
    const shown = [
      { id: "j", role: "status", text: "[From Eva's background jobs] old heartbeat", at: 2 },
      { id: "k", role: "status", text: "[From Astra's background jobs] old heartbeat", at: 3 },
      { id: "u", role: "user", text: "hello Astra", at: 4 },
    ];
    expect(
      toAssistantMessages(rows, "You are Astra, for eCard Systems work.\n", STATUS_PREFIX),
    ).toEqual(shown);
    const astraPrime: AgentMessage = {
      id: "p",
      role: "user",
      text: "You are Astra, Isaac's personal assistant, in your one continuous thread with him.",
      at: 1,
    };
    expect(
      toAssistantMessages([astraPrime, ...rows.slice(1)], "You are Nova.", statusPrefix("Nova")),
    ).toEqual(shown);
  });

  it("shows each agent's own job lines as status rows, never as Isaac's turns", () => {
    const rows: AgentMessage[] = [
      { id: "j", role: "user", text: "[From Nova's background jobs] Gmail: 2 new", at: 1 },
      { id: "u", role: "user", text: "hi Nova", at: 2 },
    ];
    expect(toAssistantMessages(rows, null, statusPrefix("Nova"))).toEqual([
      { id: "j", role: "status", text: "[From Nova's background jobs] Gmail: 2 new", at: 1 },
      { id: "u", role: "user", text: "hi Nova", at: 2 },
    ]);
  });

  it("shows a call's turns as Isaac's words marked voice, and a reply's details marker as a paragraph break", () => {
    const rows: AgentMessage[] = [
      { id: "u1", role: "user", text: voiceTurn("what time is it"), at: 1 },
      {
        id: "a1",
        role: "assistant",
        text: "It's 4:30.\n[[details]]\nNext up: standup at 5.",
        at: 2,
      },
      { id: "u2", role: "user", text: "typed one", at: 3 },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX)).toEqual([
      { id: "u1", role: "user", text: "what time is it", at: 1, voice: true },
      { id: "a1", role: "assistant", text: "It's 4:30.\n\nNext up: standup at 5.", at: 2 },
      { id: "u2", role: "user", text: "typed one", at: 3 },
    ]);
  });

  it("shows Isaac's turns without the surface tag the desktop or the phone put on them, and a tagged job line as an untagged status row", () => {
    const rows: AgentMessage[] = [
      {
        id: "p",
        role: "user",
        text: "<surface>Mac Mini - Relay Desktop</surface>\nYou are Nova.",
        at: 1,
      },
      {
        id: "u1",
        role: "user",
        text: "<surface>Mac Mini - Relay Desktop</surface>\nbook the table",
        at: 2,
      },
      { id: "u2", role: "user", text: "<surface>iPhone - Relay</surface>\nfor four", at: 3 },
      { id: "u3", role: "user", text: "<surface>Mac Mini - EvaOS</surface>\nolder history", at: 4 },
      {
        id: "j",
        role: "user",
        text: "<surface>Mac Mini - Relay Desktop</surface>\n[From Nova's background jobs] Gmail: 2 new",
        at: 5,
      },
      {
        id: "u4",
        role: "user",
        text: `<surface>iPhone - Relay</surface>\n${voiceTurn("what time is it")}`,
        at: 6,
      },
    ];
    expect(toAssistantMessages(rows, "You are Nova.", statusPrefix("Nova"))).toEqual([
      { id: "u1", role: "user", text: "book the table", at: 2 },
      { id: "u2", role: "user", text: "for four", at: 3 },
      { id: "u3", role: "user", text: "older history", at: 4 },
      { id: "j", role: "status", text: "[From Nova's background jobs] Gmail: 2 new", at: 5 },
      { id: "u4", role: "user", text: "what time is it", at: 6, voice: true },
    ]);
  });
});

describe("AssistantService snapshot", () => {
  it("is empty and idle without a live Astra, and busy with her mapped transcript while she works", async () => {
    const h = harness({ prime: "You are Astra.\n" });
    expect(await h.service.snapshot()).toEqual({
      rev: 0,
      messages: [],
      busy: false,
      sessionId: "",
      asks: [],
    });
    h.register("working");
    h.agents.transcript = [
      { id: "p", role: "user", text: "You are Astra.", at: 1 },
      { id: "u1", role: "user", text: "hi", at: 2 },
      { id: "a1", role: "assistant", text: "hello", at: 3 },
    ];
    expect(await h.service.snapshot()).toEqual({
      rev: 1,
      busy: true,
      sessionId: "eva-1",
      asks: [],
      messages: [
        { id: "u1", role: "user", text: "hi", at: 2 },
        { id: "a1", role: "assistant", text: "hello", at: 3 },
      ],
    });
  });

  it("ignores assistant sessions of other agents and ones that name no agent (the pre-registry markers)", async () => {
    const h = harness({ prime: "You are Astra.\n" });
    h.agents.sessions = [
      nova("working"),
      { ...other, id: "old", title: "Astra", kind: "assistant" },
    ];
    h.service.observe({ kind: "sessions" });
    expect(await h.service.snapshot()).toEqual({
      rev: 0,
      messages: [],
      busy: false,
      sessionId: "",
      asks: [],
    });
  });
});

describe("several agents", () => {
  it("keep separate snapshots, stores, primes and launches", async () => {
    const a = harness({ prime: "You are Astra." });
    const n = harness({ agent: NOVA, beside: a, prime: "You are Nova." });
    const astraTurn = a.service.turn("ECS standup?");
    const novaTurn = n.service.turn("groceries");
    await flush();
    expect(a.launches).toEqual([{ ...ASTRA_ENV, prompt: "You are Astra." }]);
    expect(n.launches).toEqual([
      {
        env: { RELAY_ASSISTANT: "nova", RELAY_ASSISTANT_TITLE: "Nova" },
        label: "Nova",
        prompt: "You are Nova.",
      },
    ]);
    a.register("working", "/sessions/astra.jsonl");
    n.service.observe({ kind: "sessions" });
    n.register("working", "/sessions/nova.jsonl");
    a.service.observe({ kind: "sessions" });
    await Promise.all([astraTurn, novaTurn]);
    expect(a.agents.replies).toEqual([
      ["eva-1", "ECS standup?", true],
      ["nova-1", "groceries", true],
    ]);
    a.agents.transcript = [{ id: "u1", role: "user", text: "ECS standup?", at: 1 }];
    a.agents.novaTranscript = [
      { id: "p", role: "user", text: "You are Nova.", at: 1 },
      { id: "u2", role: "user", text: "groceries", at: 2 },
    ];
    expect(await a.service.snapshot()).toMatchObject({
      sessionId: "eva-1",
      messages: [{ id: "u1", text: "ECS standup?" }],
    });
    expect(await n.service.snapshot()).toMatchObject({
      sessionId: "nova-1",
      messages: [{ id: "u2", text: "groceries" }],
    });
    expect(a.storePath).not.toBe(n.storePath);
    expect(a.remembered()).toEqual({ sessionFile: "/sessions/astra.jsonl", history: [] });
    expect(n.remembered()).toEqual({ sessionFile: "/sessions/nova.jsonl", history: [] });
  });

  it("broadcast only their own session's changes, under their own agent id", async () => {
    const a = harness();
    const n = harness({ agent: NOVA, beside: a });
    a.register("idle");
    n.register("working");
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    a.broadcasts.length = 0;
    n.broadcasts.length = 0;
    a.agents.novaTranscript = [{ id: "u1", role: "user", text: "hi", at: 1 }];
    const change = {
      kind: "conversation",
      sessionId: "nova-1",
      appended: [{ id: "u1", role: "user", text: "hi", at: 1 }],
    } as const;
    a.service.observe(change);
    n.service.observe(change);
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(a.broadcasts).toEqual([]);
    expect(n.broadcasts).toEqual([
      {
        t: "assistant.snapshot",
        agent: "nova",
        snapshot: {
          rev: 2,
          busy: true,
          sessionId: "nova-1",
          messages: [{ id: "u1", role: "user", text: "hi", at: 1 }],
          asks: [],
        },
      },
    ]);
  });

  it("push with their own title and agent id, skipping phones viewing that agent only", async () => {
    const a = harness();
    const n = harness({ agent: NOVA, beside: a });
    a.register("working");
    n.register("working");
    n.viewing.add("phone-1");
    const reply = (sessionId: string, text: string) =>
      ({
        kind: "conversation",
        sessionId,
        appended: [{ id: `${sessionId}-a`, role: "assistant", text, at: 1 }],
      }) as const;
    for (const service of [a.service, n.service]) {
      service.observe(reply("eva-1", "PR #12 needs review"));
      service.observe(reply("nova-1", "Milk is out"));
    }
    await flush();
    expect(a.pushes.map((push) => [push.to, push.title, push.body, push.data])).toEqual([
      [
        "ExponentPushToken[one]",
        "Astra",
        "PR #12 needs review",
        { assistant: true, agent: "astra" },
      ],
      [
        "ExponentPushToken[two]",
        "Astra",
        "PR #12 needs review",
        { assistant: true, agent: "astra" },
      ],
      ["ExponentPushToken[two]", "Nova", "Milk is out", { assistant: true, agent: "nova" }],
    ]);
  });

  it("route by id, with the first registry agent as the default", () => {
    const a = harness();
    const n = harness({ agent: NOVA, beside: a });
    const threads = new AssistantThreads([a.service, n.service]);
    expect(threads.thread(undefined)).toBe(a.service);
    expect(threads.thread("nova")).toBe(n.service);
    expect(threads.thread("eva")).toBeUndefined();
  });
});

describe("POST /assistant/say", () => {
  const say = (
    threads: AssistantThreads,
    query: string,
    body = "furry-drop finished",
    remote = "127.0.0.1",
  ) =>
    handleAssistantSay(
      threads,
      new Request(`http://127.0.0.1/assistant/say${query}`, {
        method: "POST",
        body,
        headers: { "content-type": "text/plain" },
      }),
      remote,
    );

  it("hands the text to the named agent as a job line", async () => {
    const a = harness();
    const n = harness({ agent: NOVA, beside: a });
    a.register("idle");
    n.register("idle");
    const response = await say(new AssistantThreads([a.service, n.service]), "?agent=nova");
    expect(response.status).toBe(200);
    expect(a.agents.replies).toEqual([
      ["nova-1", `${statusPrefix("Nova")}furry-drop finished`, true],
    ]);
  });

  it("is a 400 for a missing or unknown agent, never the default, and loopback only", async () => {
    const a = harness();
    a.register("idle");
    const threads = new AssistantThreads([a.service]);
    for (const query of ["", "?agent=", "?agent=nova"])
      expect((await say(threads, query)).status).toBe(400);
    expect((await say(threads, "?agent=astra", "x", "192.168.1.9")).status).toBe(403);
    expect((await say(threads, "?agent=astra", "  ")).status).toBe(400);
    expect(
      (
        await handleAssistantSay(
          null,
          new Request("http://127.0.0.1/assistant/say?agent=astra", { method: "POST", body: "x" }),
          "127.0.0.1",
        )
      ).status,
    ).toBe(404);
    expect(a.agents.replies).toEqual([]);
  });

  // Astra 4: a job line handed over whose taking was never seen may have landed; its caller must not take it as a refusal and send it again.
  it("answers a line of unknown outcome 202 `unknown: …` and a refusal 503, so only the refusal reads as not sent", async () => {
    const outcome: { error: Error } = { error: new Error("unset") };
    const thread = { id: "nova", say: () => Promise.reject(outcome.error) };
    const threads = { threads: [thread], thread: (id: string | undefined) => (id === "nova" ? thread : undefined) } as unknown as AssistantThreads;
    outcome.error = new IndeterminateAck({ code: "agent_cannot_respond", message: "Nova did not confirm it in time; check the thread" });
    const unknown = await say(threads, "?agent=nova");
    expect(unknown.status).toBe(202);
    expect(await unknown.text()).toBe("unknown: Nova did not confirm it in time; check the thread");
    outcome.error = new AckFailure({ code: "agent_cannot_respond", message: "Nova is busy; nothing was sent" });
    const refused = await say(threads, "?agent=nova");
    expect(refused.status).toBe(503);
    expect(await refused.text()).toBe("Nova is busy; nothing was sent");
  });
});

describe("registry and store paths", () => {
  it("reads agents in file order and rejects a missing file, bad ids, duplicates and an empty list", () => {
    const home = mkdtempSync(join(tmpdir(), "eva-home-"));
    dirs.push(home);
    expect(() => loadRegistry(home)).toThrow(/cannot read/);
    mkdirSync(join(home, ".omp", "assistant"), { recursive: true });
    const write = (value: unknown): void => {
      writeFileSync(join(home, ".omp", "assistant", "agents.json"), JSON.stringify(value));
    };
    write({
      agents: [
        { id: "astra", title: "Astra", scope: "eCard Systems work", avatar: "astra-2" },
        { id: "nova", title: "Nova", scope: "Personal" },
      ],
    });
    expect(loadRegistry(home)).toEqual([
      { ...ASTRA, scope: "eCard Systems work", avatar: "astra-2" },
      { ...NOVA, scope: "Personal" },
    ]);
    write({
      agents: [
        { id: "astra", title: "Astra", scope: "  " },
        { id: "nova", title: "Nova" },
      ],
    });
    expect(loadRegistry(home)).toEqual([ASTRA, NOVA]);
    const portrait = {
      style: "micah",
      seed: "nova-17",
      options: { glasses: ["round"], glassesProbability: 100 },
      colors: { paper: "#e7f5ff", accent: "#f76707" },
    };
    write({
      agents: [
        { id: "astra", title: "Astra", avatar: "astra-2" },
        { id: "nova", title: "Nova", avatar: portrait },
      ],
    });
    expect(loadRegistry(home)).toEqual([
      { ...ASTRA, avatar: "astra-2" },
      { ...NOVA, avatar: "nova-17", portrait },
    ]);
    for (const bad of [
      { agents: [] },
      { agents: [{ id: "Astra", title: "Astra" }] },
      { agents: [ASTRA, { id: "astra", title: "Again" }] },
      { agents: [{ id: "nova", title: " " }] },
      { agents: [{ id: "nova", title: "Nova", avatar: { style: "pixel", seed: "nova" } }] },
      {
        agents: [
          {
            id: "nova",
            title: "Nova",
            avatar: { style: "micah", seed: "nova", colors: { paper: "blue" } },
          },
        ],
      },
    ]) {
      write(bad);
      expect(() => loadRegistry(home)).toThrow(/invalid/);
    }
  });

  it("takes the live voice from the registry, then $RELAY_LIVE_VOICE, then marin", () => {
    const home = mkdtempSync(join(tmpdir(), "relay-registry-"));
    dirs.push(home);
    mkdirSync(join(home, ".omp", "assistant"), { recursive: true });
    writeFileSync(
      join(home, ".omp", "assistant", "agents.json"),
      JSON.stringify({
        agents: [
          { id: "astra", title: "Astra", liveVoice: "coral" },
          { id: "nova", title: "Nova" },
        ],
      }),
    );
    const agents = loadRegistry(home);
    expect(agents[0]).toEqual({ ...ASTRA, liveVoice: "coral" });
    expect(liveVoiceFor(agents, "astra", "cedar")).toBe("coral");
    expect(liveVoiceFor(agents, "nova", "cedar")).toBe("cedar");
    expect(liveVoiceFor(agents, "nova", undefined)).toBe("marin");
    expect(liveVoiceFor(agents, "ghost", undefined)).toBe("marin");
  });

  it("keeps one store file per agent under relay/assistants", () => {
    const saved = process.env["XDG_CONFIG_HOME"];
    process.env["XDG_CONFIG_HOME"] = "/cfg";
    try {
      expect(defaultAssistantPath("nova")).toBe("/cfg/relay/assistants/nova.json");
    } finally {
      if (saved === undefined) delete process.env["XDG_CONFIG_HOME"];
      else process.env["XDG_CONFIG_HOME"] = saved;
    }
  });
});

describe("toAssistantMessages machinery", () => {
  it("hides the prime, empty replies and the silence marker, whole or streaming in, and shows job lines as status rows", () => {
    const rows: AgentMessage[] = [
      { id: "p", role: "user", text: "You are Eva.", at: 1 },
      { id: "a0", role: "assistant", text: "", at: 2 },
      { id: "j1", role: "user", text: `${STATUS_PREFIX}Rollover: fresh context`, at: 3 },
      { id: "a1", role: "assistant", text: "(nothing to report)", at: 4 },
      { id: "a2", role: "assistant", text: "  (nothing to report)\n", at: 5 },
      { id: "a3", role: "assistant", text: "(nothing", at: 6, streaming: true },
      { id: "a4", role: "assistant", text: "(nothing to report) but wait", at: 7 },
      { id: "a5", role: "assistant", text: "(", at: 8 },
    ];
    expect(toAssistantMessages(rows, "You are Eva.", STATUS_PREFIX)).toEqual([
      { id: "j1", role: "status", text: `${STATUS_PREFIX}Rollover: fresh context`, at: 3 },
      { id: "a4", role: "assistant", text: "(nothing to report) but wait", at: 7 },
      { id: "a5", role: "assistant", text: "(", at: 8 },
    ]);
  });

  it("hides a probe line and every reply to it, up to the next turn", () => {
    const rows: AgentMessage[] = [
      { id: "j1", role: "user", text: `${STATUS_PREFIX}[probe] install check: reply with just X-1`, at: 1 },
      { id: "a1", role: "assistant", text: "X-1", at: 2 },
      { id: "u2", role: "user", text: "hi", at: 3 },
      { id: "a2", role: "assistant", text: "Hello.", at: 4 },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX).map((m) => m.id)).toEqual(["u2", "a2"]);
  });
});

describe("toAssistantMessages images", () => {
  it("carries image refs on user and assistant rows, and keeps an image-only reply", () => {
    const ref = { id: "img-1", mimeType: "image/png" as const, width: 10, height: 20 };
    const rows: AgentMessage[] = [
      { id: "u1", role: "user", text: "", at: 1, images: [ref] },
      {
        id: "a1",
        role: "assistant",
        text: "",
        at: 2,
        images: [{ id: "img-2", mimeType: "image/webp" }],
      },
      { id: "a2", role: "assistant", text: "look", at: 3, images: [] },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX)).toEqual([
      { id: "u1", role: "user", text: "", at: 1, images: [ref] },
      {
        id: "a1",
        role: "assistant",
        text: "",
        at: 2,
        images: [{ id: "img-2", mimeType: "image/webp" }],
      },
      { id: "a2", role: "assistant", text: "look", at: 3 },
    ]);
  });

  it("snapshots the session id with the images, and a turn with images reaches the provider", async () => {
    const h = harness();
    h.register("idle");
    const image = { mimeType: "image/jpeg" as const, data: "AAAA" };
    await h.service.turn("see this", [image]);
    await h.service.turn("plain");
    expect(h.agents.replies).toEqual([
      ["eva-1", "see this", true],
      ["eva-1", "plain", true],
    ]);
    expect(h.agents.replyImages).toEqual([[image], undefined]);
    h.agents.transcript = [
      {
        id: "u1",
        role: "user",
        text: "see this",
        at: 1,
        images: [{ id: "i1", mimeType: "image/jpeg" }],
      },
    ];
    expect(await h.service.snapshot()).toMatchObject({
      sessionId: "eva-1",
      messages: [{ id: "u1", images: [{ id: "i1", mimeType: "image/jpeg" }] }],
    });
  });
});

describe("AssistantService turns", () => {
  it("delivers a turn straight to a live Eva, and say() prefixes it as a job message", async () => {
    const h = harness();
    h.register("idle");
    await h.service.turn("what's up?");
    await h.service.say("furry-drop finished");
    expect(h.launches).toEqual([]);
    expect(h.agents.replies).toEqual([
      ["eva-1", "what's up?", true],
      ["eva-1", `${STATUS_PREFIX}furry-drop finished`, true],
    ]);
  });

  it("delivers a phone turn once per clientId, while in flight and after, and lets a failed one be retried", async () => {
    const h = harness();
    h.register("idle");
    // The phone timed out and sent the same turn again while the first was still being handed over.
    await Promise.all([
      h.service.turn("Yes, remove both", undefined, "c1"),
      h.service.turn("Yes, remove both", undefined, "c1"),
    ]);
    await h.service.turn("Yes, remove both", undefined, "c1");
    // The same words under a new id are a new turn.
    await h.service.turn("Yes, remove both", undefined, "c2");
    expect(h.agents.replies).toEqual([
      ["eva-1", "Yes, remove both", true],
      ["eva-1", "Yes, remove both", true],
    ]);

    const reply = h.agents.reply;
    h.agents.reply = () => Promise.reject(new Error("omp gone"));
    await expect(h.service.turn("again", undefined, "c3")).rejects.toThrow("omp gone");
    h.agents.reply = reply;
    await h.service.turn("again", undefined, "c3");
    expect(h.agents.replies.at(-1)).toEqual(["eva-1", "again", true]);
  });

  it("keeps a turn's clientId when its outcome is unknown: the same turn sent again gets that answer, not a second delivery", async () => {
    const h = harness();
    h.register("idle");
    const reply = h.agents.reply;
    let calls = 0;
    h.agents.reply = () => {
      calls += 1;
      return Promise.reject(new IndeterminateAck({ code: "agent_cannot_respond", message: "did not confirm in time; check the thread" }));
    };
    await expect(h.service.turn("maybe", undefined, "c1")).rejects.toBeInstanceOf(IndeterminateAck);
    h.agents.reply = reply;
    await expect(h.service.turn("maybe", undefined, "c1")).rejects.toBeInstanceOf(IndeterminateAck);
    expect(calls).toBe(1);
    expect(h.agents.replies).toEqual([]);
  });

  it("refuses a turn or job line on the herdr path while a flip of the thread is under way, and counts a delivery in flight as busy", async () => {
    let flipping = false;
    const lanes: AssistantLaneHooks = {
      managed: () => false,
      sessionOf: () => null,
      record: () => null,
      submit: () => Promise.reject(new Error("not managed")),
      close: () => Promise.resolve(),
      flipping: () => flipping,
      everManaged: () => false,
      wouldWait: () => false,
      free: () => false,
    };
    const h = harness({ lanes });
    h.register("idle");
    const reply = h.agents.reply.bind(h.agents);
    const held = Promise.withResolvers<void>();
    h.agents.reply = (...args) => held.promise.then(() => reply(...args));
    const inFlight = h.service.turn("first");
    await flush();
    expect(h.service.legacyBusy()).toBe(true);
    held.resolve();
    await inFlight;
    expect(h.service.legacyBusy()).toBe(false);
    flipping = true;
    await expect(h.service.turn("during the flip")).rejects.toThrow("switching over");
    await expect(h.service.say("job line")).rejects.toThrow("switching over");
    expect(h.agents.replies).toEqual([["eva-1", "first", true]]);
    expect(h.launches).toEqual([]);
  });

  it("Sol B1 legacy accounting: a host close of the herdr pane (retire) counts as busy for a flip until it settles", async () => {
    const h = harness();
    h.register("idle");
    expect(h.service.legacyBusy()).toBe(false);
    const retiring = h.service.retire();
    expect(h.service.legacyBusy()).toBe(true);
    await retiring;
    expect(h.service.legacyBusy()).toBe(false);
    expect(h.closed).toEqual(["eva-1"]);
  });

  it("starts a new primed Eva when none is remembered and holds the turn until the prime is underway", async () => {
    const h = harness({ prime: "You are Eva.\n" });
    const turn = h.service.turn("hi");
    await flush();
    expect(h.launches).toEqual([{ ...ASTRA_ENV, prompt: "You are Eva." }]);
    h.register("idle", "/sessions/eva.jsonl");
    await flush();
    expect(h.agents.replies).toEqual([]);
    h.register("working");
    await turn;
    expect(h.agents.replies).toEqual([["eva-1", "hi", true]]);
    expect(h.remembered()).toEqual({ sessionFile: "/sessions/eva.jsonl", history: [] });
  });

  it("primes a new thread with prime.md as it is at the start, not as the host first read it", async () => {
    const h = harness({ prime: "You are Eva." });
    await h.service.listing(); // the agent list reads the prime at host start, long before a rollover
    writeFileSync(
      join(h.home, ".omp", "assistant", "agents", ASTRA.id, "prime.md"),
      "You are Eva.\n- End a question with [[replies: Yes | No]].\n",
    );
    const turn = h.service.turn("hi");
    await flush();
    expect(h.launches).toEqual([
      { ...ASTRA_ENV, prompt: "You are Eva.\n- End a question with [[replies: Yes | No]]." },
    ]);
    h.register("working", "/sessions/eva.jsonl");
    await turn;
  });

  it("resumes the remembered transcript when its file still exists, with no prime, as soon as Eva registers", async () => {
    const sessions = mkdtempSync(join(tmpdir(), "eva-sessions-"));
    dirs.push(sessions);
    const file = join(sessions, "eva.jsonl");
    writeFileSync(file, "");
    const h = harness({ prime: "You are Eva.", remembered: file });
    const turn = h.service.turn("back?");
    await flush();
    expect(h.launches).toEqual([{ ...ASTRA_ENV, resume: file }]);
    h.register("idle", file);
    await turn;
    expect(h.agents.replies).toEqual([["eva-1", "back?", true]]);
  });

  it("resumes the thread over an omp on its transcript that is not the thread (a pane herdr restored), closing that omp first", async () => {
    const sessions = mkdtempSync(join(tmpdir(), "eva-sessions-"));
    dirs.push(sessions);
    const file = join(sessions, "eva.jsonl");
    writeFileSync(file, "");
    const h = harness({ remembered: file });
    const stray: AgentSession = {
      id: "eva-1",
      provider: "omp",
      title: "Initialize thread memory",
      projectPath: "/home/ike/Eva",
      status: "idle",
      lastActivity: "",
      lastActivityAt: 1,
      canRespond: true,
      kind: "manual",
    };
    h.agents.sessions = [stray];
    h.files.set("eva-1", file);
    h.service.observe({ kind: "sessions" });
    await flush();
    expect(h.closed).toEqual(["eva-1"]);
    expect(h.launches).toEqual([{ ...ASTRA_ENV, resume: file }]);
    h.register("idle", file);
    await flush();
    expect(h.service.current()).toMatchObject({ kind: "assistant", assistant: "astra" });
    h.service.observe({ kind: "sessions" });
    expect(h.launches).toHaveLength(1);
    expect(h.closed).toHaveLength(1);
  });

  it("leaves the thread's own ended omp alone", async () => {
    const sessions = mkdtempSync(join(tmpdir(), "eva-sessions-"));
    dirs.push(sessions);
    const file = join(sessions, "eva.jsonl");
    writeFileSync(file, "");
    const h = harness({ remembered: file });
    h.agents.sessions = [astra("ended")];
    h.files.set("eva-1", file);
    h.service.observe({ kind: "sessions" });
    await flush();
    expect([h.closed, h.launches]).toEqual([[], []]);
  });

  it("after a host restart, waits for the thread's omp to reconnect before resuming, and launches nothing when it does", async () => {
    const sessions = mkdtempSync(join(tmpdir(), "eva-sessions-"));
    dirs.push(sessions);
    const file = join(sessions, "eva.jsonl");
    writeFileSync(file, "");
    const grace = Promise.withResolvers<void>();
    const h = harness({ remembered: file, reconnected: grace.promise });
    const turn = h.service.turn("still there?");
    await flush();
    expect(h.launches).toEqual([]);
    h.register("idle", file);
    grace.resolve();
    await turn;
    expect(h.launches).toEqual([]);
    expect(h.agents.replies).toEqual([["eva-1", "still there?", true]]);
  });

  it("starts fresh when the remembered file is gone, and shares one launch between concurrent turns", async () => {
    const h = harness({ remembered: "/nowhere/eva.jsonl" });
    const first = h.service.turn("one");
    const second = h.service.turn("two");
    await flush();
    expect(h.launches).toEqual([ASTRA_ENV]);
    h.register("idle");
    await Promise.all([first, second]);
    expect(h.agents.replies.map(([, text]) => text)).toEqual(["one", "two"]);
  });

  it("fails the turn without an agent home, when the launch fails, or when Eva never registers", async () => {
    await expect(harness({ agentHome: null }).service.turn("hi")).rejects.toMatchObject({
      error: { code: "agent_launch_failed" },
    });
    await expect(harness({ launchFails: true }).service.turn("hi")).rejects.toMatchObject({
      error: { code: "agent_launch_failed", message: "herdr is not installed" },
    });
    const h = harness();
    const turn = h.service.turn("hi");
    await flush();
    h.clock.advance(REGISTER_TIMEOUT_MS);
    await expect(turn).rejects.toMatchObject({ error: { code: "agent_launch_failed" } });
    expect(h.agents.replies).toEqual([]);
  });

  it("never starts an omp for an external agent: a turn while it is not connected fails", async () => {
    const h = harness({ agent: { ...ASTRA, external: true } });
    await expect(h.service.turn("hi")).rejects.toMatchObject({ error: { code: "agent_launch_failed" } });
    expect(h.launches).toEqual([]);
    expect(h.agents.replies).toEqual([]);
  });

  it.each(["resolve", "reject"] as const)(
    "reports the registration timeout before a late launcher %s, with no unhandled rejection",
    async (outcome) => {
      const launch = Promise.withResolvers<undefined>();
      const h = harness({ launch: () => launch.promise });
      let failure: unknown;
      const turn = h.service.turn("hi").catch((error: unknown) => {
        failure = error;
      });
      await flush();
      h.clock.advance(REGISTER_TIMEOUT_MS);
      await flush();
      try {
        expect(failure).toMatchObject({ error: { code: "agent_launch_failed" } });
        expect(h.agents.replies).toEqual([]);
      } finally {
        if (outcome === "resolve") launch.resolve(undefined);
        else launch.reject(new Error("launcher also timed out"));
        await turn;
      }
    },
  );
});

describe("AssistantService changes", () => {
  it("broadcasts one debounced snapshot per burst of changes to Eva's session, none for other sessions", async () => {
    const h = harness();
    h.register("working");
    h.agents.transcript = [{ id: "u1", role: "user", text: "hi", at: 1 }];
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [{ id: "u1", role: "user", text: "hi", at: 1 }],
    });
    h.service.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a1",
      text: "hel",
      streaming: true,
    });
    h.service.observe({
      kind: "conversation",
      sessionId: "s1",
      appended: [{ id: "x", role: "user", text: "other", at: 1 }],
    });
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(h.broadcasts).toEqual([
      {
        t: "assistant.snapshot",
        agent: "astra",
        snapshot: {
          rev: 3,
          busy: true,
          sessionId: "eva-1",
          messages: [{ id: "u1", role: "user", text: "hi", at: 1 }],
          asks: [],
        },
      },
    ]);
    h.service.observe({ kind: "sessions" }); // nothing about Eva changed
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(h.broadcasts).toHaveLength(1);
  });

  it("pushes each settled reply to the phones not viewing the thread, never a streaming one", async () => {
    const h = harness();
    h.register("working");
    h.viewing.add("phone-2");
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [{ id: "a1", role: "assistant", text: "", at: 1, streaming: true }],
    });
    h.service.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a1",
      text: "On it",
      streaming: true,
    });
    expect(h.pushes).toEqual([]);
    h.service.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a1",
      text: "On it, the run finished fine.",
      streaming: false,
    });
    h.service.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a2",
      text: "",
      streaming: false,
    });
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [{ id: "a3", role: "assistant", text: "x".repeat(200), at: 2 }],
    });
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        {
          id: "a4",
          role: "assistant",
          text: "## Done\n**PR #12** is [open](https://x/12).\n\nMore below.\n[[replies: Merge | Wait]]",
          at: 3,
        },
      ],
    });
    await flush();
    expect(
      h.pushes.map((push) => [push.to, push.title, push.body, push.data, push.interruptionLevel]),
    ).toEqual([
      [
        "ExponentPushToken[one]",
        "Astra",
        "On it, the run finished fine.",
        { assistant: true, agent: "astra" },
        undefined,
      ],
      [
        "ExponentPushToken[one]",
        "Astra",
        `${"x".repeat(179)}…`,
        { assistant: true, agent: "astra" },
        undefined,
      ],
      [
        "ExponentPushToken[one]",
        "Astra",
        "Done: PR #12 is open.",
        { assistant: true, agent: "astra" },
        undefined,
      ],
    ]);
    expect(h.pushes[0]).toMatchObject({ threadId: "assistant:astra", mutableContent: true });
  });

  it("remembers the session file as soon as a status report carries it, keeping the history", () => {
    const h = harness({ history: ["/sessions/old.jsonl"] });
    h.register("idle");
    expect(h.remembered()).toEqual({ history: ["/sessions/old.jsonl"] });
    h.register("idle", "/sessions/eva.jsonl");
    expect(h.remembered()).toEqual({
      sessionFile: "/sessions/eva.jsonl",
      history: ["/sessions/old.jsonl"],
    });
  });

  it("never pushes the silence marker", async () => {
    const h = harness();
    h.register("working");
    h.service.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a1",
      text: "(nothing to report)",
      streaming: false,
    });
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [{ id: "a2", role: "assistant", text: " (nothing to report)\n", at: 1 }],
    });
    await flush();
    expect(h.pushes).toEqual([]);
  });

  it("never pushes a reply to a probe line, and pushes the next turn's", async () => {
    const h = harness();
    h.register("working");
    h.viewing.add("phone-2");
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        { id: "j1", role: "user", text: `${STATUS_PREFIX}[probe] install check: reply with just X-1`, at: 1 },
        { id: "a1", role: "assistant", text: "X-1", at: 2 },
      ],
    });
    h.service.observe({ kind: "message", sessionId: "eva-1", id: "a1", text: "X-1", streaming: false });
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        { id: "u2", role: "user", text: "hi", at: 3 },
        { id: "a2", role: "assistant", text: "Hello.", at: 4 },
      ],
    });
    await flush();
    expect(h.pushes.map((p) => p.body)).toEqual(["Hello."]);
  });

  it("never pushes a surface tag an agent echoed back", async () => {
    const h = harness();
    h.register("working");
    h.viewing.add("phone-2");
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        {
          id: "a1",
          role: "assistant",
          text: "<surface>Mac Mini - Relay Desktop</surface>\nBooked for four.",
          at: 1,
        },
      ],
    });
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        { id: "a2", role: "assistant", text: "<surface>iPhone - Relay</surface>\nDone.", at: 2 },
      ],
    });
    await flush();
    expect(h.pushes.map((push) => push.body)).toEqual(["Booked for four.", "Done."]);
  });
});

describe("AssistantService earlier contexts", () => {
  it("shows each history transcript in order, then the live session, with unique ids and the machinery filtered out", async () => {
    const h = harness({ prime: "You are Eva." });
    const first = transcriptFile(h.home, "2026-10-14T0400_aaaa.jsonl", [
      { role: "user", content: "You are Eva.", timestamp: 1 },
      {
        role: "assistant",
        content: [{ type: "toolCall", name: "read", arguments: { path: "thread.md" } }],
        timestamp: 2,
      },
      { role: "user", content: "morning", timestamp: 3 },
      { role: "assistant", content: [{ type: "text", text: "Morning." }], timestamp: 4 },
      { role: "user", content: `${STATUS_PREFIX}Heartbeat: 1 new.`, timestamp: 5 },
      { role: "assistant", content: [{ type: "text", text: "(nothing to report)" }], timestamp: 6 },
    ]);
    const second = transcriptFile(h.home, "2026-10-15T0400_bbbb.jsonl", [
      { role: "user", content: "You are Eva.\n\nAn older second paragraph.", timestamp: 10 },
      { role: "user", content: "again", timestamp: 11 },
      { role: "assistant", content: [{ type: "text", text: "Hi again." }], timestamp: 12 },
    ]);
    new FileAssistantStore(h.storePath).save({
      sessionFile: "/sessions/live.jsonl",
      history: [first, second],
    });
    h.register("idle", "/sessions/live.jsonl");
    h.agents.transcript = [
      { id: "p", role: "user", text: "You are Eva.", at: 20 },
      { id: "a0", role: "assistant", text: "", at: 21 },
      { id: "u1", role: "user", text: "live", at: 22 },
    ];
    const snapshot = await h.service.snapshot();
    expect(snapshot.messages).toEqual([
      { id: "2026-10-14T0400_aaaa-3", role: "user", text: "morning", at: 3 },
      { id: "2026-10-14T0400_aaaa-4", role: "assistant", text: "Morning.", at: 4 },
      {
        id: "2026-10-14T0400_aaaa-5",
        role: "status",
        text: `${STATUS_PREFIX}Heartbeat: 1 new.`,
        at: 5,
      },
      { id: "2026-10-15T0400_bbbb-2", role: "user", text: "again", at: 11 },
      { id: "2026-10-15T0400_bbbb-3", role: "assistant", text: "Hi again.", at: 12 },
      { id: "u1", role: "user", text: "live", at: 22 },
    ]);
    expect(new Set(snapshot.messages.map((message) => message.id)).size).toBe(
      snapshot.messages.length,
    );
  });

  it("keeps the history through a rollover (no live session, no session file) and rereads a transcript that grew", async () => {
    const h = harness();
    const file = transcriptFile(h.home, "2026-10-14T0400_aaaa.jsonl", [
      { role: "user", content: "one", timestamp: 1 },
    ]);
    new FileAssistantStore(h.storePath).save({ history: [file] });
    expect(await h.service.snapshot()).toEqual({
      rev: 0,
      busy: false,
      sessionId: "",
      messages: [{ id: "2026-10-14T0400_aaaa-1", role: "user", text: "one", at: 1 }],
      asks: [],
    });
    transcriptFile(h.home, "2026-10-14T0400_aaaa.jsonl", [
      { role: "user", content: "one", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "two" }], timestamp: 2 },
    ]);
    expect((await h.service.snapshot()).messages.map((message) => message.text)).toEqual([
      "one",
      "two",
    ]);
  });

  it("shows guest rows from the transcript: join and leave as status rows, say and one folded work card as titled cards", async () => {
    const h = harness();
    const penny = { id: "penny", title: "Penny", color: "#22aa66" };
    const guest = (content: string, details: Record<string, unknown>, timestamp: string): string =>
      JSON.stringify({
        type: "custom_message",
        customType: "relay-guest",
        content,
        display: true,
        details,
        timestamp,
      });
    const work = (state: string, extra: Record<string, unknown> = {}) => ({
      kind: "work",
      agent: penny,
      work: { id: "w1", title: "Find an SSD", state, startedAt: 3, link: "agent:penny", ...extra },
    });
    const file = join(h.home, "2026-11-11T0400_gggg.jsonl");
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "@Penny find an SSD", timestamp: 1 },
        }),
        guest("Penny joined the chat", { kind: "join", agent: penny }, "2026-11-11T10:00:00.000Z"),
        guest(
          "Penny: On it",
          { kind: "say", agent: penny, text: "On it, I'll report back in my chat." },
          "2026-11-11T10:00:01.000Z",
        ),
        guest("Penny left the chat", { kind: "leave", agent: penny }, "2026-11-11T10:00:02.000Z"),
        guest("Penny is working on Find an SSD", work("working"), "2026-11-11T10:00:03.000Z"),
        JSON.stringify({
          type: "message",
          message: {
            role: "user",
            content: "[Asked by Nova in Isaac's chat] Compare two quotes",
            timestamp: 4,
          },
        }),
        guest(
          "Penny finished Find an SSD: $189",
          { ...work("done", { endedAt: 9 }), text: "Acasis + SN7100 · $189" },
          "2026-11-11T10:02:00.000Z",
        ),
      ].join("\n"),
    );
    new FileAssistantStore(h.storePath).save({ history: [file] });
    const messages = (await h.service.snapshot()).messages;
    expect(
      messages.map((m) => [
        m.role,
        m.title ?? null,
        m.text,
        m.guest?.kind ?? null,
        m.guest?.work?.state ?? null,
      ]),
    ).toEqual([
      ["user", null, "@Penny find an SSD", null, null],
      ["status", null, "Penny joined the chat", "join", null],
      ["card", "Penny", "On it, I'll report back in my chat.", "say", null],
      ["status", null, "Penny left the chat", "leave", null],
      ["card", "Penny", "Acasis + SN7100 · $189", "work", "done"],
      ["status", null, "[Asked by Nova in Isaac's chat] Compare two quotes", null, null],
    ]);
    expect(messages[4]?.id).toBe("2026-11-11T0400_gggg-5");
    expect(messages[2]?.guest?.agent).toEqual(penny);
  });

  it("reads old agents_ask calls as plain tool calls and skips old specialist router entries", async () => {
    const h = harness();
    const file = join(h.home, "2026-11-16T0400_hhhh.jsonl");
    const run = {
      run: "run-1",
      agent: "web-researcher",
      status: "done",
      reply: {
        answer: "Acasis.",
        citations: [{ url: "https://a.example", quote: "fast", verified: true }],
      },
      text: "Acasis.",
      seconds: 29,
      cost: 0.004,
    };
    writeFileSync(
      file,
      [
        JSON.stringify({
          type: "custom",
          customType: "eva.specialist-router",
          data: { v: 1, kind: "decision", id: "sr-1", agent: "web-researcher" },
        }),
        JSON.stringify({
          type: "message",
          message: { role: "user", content: "find an SSD", timestamp: 1 },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [
              {
                type: "toolCall",
                id: "t1",
                name: "write",
                arguments: {
                  path: "xd://mcp__relay_agents_ask",
                  content: JSON.stringify({
                    agent: "web-researcher",
                    request: { question: "SSD?" },
                  }),
                },
              },
            ],
            timestamp: 2,
          },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "toolResult",
            toolCallId: "t1",
            toolName: "write",
            content: [{ type: "text", text: JSON.stringify(run) }],
            isError: false,
            timestamp: 31,
          },
        }),
        JSON.stringify({
          type: "message",
          message: {
            role: "assistant",
            content: [{ type: "text", text: "Get the Acasis." }],
            timestamp: 32,
          },
        }),
      ].join("\n"),
    );
    new FileAssistantStore(h.storePath).save({ history: [file] });
    const messages = (await h.service.snapshot()).messages;
    expect(messages.map((m) => [m.role, m.text])).toEqual([
      ["user", "find an SSD"],
      ["assistant", "Get the Acasis."],
    ]);
    for (const m of messages) {
      expect(m).not.toHaveProperty("agents");
      expect(m).not.toHaveProperty("router");
    }
  });

  it("starts a new primed session after a rollover and keeps the history in the agent's store", async () => {
    const h = harness({ prime: "You are Eva.", history: ["/sessions/old.jsonl"] });
    const turn = h.service.turn("hi");
    await flush();
    expect(h.launches).toEqual([{ ...ASTRA_ENV, prompt: "You are Eva." }]);
    h.register("idle", "/sessions/new.jsonl");
    h.register("working");
    await turn;
    expect(h.remembered()).toEqual({
      sessionFile: "/sessions/new.jsonl",
      history: ["/sessions/old.jsonl"],
    });
  });

  it("shows the transcript a restart will resume while no session is live, and leaves it out of the history once live", async () => {
    const h = harness();
    const file = transcriptFile(h.home, "2026-10-16T0400_cccc.jsonl", [
      { role: "user", content: "kept", timestamp: 1 },
    ]);
    new FileAssistantStore(h.storePath).save({ sessionFile: file, history: [file] });
    expect((await h.service.snapshot()).messages.map((message) => message.text)).toEqual(["kept"]);
    h.register("idle", file);
    h.agents.transcript = [{ id: "u1", role: "user", text: "kept", at: 1 }];
    expect((await h.service.snapshot()).messages).toEqual([
      { id: "u1", role: "user", text: "kept", at: 1 },
    ]);
  });

  it("answers a turn's work from the transcript a row came from, live while the session works, and a step's detail", () => {
    const h = harness();
    const line = (message: object) => `${JSON.stringify({ type: "message", message })}\n`;
    const user = (timestamp: number) => line({ role: "user", content: "go", timestamp });
    const call = (timestamp: number, id: string, command: string) =>
      line({
        role: "assistant",
        timestamp,
        duration: 1_000,
        content: [
          { type: "thinking", thinking: `plan ${id}` },
          { type: "toolCall", id, name: "bash", intent: `Running ${id}`, arguments: { command } },
        ],
      });
    const result = (timestamp: number, id: string, text: string, isError = false) =>
      line({
        role: "toolResult",
        timestamp,
        toolCallId: id,
        toolName: "bash",
        isError,
        content: [{ type: "text", text }],
      });
    const old = join(h.home, "2026-11-01T00-00-00-000Z_old.jsonl");
    writeFileSync(old, user(10) + call(20, "o1", "ls old") + result(1_500, "o1", "boom", true));
    const live = join(h.home, "live.jsonl");
    writeFileSync(live, user(5_000) + call(5_010, "l1", "sleep 1"));
    new FileAssistantStore(h.storePath).save({ sessionFile: live, history: [old] });
    h.register("working", live);
    // An earlier context's row names its file; its turn is long over.
    const earlier = h.service.work({ row: "2026-11-01T00-00-00-000Z_old-2", at: 20 });
    expect(earlier.work).toMatchObject({
      at: 10,
      running: false,
      steps: [{ id: "o1", status: "failed" }],
    });
    // The live session's newest turn runs: its call has no result yet.
    expect(h.service.work({}).work).toMatchObject({
      at: 5_000,
      running: true,
      now: { kind: "tools", since: 6_010 },
      steps: [{ id: "l1", title: "Running l1", summary: "sleep 1", status: "running" }],
    });
    // The result lands (appended to the file, read incrementally) and the session goes idle.
    writeFileSync(live, result(7_000, "l1", "done\nmore"), { flag: "a" });
    h.register("idle", live);
    expect(h.service.work({ at: 5_010, row: "1795-3" }).work).toMatchObject({
      running: false,
      endedAt: 7_000,
      steps: [{ id: "l1", status: "done", startedAt: 6_010, endedAt: 7_000, output: "done" }],
    });
    expect(h.service.work({ at: 5_010, detail: "l1" })).toEqual({
      ok: true,
      detail: { input: "sleep 1", output: "done\nmore" },
    });
    expect(h.service.work({ at: 5_010, detail: "thinking" }).detail?.text).toBe("plan l1");
    expect(h.service.work({ at: 5_010, detail: "nope" })).toMatchObject({ ok: false });
  });

  it("reads a store file without the history field as empty history", () => {
    const h = harness();
    writeFileSync(h.storePath, JSON.stringify({ sessionFile: "/sessions/eva.jsonl" }));
    expect(h.remembered()).toEqual({ sessionFile: "/sessions/eva.jsonl", history: [] });
  });
});

describe("sign-in token", () => {
  it("shows the card on the assistant row and leaves a reply that is only the token", () => {
    const rows: AgentMessage[] = [
      {
        id: "a1",
        role: "assistant",
        text: "Please sign in.\n[[signin:https://github.com/login]]",
        at: 1,
      },
      { id: "a2", role: "assistant", text: "[[", at: 2, streaming: true },
      { id: "a3", role: "assistant", text: "[[signin:https://x.org/in]]", at: 3 },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX)).toEqual([
      {
        id: "a1",
        role: "assistant",
        text: "Please sign in.",
        at: 1,
        signin: { url: "https://github.com/login", host: "github.com" },
      },
      {
        id: "a3",
        role: "assistant",
        text: "",
        at: 3,
        signin: { url: "https://x.org/in", host: "x.org" },
      },
    ]);
  });

  it("pushes a sign-in reply without the token", async () => {
    const h = harness();
    h.register("working");
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        {
          id: "a1",
          role: "assistant",
          text: "Sign in please.\n[[signin:https://github.com/login]]",
          at: 1,
        },
      ],
    });
    await flush();
    expect(h.pushes.map((push) => push.body)).toEqual(["Sign in please.", "Sign in please."]);
  });
});

describe("replies token", () => {
  it("strips the token from a reply and carries its answers", () => {
    expect(
      splitReplies("Push it now?\n[[replies: Yes, push it | Not yet | Show me the diff]]", false),
    ).toEqual({
      text: "Push it now?",
      replies: ["Yes, push it", "Not yet", "Show me the diff"],
    });
    expect(splitReplies("Today or tomorrow?  [[replies:Today|Tomorrow]] \n", false)).toEqual({
      text: "Today or tomorrow?",
      replies: ["Today", "Tomorrow"],
    });
  });

  it("trims, collapses spaces, drops empty and long answers, dedupes ignoring case and keeps four", () => {
    expect(MAX_REPLIES).toBe(4);
    expect(MAX_REPLY_CHARS).toBe(24);
    const long = "x".repeat(MAX_REPLY_CHARS + 1);
    expect(
      splitReplies(
        `Which?\n[[replies:  Yes,   push   it | | ${long} | yes, PUSH it | ${"y".repeat(MAX_REPLY_CHARS)} ]]`,
        false,
      ),
    ).toEqual({
      text: "Which?",
      replies: ["Yes, push it", "y".repeat(MAX_REPLY_CHARS)],
    });
    expect(splitReplies("Pick one?\n[[replies: A | B | C | D | E | F]]", false).replies).toEqual([
      "A",
      "B",
      "C",
      "D",
    ]);
  });

  it("cuts a token with fewer than two answers without replies, and leaves a token in mid-text alone", () => {
    expect(splitReplies("Ok?\n[[replies: Yes]]", false)).toEqual({ text: "Ok?" });
    expect(splitReplies("Ok?\n[[replies: Yes | yes | ]]", false)).toEqual({ text: "Ok?" });
    expect(splitReplies("Ok?\n[[replies:]]", false)).toEqual({ text: "Ok?" });
    expect(splitReplies("[[replies: Yes | No]] then more", false)).toEqual({
      text: "[[replies: Yes | No]] then more",
    });
    expect(splitReplies("Ok?\n[[replies: Yes\n| No]]", false)).toEqual({
      text: "Ok?\n[[replies: Yes\n| No]]",
    });
  });

  it("hides a token that is still streaming in, but not other text", () => {
    for (const partial of [
      "Ready?\n[",
      "Ready?\n[[",
      "Ready?\n[[rep",
      "Ready?\n[[replies:",
      "Ready?\n[[replies: Yes, ship | No",
      "Ready?\n[[replies: Yes | No]",
    ]) {
      expect(splitReplies(partial, true)).toEqual({ text: "Ready?" });
      expect(splitReplies(partial, false)).toEqual({ text: partial });
    }
    expect(splitReplies("array[[0]] is", true)).toEqual({ text: "array[[0]] is" });
    expect(splitReplies("a [[x]] b [", true)).toEqual({ text: "a [[x]] b" });
    expect(splitReplies("see [[x]] [[re", true)).toEqual({ text: "see [[x]]" });
    expect(splitReplies("see [[x]] [[replies: Yes | N", true)).toEqual({ text: "see [[x]]" });
    expect(splitReplies("Ready?\n[[replies: a\nb", true)).toEqual({
      text: "Ready?\n[[replies: a\nb",
    });
    expect(splitReplies("Ready?\n[[replies: Yes | No]]", true)).toEqual({
      text: "Ready?",
      replies: ["Yes", "No"],
    });
  });

  it("carries replies on the assistant row, before the sign-in token is cut, and drops a reply that is only the token", () => {
    const rows: AgentMessage[] = [
      {
        id: "a1",
        role: "assistant",
        text: "Deploy to prod?\n[[replies: Yes, deploy it | Not yet]]",
        at: 1,
      },
      {
        id: "a2",
        role: "assistant",
        text: "Sign in first?\n[[signin:https://github.com/login]]\n[[replies: Done | Skip it]]",
        at: 2,
      },
      { id: "a3", role: "assistant", text: "[[replies: Yes | No]]", at: 3 },
      { id: "a4", role: "assistant", text: "Which one?\n[[replies: Th", at: 4, streaming: true },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX)).toEqual([
      {
        id: "a1",
        role: "assistant",
        text: "Deploy to prod?",
        at: 1,
        replies: ["Yes, deploy it", "Not yet"],
      },
      {
        id: "a2",
        role: "assistant",
        text: "Sign in first?",
        at: 2,
        signin: { url: "https://github.com/login", host: "github.com" },
        replies: ["Done", "Skip it"],
      },
      { id: "a4", role: "assistant", text: "Which one?", at: 4 },
    ]);
  });

  it("pushes a reply without the token", async () => {
    const h = harness();
    h.register("working");
    h.service.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [
        {
          id: "a1",
          role: "assistant",
          text: "Push it now?\n[[replies: Yes, push it | Not yet]]",
          at: 1,
        },
      ],
    });
    await flush();
    expect(h.pushes.map((push) => push.body)).toEqual(["Push it now?", "Push it now?"]);
  });

  it("keeps a reply's bubbles in its row, with the replies on the bubble their token ended, and pushes it once with its first bubble", async () => {
    const rows: AgentMessage[] = [
      { id: "a1", role: "assistant", text: "Done with X.\n[[bubble]]\nDetail Y.\n[[bubble]]\nShip it?\n[[replies: Yes | No]]", at: 1 },
      { id: "a2", role: "assistant", text: "Two things.\n[[bubble]]\nFirst one?\n[[replies: A | B]]\n[[bubble]]\nFYI: more.", at: 2 },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX)).toEqual([
      { id: "a1", role: "assistant", text: "Done with X.\n[[bubble]]\nDetail Y.\n[[bubble]]\nShip it?", at: 1, replies: ["Yes", "No"], repliesBubble: 2 },
      { id: "a2", role: "assistant", text: "Two things.\n[[bubble]]\nFirst one?\n[[bubble]]\nFYI: more.", at: 2, replies: ["A", "B"], repliesBubble: 1 },
    ]);
    const h = harness();
    h.register("working");
    h.service.observe({ kind: "conversation", sessionId: "eva-1", appended: [rows[0]!] });
    await flush();
    expect(h.pushes.map((push) => push.body)).toEqual(["Done with X.", "Done with X."]);
  });

  it("splits replies per bubble: the last bubble with answers asks, and a bubble of only the token gives them to the one before", () => {
    expect(splitBubbleReplies("A?\n[[replies: Yes | No]]\n[[bubble]]\nB?\n[[ask-label: Bee]]\n[[replies: X | Y]]", false)).toEqual({
      text: "A?\n[[bubble]]\nB?",
      replies: ["X", "Y"],
      label: "Bee",
      bubble: 1,
      bubbles: 2,
    });
    expect(splitBubbleReplies("Q?\n[[bubble]]\n[[replies: Yes | No]]", false)).toEqual({ text: "Q?", replies: ["Yes", "No"], bubble: 0, bubbles: 1 });
    expect(splitBubbleReplies("One.\n[[bubble]]\nTwo.", false)).toEqual({ text: "One.\n[[bubble]]\nTwo.", bubbles: 2 });
    // One bubble is exactly `splitReplies`; a token still streaming in never shows.
    expect(splitBubbleReplies("Ok?\n[[replies: A | B]]", false)).toEqual({ ...splitReplies("Ok?\n[[replies: A | B]]", false), bubbles: 1 });
    expect(splitBubbleReplies("One.\n[[bubble]]\nTwo?\n[[repl", true)).toEqual({ text: "One.\n[[bubble]]\nTwo?", bubbles: 2 });
  });

  it("cuts an ask-label line before the token and returns its label, clipped", () => {
    expect(
      splitReplies("Push it now?\n[[ask-label: Push the fix]]\n[[replies: Yes | Not yet]]", false),
    ).toEqual({
      text: "Push it now?",
      replies: ["Yes", "Not yet"],
      label: "Push the fix",
    });
    expect(splitReplies("Ok?\n[[ask-label:   Ship    it ]]\n[[replies: Yes]]", false)).toEqual({
      text: "Ok?",
      label: "Ship it",
    });
    const long =
      splitReplies(`Ok?\n[[ask-label: ${"word ".repeat(20)}]]\n[[replies: A | B]]`, false).label ??
      "";
    expect(long.length).toBeLessThanOrEqual(MAX_ASK_LABEL);
    expect(long.endsWith("…")).toBe(true);
    expect(splitReplies("Ok?\n[[ask-label: ]]\n[[replies: A | B]]", false)).toEqual({
      text: "Ok?",
      replies: ["A", "B"],
    });
    // Without the token a settled reply keeps the line: the label is only cut with its token.
    expect(splitReplies("Ok?\n[[ask-label: Push]]", false)).toEqual({
      text: "Ok?\n[[ask-label: Push]]",
    });
  });

  it("hides an ask-label line that is still streaming in, or waiting on its token", () => {
    for (const tail of [
      "[[a",
      "[[ask-lab",
      "[[ask-label:",
      "[[ask-label: Push th",
      "[[ask-label: Push the fix]]",
      "[[ask-label: Push the fix]]\n",
      "[[ask-label: Push the fix]]\n[[rep",
      "[[ask-label: Push the fix]]\n[[replies: Yes |",
    ]) {
      expect(splitReplies(`Ready?\n${tail}`, true)).toEqual({ text: "Ready?" });
    }
  });

  it("keeps the ask-label off the row and hands it to the asking rows of settled replies only", () => {
    const asking = new Map<string, string | undefined>();
    const rows: AgentMessage[] = [
      {
        id: "a1",
        role: "assistant",
        text: "Deploy to prod?\n[[ask-label: Deploy]]\n[[replies: Yes | Not yet]]",
        at: 1,
      },
      { id: "a2", role: "assistant", text: "Which one?\n[[replies: A | B]]", at: 2 },
      {
        id: "a3",
        role: "assistant",
        text: "Still typing?\n[[replies: A | B]]",
        at: 3,
        streaming: true,
      },
      { id: "a4", role: "assistant", text: "No answers here.", at: 4 },
    ];
    expect(toAssistantMessages(rows, null, STATUS_PREFIX, asking).map((row) => row.text)).toEqual([
      "Deploy to prod?",
      "Which one?",
      "Still typing?",
      "No answers here.",
    ]);
    expect([...asking]).toEqual([
      ["a1", "Deploy"],
      ["a2", undefined],
    ]);
  });
});

describe("AssistantService signin", () => {
  const signinRow: AgentMessage = {
    id: "a1",
    role: "assistant",
    text: "Please sign in.\n[[signin:https://github.com/login]]",
    at: 1,
  };

  it("runs the browser tool with the credentials on stdin only, marks the message submitted and tells Eva", async () => {
    const h = harness();
    h.register("idle");
    h.agents.transcript = [signinRow];
    await h.service.signin("a1", "https://github.com/login", "isaac", "hunter2");
    expect(h.fills).toHaveLength(1);
    expect(h.fills[0]?.argv).toEqual([
      "bun",
      join(h.home, ".omp", "tools", "eva-browser.ts"),
      "fill",
      "https://github.com/login",
    ]);
    expect(h.fills[0]?.cwd).toBe(h.home);
    expect(JSON.parse(h.fills[0]?.stdin ?? "")).toEqual({ username: "isaac", password: "hunter2" });
    expect(h.fills[0]?.argv.join(" ")).not.toContain("hunter2");
    await flush();
    expect(h.agents.replies).toEqual([
      [
        "eva-1",
        `${STATUS_PREFIX}Credentials submitted for github.com in your browser tab; continue there.`,
        true,
      ],
    ]);
    expect(h.logs.join("\n")).not.toContain("hunter2");
    expect(h.logs.join("\n")).not.toContain("isaac");
    const snapshot = await h.service.snapshot();
    expect(snapshot.messages).toEqual([
      {
        id: "a1",
        role: "assistant",
        text: "Please sign in.",
        at: 1,
        signin: { url: "https://github.com/login", host: "github.com", submitted: true },
      },
    ]);
  });

  it("broadcasts a snapshot that carries submitted", async () => {
    const h = harness();
    h.register("idle");
    h.agents.transcript = [signinRow];
    await h.service.signin("a1", "https://github.com/login", "isaac", "hunter2");
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    const frame = h.broadcasts.at(-1);
    expect(
      frame?.t === "assistant.snapshot" ? frame.snapshot.messages[0]?.signin?.submitted : null,
    ).toBe(true);
  });

  it("nacks with the tool's last stderr line and leaves the message unsubmitted", async () => {
    const h = harness({ fill: { exit: 1, stderr: "warming up\nIncorrect password.\n" } });
    h.register("idle");
    h.agents.transcript = [signinRow];
    await expect(
      h.service.signin("a1", "https://github.com/login", "isaac", "nope"),
    ).rejects.toMatchObject({
      error: { code: "invalid_command", message: "Incorrect password." },
    });
    await flush();
    expect(h.agents.replies).toEqual([]);
    expect((await h.service.snapshot()).messages[0]?.signin?.submitted).toBeUndefined();
    expect(h.logs.join("\n")).not.toContain("nope");
  });

  it("names the exit code when the tool says nothing, and refuses a url that is not http(s) or a host without an agent home", async () => {
    const h = harness({ fill: { exit: 3 } });
    await expect(
      h.service.signin("a1", "https://github.com/login", "u", "p"),
    ).rejects.toMatchObject({
      error: { code: "invalid_command", message: "eva-browser fill exited 3" },
    });
    await expect(h.service.signin("a1", "file:///etc/passwd", "u", "p")).rejects.toMatchObject({
      error: { code: "invalid_command" },
    });
    expect(h.fills).toHaveLength(1);
    await expect(
      harness({ agentHome: null }).service.signin("a1", "https://github.com/login", "u", "p"),
    ).rejects.toMatchObject({ error: { code: "agent_launch_failed" } });
  });
});

describe("AssistantService open asks", () => {
  it("carries the open asks on the snapshot, labelled by the ask-label that never shows", async () => {
    const h = harness();
    h.register("idle");
    h.agents.transcript = [
      { id: "u1", role: "user", text: "is the fix done", at: 1_100 },
      {
        id: "a1",
        role: "assistant",
        text: "Done. Want me to push it?\n[[ask-label: Push the fix]]\n[[replies: Yes | Not yet]]",
        at: 1_200,
      },
    ];
    const snapshot = await h.service.snapshot();
    expect(snapshot.messages.at(-1)).toEqual({
      id: "a1",
      role: "assistant",
      text: "Done. Want me to push it?",
      at: 1_200,
      replies: ["Yes", "Not yet"],
    });
    expect(snapshot.asks).toEqual([
      {
        id: expect.stringMatching(/^[0-9a-f]{8}$/) as string,
        source: "replies",
        label: "Push the fix",
        question: "Want me to push it?",
        replies: ["Yes", "Not yet"],
        at: 1_200,
        messageId: "a1",
      },
    ]);
    // Without a judge, a typed answer in his own words leaves it open; tapping "Not yet" (its label as his turn) answers it.
    h.agents.transcript.push({
      id: "u2",
      role: "user",
      text: "hmm, let me check the CI first",
      at: 1_300,
    });
    expect((await h.service.snapshot()).asks).toHaveLength(1);
    h.agents.transcript.push({ id: "u3", role: "user", text: "Not yet", at: 1_400 });
    expect((await h.service.snapshot()).asks).toEqual([]);
  });

  it("closes an ask by id and broadcasts the thread without it", async () => {
    const h = harness();
    h.register("idle");
    h.agents.transcript = [
      { id: "a1", role: "assistant", text: "Ship it?\n[[replies: Yes | No]]", at: 1_200 },
    ];
    const [ask] = (await h.service.snapshot()).asks ?? [];
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    h.broadcasts.length = 0;
    expect(h.service.resolveAsk(ask?.id ?? "", "dismissed")).toBe(true);
    expect(h.service.resolveAsk(ask?.id ?? "", "dismissed")).toBe(false);
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(h.broadcasts).toMatchObject([
      { t: "assistant.snapshot", agent: "astra", snapshot: { asks: [] } },
    ]);
  });

  it("keeps an ask card of its own session open after a cancel, closes it once answered, and ignores other sessions' cards", async () => {
    const h = harness();
    h.register("waiting");
    const ask = {
      id: "k1",
      questions: [
        {
          id: "q1",
          question: "Cut the release today?",
          header: "Release",
          options: [{ label: "Cut it" }, { label: "Wait" }],
        },
      ],
    };
    h.service.observe({ kind: "ask", sessionId: "s1", ask });
    expect((await h.service.snapshot()).asks).toEqual([]);
    h.service.observe({ kind: "ask", sessionId: "eva-1", ask });
    expect((await h.service.snapshot()).asks).toMatchObject([
      {
        source: "ask",
        label: "Release",
        question: "Cut the release today?",
        replies: ["Cut it", "Wait"],
        sessionId: "eva-1",
        askId: "k1",
      },
    ]);
    h.service.observe({ kind: "ask.resolved", sessionId: "eva-1", id: "k1", answered: false });
    expect((await h.service.snapshot()).asks).toHaveLength(1);
    h.service.observe({ kind: "ask.resolved", sessionId: "eva-1", id: "k1", answered: true });
    expect((await h.service.snapshot()).asks).toEqual([]);
  });

  it("never closes a reply-chip ask from his typed turns, and a newer reply-chip question supersedes it for every device", async () => {
    const h = harness();
    h.register("idle");
    h.agents.transcript = [
      {
        id: "a1",
        role: "assistant",
        text: "Want me to push it?\n[[replies: Yes | Not yet]]",
        at: 1_200,
      },
      { id: "u1", role: "user", text: "what did CI say", at: 1_300 },
      { id: "a2", role: "assistant", text: "CI is green.", at: 1_350 },
    ];
    expect((await h.service.snapshot()).asks).toHaveLength(1);
    h.agents.transcript.push({
      id: "a3",
      role: "assistant",
      text: "Cut the release?\n[[replies: Cut it | Wait]]",
      at: 1_400,
    });
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    h.broadcasts.length = 0;
    const asks = (await h.service.snapshot()).asks ?? [];
    expect(asks.map((ask) => ask.question)).toEqual(["Cut the release?"]);
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(h.broadcasts).toMatchObject([
      {
        t: "assistant.snapshot",
        agent: "astra",
        snapshot: { asks: [{ question: "Cut the release?" }] },
      },
    ]);
  });
});

describe("/assistant/asks", () => {
  const route = (
    threads: AssistantThreads | null,
    path: string,
    init: RequestInit = {},
    remote = "127.0.0.1",
  ) =>
    handleAssistantAsks(
      threads,
      new Request(`http://127.0.0.1${path}`, init),
      remote,
      path.split("?")[0] ?? path,
    );
  const resolve = (threads: AssistantThreads, body: unknown) =>
    route(threads, "/assistant/asks/resolve", {
      method: "POST",
      body: JSON.stringify(body),
      headers: { "content-type": "application/json" },
    });

  it("lists every thread's open asks, or one agent's, and resolves one by id", async () => {
    const a = harness();
    const n = harness({ agent: NOVA, beside: a });
    a.register("idle");
    n.register("idle");
    a.agents.transcript = [
      { id: "a1", role: "assistant", text: "Ship it?\n[[replies: Yes | No]]", at: 1_200 },
    ];
    a.agents.novaTranscript = [
      {
        id: "n1",
        role: "assistant",
        text: "Milk or oat?\n[[ask-label: Groceries]]\n[[replies: Milk | Oat]]",
        at: 1_300,
      },
    ];
    const threads = new AssistantThreads([a.service, n.service]);
    const all = await route(threads, "/assistant/asks");
    expect(all.status).toBe(200);
    const listed = ListedAsks.parse(await all.json()).asks;
    expect(listed.map((ask) => [ask.agent, ask.label])).toEqual([
      ["astra", "Ship it?"],
      ["nova", "Groceries"],
    ]);
    expect(
      ListedAsks.parse(await (await route(threads, "/assistant/asks?agent=nova")).json()).asks.map(
        (ask) => ask.agent,
      ),
    ).toEqual(["nova"]);
    const groceries = listed[1]?.id ?? "";
    const resolved = await resolve(threads, { id: groceries });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({
      agent: "nova",
      id: groceries,
      label: "Groceries",
    });
    const again = await resolve(threads, { id: groceries });
    expect(again.status).toBe(404);
    expect(await again.text()).toBe(`no open ask ${groceries}`);
    expect((await resolve(threads, { id: listed[0]?.id, agent: "nova" })).status).toBe(404);
    expect(
      ListedAsks.parse(await (await route(threads, "/assistant/asks")).json()).asks.map(
        (ask) => ask.agent,
      ),
    ).toEqual(["astra"]);
  });

  it("is loopback only, 400 for an unknown agent or a bad body, 404 without threads", async () => {
    const a = harness();
    const threads = new AssistantThreads([a.service]);
    expect((await route(threads, "/assistant/asks", {}, "192.168.1.9")).status).toBe(403);
    expect((await route(threads, "/assistant/asks?agent=nova")).status).toBe(400);
    expect((await route(threads, "/assistant/asks", { method: "PUT" })).status).toBe(405);
    expect((await route(threads, "/assistant/asks", { method: "POST" })).status).toBe(400);
    expect((await resolve(threads, { agent: "astra" })).status).toBe(400);
    expect(
      (await route(threads, "/assistant/asks/resolve", { method: "POST", body: "nope" })).status,
    ).toBe(400);
    expect((await route(null, "/assistant/asks")).status).toBe(404);
  });
});

describe("session asks", () => {
  const golf = {
    from: "Golf",
    session: "s1",
    question: "Book the 7:10 tee time?",
    options: ["Book it", "Skip"],
    default: "Book it",
  };
  const post = (threads: AssistantThreads, path: string, body: unknown) =>
    handleAssistantAsks(
      threads,
      new Request(`http://127.0.0.1${path}`, {
        method: "POST",
        body: JSON.stringify(body),
        headers: { "content-type": "application/json" },
      }),
      "127.0.0.1",
      path,
    );
  const get = (threads: AssistantThreads, path: string) =>
    handleAssistantAsks(threads, new Request(`http://127.0.0.1${path}`), "127.0.0.1", path);

  it("shows on the thread's snapshot with who asks, the default and a label leading with them", async () => {
    const h = harness({ agent: NOVA });
    h.register("idle");
    const id = h.service.addAsk(golf);
    expect((await h.service.snapshot()).asks).toEqual([
      {
        id,
        source: "session",
        label: "Golf: Book the 7:10 tee time?",
        question: "Book the 7:10 tee time?",
        replies: ["Book it", "Skip"],
        at: 1_000,
        from: "Golf",
        sessionId: "s1",
        default: "Book it",
      },
    ]);
  });

  it("checks its fields and the asking session", () => {
    const h = harness({ agent: NOVA });
    h.register("idle");
    expect(() => h.service.addAsk({ ...golf, default: "Maybe" })).toThrow(/not one of the options/);
    expect(() => h.service.addAsk({ ...golf, options: [] })).toThrow(/1 to 8 options/);
    expect(() => h.service.addAsk({ ...golf, options: ["x".repeat(81)] })).toThrow(
      /longer than 80/,
    );
    expect(() => h.service.addAsk({ ...golf, from: " " })).toThrow(/from must be/);
    expect(() => h.service.addAsk({ ...golf, session: "gone" })).toThrow(
      /no live omp session gone/,
    );
    // Without a session it is still asked; nothing gets delivered.
    const unsent = h.service.addAsk({
      from: "Golf",
      question: "Bring the clubs?",
      options: ["Yes", "No"],
    });
    expect(h.service.findAsk(unsent)?.sessionId).toBeUndefined();
  });

  it("delivers an answer from the phone's command to the asking session, and records it", async () => {
    const h = harness({ agent: NOVA });
    h.register("idle");
    const id = h.service.addAsk(golf);
    expect(h.service.resolveAsk(id, "answered", "Skip")).toBe(true);
    await flush();
    expect(h.agents.replies).toEqual([["s1", `[answer to ask ${id}] Skip`, true]]);
    expect(h.service.findAsk(id)).toMatchObject({
      state: "answered",
      answer: "Skip",
      delivered: true,
      from: "Golf",
      default: "Book it",
    });
  });

  it("does not deliver a dismissal, and keeps the answer when the session is gone", async () => {
    const h = harness({ agent: NOVA });
    h.register("idle");
    const dismissed = h.service.addAsk(golf);
    h.service.resolveAsk(dismissed, "dismissed");
    h.agents.reply = () =>
      Promise.reject(new AckFailure({ code: "agent_not_found", message: "session s1 is gone" }));
    const failed = h.service.addAsk({ ...golf, question: "Bring the clubs?" });
    h.service.resolveAsk(failed, "answered", "Book it");
    await flush();
    expect(h.agents.replies).toEqual([]);
    expect(h.service.findAsk(dismissed)).toMatchObject({ state: "dismissed", delivered: false });
    expect(h.service.findAsk(failed)).toMatchObject({
      state: "answered",
      answer: "Book it",
      delivered: false,
    });
    expect(h.logs.some((line) => line.includes(`answer to ask ${failed} not delivered`))).toBe(
      true,
    );
  });

  it("is not closed by Nova's thread rows that match one of its options", async () => {
    const h = harness({ agent: NOVA });
    h.register("idle");
    h.service.addAsk(golf);
    h.agents.novaTranscript = [{ id: "u1", role: "user", text: "Skip", at: 1_500 }];
    expect((await h.service.snapshot()).asks).toHaveLength(1);
  });

  it("goes through the HTTP routes: add answers the id, resolve with an answer delivers it, get reads it after", async () => {
    const h = harness({ agent: NOVA });
    h.register("idle");
    const threads = new AssistantThreads([h.service]);
    const added = await post(threads, "/assistant/asks", { thread: "nova", ...golf });
    expect(added.status).toBe(201);
    const { id } = z.object({ id: z.string() }).parse(await added.json());
    expect(h.service.findAsk(id)?.state).toBe("open");
    const before = await get(threads, `/assistant/asks/${id}`);
    expect(await before.json()).toMatchObject({
      agent: "nova",
      id,
      state: "open",
      from: "Golf",
      default: "Book it",
      delivered: false,
    });
    const resolved = await post(threads, "/assistant/asks/resolve", {
      id,
      answer: "Skip, rain all morning",
    });
    expect(resolved.status).toBe(200);
    expect(await resolved.json()).toMatchObject({
      agent: "nova",
      id,
      state: "answered",
      answer: "Skip, rain all morning",
    });
    await flush();
    expect(h.agents.replies).toEqual([
      ["s1", `[answer to ask ${id}] Skip, rain all morning`, true],
    ]);
    expect(await (await get(threads, `/assistant/asks/${id}`)).json()).toMatchObject({
      state: "answered",
      answer: "Skip, rain all morning",
      delivered: true,
    });
    expect((await get(threads, "/assistant/asks/ffffffff")).status).toBe(404);
    expect(
      (await post(threads, "/assistant/asks", { thread: "nova", ...golf, default: "Maybe" }))
        .status,
    ).toBe(400);
    expect(
      (await post(threads, "/assistant/asks", { thread: "nova", ...golf, session: "gone" })).status,
    ).toBe(404);
    expect((await post(threads, "/assistant/asks", { thread: "ghost", ...golf })).status).toBe(400);
  });
});

describe("assistantStatus", () => {
  it("maps the live session the way EvaOS does, and no session to not_started", () => {
    expect(assistantStatus(undefined)).toBe("not_started");
    expect(assistantStatus(astra("working"))).toBe("working");
    expect(assistantStatus(astra("waiting"))).toBe("needs_you");
    expect(assistantStatus(astra("needs_permission"))).toBe("needs_you");
    expect(assistantStatus(astra("idle"))).toBe("idle");
    expect(assistantStatus(astra("ended"))).toBe("idle");
  });

  it("reads an open omp ask as needs_you, though the session still says working", () => {
    expect(assistantStatus({ ...astra("working"), statusDetail: "ask" })).toBe("needs_you");
    expect(assistantStatus(astra("working"), 0, true)).toBe("needs_you");
    expect(assistantStatus({ ...astra("working"), statusDetail: "bash" })).toBe("working");
  });

  it("is working while background work runs, unless the thread needs Isaac", () => {
    expect(assistantStatus(astra("idle"), 2)).toBe("working");
    expect(assistantStatus(undefined, 1)).toBe("working");
    expect(assistantStatus(astra("waiting"), 3)).toBe("needs_you");
    expect(assistantStatus(astra("idle"), 0)).toBe("idle");
  });
});

const owned = (
  id: string,
  status: ActivityItem["status"],
  owner = "assistant:nova",
): ActivityItem => ({
  id,
  kind: id.startsWith("helper:") ? "helper" : "session",
  owner,
  title: id,
  status,
  intent: "",
  startedAt: 1,
  updatedAt: 1,
  open: { to: "chat", thread: owner },
});

describe("backgroundOf", () => {
  it("counts the working items the agent owns besides its own session", () => {
    const activity = [
      owned("session:nova-1", "working"),
      owned("session:delegated-a", "working"),
      owned("session:delegated-b", "waiting"),
      owned("helper:/s/nova-1/scout.jsonl", "working"),
      owned("session:old", "done"),
      owned("session:astra-work", "working", "assistant:astra"),
    ];
    expect(backgroundOf("nova", "nova-1", activity)).toBe(2);
    expect(backgroundOf("nova", undefined, activity)).toBe(3);
    expect(backgroundOf("astra", "eva-1", activity)).toBe(1);
  });
});

describe("lastReplyOf", () => {
  const row = (
    id: string,
    role: AssistantMessage["role"],
    text: string,
    at: number,
    extra: Partial<AssistantMessage> = {},
  ): AssistantMessage => ({ id, role, text, at, ...extra });

  it("is the newest assistant row, not a later user row, with its time", () => {
    expect(
      lastReplyOf([
        row("a", "assistant", "first", 1),
        row("b", "assistant", "second", 2),
        row("c", "user", "thanks", 3),
      ]),
    ).toEqual({ text: "second", at: 2 });
    expect(lastReplyOf([row("c", "user", "hello", 1)])).toBeNull();
    expect(lastReplyOf([])).toBeNull();
  });

  it("passes over rows with no words, and names a sign-in request by its host", () => {
    const signin = { url: "https://example.com/login", host: "example.com" };
    expect(
      lastReplyOf([
        row("a", "assistant", "real", 1),
        row("b", "assistant", "  ", 2),
        row("c", "assistant", "", 3, { images: [{ id: "i", mimeType: "image/png" }] }),
      ]),
    ).toEqual({ text: "real", at: 1 });
    expect(lastReplyOf([row("a", "assistant", "", 4, { signin })])).toEqual({
      text: "Sign in to example.com",
      at: 4,
    });
  });

  it("previews a reply without a surface tag an agent echoed back", () => {
    expect(
      lastReplyOf([
        row("a", "assistant", "<surface>Mac Mini - Relay Desktop</surface>\nBooked.", 1),
      ]),
    ).toEqual({ text: "Booked.", at: 1 });
    expect(
      lastReplyOf([row("a", "assistant", "<surface>iPhone - Relay</surface>\nDone.", 2)]),
    ).toEqual({ text: "Done.", at: 2 });
  });

  it("clips a long reply to the preview length with an ellipsis, and leaves a short one whole", () => {
    const long = "x".repeat(400);
    const reply = lastReplyOf([row("a", "assistant", long, 1)]);
    expect(reply?.text).toHaveLength(MAX_LAST_REPLY);
    expect(reply?.text.endsWith("…")).toBe(true);
    expect(lastReplyOf([row("a", "assistant", "y".repeat(MAX_LAST_REPLY), 1)])?.text).toBe(
      "y".repeat(MAX_LAST_REPLY),
    );
    // Never ends on half an emoji.
    const emoji = lastReplyOf([row("a", "assistant", `${"z".repeat(MAX_LAST_REPLY - 2)}😀😀`, 1)]);
    expect(emoji?.text).toBe(`${"z".repeat(MAX_LAST_REPLY - 2)}…`);
  });
});

describe("AssistantService listing", () => {
  it("is working with the count while sessions it owns run under an idle thread, and idle once they finish", async () => {
    let activity: ActivityItem[] = [
      owned("session:nova-1", "working"),
      owned("session:2026-11-18T16-21-29-solstice", "working"),
      owned("session:2026-11-18T16-19-56-researcher", "working"),
    ];
    const h = harness({ agent: NOVA, activity: () => activity });
    h.register("idle");
    expect(await h.service.listing()).toMatchObject({ status: "working", background: 2 });
    activity = activity.map((item) => ({ ...item, status: "done" }));
    expect(await h.service.listing()).toMatchObject({ status: "idle", background: 0 });
  });

  it("is not_started with its scope and no reply before the agent has ever run", async () => {
    const h = harness({ agent: { ...ASTRA, scope: "eCard Systems work", avatar: "astra-2" } });
    expect(await h.service.listing()).toEqual({
      id: "astra",
      title: "Astra",
      scope: "eCard Systems work",
      avatar: "astra-2",
      liveVoice: null,
      status: "not_started",
      background: 0,
    });
    expect(await harness().service.listing()).toEqual({
      id: "astra",
      title: "Astra",
      liveVoice: null,
      status: "not_started",
      background: 0,
    });
    const portrait: AssistantPortrait = {
      style: "micah",
      seed: "nova-17",
      options: { hair: ["full"] },
      colors: { paper: "#e7f5ff" },
    };
    // The seed rides along for phones from before designed portraits.
    expect(
      await harness({ agent: { ...ASTRA, avatar: "nova-17", portrait } }).service.listing(),
    ).toEqual({
      id: "astra",
      title: "Astra",
      avatar: "nova-17",
      portrait,
      liveVoice: null,
      status: "not_started",
      background: 0,
    });
  });

  it("is the newest settled reply of the live session with the session's status, hiding job lines, the silence marker and a reply still streaming", async () => {
    const h = harness({ prime: "You are Astra." });
    h.register("working");
    h.agents.transcript = [
      { id: "p", role: "user", text: "You are Astra.", at: 1 },
      { id: "u1", role: "user", text: "standup?", at: 2 },
      { id: "a1", role: "assistant", text: "Standup is at 9:30.", at: 3 },
      { id: "j", role: "user", text: `${STATUS_PREFIX}Heartbeat: 1 new.`, at: 4 },
      { id: "a2", role: "assistant", text: "(nothing to report)", at: 5 },
      { id: "a3", role: "assistant", text: "Drafting the", at: 6, streaming: true },
    ];
    expect(await h.service.listing()).toEqual({
      id: "astra",
      title: "Astra",
      liveVoice: null,
      status: "working",
      background: 0,
      lastReply: { text: "Standup is at 9:30.", at: 3 },
    });
    h.register("waiting");
    expect((await h.service.listing()).status).toBe("needs_you");
    h.register("idle");
    expect((await h.service.listing()).status).toBe("idle");
  });

  it("falls back to the earlier contexts' reply while the live session has none yet, and still shows it with no session at all", async () => {
    const dir = mkdtempSync(join(tmpdir(), "eva-listing-"));
    dirs.push(dir);
    const old = transcriptFile(dir, "2026-10-14.jsonl", [
      { role: "user", content: "morning", timestamp: 1 },
      { role: "assistant", content: [{ type: "text", text: "Morning, Isaac." }], timestamp: 2 },
    ]);
    const h = harness({ history: [old] });
    expect(await h.service.listing()).toMatchObject({
      status: "not_started",
      lastReply: { text: "Morning, Isaac." },
    });
    h.register("idle", "/sessions/new.jsonl");
    h.agents.transcript = [];
    expect(await h.service.listing()).toMatchObject({
      status: "idle",
      lastReply: { text: "Morning, Isaac." },
    });
  });
});

describe("assistant.agents list", () => {
  const frames = (broadcasts: ServerMessage[]) =>
    broadcasts.filter((message) => message.t === "assistant.agents");

  function pair() {
    const a = harness({ agent: { ...ASTRA, scope: "eCard Systems work" } });
    const n = harness({ agent: { ...NOVA, scope: "Personal" }, beside: a });
    const broadcasts: ServerMessage[] = [];
    const threads = new AssistantThreads([a.service, n.service], {
      broadcast: (message) => broadcasts.push(message),
      clock: a.clock,
      log: () => undefined,
    });
    return { a, n, threads, broadcasts };
  }

  it("lists every agent in registry order with scope, status and last reply", async () => {
    const { a, n, threads } = pair();
    a.register("working");
    n.register("waiting");
    a.agents.transcript = [{ id: "a1", role: "assistant", text: "Reviewing the PR.", at: 7 }];
    expect(await threads.agents()).toEqual([
      {
        id: "astra",
        title: "Astra",
        scope: "eCard Systems work",
        liveVoice: null,
        status: "working",
        background: 0,
        lastReply: { text: "Reviewing the PR.", at: 7 },
      },
      {
        id: "nova",
        title: "Nova",
        scope: "Personal",
        liveVoice: null,
        status: "needs_you",
        background: 0,
      },
    ]);
  });

  it("broadcasts one debounced fresh list when a reply settles or a status moves, and nothing for streaming text or unchanged lists", async () => {
    const { a, n, threads, broadcasts } = pair();
    a.register("idle");
    n.register("idle");
    // Streaming growth and other sessions' news do not touch the list.
    threads.observe({ kind: "message", sessionId: "eva-1", id: "a1", text: "On", streaming: true });
    threads.observe({
      kind: "conversation",
      sessionId: "s1",
      appended: [{ id: "x", role: "assistant", text: "other", at: 1 }],
    });
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts)).toEqual([]);

    a.agents.transcript = [{ id: "a1", role: "assistant", text: "On it.", at: 5 }];
    threads.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a1",
      text: "On it.",
      streaming: false,
    });
    threads.observe({
      kind: "conversation",
      sessionId: "eva-1",
      appended: [{ id: "a1", role: "assistant", text: "On it.", at: 5 }],
    });
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts)).toEqual([
      {
        t: "assistant.agents",
        agents: [
          {
            id: "astra",
            title: "Astra",
            scope: "eCard Systems work",
            liveVoice: null,
            status: "idle",
            background: 0,
            lastReply: { text: "On it.", at: 5 },
          },
          {
            id: "nova",
            title: "Nova",
            scope: "Personal",
            liveVoice: null,
            status: "idle",
            background: 0,
          },
        ],
      },
    ]);

    // A silent answer settles but leaves the list as it was: no second frame.
    a.agents.transcript = [
      ...a.agents.transcript,
      { id: "a2", role: "assistant", text: "(nothing to report)", at: 6 },
    ];
    threads.observe({
      kind: "message",
      sessionId: "eva-1",
      id: "a2",
      text: "(nothing to report)",
      streaming: false,
    });
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts)).toHaveLength(1);

    // Nova starts working.
    n.agents.sessions = n.agents.sessions.map((session) =>
      session.id === "nova-1" ? nova("working") : session,
    );
    threads.observe({ kind: "sessions" });
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts)).toHaveLength(2);
    expect(frames(broadcasts)[1]).toMatchObject({
      agents: [{ id: "astra" }, { id: "nova", status: "working" }],
    });
  });

  it("goes out again after a request even when the list came out the same, so no phone is left behind", async () => {
    const { a, threads, broadcasts } = pair();
    a.agents.sessions = [astra("idle")];
    threads.observe({ kind: "sessions" });
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts)).toHaveLength(1);
    await threads.agents();
    threads.observe({ kind: "message", sessionId: "eva-1", id: "m", text: "hi", streaming: false });
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts)).toHaveLength(2);
  });

  it("goes out again when the work an assistant owns starts or ends, and stays quiet for activity that moves nothing it owns", async () => {
    let activity: ActivityItem[] = [];
    const n = harness({ agent: NOVA, activity: () => activity });
    const broadcasts: ServerMessage[] = [];
    const threads = new AssistantThreads([n.service], {
      broadcast: (message) => broadcasts.push(message),
      clock: n.clock,
      log: () => undefined,
    });
    n.register("idle");
    const step = async (items: ActivityItem[]): Promise<void> => {
      activity = items;
      threads.observeActivity(items);
      n.clock.advance(SNAPSHOT_DEBOUNCE_MS);
      await flush();
    };
    await step([owned("session:a", "working"), owned("session:b", "working")]);
    expect(frames(broadcasts).at(-1)).toMatchObject({
      agents: [{ id: "nova", status: "working", background: 2 }],
    });
    await step([
      owned("session:a", "working"),
      owned("session:b", "working"),
      owned("session:x", "working", "other"),
    ]);
    expect(frames(broadcasts)).toHaveLength(1);
    await step([owned("session:a", "done"), owned("session:b", "done")]);
    expect(frames(broadcasts)).toHaveLength(2);
    expect(frames(broadcasts).at(-1)).toMatchObject({
      agents: [{ id: "nova", status: "idle", background: 0 }],
    });
  });

  it("sends no frames without broadcast deps", async () => {
    const h = harness();
    const threads = new AssistantThreads([h.service]);
    h.register("idle");
    threads.observe({ kind: "message", sessionId: "eva-1", id: "m", text: "hi", streaming: false });
    h.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(await threads.agents()).toEqual([
      { id: "astra", title: "Astra", liveVoice: null, status: "idle", background: 0 },
    ]);
  });
});

describe("registry changes while the host runs", () => {
  const frames = (broadcasts: ServerMessage[]) =>
    broadcasts.filter((message) => message.t === "assistant.agents");

  function threesome() {
    const a = harness({ agent: { ...ASTRA, scope: "eCard Systems work" } });
    const n = harness({ agent: NOVA, beside: a });
    const broadcasts: ServerMessage[] = [];
    const added: ReturnType<typeof harness>[] = [];
    const registered: unknown[] = [];
    const threads = new AssistantThreads([a.service, n.service], {
      broadcast: (message) => broadcasts.push(message),
      clock: a.clock,
      log: () => undefined,
      create: (agent) => {
        const h = harness({ agent, beside: a });
        added.push(h);
        return h.service;
      },
      register: (input) => {
        registered.push(input);
        if (
          typeof input === "object" &&
          input !== null &&
          "title" in input &&
          input.title === "Nova"
        )
          throw new RegistryError("an assistant called Nova already exists");
        threads.reload([
          { id: "astra", title: "Astra" },
          { id: "nova", title: "Nova" },
          { id: "vega", title: "Vega" },
        ]);
        return { id: "vega", title: "Vega" };
      },
    });
    return { a, n, threads, broadcasts, added, registered };
  }

  it("reload keeps a changed agent's thread, adds new ones, retires dropped ones and sends the new list", async () => {
    const { a, n, threads, broadcasts, added } = threesome();
    n.register("idle");
    threads.reload([
      { id: "astra", title: "Astra", scope: "ECS" },
      { id: "vega", title: "Vega", liveVoice: "cedar" },
    ]);
    expect(threads.threads.map((thread) => thread.id)).toEqual(["astra", "vega"]);
    expect(threads.thread("astra")).toBe(a.service);
    expect(added.map((h) => h.service.id)).toEqual(["vega"]);
    expect(threads.thread("vega")?.liveVoice).toBe("cedar");
    await flush();
    expect(n.closed).toEqual(["nova-1"]);
    a.clock.advance(SNAPSHOT_DEBOUNCE_MS);
    await flush();
    expect(frames(broadcasts).at(-1)).toEqual({
      t: "assistant.agents",
      agents: [
        {
          id: "astra",
          title: "Astra",
          scope: "ECS",
          liveVoice: null,
          status: "not_started",
          background: 0,
        },
        { id: "vega", title: "Vega", liveVoice: "cedar", status: "not_started", background: 0 },
      ],
    });
  });

  it("configure writes only the fields the command names, so a voice change keeps the model", async () => {
    const a = harness({ agent: ASTRA });
    const patches: unknown[] = [];
    const threads = new AssistantThreads([a.service], {
      broadcast: () => undefined,
      clock: a.clock,
      log: () => undefined,
      update: (id, patch) => {
        patches.push([id, patch]);
        return [];
      },
    });
    await threads.configure("astra", { liveVoice: "cedar" });
    await threads.configure("astra", { liveVoice: null });
    await threads.configure("astra", { model: "a/b:high" });
    expect(patches).toEqual([
      ["astra", { liveVoice: "cedar" }],
      ["astra", { liveVoice: null }],
      ["astra", { model: "a/b:high" }],
    ]);
    await expect(threads.configure("astra", {})).rejects.toMatchObject({
      error: { code: "invalid_command" },
    });
  });

  it("a renamed agent starts under its new title and files job lines under its new prefix", async () => {
    const { a, threads } = threesome();
    threads.reload([
      { id: "astra", title: "Stella" },
      { id: "nova", title: "Nova" },
    ]);
    expect(a.service.title).toBe("Stella");
    void a.service.turn("hi");
    await flush();
    expect(a.launches).toEqual([
      { env: { RELAY_ASSISTANT: "astra", RELAY_ASSISTANT_TITLE: "Stella" }, label: "Stella" },
    ]);
    a.register("idle");
    a.agents.transcript = [
      { id: "j", role: "user", text: `${statusPrefix("Stella")}Heartbeat: 0 new.`, at: 1 },
    ];
    expect((await a.service.snapshot()).messages).toMatchObject([{ id: "j", role: "status" }]);
  });

  it("create registers the agent and, with start, opens its thread with a greeting", async () => {
    const { threads, added, registered } = threesome();
    expect(await threads.create({ title: "Vega", scope: "Driving" }, true)).toEqual({
      id: "vega",
      title: "Vega",
    });
    expect(registered).toEqual([{ title: "Vega", scope: "Driving" }]);
    await flush();
    const vega = added.find((h) => h.service.id === "vega");
    expect(vega?.launches).toEqual([
      { env: { RELAY_ASSISTANT: "vega", RELAY_ASSISTANT_TITLE: "Vega" }, label: "Vega" },
    ]);
    await expect(threads.create({ title: "Nova" }, false)).rejects.toMatchObject({
      error: { code: "invalid_command", message: "an assistant called Nova already exists" },
    });
    await expect(new AssistantThreads([]).create({ title: "X" }, false)).rejects.toBeInstanceOf(
      AckFailure,
    );
  });
});

describe("failed turns", () => {
  const NOVA_PERSONAL = { ...NOVA, profile: "personal" as const, model: "anthropic/claude-opus-5-5:high" };
  const omp = "No API key found for anthropic.\n\nUse /login, set an API key environment variable, or create /x/agent.db";
  const refused = (id: string, at: number, prompt: string): AgentMessage => ({
    id,
    role: "system",
    text: omp,
    at,
    error: turnErrorOf(omp, "anthropic", prompt),
  });
  const failing = { title: "Nova", profile: "personal", provider: "anthropic" };

  it("shows a turn omp refused as an error row that names the lost message and signs in under the agent's profile", () => {
    const rows = toAssistantMessages(
      [
        { id: "u1", role: "user", text: "morning", at: 1 },
        { id: "a1", role: "assistant", text: "Morning!", at: 2 },
        refused("e1", 3, "hello?"),
      ],
      null,
      STATUS_PREFIX,
      undefined,
      failing,
    );
    const error = rows.at(-1);
    expect(error).toMatchObject({
      id: "e1",
      role: "error",
      title: "Nova couldn't reply",
      failure: "auth",
      fix: { kind: "signin", provider: "anthropic", profile: "personal" },
    });
    expect(error?.text).toContain('"hello?"');
    expect(error?.text).toContain("Claude sign-in for the personal profile isn't working (No API key found for anthropic)");
    expect(error?.text).not.toContain("/login");
  });

  it("hides a model error the same turn answered after all, and keeps a refused turn even after later replies", () => {
    const retried: AgentMessage = {
      id: "m1",
      role: "system",
      text: "529 overloaded_error",
      at: 2,
      error: turnErrorOf("529 overloaded_error", "anthropic"),
    };
    const rows = toAssistantMessages(
      [
        { id: "u1", role: "user", text: "plan my day", at: 1 },
        retried,
        { id: "a1", role: "assistant", text: "Here is your day.", at: 3 },
        refused("e1", 4, "and tomorrow?"),
        { id: "u2", role: "user", text: "hello?", at: 5 },
        { id: "a2", role: "assistant", text: "Back now.", at: 6 },
      ],
      null,
      STATUS_PREFIX,
      undefined,
      failing,
    );
    expect(rows.map((row) => `${row.role}:${row.id}`)).toEqual([
      "user:u1",
      "assistant:a1",
      "error:e1",
      "user:u2",
      "assistant:a2",
    ]);
  });

  it("reads failed turns back from the session file: a model error message and the bridge's relay-turn-error entry", () => {
    let seq = 0;
    const rows = parseSessionRows(
      [
        JSON.stringify({
          type: "message",
          timestamp: "2026-11-19T20:50:00.000Z",
          message: { role: "assistant", content: [], stopReason: "error", provider: "anthropic", errorMessage: "429 rate_limit_error: slow down" },
        }),
        JSON.stringify({
          type: "custom",
          customType: "relay-turn-error",
          timestamp: "2026-11-19T20:51:00.000Z",
          data: { text: omp, kind: "auth", provider: "anthropic", prompt: "hello?" },
        }),
      ].join("\n"),
      null,
      () => `r${String(++seq)}`,
    );
    expect(rows).toEqual([
      expect.objectContaining({ role: "system", error: { kind: "rate_limit", provider: "anthropic" } }),
      expect.objectContaining({ role: "system", error: { kind: "auth", provider: "anthropic", prompt: "hello?" } }),
    ]);
  });

  it("puts the failure and the profile's sign-in on the agent's row, pushes a lost message, and clears it on the next reply", async () => {
    const signedOut: ProfileAuth = {
      profile: "personal",
      provider: "anthropic",
      state: "signed_out",
      detail: "Claude sign-in for the personal profile stopped working (Refresh token expired).",
    };
    const asked: [string | undefined, string | undefined][] = [];
    const h = harness({
      agent: NOVA_PERSONAL,
      auth: (profile, provider) => {
        asked.push([profile, provider]);
        return signedOut;
      },
    });
    h.register("idle");
    const error = refused("e1", 5, "hello?");
    h.agents.novaTranscript = [error];
    expect(h.service.observe({ kind: "conversation", sessionId: "nova-1", appended: [error] })).toBe(true);
    await flush();
    // Both registered phones, neither looking at the thread; the preview keeps the opening sentences.
    const body =
      'Nova couldn\'t reply: Your message didn\'t reach Nova: "hello?". Claude sign-in for the personal profile isn\'t working (No API key found for anthropic).';
    expect(h.pushes.map((push) => push.body)).toEqual([body, body]);
    const listed = await h.service.listing();
    expect(asked).toContainEqual(["personal", "anthropic"]);
    expect(listed).toMatchObject({
      profile: "personal",
      auth: signedOut,
      failure: { kind: "auth", title: "Nova couldn't reply", fix: { kind: "signin", provider: "anthropic", profile: "personal" } },
    });
    h.agents.novaTranscript = [error, { id: "a1", role: "assistant", text: "I'm back.", at: 9 }];
    expect((await h.service.listing()).failure).toBeUndefined();
  });

  it("shows omp stopping mid-turn as an exit row, but not a session the host closed itself", async () => {
    const h = harness({ agent: NOVA_PERSONAL });
    h.register("working");
    h.agents.sessions = h.agents.sessions.filter((session) => session.id !== "nova-1");
    h.service.observe({ kind: "sessions" });
    const snapshot = await h.service.snapshot();
    expect(snapshot.messages.at(-1)).toMatchObject({ role: "error", title: "Nova stopped", failure: "exit" });
    expect((await h.service.listing()).failure?.kind).toBe("exit");

    const retired = harness({ agent: NOVA_PERSONAL });
    retired.register("working");
    await retired.service.retire();
    expect((await retired.service.snapshot()).messages.filter((row) => row.role === "error")).toEqual([]);
  });
});
