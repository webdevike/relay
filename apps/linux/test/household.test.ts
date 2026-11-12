import { createHmac } from "node:crypto";
import { mkdirSync, mkdtempSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { ESCALATOR_DEVICE_ID, ServerMessage, type AgentMessage, type AgentSession, type ClientMessage, type InboxItem } from "@relay/protocol";
import { Household, memberSessions, sessionMember, threadKey, transcriptSessionId, type ThreadSeat } from "../src/accounts/household";
import { FileAccountStore } from "../src/accounts/store";
import { AgentsDeltaTracker } from "../src/agents/delta-tracker";
import { SessionFiles } from "../src/agents/session-files";
import type { LaunchOptions } from "../src/agents/herdr";
import { AskStore } from "../src/assistant/ask-store";
import type { AssistantAgentConfig } from "../src/assistant/registry";
import { AssistantService, AssistantThreads } from "../src/assistant/service";
import { FileAssistantStore } from "../src/assistant/store";
import { CommandDedupStore } from "../src/dedup";
import { InboxService } from "../src/inbox/service";
import { managedHousehold, managedSurfaces } from "../src/managed";
import { relayMetrics } from "../src/metrics/relay";
import { PairingCoordinator } from "../src/pairing";
import { AttentionNotifier, type PushMessage } from "../src/push/notifier";
import { AckFailure, type AgentProvider, type DeviceStore, type FrameSink, type PairedDevice } from "../src/seams";
import { ClientSession, type SessionClock, type SessionDeps } from "../src/session";

class FakeClock implements SessionClock {
  private timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  current = Date.UTC(2026, 10, 12);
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

class Sink implements FrameSink {
  readonly sent: ServerMessage[] = [];
  closed = false;
  private waiters: { readonly match: (message: ServerMessage) => boolean; readonly resolve: (message: ServerMessage) => void }[] = [];
  send(message: ServerMessage): void {
    if (this.closed) return;
    this.sent.push(message);
    const ready = this.waiters.filter((waiter) => waiter.match(message));
    this.waiters = this.waiters.filter((waiter) => !ready.includes(waiter));
    for (const waiter of ready) waiter.resolve(message);
  }
  close(): void {
    this.closed = true;
  }
  of<T extends ServerMessage["t"]>(t: T): Extract<ServerMessage, { t: T }>[] {
    return this.sent.filter((message): message is Extract<ServerMessage, { t: T }> => message.t === t);
  }
  /** The first frame from now on (or already sent) that `match` takes. */
  next(match: (message: ServerMessage) => boolean): Promise<ServerMessage> {
    const sent = this.sent.find(match);
    if (sent !== undefined) return Promise.resolve(sent);
    const { promise, resolve } = Promise.withResolvers<ServerMessage>();
    this.waiters.push({ match, resolve });
    return promise;
  }
}

const DAN_PHONE = "acct-dan-0123456789abcdef";
const JANE_PHONE = "acct-jane-fedcba9876543210";
const OPERATOR = "relay-desktop";
const SAM_PHONE = "acct-sam-0123456789abcdef";
const SECRET = new Uint8Array(32).fill(7);

class Devices implements DeviceStore {
  secret(deviceId: string): Uint8Array | null {
    return [DAN_PHONE, JANE_PHONE, OPERATOR, SAM_PHONE].includes(deviceId) ? SECRET : null;
  }
  save(): void {}
  forget(): void {}
  pairedDevices(): PairedDevice[] {
    return [];
  }
}

const session = (id: string, extra: Partial<AgentSession> = {}): AgentSession => ({ id, provider: "omp", title: "Meals", projectPath: "/data/family", status: "idle", lastActivity: "", lastActivityAt: 1, canRespond: true, kind: "manual", ...extra });
const reply = (id: string, text: string): AgentMessage => ({ id, role: "assistant", text, at: 2 });

type Provider = AgentProvider & { sessions: AgentSession[]; replies: [string, string][]; decided: string[] };

function provider(): Provider {
  const unsupported = (): never => {
    throw new Error("not used here");
  };
  return {
    id: "omp",
    isAvailable: true,
    onChange: null,
    sessions: [],
    replies: [],
    decided: [],
    start: () => undefined,
    conversation: (sessionId) => Promise.resolve([reply(`${sessionId}-1`, `hello from ${sessionId}`)]),
    reply(sessionId, text) {
      this.replies.push([sessionId, text]);
      return Promise.resolve();
    },
    note: unsupported,
    launch: unsupported,
    options: () => Promise.resolve({ models: [], skills: [] }),
    image: () => Promise.resolve(null),
    configure: unsupported,
    abort: unsupported,
    end: unsupported,
    answerAsk: unsupported,
    cancelAsk: unsupported,
    pendingAsk: () => null,
    decideApproval(sessionId) {
      this.decided.push(sessionId);
      return Promise.resolve();
    },
    pendingApproval: () => null,
    gate: null,
    runGate: unsupported,
  };
}

const dirs: string[] = [];
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

const MEALS: AssistantAgentConfig = { id: "meals", title: "Meals" };
const DIARY: AssistantAgentConfig = { id: "diary", title: "Diary", members: ["jane"] };

/** One host with household accounts dan (owner) and jane (member), the meals and diary assistants, and the devices of both. */
function household(options: { accounts?: boolean; wakeOnList?: boolean } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-household-"));
  dirs.push(dir);
  const clock = new FakeClock();
  const accounts = new FileAccountStore(join(dir, "accounts.json"));
  if (options.accounts !== false) {
    accounts.put("dan", "hash:dan", 1);
    accounts.put("jane", "hash:jane", 2);
    accounts.update("jane", { monthlyLimitUsd: 5 });
  }
  const home = new Household({ accounts, usagePath: join(dir, "household-usage.json"), threadsDir: join(dir, "assistants"), capUsd: 60, now: () => clock.now() });
  const agents = provider();
  const launches: LaunchOptions[] = [];
  const tokens = new Map([
    [DAN_PHONE, "ExponentPushToken[dan]"],
    [JANE_PHONE, "ExponentPushToken[jane]"],
  ]);
  const pushes: PushMessage[] = [];
  const sender = {
    send: (messages: readonly PushMessage[]) => {
      pushes.push(...messages);
      return Promise.resolve(messages.map(() => ({ ok: true as const })));
    },
  };
  const sockets: ClientSession[] = [];
  const create = (agent: AssistantAgentConfig, seat: ThreadSeat): AssistantService =>
    new AssistantService({
      agent,
      seat,
      agents,
      // omp registers under the thread key it was started with, as relay-bridge does with `RELAY_ASSISTANT`.
      launch: (launch) => {
        launches.push(launch);
        const key = launch.env?.["RELAY_ASSISTANT"] ?? "";
        agents.sessions.push(session(`s-${key}`, { kind: "assistant", assistant: key }));
        threads.observe({ kind: "sessions" });
        return Promise.resolve();
      },
      sessionFile: () => null,
      holder: () => null,
      close: () => Promise.resolve(),
      reconnected: () => Promise.resolve(),
      agentHome: dir,
      store: new FileAssistantStore(join(dir, "assistants", `${seat.key}.json`)),
      asks: new AskStore(null, () => clock.now()),
      tokens: { tokens: () => tokens, unregister: () => undefined },
      sender,
      broadcast: (message) => {
        for (const socket of sockets) if (socket.isFollowingAssistant(seat.key)) socket.sendAssistant(message);
      },
      isViewing: () => false,
      clock,
      log: () => undefined,
      spawn: () => {
        throw new Error("not used here");
      },
      ...(options.accounts === false
        ? {}
        : {
            reaches: (deviceId: string) => home.memberOf(deviceId) === seat.member,
            spendRefusal: () => (seat.user === null ? null : home.limitReached(seat.user)),
          }),
    });
  const broadcasts: [ServerMessage, string | null][] = [];
  /** Settles once both dan's and jane's devices got their live agent list. */
  const listed = Promise.withResolvers<void>();
  const broadcast = (message: ServerMessage, member: string | null): void => {
    broadcasts.push([message, member]);
    if (broadcasts.some(([, to]) => to === null) && broadcasts.some(([, to]) => to === "jane")) listed.resolve();
  };
  // `create` reads `threads` only once a launch runs, after this line.
  const threads = new AssistantThreads([], { broadcast, clock, log: () => undefined, create, seats: (agent) => home.seats(agent), ...(options.wakeOnList === true ? { wakeOnList: true } : {}) });
  threads.reload([MEALS, DIARY]);
  const tracker = new AgentsDeltaTracker();
  /** The host's omp dir: `<omp>/agent/sessions/<project dir>/<name>.jsonl`, blobs in `<omp>/agent/blobs`. */
  const omp = join(dir, "omp");
  const sessionFiles = new SessionFiles(omp, () => clock.now());
  /** Writes omp transcript `path` (`<name>.jsonl`, or `<session stem>/<subagent>.jsonl`) under the project dir. */
  function transcript(path: string, text: string): void {
    const file = join(omp, "agent", "sessions", "--data-family--", path);
    mkdirSync(join(file, ".."), { recursive: true });
    writeFileSync(file, `${JSON.stringify({ type: "message", text })}\n`);
  }

  /** A device's connection, signed in with its HMAC secret. */
  function connect(deviceId: string): { session: ClientSession; sink: Sink } {
    const sink = new Sink();
    const deps: SessionDeps = {
      hostName: "Home",
      version: "0.1.0",
      input: { handle: () => undefined },
      text: { insert: () => Promise.resolve(), press: () => Promise.resolve() },
      access: { granted: false },
      images: { paste: () => Promise.resolve() },
      agents,
      agentsTracker: tracker,
      devices: new Devices(),
      push: null,
      drops: null,
      boards: null,
      pairing: new PairingCoordinator({ beginPairing: () => undefined, endPairing: () => undefined }),
      remoteAddress: "172.30.0.5",
      dedup: new CommandDedupStore(),
      vnc: { open: () => Promise.resolve(null) },
      inbox: null,
      assistant: threads,
      calls: null,
      live: null,
      usage: null,
      stats: null,
      catchup: null,
      feed: null,
      reactions: null,
      bookmarks: null,
      artifacts: null,
      activity: null,
      canvas: null,
      sessionFiles,
      studio: null,
      reviews: null,
      query: null,
      files: null,
      meetings: null,
      control: null,
      accountsOnly: true,
      household: options.accounts === false ? null : home,
    };
    const client = new ClientSession(sink, deps, () => undefined, clock);
    client.receive({ t: "hello", v: 1, deviceId, deviceName: "Phone", platform: "ios" });
    const challenge = sink.sent.at(-1);
    if (challenge?.t !== "challenge") throw new Error("expected a challenge");
    client.receive({ t: "auth", proof: createHmac("sha256", SECRET).update(challenge.nonce).digest("hex") });
    sockets.push(client);
    return { session: client, sink };
  }

  /** Sends command `cmd` as `id` and resolves with its ack or nack. */
  function command(socket: { session: ClientSession; sink: Sink }, id: string, cmd: Extract<ClientMessage, { t: "cmd" }>["cmd"]): Promise<ServerMessage> {
    socket.session.receive({ t: "cmd", id, cmd });
    return socket.sink.next((message) => (message.t === "ack" || message.t === "nack") && message.id === id);
  }

  return { dir, clock, accounts, home, agents, launches, tokens, pushes, sender, threads, tracker, broadcasts, listed: listed.promise, connect, command, omp, transcript };
}

describe("household threads", () => {
  it("gives each account its own thread of a household assistant, and a personal one only to its member", async () => {
    const h = household();
    expect(h.threads.threads.map((thread) => thread.id)).toEqual(["meals", "meals~jane", "diary~jane"]);
    const dan = h.connect(DAN_PHONE);
    const jane = h.connect(JANE_PHONE);
    expect(await h.command(jane, "j1", { kind: "assistant.turn", agent: "meals", text: "tacos tonight?" })).toEqual({ t: "ack", id: "j1" });
    expect(await h.command(dan, "d1", { kind: "assistant.turn", agent: "meals", text: "pasta tonight?" })).toEqual({ t: "ack", id: "d1" });
    expect(h.launches.map((launch) => launch.env)).toEqual([
      { RELAY_ASSISTANT: "meals~jane", RELAY_ASSISTANT_TITLE: "Meals", RELAY_MEMBER: "jane" },
      { RELAY_ASSISTANT: "meals", RELAY_ASSISTANT_TITLE: "Meals", RELAY_MEMBER: "dan" },
    ]);
    expect(h.agents.replies).toEqual([
      ["s-meals~jane", "tacos tonight?"],
      ["s-meals", "pasta tonight?"],
    ]);
    // Jane names it `meals` and gets her own thread back under that name.
    jane.session.receive({ t: "assistant.get", agent: "meals" });
    expect(await jane.sink.next((message) => message.t === "assistant.snapshot")).toMatchObject({ agent: "meals", snapshot: { sessionId: "s-meals~jane" } });
    jane.session.receive({ t: "assistant.agents" });
    dan.session.receive({ t: "assistant.agents" });
    const janes = await jane.sink.next((message) => message.t === "assistant.agents");
    const dans = await dan.sink.next((message) => message.t === "assistant.agents");
    expect(janes.t === "assistant.agents" ? janes.agents.map((agent) => agent.id) : null).toEqual(["meals", "diary"]);
    expect(dans.t === "assistant.agents" ? dans.agents.map((agent) => agent.id) : null).toEqual(["meals"]);
    // Dan has no diary: his request for it reaches nothing.
    expect(await h.command(dan, "d2", { kind: "assistant.turn", agent: "diary", text: "hi" })).toMatchObject({ t: "nack", error: { code: "agent_not_found" } });
    // The live list goes to each member's devices on its own.
    h.clock.advance(1_000);
    await h.listed;
    expect(new Set(h.broadcasts.map(([, member]) => member))).toEqual(new Set([null, "jane"]));
    for (const [message] of h.broadcasts) expect(ServerMessage.safeParse(message).success).toBe(true);
  });

  it("gives an account added while the host runs its threads on its first connection", () => {
    const h = household();
    h.accounts.put("sam", "hash:sam", 3);
    expect(h.threads.thread("meals~sam")).toBeUndefined();
    h.connect(SAM_PHONE);
    expect(h.threads.threads.map((thread) => thread.id)).toEqual(["meals", "meals~jane", "meals~sam", "diary~jane"]);
  });

  it("on a managed host, a member's client asking for the list resumes only that member's remembered threads", async () => {
    for (const wakeOnList of [false, true]) {
      const h = household({ wakeOnList });
      // After a server restart: jane's and dan's Meals were talked to (their stores remember a transcript), jane's Diary never was.
      const remember = (key: string): string => {
        const file = join(h.dir, "omp", `${key}.jsonl`);
        mkdirSync(join(file, ".."), { recursive: true });
        writeFileSync(file, "");
        new FileAssistantStore(join(h.dir, "assistants", `${key}.json`)).save({ history: [], sessionFile: file });
        return file;
      };
      const janesMeals = remember("meals~jane");
      remember("meals");
      const jane = h.connect(JANE_PHONE);
      jane.session.receive({ t: "assistant.agents" });
      await jane.sink.next((message) => message.t === "assistant.agents");
      // The resume runs after the list answers (it awaits reconnected omps first).
      const tick = Promise.withResolvers<void>();
      setImmediate(tick.resolve);
      await tick.promise;
      expect(h.launches.map((launch) => [launch.env?.["RELAY_ASSISTANT"], launch.resume, launch.prompt])).toEqual(
        wakeOnList ? [["meals~jane", janesMeals, undefined]] : [],
      );
    }
  });
});

describe("household privacy", () => {
  function withSessions() {
    const h = household();
    h.agents.sessions = [
      session("s-meals", { kind: "assistant", assistant: "meals" }),
      session("s-meals~jane", { kind: "assistant", assistant: "meals~jane" }),
      session("s-jane-helper", { parentId: "s-meals~jane" }),
      session("s-watch"),
    ];
    h.tracker.seed(h.agents.sessions);
    return h;
  }

  it("lists each member only their own sessions, under the plain assistant id", () => {
    const h = withSessions();
    const dan = h.connect(DAN_PHONE);
    const jane = h.connect(JANE_PHONE);
    const operator = h.connect(OPERATOR);
    const listed = (sink: Sink): string[] => {
      const welcome = sink.of("welcome")[0];
      return welcome?.state.agents.sessions.map((s) => `${s.id}:${s.assistant ?? "-"}`) ?? [];
    };
    expect(listed(jane.sink)).toEqual(["s-meals~jane:meals", "s-jane-helper:-"]);
    expect(listed(dan.sink)).toEqual(["s-meals:meals", "s-watch:-"]);
    // A device paired another way acts as the owner.
    expect(listed(operator.sink)).toEqual(["s-meals:meals", "s-watch:-"]);
    jane.session.receive({ t: "agents.get" });
    expect(jane.sink.of("agents.snapshot").at(-1)?.sessions.map((s) => s.id)).toEqual(["s-meals~jane", "s-jane-helper"]);
    for (const message of jane.sink.sent) expect(ServerMessage.safeParse(message).success).toBe(true);
  });

  it("refuses another member's session to subscribe, answer or approve, and sends its changes to nobody else", async () => {
    const h = withSessions();
    const dan = h.connect(DAN_PHONE);
    const jane = h.connect(JANE_PHONE);
    jane.session.receive({ t: "agent.subscribe", sessionId: "s-meals" });
    expect(await jane.sink.next((message) => message.t === "agent.conversation")).toEqual({ t: "agent.conversation", sessionId: "s-meals", rev: 0, messages: [] });
    expect(jane.session.isSubscribed("s-meals")).toBe(false);
    dan.session.receive({ t: "agent.subscribe", sessionId: "s-meals~jane" });
    expect(dan.session.isSubscribed("s-meals~jane")).toBe(false);
    // Approvals and asks only ever reach subscribers, so the other member never sees one.
    dan.session.agentApproval("s-meals~jane", { id: "a1", toolName: "bash", command: "family buy eggs", requiresBiometric: false });
    expect(dan.sink.of("agent.approval")).toEqual([]);
    for (const [socket, sessionId] of [[jane, "s-meals"], [dan, "s-meals~jane"]] as const) {
      expect(await h.command(socket, `approve-${sessionId}`, { kind: "agent.approve", sessionId, approvalId: "a1" })).toMatchObject({ t: "nack", error: { code: "agent_not_found" } });
      expect(await h.command(socket, `reply-${sessionId}`, { kind: "agent.reply", sessionId, text: "yes", submit: true })).toMatchObject({ t: "nack", error: { code: "agent_not_found" } });
    }
    expect(h.agents.decided).toEqual([]);
    expect(await h.command(jane, "own", { kind: "agent.approve", sessionId: "s-meals~jane", approvalId: "a1" })).toEqual({ t: "ack", id: "own" });
    expect(h.agents.decided).toEqual(["s-meals~jane"]);
    // A new session in jane's thread reaches her devices only; its removal too.
    const before = h.agents.sessions;
    h.agents.sessions = [...before, session("s-jane-2", { parentId: "s-meals~jane" })];
    const delta = h.tracker.apply(h.agents.sessions);
    dan.session.agentsDelta(delta, before, h.agents.sessions);
    jane.session.agentsDelta(delta, before, h.agents.sessions);
    expect(dan.sink.of("agents.delta").at(-1)).toEqual({ t: "agents.delta", rev: delta.rev });
    expect(jane.sink.of("agents.delta").at(-1)?.upsert?.map((s) => s.id)).toEqual(["s-jane-2"]);
  });

  it("opens each member's own thread on the desktop: their transcripts, subagent files and images, never the other's", () => {
    const h = withSessions();
    const hash = (n: number): string => n.toString(16).padStart(64, "0");
    const image = (n: number): string => `blob:sha256:${hash(n)}`;
    // The live sessions' transcripts (`<stamp>_<omp session id>.jsonl`), a subagent of each thread,
    // an earlier context of jane's thread (only her thread store names it), and dan's old chat.
    h.transcript("2026-11-12T09-00-00_s-meals.jsonl", `pasta for dan ${image(1)}`);
    h.transcript("2026-11-12T09-00-00_s-meals/0-Scout.jsonl", "dan's scout");
    h.transcript("2026-11-12T09-00-00_s-meals~jane.jsonl", `tacos for jane ${image(2)}`);
    h.transcript("2026-11-12T09-00-00_s-meals~jane/0-Scout.jsonl", `jane's scout ${image(4)}`);
    h.transcript("2026-11-12T09-30-00_s-jane-helper.jsonl", "jane's helper");
    h.transcript("2026-11-12T09-40-00_s-watch.jsonl", "watcher work");
    h.transcript("2026-11-01T08-00-00_old-jane.jsonl", "jane's last month");
    h.transcript("2026-10-01T08-00-00_old-dan.jsonl", "dan's last month");
    const sessionsDir = join(h.omp, "agent", "sessions", "--data-family--");
    new FileAssistantStore(join(h.dir, "assistants", "meals~jane.json")).save({ history: [join(sessionsDir, "2026-11-01T08-00-00_old-jane.jsonl")], sessionFile: join(sessionsDir, "2026-11-12T09-00-00_s-meals~jane.jsonl") });
    mkdirSync(join(h.omp, "agent", "blobs"), { recursive: true });
    for (const n of [1, 2, 3, 4]) writeFileSync(join(h.omp, "agent", "blobs", hash(n)), Buffer.from([0x89, 0x50, 0x4e, 0x47, n]));
    const dan = h.connect(DAN_PHONE);
    const jane = h.connect(JANE_PHONE);

    // What the desktop does with `agent:meals`: the session the welcome lists for the thread
    // (`kind: "assistant"`, `assistant: "meals"`), then the transcript `sessions.list` names for it.
    // The host answers transcript frames at once.
    const opened = (socket: { session: ClientSession; sink: Sink }) => {
      const thread = socket.sink.of("welcome")[0]?.state.agents.sessions.find((s) => s.kind === "assistant" && s.assistant === "meals");
      socket.session.receive({ t: "sessions.list" });
      const files = socket.sink.of("sessions.list").at(-1)?.files ?? [];
      return { thread: thread?.id, file: files.find((file) => transcriptSessionId(file.name) === thread?.id), names: files.map((file) => file.name).sort() };
    };
    const dans = opened(dan);
    expect(dans.thread).toBe("s-meals");
    expect(dans.file?.name).toBe("2026-11-12T09-00-00_s-meals.jsonl");
    expect(dans.file?.subs?.map((sub) => sub.name)).toEqual(["0-Scout.jsonl"]);
    expect(dans.names).toEqual(["2026-10-01T08-00-00_old-dan.jsonl", "2026-11-12T09-00-00_s-meals.jsonl", "2026-11-12T09-40-00_s-watch.jsonl"]);
    const janes = opened(jane);
    expect(janes.thread).toBe("s-meals~jane");
    expect(janes.file?.name).toBe("2026-11-12T09-00-00_s-meals~jane.jsonl");
    expect(janes.names).toEqual(["2026-11-01T08-00-00_old-jane.jsonl", "2026-11-12T09-00-00_s-meals~jane.jsonl", "2026-11-12T09-30-00_s-jane-helper.jsonl"]);

    // `session.read` of a transcript and of a subagent file: each member reads their own only.
    const read = (socket: { session: ClientSession; sink: Sink }, name: string, parent?: string): string | null => {
      socket.session.receive({ t: "session.read", dir: "--data-family--", name, offset: 0, ...(parent === undefined ? {} : { parent }) });
      const chunk = socket.sink.of("session.chunk").at(-1);
      expect([chunk?.name, chunk?.parent]).toEqual([name, parent]);
      const data = chunk?.data ?? null;
      return data === null ? null : Buffer.from(data, "base64").toString();
    };
    expect(read(dan, "2026-11-12T09-00-00_s-meals.jsonl")).toContain("pasta for dan");
    expect(read(jane, "2026-11-12T09-00-00_s-meals~jane.jsonl")).toContain("tacos for jane");
    expect(read(jane, "0-Scout.jsonl", "2026-11-12T09-00-00_s-meals~jane")).toContain("jane's scout");
    for (const [socket, name, parent] of [
      [jane, "2026-11-12T09-00-00_s-meals.jsonl"],
      [jane, "2026-10-01T08-00-00_old-dan.jsonl"],
      [jane, "2026-11-12T09-40-00_s-watch.jsonl"],
      [jane, "0-Scout.jsonl", "2026-11-12T09-00-00_s-meals"],
      [dan, "2026-11-12T09-00-00_s-meals~jane.jsonl"],
      [dan, "2026-11-01T08-00-00_old-jane.jsonl"],
      [dan, "2026-11-12T09-30-00_s-jane-helper.jsonl"],
      [dan, "0-Scout.jsonl", "2026-11-12T09-00-00_s-meals~jane"],
    ] as const) {
      expect(read(socket, name, parent)).toBeNull();
    }

    // `blob.read`: an image a member's own transcript shows; the owner also one no member's shows.
    const blob = (socket: { session: ClientSession; sink: Sink }, n: number): boolean => {
      socket.session.receive({ t: "blob.read", hash: hash(n) });
      const answer = socket.sink.of("blob.data").at(-1);
      expect(answer?.hash).toBe(hash(n));
      return answer?.data !== null;
    };
    expect([1, 2, 3, 4].map((n) => blob(dan, n))).toEqual([true, false, true, false]);
    expect([1, 2, 3, 4].map((n) => blob(jane, n))).toEqual([false, true, false, true]);
    for (const socket of [dan, jane]) for (const message of socket.sink.sent) expect(ServerMessage.safeParse(message).success).toBe(true);
  });

  it("pushes a thread's replies, a waiting session and an inbox item only to its own member's devices", async () => {
    const h = withSessions();
    // A reply settles in jane's thread of meals.
    h.threads.observe({ kind: "conversation", sessionId: "s-meals~jane", appended: [reply("r1", "Tacos it is.")] });
    expect(h.pushes.map((push) => push.to)).toEqual(["ExponentPushToken[jane]"]);
    expect(h.pushes[0]?.data).toEqual({ assistant: true, agent: "meals" });
    h.pushes.length = 0;
    // Dan's thread's reply reaches only dan.
    h.threads.observe({ kind: "conversation", sessionId: "s-meals", appended: [reply("r2", "Pasta it is.")] });
    expect(h.pushes.map((push) => push.to)).toEqual(["ExponentPushToken[dan]"]);
    h.pushes.length = 0;
    // A tool approval in jane's helper session (AttentionNotifier) and an inbox item about it.
    const notifier = new AttentionNotifier({
      tokens: { tokens: () => h.tokens, unregister: () => undefined },
      sender: h.sender,
      isViewing: () => false,
      reaches: (deviceId, s) => h.home.memberOf(deviceId) === sessionMember(s, h.agents.sessions),
      clock: h.clock,
      log: () => undefined,
    });
    notifier.seed(h.agents.sessions);
    notifier.observe(h.agents.sessions.map((s) => (s.id === "s-jane-helper" ? { ...s, status: "needs_permission" as const } : s)));
    expect(h.pushes.map((push) => push.to)).toEqual(["ExponentPushToken[jane]"]);
    h.pushes.length = 0;
    const framed: [ServerMessage, string | undefined][] = [];
    const inbox = new InboxService({
      tokens: { tokens: () => h.tokens, unregister: () => undefined },
      sender: h.sender,
      broadcast: (message, _except, sessionId) => framed.push([message, sessionId]),
      isViewing: () => false,
      reaches: (deviceId, sessionId) => {
        const s = h.agents.sessions.find((candidate) => candidate.id === sessionId);
        return h.home.memberOf(deviceId) === (s === undefined ? null : sessionMember(s, h.agents.sessions));
      },
      log: () => undefined,
    });
    const item: InboxItem = { id: "approval:a1", kind: "approval", title: "Meals", body: "family buy eggs", sessionId: "s-jane-helper", at: 1, approval: { id: "a1", toolName: "bash", command: "family buy eggs", requiresBiometric: false } } as InboxItem;
    inbox.item(ESCALATOR_DEVICE_ID, item);
    expect(h.pushes.map((push) => push.to)).toEqual(["ExponentPushToken[jane]"]);
    expect(framed[0]?.[1]).toBe("s-jane-helper");
  });
});

describe("household spend", () => {
  it("refuses a member's turn at their monthly limit, counts it, and shows the owner the month", async () => {
    const h = household();
    const dan = h.connect(DAN_PHONE);
    const jane = h.connect(JANE_PHONE);
    h.home.record("jane", 3);
    h.home.record("jane", 2);
    h.home.record("dan", 1.25);
    expect(statSync(join(h.dir, "household-usage.json")).mode & 0o777).toBe(0o600);
    const errors = (): number => Number(/relay_errors_total\{type="member_limit_reached"\} (\d+)/.exec(relayMetrics.render())?.[1] ?? "0");
    const before = errors();
    const refused = await h.command(jane, "j1", { kind: "assistant.turn", agent: "meals", text: "one more recipe" });
    expect(refused).toMatchObject({ t: "nack", error: { code: "member_limit_reached" } });
    expect(ServerMessage.safeParse(refused).success).toBe(true);
    expect(errors()).toBe(before + 1);
    expect(h.agents.replies).toEqual([]);
    // Dan has no limit and goes on.
    expect(await h.command(dan, "d1", { kind: "assistant.turn", agent: "meals", text: "and for me" })).toEqual({ t: "ack", id: "d1" });
    // The owner sees the month; a member is refused.
    expect(await h.command(dan, "u1", { kind: "household.usage" })).toEqual({ t: "ack", id: "u1" });
    const usage = dan.sink.of("household.usage").at(-1);
    expect(usage).toEqual({
      t: "household.usage",
      id: "u1",
      usage: { month: "2026-11", capUsd: 60, members: [{ user: "dan", role: "owner", costUsd: 1.25 }, { user: "jane", role: "member", costUsd: 5, limitUsd: 5 }] },
    });
    expect(ServerMessage.safeParse(usage).success).toBe(true);
    expect(await h.command(jane, "u2", { kind: "household.usage" })).toMatchObject({ t: "nack", error: { code: "invalid_command" } });
    expect(jane.sink.of("household.usage")).toEqual([]);
    // A new month starts from zero.
    h.clock.current = Date.UTC(2026, 11, 1);
    expect(h.home.limitReached("jane")).toBeNull();
  });

  it("counts each session's spend to the account of its thread, the owner for the rest", () => {
    const h = household();
    expect(h.home.spender("meals~jane")).toEqual({ user: "jane", role: "member" });
    expect(h.home.spender("meals")).toEqual({ user: "dan", role: "owner" });
    expect(h.home.spender(undefined)).toEqual({ user: "dan", role: "owner" });
    expect(h.home.spender("meals~ghost")).toBeNull();
  });
});

describe("household watchers", () => {
  it("delivers a watcher with a member to that member's thread, and without one to the owner's", async () => {
    const h = household();
    mkdirSync(join(h.dir, ".omp", "assistant"), { recursive: true });
    writeFileSync(
      join(h.dir, ".omp", "assistant", "watchers.json"),
      JSON.stringify({ watchers: [{ id: "deals", agent: "meals", every: "6h", prompt: "check deals" }, { id: "janes", agent: "meals", every: "6h", prompt: "check wishes", member: "jane" }, { id: "danish", agent: "meals", every: "6h", prompt: "as owner", member: "dan" }] }),
    );
    const surfaces = managedSurfaces({
      managed: { pairing: "accounts", bonjour: false, allowAdvanced: false, trustProxy: [] },
      hostName: "Home",
      devices: { pairedDevices: () => [] } as unknown as Parameters<typeof managedSurfaces>[0]["devices"],
      agentHome: h.dir,
      assistant: h.threads,
      household: h.home,
      configDir: h.dir,
      clock: h.clock,
      log: () => undefined,
    });
    const watchers = surfaces.watchers;
    if (watchers === null) throw new Error("no watchers");
    watchers.start();
    for (const id of ["deals", "janes", "danish"]) expect(await watchers.run(id)).toMatchObject({ outcome: "ok" });
    watchers.stop();
    expect(h.agents.replies.map(([sessionId]) => sessionId)).toEqual(["s-meals", "s-meals~jane", "s-meals"]);
  });
});

describe("a host without a household", () => {
  it("runs one plain thread per assistant with no member, and every device sees every session", async () => {
    expect(managedHousehold(undefined, tmpdir(), new FakeClock())).toBeNull();
    expect(managedHousehold({ pairing: "pin", bonjour: true, allowAdvanced: false, trustProxy: [] }, tmpdir(), new FakeClock())).toBeNull();
    const h = household({ accounts: false });
    expect(h.threads.threads.map((thread) => [thread.id, thread.member])).toEqual([
      ["meals", null],
      ["diary", null],
    ]);
    h.agents.sessions = [session("s-meals", { kind: "assistant", assistant: "meals" }), session("s-other")];
    h.tracker.seed(h.agents.sessions);
    const phone = h.connect(DAN_PHONE);
    expect(phone.sink.of("welcome")[0]?.state.agents.sessions).toEqual(h.agents.sessions);
    expect(await h.command(phone, "t1", { kind: "assistant.turn", agent: "meals", text: "hi" })).toEqual({ t: "ack", id: "t1" });
    expect(h.launches).toEqual([]);
    expect(h.agents.replies).toEqual([["s-meals", "hi"]]);
    h.transcript("2026-11-12T09-00-00_s-other.jsonl", "anyone's");
    phone.session.receive({ t: "sessions.list" });
    expect(phone.sink.of("sessions.list").at(-1)?.files.map((file) => file.name)).toEqual(["2026-11-12T09-00-00_s-other.jsonl"]);
    expect(await h.command(phone, "u1", { kind: "household.usage" })).toMatchObject({ t: "nack", error: { code: "invalid_command" } });
    // The delta goes out exactly as the tracker made it.
    const before = h.agents.sessions;
    h.agents.sessions = [...before, session("s-new")];
    const delta = h.tracker.apply(h.agents.sessions);
    phone.session.agentsDelta(delta, before, h.agents.sessions);
    expect(phone.sink.sent.at(-1)).toBe(delta);
  });

  it("a household of one keeps the plain thread ids", () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-household-one-"));
    dirs.push(dir);
    const accounts = new FileAccountStore(join(dir, "accounts.json"));
    accounts.put("dan", "hash:dan", 1);
    const home = new Household({ accounts, usagePath: join(dir, "usage.json"), now: () => 0 });
    expect(home.seats(MEALS)).toEqual([{ key: "meals", member: null, user: "dan" }]);
    expect(home.memberOf(DAN_PHONE)).toBeNull();
    // Without a member's thread store or live session, every transcript is the owner's.
    expect(home.transcriptOwner([session("s-meals", { kind: "assistant", assistant: "meals" })])("2026-11-12T09-00-00_s-meals.jsonl")).toBeNull();
    expect(threadKey("meals", null)).toBe("meals");
  });

  it("filters nothing for the owner's view of a plain host's sessions", () => {
    const all = [session("a", { kind: "assistant", assistant: "meals" }), session("b")];
    expect(memberSessions(all, null)).toEqual(all);
    expect(memberSessions(all, "jane")).toEqual([]);
    expect(new AckFailure({ code: "member_limit_reached", message: "x" }).error.code).toBe("member_limit_reached");
  });
});
