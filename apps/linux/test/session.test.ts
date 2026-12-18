import { createHmac } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  defaultTabs,
  RENDER_REPORT_FEATURE,
  type RenderFailure,
  type AgentApproval,
  type AgentAsk,
  type AgentAskAnswer,
  type AgentImage,
  type AgentMessage,
  type AgentOptions,
  type AgentSession,
  type ApprovalConfirmation,
  type AssistantAgent,
  type AssistantSnapshot,
  type ClientMessage,
  type GateStatus,
  type InboxItem,
  type InputEvent,
  type KeyName,
  type ServerMessage,
} from "@relay/protocol";
import { AgentsDeltaTracker } from "../src/agents/delta-tracker";
import type { SessionFiles } from "../src/agents/session-files";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { CommandQueue } from "../../mobile/src/connection/commands";
import { TurnReceipts } from "../src/assistant/turn-receipts";
import { FileBoardStore } from "../src/boards/store";
import { CommandDedupStore } from "../src/dedup";
import { PairingCoordinator } from "../src/pairing";
import type { UsageService } from "../src/usage/service";
import type { StatsService } from "../src/stats/service";
import type { CatchUpDeck } from "../src/catchup/service";
import type { FeedDeck } from "../src/feed/service";
import type { ReactionRelaying } from "../src/reactions/service";
import type { BookmarkRelaying } from "../src/bookmarks/service";
import type { DismissedCardRelaying } from "../src/cards/service";
import type { RenderFailureReporting } from "../src/render-failures/service";
import type { ArtifactRelaying } from "../src/artifacts/service";
import type { ActivityRelaying } from "../src/activity/service";
import type { QueryRelaying } from "../src/query/service";
import { WorkspaceService, type WorkspaceRelaying } from "../src/workspace/service";
import { CanvasFilesService, type CanvasFilesRelaying } from "../src/canvas/files";
import { type AssistantLaneHooks, AssistantService, type AssistantServiceDeps } from "../src/assistant/service";
import {
  AckFailure,
  IndeterminateAck,
  type AgentConfigChange,
  type AgentProvider,
  type AssistantConfigChange,
  type AssistantRelaying,
  type AssistantThread,
  type CallClientMessage,
  type CallRelaying,
  type CanvasRelaying,
  type ControlRelaying,
  type DeviceStore,
  type DropBox,
  type FilePresenceRelaying,
  type FrameSink,
  type GateCommand,
  type InboxRelaying,
  type InputSink,
  type LiveClientMessage,
  type LiveRelaying,
  type MeetingsRelaying,
  type PairedDevice,
  type PairingUI,
  type PushRegistry,
  type ReviewsRelaying,
  type TicketsRelaying,
  type StudioRelaying,
  type TextInjecting,
  type VncAccess,
} from "../src/seams";
import {
  ASSISTANT_FOLLOW_MS,
  ClientSession,
  PAIRING_TIMEOUT_MS,
  type SessionClock,
  type SessionDeps,
} from "../src/session";
import { ltxSpec, studioHarness } from "./studio-fakes";

class RecordingSink implements FrameSink {
  readonly sent: ServerMessage[] = [];
  closed = false;
  private waiters: { readonly count: number; readonly resolve: () => void }[] = [];
  send(message: ServerMessage): void {
    if (this.closed) return;
    this.sent.push(message);
    const ready = this.waiters.filter((waiter) => this.sent.length >= waiter.count);
    this.waiters = this.waiters.filter((waiter) => !ready.includes(waiter));
    for (const waiter of ready) waiter.resolve();
  }
  close(): void {
    this.closed = true;
  }
  last(): ServerMessage {
    const message = this.sent.at(-1);
    if (message === undefined) throw new Error("nothing sent");
    return message;
  }
  /** Resolves once `count` frames have been sent in total; the real signal async commands emit. */
  sentCount(count: number): Promise<void> {
    if (this.sent.length >= count) return Promise.resolve();
    // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Promise<void> resolver
    const { promise, resolve } = Promise.withResolvers<void>();
    this.waiters.push({ count, resolve });
    return promise;
  }
}

class MemoryDevices implements DeviceStore {
  secrets: Record<string, Uint8Array> = {};
  secret(deviceId: string): Uint8Array | null {
    return this.secrets[deviceId] ?? null;
  }
  save(secret: Uint8Array, deviceId: string): void {
    this.secrets[deviceId] = secret;
  }
  forget(deviceId: string): void {
    this.secrets = Object.fromEntries(
      Object.entries(this.secrets).filter(([id]) => id !== deviceId),
    );
  }
  pairedDevices(): PairedDevice[] {
    return [];
  }
}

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

interface Harness {
  readonly sink: RecordingSink;
  readonly session: ClientSession;
  readonly devices: MemoryDevices;
  readonly clock: FakeClock;
  readonly pins: string[];
  readonly typed: string[];
  readonly pressed: KeyName[];
  readonly input: InputEvent[][];
  readonly closed: ClientSession[];
}

interface HarnessOptions {
  granted?: boolean;
  remoteAddress?: string;
  devices?: MemoryDevices;
  dedup?: CommandDedupStore;
  failText?: boolean;
  agents?: AgentProvider;
  tracker?: AgentsDeltaTracker;
  push?: PushRegistry;
  drops?: DropBox;
  boards?: FileBoardStore;
  vnc?: VncAccess;
  inbox?: InboxRelaying;
  assistant?: AssistantRelaying;
  calls?: CallRelaying;
  live?: LiveRelaying;
  usage?: UsageService;
  stats?: StatsService;
  catchup?: CatchUpDeck;
  feed?: FeedDeck;
  reactions?: ReactionRelaying;
  bookmarks?: BookmarkRelaying;
  dismissedCards?: DismissedCardRelaying;
  artifacts?: ArtifactRelaying;
  activity?: ActivityRelaying;
  canvas?: CanvasRelaying;
  sessionFiles?: SessionFiles;
  studio?: StudioRelaying;
  reviews?: ReviewsRelaying;
  query?: QueryRelaying;
  files?: FilePresenceRelaying;
  meetings?: MeetingsRelaying;
  control?: ControlRelaying;
  renderFailures?: RenderFailureReporting;
  workspace?: WorkspaceRelaying;
  shareWorkspace?: (message: ServerMessage, from: ClientSession) => void;
  canvasFiles?: CanvasFilesRelaying;
  tickets?: TicketsRelaying;
}

function harness(options: HarnessOptions = {}): Harness {
  const pins: string[] = [];
  const typed: string[] = [];
  const pressed: KeyName[] = [];
  const input: InputEvent[][] = [];
  const closed: ClientSession[] = [];
  const devices = options.devices ?? new MemoryDevices();
  const ui: PairingUI = {
    beginPairing: (_name, pin) => pins.push(pin),
    endPairing: () => undefined,
  };
  const text: TextInjecting = {
    insert: (value) => {
      if (options.failText === true)
        return Promise.reject(new AckFailure({ code: "invalid_command", message: "nope" }));
      typed.push(value);
      return Promise.resolve();
    },
    press: (key) => {
      pressed.push(key);
      return Promise.resolve();
    },
  };
  const inputSink: InputSink = { handle: (events) => input.push([...events]) };
  const deps: SessionDeps = {
    hostName: "omarchy",
    version: "0.1.0",
    input: inputSink,
    text,
    access: { granted: options.granted ?? true },
    images: { paste: () => Promise.resolve() },
    agents: options.agents ?? null,
    agentsTracker: options.tracker ?? new AgentsDeltaTracker(),
    devices,
    push: options.push ?? null,
    drops: options.drops ?? null,
    boards: options.boards ?? null,
    pairing: new PairingCoordinator(ui),
    remoteAddress: options.remoteAddress ?? "192.168.1.20",
    dedup: options.dedup ?? new CommandDedupStore(),
    vnc: options.vnc ?? { open: () => Promise.resolve(null) },
    inbox: options.inbox ?? null,
    assistant: options.assistant ?? null,
    calls: options.calls ?? null,
    live: options.live ?? null,
    usage: options.usage ?? null,
    stats: options.stats ?? null,
    catchup: options.catchup ?? null,
    feed: options.feed ?? null,
    reactions: options.reactions ?? null,
    bookmarks: options.bookmarks ?? null,
    dismissedCards: options.dismissedCards ?? null,
    artifacts: options.artifacts ?? null,
    activity: options.activity ?? null,
    canvas: options.canvas ?? null,
    sessionFiles: options.sessionFiles ?? null,
    studio: options.studio ?? null,
    reviews: options.reviews ?? null,
    query: options.query ?? null,
    files: options.files ?? null,
    meetings: options.meetings ?? null,
    control: options.control ?? null,
    renderFailures: options.renderFailures ?? null,
    workspace: options.workspace ?? null,
    ...(options.shareWorkspace ? { shareWorkspace: options.shareWorkspace } : {}),
    canvasFiles: options.canvasFiles ?? null,
    tickets: options.tickets ?? null,
  };
  const sink = new RecordingSink();
  const clock = new FakeClock();
  const session = new ClientSession(sink, deps, (s) => closed.push(s), clock);
  return { sink, session, devices, clock, pins, typed, pressed, input, closed };
}

const hello: ClientMessage = {
  t: "hello",
  v: 1,
  deviceId: "phone-1",
  deviceName: "Isaac's iPhone",
  platform: "ios",
};

function pair(h: Harness, deviceId = "phone-1"): string {
  h.session.receive({ t: "hello", v: 1, deviceId, deviceName: "Isaac's iPhone", platform: "ios" });
  expect(h.sink.last()).toEqual({ t: "unpaired" });
  h.session.receive({ t: "pair.request" });
  expect(h.sink.last()).toEqual({ t: "pair.pending" });
  const pin = h.pins[0];
  if (pin === undefined) throw new Error("no pin shown");
  h.session.receive({ t: "pair.confirm", pin });
  const ok = h.sink.sent.find((m) => m.t === "pair.ok");
  if (ok?.t !== "pair.ok") throw new Error("expected pair.ok");
  return ok.secret;
}

describe("pairing", () => {
  it("issues a 32-byte secret, stores it, and welcomes with the host snapshot", () => {
    const h = harness();
    const secret = pair(h);
    expect(secret).toMatch(/^[0-9a-f]{64}$/);
    expect(h.devices.secret("phone-1")).not.toBeNull();
    expect(h.sink.last()).toEqual({
      t: "welcome",
      state: {
        mac: {
          name: "omarchy",
          version: "0.1.0",
          accessibilityGranted: true,
          agentsAvailable: false,
        },
        agents: { rev: 0, sessions: [] },
      },
    });
    expect(h.session.isAuthenticated).toBe(true);
  });

  it("closes after three wrong PINs without storing a secret", () => {
    const h = harness();
    h.session.receive(hello);
    h.session.receive({ t: "pair.request" });
    h.session.receive({ t: "pair.confirm", pin: "000000" });
    expect(h.sink.last()).toEqual({ t: "pair.failed", reason: "wrong_pin" });
    h.session.receive({ t: "pair.confirm", pin: "000001" });
    h.session.receive({ t: "pair.confirm", pin: "000002" });
    expect(h.sink.last()).toEqual({ t: "pair.failed", reason: "too_many_attempts" });
    expect(h.sink.closed).toBe(true);
    expect(h.devices.secret("phone-1")).toBeNull();
    expect(h.closed).toHaveLength(1);
  });

  it("times out after 120 s and frees the pairing slot for the next phone", () => {
    const h = harness();
    h.session.receive(hello);
    h.session.receive({ t: "pair.request" });
    h.clock.advance(PAIRING_TIMEOUT_MS);
    expect(h.sink.last()).toEqual({ t: "pair.failed", reason: "timeout" });
    expect(h.sink.closed).toBe(true);
    // A second session on the same coordinator can now pair.
    const second = harness({ devices: h.devices });
    second.session.receive({ ...hello, deviceId: "phone-2" });
    second.session.receive({ t: "pair.request" });
    expect(second.sink.last()).toEqual({ t: "pair.pending" });
  });

  it("pairs a tailnet peer without a PIN and rejects look-alike LAN addresses", () => {
    const h = harness({ remoteAddress: "::ffff:100.79.119.8" });
    h.session.receive(hello);
    h.session.receive({ t: "pair.request" });
    expect(h.pins).toEqual([]);
    expect(h.sink.sent.some((m) => m.t === "pair.ok")).toBe(true);
    const lan = harness({ remoteAddress: "100.128.0.1" });
    lan.session.receive(hello);
    lan.session.receive({ t: "pair.request" });
    expect(lan.sink.last()).toEqual({ t: "pair.pending" });
  });
});

describe("reconnect auth", () => {
  it("accepts a valid HMAC-SHA256 proof over the nonce and rejects a wrong one", () => {
    const first = harness();
    const secret = pair(first);

    const good = harness({ devices: first.devices });
    good.session.receive(hello);
    const challenge = good.sink.last();
    if (challenge.t !== "challenge") throw new Error("expected challenge");
    const proof = createHmac("sha256", Buffer.from(secret, "hex"))
      .update(challenge.nonce)
      .digest("hex");
    good.session.receive({ t: "auth", proof });
    expect(good.sink.last().t).toBe("welcome");

    const bad = harness({ devices: first.devices });
    bad.session.receive(hello);
    bad.session.receive({ t: "auth", proof: "ab".repeat(32) });
    expect(bad.sink.last()).toMatchObject({ t: "error", code: "auth_failed" });
    expect(bad.sink.closed).toBe(true);
  });

  it("rejects a hello for a forgotten device with unpaired, not an auth error", () => {
    const h = harness();
    h.session.receive(hello);
    expect(h.sink.last()).toEqual({ t: "unpaired" });
  });
});

describe("authenticated traffic", () => {
  it("forwards input only while the virtual device is available", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "input", events: [{ k: "move", dx: 1, dy: 2, t: 10 }] });
    expect(h.input).toHaveLength(1);

    const denied = harness({ granted: false });
    pair(denied);
    denied.session.receive({ t: "input", events: [{ k: "move", dx: 1, dy: 2, t: 10 }] });
    expect(denied.input).toHaveLength(0);
  });

  it("acks text and key commands, nacks when input is unavailable or the injector fails", async () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "cmd", id: "c1", cmd: { kind: "text.insert", text: "hi" } });
    h.session.receive({ t: "cmd", id: "c2", cmd: { kind: "key.press", key: "return" } });
    await h.sink.sentCount(6); // 4 pairing frames + 2 acks
    expect(h.typed).toEqual(["hi"]);
    expect(h.pressed).toEqual(["return"]);
    expect(h.sink.sent.flatMap((m) => (m.t === "ack" ? [m.id] : []))).toEqual(["c1", "c2"]);

    const denied = harness({ granted: false });
    pair(denied);
    denied.session.receive({ t: "cmd", id: "c3", cmd: { kind: "key.press", key: "tab" } });
    await denied.sink.sentCount(5);
    expect(denied.sink.last()).toMatchObject({
      t: "nack",
      id: "c3",
      error: { code: "accessibility_denied" },
    });

    const failing = harness({ failText: true });
    pair(failing);
    failing.session.receive({ t: "cmd", id: "c4", cmd: { kind: "text.insert", text: "x" } });
    await failing.sink.sentCount(5);
    expect(failing.sink.last()).toMatchObject({
      t: "nack",
      id: "c4",
      error: { code: "invalid_command", message: "nope" },
    });
  });

  it("replays the original response for a retried command id across reconnects", async () => {
    const dedup = new CommandDedupStore();
    const first = harness({ dedup });
    const secret = pair(first);
    first.session.receive({ t: "cmd", id: "same", cmd: { kind: "text.insert", text: "once" } });
    await first.sink.sentCount(5);
    expect(first.typed).toEqual(["once"]);

    const second = harness({ dedup, devices: first.devices });
    second.session.receive(hello);
    const challenge = second.sink.last();
    if (challenge.t !== "challenge") throw new Error("expected challenge");
    second.session.receive({
      t: "auth",
      proof: createHmac("sha256", Buffer.from(secret, "hex")).update(challenge.nonce).digest("hex"),
    });
    second.session.receive({ t: "cmd", id: "same", cmd: { kind: "text.insert", text: "once" } });
    await second.sink.sentCount(3); // challenge, welcome, replayed ack
    expect(second.typed).toEqual([]);
    expect(second.sink.last()).toEqual({ t: "ack", id: "same" });
  });

  it("nacks agent.reply because Linux v1 has no agent provider", async () => {
    const h = harness();
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "a1",
      cmd: { kind: "agent.reply", sessionId: "s", text: "go", submit: true },
    });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toMatchObject({
      t: "nack",
      id: "a1",
      error: { code: "agent_cannot_respond" },
    });
  });

  it("answers ping with the server clock and rejects a second hello", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "ping", ts: 42 });
    expect(h.sink.last()).toEqual({ t: "pong", ts: 42, serverTs: 1000 });
    h.session.receive(hello);
    expect(h.sink.last()).toMatchObject({ t: "error", code: "protocol" });
    expect(h.sink.closed).toBe(true);
  });

  it("binds push.register / push.prefs / push.unregister to the authenticated device and never before auth", () => {
    const calls: string[] = [];
    const push: PushRegistry = {
      register: (deviceId, token) => calls.push(`+${deviceId}:${token}`),
      unregister: (deviceId) => calls.push(`-${deviceId}`),
      setMuted: (deviceId, muted) => calls.push(`~${deviceId}:${muted.join(",")}`),
    };
    const h = harness({ push });
    h.session.receive(hello);
    h.session.receive({ t: "push.register", token: "ExponentPushToken[x]" });
    expect(h.sink.closed).toBe(true);
    expect(calls).toEqual([]);
    const paired = harness({ push, devices: h.devices });
    pair(paired);
    paired.session.receive({ t: "push.register", token: "ExponentPushToken[x]" });
    paired.session.receive({ t: "push.prefs", muted: ["nova", "astra"] });
    paired.session.receive({ t: "push.unregister" });
    expect(calls).toEqual(["+phone-1:ExponentPushToken[x]", "~phone-1:nova,astra", "-phone-1"]);
  });
});

class FakeProvider implements AgentProvider {
  readonly id = "omp";
  isAvailable = true;
  onChange: AgentProvider["onChange"] = null;
  readonly replies: [string, string, boolean, readonly AgentImage[] | undefined][] = [];
  started = false;
  sessions: AgentSession[] = [
    {
      id: "s1",
      provider: "omp",
      title: "relay",
      projectPath: "/w/relay",
      status: "idle",
      lastActivity: "done",
      lastActivityAt: 5,
      canRespond: true,
    },
  ];
  start(): void {
    this.started = true;
  }
  conversation(sessionId: string): Promise<AgentMessage[] | null> {
    return Promise.resolve(
      sessionId === "s1" ? [{ id: "m1", role: "user", text: "hi", at: 1 }] : null,
    );
  }
  reply(
    sessionId: string,
    text: string,
    submit: boolean,
    images?: readonly AgentImage[],
  ): Promise<void> {
    if (sessionId !== "s1")
      return Promise.reject(new AckFailure({ code: "agent_not_found", message: "gone" }));
    this.replies.push([sessionId, text, submit, images]);
    return Promise.resolve();
  }
  readonly notes: [string, string][] = [];
  note(sessionId: string, text: string): Promise<boolean> {
    this.notes.push([sessionId, text]);
    return Promise.resolve(sessionId === "s1");
  }
  image(sessionId: string, id: string): Promise<AgentImage | null> {
    return Promise.resolve(
      sessionId === "s1" && id === "img1" ? { mimeType: "image/png", data: "iVBOR" } : null,
    );
  }
  readonly launched: [
    string | undefined,
    string | undefined,
    "personal" | "work" | undefined,
    string | undefined,
  ][] = [];
  /** Settles the latest launch's `joined`, as the launched omp's bridge registering would. */
  join: (sessionId: string) => void = () => undefined;
  launch(
    prompt?: string,
    thinkingLevel?: string,
    profile?: "personal" | "work",
    resume?: string,
  ): Promise<{ readonly joined: Promise<string> }> {
    this.launched.push([prompt, thinkingLevel, profile, resume]);
    const { promise, resolve } = Promise.withResolvers<string>();
    this.join = resolve;
    return Promise.resolve({ joined: promise });
  }
  options(sessionId: string): Promise<AgentOptions | null> {
    return Promise.resolve(
      sessionId === "s1"
        ? {
            models: [
              {
                provider: "anthropic",
                id: "m",
                name: "M",
                vendor: "anthropic",
                thinkingLevels: ["off", "low"],
              },
            ],
            skills: [
              { name: "deploy", description: "Ship it", command: "/skill:deploy", takesText: true },
            ],
          }
        : null,
    );
  }
  readonly configured: AgentConfigChange[] = [];
  configure(change: AgentConfigChange): Promise<void> {
    if (change.sessionId !== "s1")
      return Promise.reject(new AckFailure({ code: "agent_not_found", message: "gone" }));
    this.configured.push(change);
    return Promise.resolve();
  }
  aborted: string[] = [];
  abort(sessionId: string): Promise<void> {
    this.aborted.push(sessionId);
    return Promise.resolve();
  }
  ended: string[] = [];
  end(sessionId: string): Promise<void> {
    this.ended.push(sessionId);
    return Promise.resolve();
  }
  readonly answered: [string, string, readonly AgentAskAnswer[]][] = [];
  answerAsk(sessionId: string, askId: string, results: readonly AgentAskAnswer[]): Promise<void> {
    if (sessionId !== "s1")
      return Promise.reject(new AckFailure({ code: "agent_not_found", message: "gone" }));
    this.answered.push([sessionId, askId, results]);
    return Promise.resolve();
  }
  readonly cancelled: [string, string][] = [];
  cancelAsk(sessionId: string, askId: string): Promise<void> {
    if (sessionId !== "s1")
      return Promise.reject(new AckFailure({ code: "agent_not_found", message: "gone" }));
    this.cancelled.push([sessionId, askId]);
    return Promise.resolve();
  }
  pending: AgentAsk | null = null;
  pendingAsk(sessionId: string): AgentAsk | null {
    return sessionId === "s1" ? this.pending : null;
  }
  readonly decided: [string, string, boolean, ApprovalConfirmation | undefined][] = [];
  decideApproval(
    sessionId: string,
    approvalId: string,
    allow: boolean,
    confirmed?: ApprovalConfirmation,
  ): Promise<void> {
    if (sessionId !== "s1")
      return Promise.reject(new AckFailure({ code: "agent_not_found", message: "gone" }));
    if (allow && this.approval?.requiresBiometric === true && confirmed === undefined) {
      return Promise.reject(
        new AckFailure({ code: "biometric_required", message: "needs Face ID" }),
      );
    }
    this.decided.push([sessionId, approvalId, allow, confirmed]);
    return Promise.resolve();
  }
  approval: AgentApproval | null = null;
  pendingApproval(sessionId: string): AgentApproval | null {
    return sessionId === "s1" ? this.approval : null;
  }
  gate: GateStatus | null = null;
  readonly gateRuns: GateCommand[] = [];
  runGate(cmd: GateCommand): Promise<void> {
    if (cmd.kind === "gate.done" && cmd.photo === undefined)
      return Promise.reject(new AckFailure({ code: "gate_failed", message: "Draw needs a photo" }));
    this.gateRuns.push(cmd);
    return Promise.resolve();
  }
}

describe("agent topics", () => {
  it("welcomes with the provider's sessions and answers agents.get from the tracker", () => {
    const agents = new FakeProvider();
    const tracker = new AgentsDeltaTracker();
    tracker.seed(agents.sessions);
    const h = harness({ agents, tracker });
    pair(h);
    expect(h.sink.last()).toMatchObject({
      t: "welcome",
      state: { mac: { agentsAvailable: true }, agents: { rev: 0, sessions: [{ id: "s1" }] } },
    });
    h.session.receive({ t: "agents.get" });
    expect(h.sink.last()).toMatchObject({ t: "agents.snapshot", rev: 0, sessions: [{ id: "s1" }] });
  });

  it("streams appended messages only while subscribed, with a per-subscription rev", async () => {
    const h = harness({ agents: new FakeProvider() });
    pair(h);
    h.session.receive({ t: "agent.subscribe", sessionId: "s1" });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toEqual({
      t: "agent.conversation",
      sessionId: "s1",
      rev: 0,
      messages: [{ id: "m1", role: "user", text: "hi", at: 1 }],
    });
    const appended: AgentMessage[] = [{ id: "m2", role: "assistant", text: "yo", at: 2 }];
    h.session.agentConversationAppended("s1", appended);
    h.session.agentConversationAppended("s1", appended);
    h.session.agentConversationAppended("other", appended);
    expect(h.sink.sent.slice(-2)).toEqual([
      { t: "agent.messages", sessionId: "s1", rev: 1, append: appended },
      { t: "agent.messages", sessionId: "s1", rev: 2, append: appended },
    ]);
    h.session.receive({ t: "agent.unsubscribe", sessionId: "s1" });
    h.session.agentConversationAppended("s1", appended);
    expect(h.sink.sent).toHaveLength(7);
  });

  it("acks agent.reply through the provider and nacks unknown sessions", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "r1",
      cmd: { kind: "agent.reply", sessionId: "s1", text: "ship it", submit: true },
    });
    h.session.receive({
      t: "cmd",
      id: "r2",
      cmd: { kind: "agent.reply", sessionId: "nope", text: "x", submit: false },
    });
    await h.sink.sentCount(6);
    expect(agents.replies).toEqual([["s1", "ship it", true, undefined]]);
    expect(h.sink.sent.slice(-2)).toEqual([
      { t: "ack", id: "r1" },
      { t: "nack", id: "r2", error: { code: "agent_not_found", message: "gone" } },
    ]);
  });

  it("passes reply images through to the provider", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents });
    pair(h);
    const images: AgentImage[] = [{ mimeType: "image/jpeg", data: "/9j/4AAQ" }];
    h.session.receive({
      t: "cmd",
      id: "i1",
      cmd: { kind: "agent.reply", sessionId: "s1", text: "", submit: true, images },
    });
    await h.sink.sentCount(5);
    expect(agents.replies).toEqual([["s1", "", true, images]]);
    expect(h.sink.last()).toEqual({ t: "ack", id: "i1" });
  });

  it("nacks an empty reply and images without submit as invalid_command before reaching the provider", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "e1",
      cmd: { kind: "agent.reply", sessionId: "s1", text: "", submit: true },
    });
    h.session.receive({
      t: "cmd",
      id: "e2",
      cmd: {
        kind: "agent.reply",
        sessionId: "s1",
        text: "look",
        submit: false,
        images: [{ mimeType: "image/png", data: "iVBOR" }],
      },
    });
    await h.sink.sentCount(6);
    expect(agents.replies).toEqual([]);
    expect(h.sink.sent.slice(-2)).toMatchObject([
      { t: "nack", id: "e1", error: { code: "invalid_command" } },
      { t: "nack", id: "e2", error: { code: "invalid_command" } },
    ]);
  });

  it("passes a named omp profile when starting a session", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "start-profile",
      cmd: { kind: "agent.start", prompt: "hello", thinkingLevel: "high", profile: "work" },
    });
    await h.sink.sentCount(5);
    expect(agents.launched).toEqual([["hello", "high", "work", undefined]]);
    expect(h.sink.last()).toEqual({ t: "ack", id: "start-profile" });
    agents.join("s-new");
    await h.sink.sentCount(6);
    expect(h.sink.last()).toEqual({ t: "agent.started", id: "start-profile", sessionId: "s-new" });
  });

  it("answers agent.image with the provider's bytes and null for an unknown id", async () => {
    const h = harness({ agents: new FakeProvider() });
    pair(h);
    h.session.receive({ t: "agent.image", sessionId: "s1", id: "img1" });
    h.session.receive({ t: "agent.image", sessionId: "s1", id: "nope" });
    await h.sink.sentCount(6);
    expect(h.sink.sent.slice(-2)).toEqual([
      {
        t: "agent.image",
        sessionId: "s1",
        id: "img1",
        image: { mimeType: "image/png", data: "iVBOR" },
      },
      { t: "agent.image", sessionId: "s1", id: "nope", image: null },
    ]);
  });

  it("answers agent.options with the provider's models and skills, empty for unknown sessions", async () => {
    const h = harness({ agents: new FakeProvider() });
    pair(h);
    h.session.receive({ t: "agent.options", sessionId: "s1" });
    h.session.receive({ t: "agent.options", sessionId: "nope" });
    await h.sink.sentCount(6);
    expect(h.sink.sent.slice(-2)).toEqual([
      {
        t: "agent.options",
        sessionId: "s1",
        models: [
          {
            provider: "anthropic",
            id: "m",
            name: "M",
            vendor: "anthropic",
            thinkingLevels: ["off", "low"],
          },
        ],
        skills: [
          { name: "deploy", description: "Ship it", command: "/skill:deploy", takesText: true },
        ],
      },
      { t: "agent.options", sessionId: "nope", models: [], skills: [] },
    ]);
  });

  it("forwards agent.configure fields without the kind and nacks unknown sessions", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "c1",
      cmd: { kind: "agent.configure", sessionId: "s1", title: "Renamed", thinkingLevel: "high" },
    });
    h.session.receive({
      t: "cmd",
      id: "c2",
      cmd: { kind: "agent.configure", sessionId: "nope", title: "x" },
    });
    await h.sink.sentCount(6);
    expect(agents.configured).toEqual([
      { sessionId: "s1", title: "Renamed", thinkingLevel: "high" },
    ]);
    expect(h.sink.sent.slice(-2)).toEqual([
      { t: "ack", id: "c1" },
      { t: "nack", id: "c2", error: { code: "agent_not_found", message: "gone" } },
    ]);
  });

  it("replays a pending ask on subscribe, forwards its resolve, and drives answerAsk", async () => {
    const agents = new FakeProvider();
    const ask: AgentAsk = {
      id: "a1",
      questions: [{ id: "q1", question: "Ship it?", options: [{ label: "yes" }, { label: "no" }] }],
    };
    agents.pending = ask;
    const h = harness({ agents });
    pair(h);
    h.session.receive({ t: "agent.subscribe", sessionId: "s1" });
    // The session was already blocked on the ask: the phone gets the card right after the conversation.
    await h.sink.sentCount(6);
    expect(h.sink.sent.slice(-2)).toEqual([
      {
        t: "agent.conversation",
        sessionId: "s1",
        rev: 0,
        messages: [{ id: "m1", role: "user", text: "hi", at: 1 }],
      },
      { t: "agent.ask", sessionId: "s1", ask },
    ]);
    // A resolve only reaches the subscribed session.
    h.session.agentAskResolved("s1", "a1");
    h.session.agentAskResolved("other", "a1");
    expect(h.sink.last()).toEqual({ t: "agent.ask.resolved", sessionId: "s1", id: "a1" });
    // Answering drives the provider and acks; an unknown session nacks.
    const results: AgentAskAnswer[] = [{ id: "q1", selectedOptions: ["yes"] }];
    h.session.receive({
      t: "cmd",
      id: "k1",
      cmd: { kind: "agent.ask.answer", sessionId: "s1", askId: "a1", results },
    });
    h.session.receive({
      t: "cmd",
      id: "k2",
      cmd: { kind: "agent.ask.answer", sessionId: "nope", askId: "a1", results },
    });
    await h.sink.sentCount(9);
    expect(agents.answered).toEqual([["s1", "a1", results]]);
    expect(h.sink.sent.slice(-2)).toEqual([
      { t: "ack", id: "k1" },
      { t: "nack", id: "k2", error: { code: "agent_not_found", message: "gone" } },
    ]);
  });
});

describe("tool approvals", () => {
  it("replays a pending approval on subscribe, forwards its resolve, and drives decideApproval", async () => {
    const agents = new FakeProvider();
    const approval: AgentApproval = {
      id: "t1",
      toolName: "bash",
      command: "Command: git push --force",
      destructive: "force push",
      requiresBiometric: true,
    };
    agents.approval = approval;
    const h = harness({ agents });
    pair(h);
    h.session.receive({ t: "agent.subscribe", sessionId: "s1" });
    await h.sink.sentCount(6);
    expect(h.sink.last()).toEqual({ t: "agent.approval", sessionId: "s1", approval });
    h.session.agentApprovalResolved("s1", "t1");
    h.session.agentApprovalResolved("other", "t1");
    expect(h.sink.last()).toEqual({ t: "agent.approval.resolved", sessionId: "s1", id: "t1" });
    // r8 Astra 7: an own lane's resolve names how omp handled the answer; without one the frame is as before.
    h.session.agentApprovalResolved("s1", "t1", "cancelled");
    expect(h.sink.last()).toEqual({ t: "agent.approval.resolved", sessionId: "s1", id: "t1", outcome: "cancelled" });
    h.session.agentAskResolved("s1", "a1", "unknown");
    expect(h.sink.last()).toEqual({ t: "agent.ask.resolved", sessionId: "s1", id: "a1", outcome: "unknown" });
    // Destructive: approving needs a confirmation, denying never does, an unknown session nacks.
    h.session.receive({
      t: "cmd",
      id: "k1",
      cmd: { kind: "agent.approve", sessionId: "s1", approvalId: "t1" },
    });
    h.session.receive({
      t: "cmd",
      id: "k2",
      cmd: { kind: "agent.approve", sessionId: "s1", approvalId: "t1", confirmed: "biometric" },
    });
    h.session.receive({
      t: "cmd",
      id: "k3",
      cmd: { kind: "agent.deny", sessionId: "s1", approvalId: "t1" },
    });
    h.session.receive({
      t: "cmd",
      id: "k4",
      cmd: { kind: "agent.deny", sessionId: "nope", approvalId: "t1" },
    });
    await h.sink.sentCount(11);
    expect(agents.decided).toEqual([
      ["s1", "t1", true, "biometric"],
      ["s1", "t1", false, undefined],
    ]);
    expect(h.sink.sent.slice(-4)).toEqual([
      { t: "nack", id: "k1", error: { code: "biometric_required", message: "needs Face ID" } },
      { t: "ack", id: "k2" },
      { t: "ack", id: "k3" },
      { t: "nack", id: "k4", error: { code: "agent_not_found", message: "gone" } },
    ]);
  });
});

class FakeInbox implements InboxRelaying {
  readonly items: [string, InboxItem][] = [];
  readonly resolved: [string, string][] = [];
  readonly claims: [string, string, string][] = [];
  readonly released: string[] = [];
  open: InboxItem[] = [];
  item(deviceId: string, item: InboxItem): void {
    this.items.push([deviceId, item]);
  }
  resolve(deviceId: string, resolve: { id: string }): void {
    this.resolved.push([deviceId, resolve.id]);
  }
  pending(): readonly InboxItem[] {
    return this.open;
  }
  claim(id: string, deviceId: string, answer: string): void {
    this.claims.push([id, deviceId, answer]);
  }
  release(id: string): void {
    this.released.push(id);
  }
  readonly settledIds: string[] = [];
  settled(kind: "approval" | "ask", requestId: string): void {
    this.settledIds.push(`${kind}:${requestId}`);
  }
}

describe("phone escalation inbox", () => {
  const item: InboxItem = { id: "approval:t1", kind: "alert", title: "t", body: "b", at: 1 };

  it("hands inbox frames to the inbox with the sending device, and replays open items to a phone, not to EvaOS", () => {
    const inbox = new FakeInbox();
    inbox.open = [item];
    const evaos = harness({ inbox });
    pair(evaos, "evaos");
    expect(evaos.sink.sent.filter((m) => m.t === "inbox.item")).toEqual([]);
    evaos.session.receive({ t: "inbox.item", item });
    evaos.session.receive({ t: "inbox.resolve", id: "approval:t1", by: "mac" });
    expect(inbox.items).toEqual([["evaos", item]]);
    expect(inbox.resolved).toEqual([["evaos", "approval:t1"]]);
    const phone = harness({ inbox });
    pair(phone);
    expect(phone.sink.last()).toEqual({ t: "inbox.item", item });
  });

  it("claims a phone's approve, deny and ask answer before running it, and gives the claim back when it fails", async () => {
    const inbox = new FakeInbox();
    const agents = new FakeProvider();
    agents.approval = {
      id: "t1",
      toolName: "bash",
      command: "git push --force",
      destructive: "force push",
      requiresBiometric: true,
    };
    const h = harness({ agents, inbox });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "k1",
      cmd: { kind: "agent.approve", sessionId: "s1", approvalId: "t1" },
    });
    h.session.receive({
      t: "cmd",
      id: "k2",
      cmd: { kind: "agent.approve", sessionId: "s1", approvalId: "t1", confirmed: "biometric" },
    });
    h.session.receive({
      t: "cmd",
      id: "k3",
      cmd: { kind: "agent.deny", sessionId: "s1", approvalId: "t2" },
    });
    h.session.receive({
      t: "cmd",
      id: "k4",
      cmd: {
        kind: "agent.ask.answer",
        sessionId: "s1",
        askId: "a1",
        results: [{ id: "q1", selectedOptions: ["Yes"] }],
      },
    });
    await h.sink.sentCount(5);
    expect(inbox.claims).toEqual([
      ["approval:t1", "phone-1", "Approved"],
      ["approval:t1", "phone-1", "Approved"],
      ["approval:t2", "phone-1", "Denied"],
      ["ask:a1", "phone-1", "Yes"],
    ]);
    // k1 had no Face ID: refused, so its claim is given back.
    expect(inbox.released).toEqual(["approval:t1"]);
  });
});

describe("usage", () => {
  it("answers usage.get with the service's snapshot and refreshes it when old, or an empty one without a service", () => {
    const snapshot = { accounts: [], updatedAt: 5, refreshing: false };
    const calls: string[] = [];
    const usage: UsageService = {
      get: () => snapshot,
      refresh: () => (calls.push("refresh"), Promise.resolve(snapshot)),
      refreshIfOld: () => void calls.push("refreshIfOld"),
    };
    const h = harness({ usage });
    pair(h);
    h.session.receive({ t: "usage.get" });
    expect(h.sink.last()).toEqual({ t: "usage.snapshot", usage: snapshot });
    h.session.receive({ t: "usage.refresh" });
    expect(calls).toEqual(["refreshIfOld", "refresh"]);
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "usage.get" });
    expect(bare.sink.last()).toEqual({
      t: "usage.snapshot",
      usage: { accounts: [], updatedAt: null, refreshing: false },
    });
  });
});

describe("stats", () => {
  it("answers stats.get with the cached snapshot at once, refreshes it in the background, and marks the socket for later snapshots", () => {
    const snapshot = {
      updatedAt: 5,
      refreshing: false,
      profiles: [{ name: "personal", error: null }],
      ranges: null,
    };
    const calls: string[] = [];
    const stats: StatsService = {
      get: () => snapshot,
      refresh: () => (calls.push("refresh"), Promise.resolve(snapshot)),
      refreshIfStale: () => void calls.push("refreshIfStale"),
    };
    const h = harness({ stats });
    pair(h);
    const features = (s: typeof h): string[] => {
      const welcome = s.sink.sent.find((m) => m.t === "welcome");
      return welcome?.t === "welcome" ? (welcome.features ?? []) : [];
    };
    expect(features(h)).toContain("stats");
    expect(h.session.wantsStats()).toBe(false);
    h.session.receive({ t: "stats.get" });
    expect(h.sink.last()).toEqual({ t: "stats.snapshot", stats: snapshot });
    expect(calls).toEqual(["refreshIfStale"]);
    expect(h.session.wantsStats()).toBe(true);
    const bare = harness();
    pair(bare);
    expect(features(bare)).not.toContain("stats");
    bare.session.receive({ t: "stats.get" });
    expect(bare.sink.last()).toEqual({
      t: "stats.snapshot",
      stats: { updatedAt: null, refreshing: false, profiles: [], ranges: null },
    });
  });
});

describe("discovery feed", () => {
  it("answers feed.list with the snapshot and hands a signal to the feed; a host without one answers empty", () => {
    const signals: string[] = [];
    const snapshot = { generatedAt: "t", items: [], acted: { a: "like" as const } };
    const feed: FeedDeck = {
      snapshot: () => snapshot,
      signal: (id, action, title, source) =>
        void signals.push(`${id} ${action} ${title} ${source}`),
      openMedia: () => null,
    };
    const h = harness({ feed });
    pair(h);
    h.session.receive({ t: "feed.list" });
    expect(h.sink.last()).toEqual({ t: "feed.snapshot", ...snapshot });
    h.session.receive({ t: "feed.signal", id: "a", action: "save", title: "A", source: "HN" });
    expect(signals).toEqual(["a save A HN"]);
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "feed.list" });
    expect(bare.sink.last()).toEqual({
      t: "feed.snapshot",
      generatedAt: null,
      items: [],
      acted: {},
    });
    bare.session.receive({ t: "feed.signal", id: "a", action: "like", title: "A", source: "HN" });
  });
});

describe("catch up", () => {
  it("answers catchup.list with the deck; mark, handoff and bounce change it or re-send the deck when nothing changed; note answers whether it was saved", () => {
    const card = {
      id: "slack:1",
      source: "slack" as const,
      label: "#general",
      title: "t",
      body: "",
      ts: "2026-10-24T00:00:00.000Z",
      importance: 3,
      read: false,
    };
    const marks: string[] = [];
    const catchup: CatchUpDeck = {
      snapshot: () => ({ items: [card], unreadCount: 1 }),
      mark: (id, read) => (marks.push(`${id}:${String(read)}`), id === "slack:1"),
      handoff: (id, agent, note) => (
        marks.push(`handoff ${id} ${agent} ${note ?? "-"}`),
        agent === "astra"
      ),
      bounce: (id, agent, reason) => (
        marks.push(`bounce ${id} ${agent} ${reason}`),
        id === "slack:1"
      ),
      note: (id, text, signal) => (
        marks.push(`note ${id} ${signal ?? "-"} ${text}`),
        id === "slack:1"
      ),
    };
    const h = harness({ catchup });
    pair(h);
    h.session.receive({ t: "catchup.list" });
    expect(h.sink.last()).toEqual({ t: "catchup.snapshot", items: [card], unreadCount: 1 });
    const sent = h.sink.sent.length;
    h.session.receive({ t: "catchup.mark", id: "slack:1", read: true });
    expect(h.sink.sent.length).toBe(sent); // the change goes out through the server's broadcast
    h.session.receive({ t: "catchup.mark", id: "gone", read: true });
    expect(h.sink.last()).toEqual({ t: "catchup.snapshot", items: [card], unreadCount: 1 });
    h.session.receive({ t: "catchup.handoff", id: "slack:1", agent: "astra", note: "ask Todd" });
    expect(h.sink.sent.length).toBe(sent + 1);
    h.session.receive({ t: "catchup.handoff", id: "slack:1", agent: "zed" });
    expect(h.sink.sent.length).toBe(sent + 2);
    h.session.receive({ t: "catchup.bounce", id: "slack:1", agent: "astra", reason: "personal" });
    expect(h.sink.sent.length).toBe(sent + 2);
    h.session.receive({ t: "catchup.note", id: "slack:1", signal: "fyi", text: "just context" });
    expect(h.sink.last()).toEqual({ t: "catchup.noted", id: "slack:1", ok: true });
    h.session.receive({ t: "catchup.note", id: "gone", text: "x" });
    expect(h.sink.last()).toEqual({ t: "catchup.noted", id: "gone", ok: false });
    expect(marks).toEqual([
      "slack:1:true",
      "gone:true",
      "handoff slack:1 astra ask Todd",
      "handoff slack:1 zed -",
      "bounce slack:1 astra personal",
      "note slack:1 fyi just context",
      "note gone - x",
    ]);
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "catchup.list" });
    expect(bare.sink.last()).toEqual({ t: "catchup.snapshot", items: [], unreadCount: 0 });
    bare.session.receive({ t: "catchup.mark", id: "x", read: true });
    expect(bare.sink.last()).toEqual({ t: "catchup.snapshot", items: [], unreadCount: 0 });
    bare.session.receive({ t: "catchup.note", id: "x", signal: "needs-me", text: "" });
    expect(bare.sink.last()).toEqual({ t: "catchup.noted", id: "x", ok: false });
  });
});

describe("reactions", () => {
  it("answers reactions.get with the thread's reactions; set and clear go to the service, and a no-op re-sends the thread to this device", () => {
    const thread = { "assistant@5": { isaac: { emoji: "👍", excerpt: "Done.", at: 9 } } };
    const calls: string[] = [];
    const reactions: ReactionRelaying = {
      snapshot: (id) => (id === "assistant:astra" ? thread : {}),
      set: (id, key, emoji, excerpt) => (
        calls.push(`set ${id} ${key} ${emoji} ${excerpt}`),
        emoji !== "👍"
      ),
      clear: (id, key) => (calls.push(`clear ${id} ${key}`), key === "assistant@5"),
      observe: () => undefined,
    };
    const h = harness({ reactions });
    pair(h);
    h.session.receive({ t: "reactions.get", thread: "assistant:astra" });
    expect(h.sink.last()).toEqual({
      t: "reactions.snapshot",
      thread: "assistant:astra",
      reactions: thread,
    });
    const sent = h.sink.sent.length;
    h.session.receive({
      t: "reaction.set",
      thread: "assistant:astra",
      message: "assistant@5",
      emoji: "❤️",
      excerpt: "Done.",
    });
    h.session.receive({ t: "reaction.clear", thread: "assistant:astra", message: "assistant@5" });
    expect(h.sink.sent.length).toBe(sent); // changes go out through the service's broadcast
    h.session.receive({
      t: "reaction.set",
      thread: "assistant:astra",
      message: "assistant@5",
      emoji: "👍",
      excerpt: "Done.",
    });
    expect(h.sink.last()).toEqual({
      t: "reactions.snapshot",
      thread: "assistant:astra",
      reactions: thread,
    });
    h.session.receive({ t: "reaction.clear", thread: "session:s1", message: "user@1" });
    expect(h.sink.last()).toEqual({ t: "reactions.snapshot", thread: "session:s1", reactions: {} });
    expect(calls).toEqual([
      "set assistant:astra assistant@5 ❤️ Done.",
      "clear assistant:astra assistant@5",
      "set assistant:astra assistant@5 👍 Done.",
      "clear session:s1 user@1",
    ]);
    const bare = harness();
    pair(bare);
    bare.session.receive({
      t: "reaction.set",
      thread: "session:s1",
      message: "user@1",
      emoji: "👍",
      excerpt: "",
    });
    expect(bare.sink.last()).toEqual({
      t: "reactions.snapshot",
      thread: "session:s1",
      reactions: {},
    });
  });
});

describe("bookmarks", () => {
  it("offers the feature, answers bookmarks.get, hands set to the service and re-sends the thread to this device on a no-op", () => {
    const calls: string[] = [];
    const bookmarks: BookmarkRelaying = {
      snapshot: (id) => (id === "assistant:astra" ? ["user@5", "assistant@9"] : []),
      set: (id, key, on) => (calls.push(`set ${id} ${key} ${String(on)}`), key !== "user@5"),
    };
    const h = harness({ bookmarks });
    pair(h);
    expect(h.sink.sent.find((m) => m.t === "welcome")).toMatchObject({
      features: expect.arrayContaining(["bookmarks"]),
    });
    h.session.receive({ t: "bookmarks.get", thread: "assistant:astra" });
    expect(h.sink.last()).toEqual({
      t: "bookmarks.snapshot",
      thread: "assistant:astra",
      messages: ["user@5", "assistant@9"],
    });
    const sent = h.sink.sent.length;
    h.session.receive({
      t: "bookmark.set",
      thread: "assistant:astra",
      message: "user@7",
      on: true,
    });
    expect(h.sink.sent.length).toBe(sent); // a change goes out through the service's broadcast
    h.session.receive({
      t: "bookmark.set",
      thread: "assistant:astra",
      message: "user@5",
      on: true,
    });
    expect(h.sink.last()).toEqual({
      t: "bookmarks.snapshot",
      thread: "assistant:astra",
      messages: ["user@5", "assistant@9"],
    });
    expect(calls).toEqual(["set assistant:astra user@7 true", "set assistant:astra user@5 true"]);
    const bare = harness();
    pair(bare);
    expect(bare.sink.sent.find((m) => m.t === "welcome")).not.toMatchObject({
      features: expect.arrayContaining(["bookmarks"]),
    });
    bare.session.receive({ t: "bookmark.set", thread: "session:s1", message: "user@1", on: true });
    expect(bare.sink.last()).toEqual({
      t: "bookmarks.snapshot",
      thread: "session:s1",
      messages: [],
    });
  });
});

describe("dismissed cards", () => {
  it("offers the feature, answers cards.get with the whole set, hands card.dismiss to the service and re-sends the set to this device on a no-op", () => {
    const calls: string[] = [];
    const dismissedCards: DismissedCardRelaying = {
      snapshot: () => ["canvas:m1", "work:w1#running"],
      set: (id, on) => (calls.push(`set ${id} ${String(on)}`), id !== "canvas:m1"),
    };
    const h = harness({ dismissedCards });
    pair(h);
    expect(h.sink.sent.find((m) => m.t === "welcome")).toMatchObject({
      features: expect.arrayContaining(["cards.dismissed"]),
    });
    h.session.receive({ t: "cards.get" });
    expect(h.sink.last()).toEqual({ t: "cards.dismissed", ids: ["canvas:m1", "work:w1#running"] });
    const sent = h.sink.sent.length;
    h.session.receive({ t: "card.dismiss", id: "meeting:r1", on: true });
    expect(h.sink.sent.length).toBe(sent); // a change goes out through the service's broadcast
    h.session.receive({ t: "card.dismiss", id: "canvas:m1", on: true });
    expect(h.sink.last()).toEqual({ t: "cards.dismissed", ids: ["canvas:m1", "work:w1#running"] });
    expect(calls).toEqual(["set meeting:r1 true", "set canvas:m1 true"]);
    const bare = harness();
    pair(bare);
    expect(bare.sink.sent.find((m) => m.t === "welcome")).not.toMatchObject({
      features: expect.arrayContaining(["cards.dismissed"]),
    });
    bare.session.receive({ t: "card.dismiss", id: "canvas:m1", on: true });
    expect(bare.sink.last()).toEqual({ t: "cards.dismissed", ids: [] });
  });
});

describe("window mirror and host boards", () => {
  it("offers both features, answers workspace.get, acks a put and shares the change with the others", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-ws-"));
    try {
      const workspace = new WorkspaceService({
        path: join(dir, "workspace.json"),
        log: () => undefined,
        saveDelayMs: 0,
      });
      const shared: [ServerMessage, ClientSession][] = [];
      const canvasFiles = new CanvasFilesService({
        dir: join(dir, "boards"),
        log: () => undefined,
      });
      const h = harness({
        workspace,
        canvasFiles,
        shareWorkspace: (m, from) => shared.push([m, from]),
      });
      pair(h, "relay-desktop");
      expect(h.sink.sent.find((m) => m.t === "welcome")).toMatchObject({
        features: expect.arrayContaining(["workspace", "canvas.files"]),
      });
      h.session.receive({ t: "workspace.get" });
      expect(h.sink.last()).toEqual({ t: "workspace.state", rev: 0, entries: {} });
      expect(h.session.wantsWorkspace()).toBe(true);
      h.session.receive({
        t: "workspace.put",
        rid: "r1",
        origin: "mini-1",
        set: { tabs: { active: 0 } },
        del: [],
        seed: true,
      });
      expect(h.sink.last()).toEqual({ t: "workspace.ack", rid: "r1", rev: 1, applied: true });
      expect(shared).toEqual([
        [
          {
            t: "workspace.changed",
            rev: 1,
            origin: "mini-1",
            set: { tabs: { active: 0 } },
            del: [],
          },
          h.session,
        ],
      ]);
      // A second seed is refused and answered with the host's state to adopt.
      h.session.receive({
        t: "workspace.put",
        rid: "r2",
        origin: "book-1",
        set: { tabs: { active: 3 } },
        del: [],
        seed: true,
      });
      expect(h.sink.sent.slice(-2)).toEqual([
        { t: "workspace.ack", rid: "r2", rev: 1, applied: false },
        { t: "workspace.state", rev: 1, entries: { tabs: { active: 0 } } },
      ]);
      h.session.receive({
        t: "canvas.file.req",
        rid: "c1",
        op: "write",
        slug: "plan",
        text: "{}",
        origin: "book-1",
      });
      await vi.waitFor(() =>
        expect(h.sink.last()).toEqual({ t: "canvas.file.res", rid: "c1", ok: true }),
      );
      const bare = harness();
      pair(bare);
      expect(bare.sink.sent.find((m) => m.t === "welcome")).not.toMatchObject({
        features: expect.arrayContaining(["workspace"]),
      });
      bare.session.receive({ t: "canvas.file.req", rid: "c2", op: "list" });
      expect(bare.sink.last()).toMatchObject({
        t: "canvas.file.res",
        rid: "c2",
        ok: false,
        code: "invalid",
      });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});

describe("render failures", () => {
  it("offers render.report and hands each render.failed frame to the service with this device, answering nothing", () => {
    const reports: [RenderFailure, { id: string; name: string }][] = [];
    const h = harness({
      renderFailures: { report: (failure, device) => reports.push([failure, device]) },
    });
    pair(h);
    expect(h.sink.sent.find((m) => m.t === "welcome")).toMatchObject({
      features: expect.arrayContaining([RENDER_REPORT_FEATURE]),
    });
    const sent = h.sink.sent.length;
    const failure: RenderFailure = {
      thread: "assistant:astra",
      message: "assistant@5",
      kind: "model",
      form: "markdown",
      src: "/drops/abc/tok",
      error: "served model/gltf-binary: markdown can't show a 3D model",
      surface: "phone",
    };
    h.session.receive({ t: "render.failed", ...failure });
    expect(reports).toEqual([[failure, { id: "phone-1", name: "Isaac's iPhone" }]]);
    expect(h.sink.sent.length).toBe(sent);
    const bare = harness();
    pair(bare);
    expect(bare.sink.sent.find((m) => m.t === "welcome")).not.toMatchObject({
      features: expect.arrayContaining([RENDER_REPORT_FEATURE]),
    });
    bare.session.receive({ t: "render.failed", ...failure });
    expect(bare.closed).toEqual([]);
  });
});

describe("artifacts", () => {
  it("hands artifacts.get to the service (which broadcasts), answers artifacts.act with artifacts.acted, and serves defaults without a service", () => {
    const calls: string[] = [];
    const artifacts: ArtifactRelaying = {
      get: (thread) => void calls.push(`get ${thread}`),
      act: (thread, by, action) => (
        calls.push(`act ${thread} ${by} ${action.op}`),
        action.op === "pin" ? { ok: true } : { ok: false, error: "nope" }
      ),
      openMedia: () => null,
      observe: () => undefined,
    };
    const h = harness({ artifacts });
    pair(h);
    const sent = h.sink.sent.length;
    h.session.receive({ t: "artifacts.get", thread: "assistant:astra" });
    expect(h.sink.sent.length).toBe(sent);
    h.session.receive({
      t: "artifacts.act",
      thread: "assistant:astra",
      rid: "r1",
      by: "isaac",
      action: { op: "pin", id: "linear:ENG-1", pinned: true },
    });
    expect(h.sink.last()).toEqual({ t: "artifacts.acted", rid: "r1", ok: true });
    h.session.receive({
      t: "artifacts.act",
      thread: "session:s1",
      rid: "r2",
      by: "nova",
      action: { op: "tab.remove", tab: "links" },
    });
    expect(h.sink.last()).toEqual({ t: "artifacts.acted", rid: "r2", ok: false, error: "nope" });
    expect(calls).toEqual([
      "get assistant:astra",
      "act assistant:astra isaac pin",
      "act session:s1 nova tab.remove",
    ]);
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "artifacts.get", thread: "session:s1" });
    expect(bare.sink.last()).toEqual({
      t: "artifacts.snapshot",
      thread: "session:s1",
      items: [],
      tabs: defaultTabs(),
    });
    bare.session.receive({
      t: "artifacts.act",
      thread: "session:s1",
      rid: "r3",
      by: "isaac",
      action: { op: "pin", id: "x", pinned: true },
    });
    expect(bare.sink.last()).toMatchObject({ t: "artifacts.acted", rid: "r3", ok: false });
  });
});

describe("activity", () => {
  it("hands activity.get to the service (which broadcasts), and answers an empty list without one", () => {
    const calls: string[] = [];
    const activity: ActivityRelaying = {
      get: () => void calls.push("get"),
      poke: () => undefined,
      observe: () => undefined,
    };
    const h = harness({ activity });
    pair(h);
    const sent = h.sink.sent.length;
    h.session.receive({ t: "activity.get" });
    expect(calls).toEqual(["get"]);
    expect(h.sink.sent.length).toBe(sent);
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "activity.get" });
    expect(bare.sink.last()).toEqual({ t: "activity.snapshot", items: [] });
  });
});

describe("habit gate", () => {
  const locked: GateStatus = {
    locked: true,
    blocked: true,
    reason: "planned break",
    active: null,
    habits: [{ id: "draw", name: "Draw", minutes: 10, photo: true }],
    tasks: [],
    canFinish: false,
    remainingSeconds: null,
  };

  it("answers gate.get with the provider's gate, or null without a provider", () => {
    const agents = new FakeProvider();
    agents.gate = locked;
    const h = harness({ agents });
    pair(h);
    h.session.receive({ t: "gate.get" });
    expect(h.sink.last()).toEqual({ t: "gate.status", gate: locked });
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "gate.get" });
    expect(bare.sink.last()).toEqual({ t: "gate.status", gate: null });
  });

  it("runs gate commands through the provider and passes its failures through as nacks", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents });
    pair(h);
    const photo: AgentImage = { mimeType: "image/jpeg", data: "/9j/4AAQ" };
    h.session.receive({ t: "cmd", id: "g1", cmd: { kind: "gate.start", id: "draw" } });
    h.session.receive({ t: "cmd", id: "g2", cmd: { kind: "gate.done", id: "draw" } });
    h.session.receive({ t: "cmd", id: "g3", cmd: { kind: "gate.done", id: "draw", photo } });
    h.session.receive({ t: "cmd", id: "g4", cmd: { kind: "gate.override", reason: "on call" } });
    await h.sink.sentCount(8);
    expect(agents.gateRuns).toEqual([
      { kind: "gate.start", id: "draw" },
      { kind: "gate.done", id: "draw", photo },
      { kind: "gate.override", reason: "on call" },
    ]);
    expect(h.sink.sent.slice(-4)).toEqual([
      { t: "ack", id: "g1" },
      { t: "nack", id: "g2", error: { code: "gate_failed", message: "Draw needs a photo" } },
      { t: "ack", id: "g3" },
      { t: "ack", id: "g4" },
    ]);
  });

  it("nacks gate commands as gate_unavailable on a host without an agent bridge", async () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "cmd", id: "g1", cmd: { kind: "gate.start", id: "walk" } });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toMatchObject({
      t: "nack",
      id: "g1",
      error: { code: "gate_unavailable" },
    });
  });
});

describe("assistant threads", () => {
  class FakeThread implements AssistantThread {
    readonly turns: string[] = [];
    readonly turnImages: (readonly AgentImage[] | undefined)[] = [];
    readonly snapshotValue: AssistantSnapshot;
    constructor(
      readonly id: string,
      readonly title: string,
    ) {
      this.snapshotValue = {
        rev: 3,
        messages: [{ id: `${id}-a1`, role: "assistant", text: `hi from ${title}`, at: 1 }],
        busy: true,
        sessionId: `${id}-1`,
      };
    }
    snapshot(): Promise<AssistantSnapshot> {
      return Promise.resolve(this.snapshotValue);
    }
    listing(): Promise<AssistantAgent> {
      return Promise.resolve({
        id: this.id,
        title: this.title,
        scope: `${this.title} scope`,
        status: "idle",
        lastReply: { text: `hi from ${this.title}`, at: 1 },
      });
    }
    turn(text: string, images?: readonly AgentImage[]): Promise<void> {
      if (text === "fail")
        return Promise.reject(
          new AckFailure({ code: "agent_launch_failed", message: `${this.title} did not come up` }),
        );
      this.turns.push(text);
      this.turnImages.push(images);
      return Promise.resolve();
    }
    say(text: string): Promise<void> {
      return this.turn(`[From ${this.title}'s background jobs] ${text}`);
    }
    readonly signins: string[][] = [];
    signin(messageId: string, url: string, username: string, password: string): Promise<void> {
      if (password === "wrong")
        return Promise.reject(
          new AckFailure({ code: "invalid_command", message: "Incorrect password." }),
        );
      this.signins.push([messageId, url, username, password]);
      return Promise.resolve();
    }
    readonly resolved: [string, string, string | undefined][] = [];
    resolveAsk(id: string, how: "answered" | "dismissed" | "resolved", answer?: string): boolean {
      this.resolved.push([id, how, answer]);
      return id !== "00000000";
    }
    addAsk(): string {
      return "0a1b2c3d";
    }
    findAsk(): undefined {
      return undefined;
    }
  }

  class FakeThreads implements AssistantRelaying {
    readonly astra = new FakeThread("astra", "Astra");
    readonly nova = new FakeThread("nova", "Nova");
    readonly threads = [this.astra, this.nova];
    thread(id: string | undefined): FakeThread | undefined {
      return id === undefined ? this.astra : this.threads.find((thread) => thread.id === id);
    }
    agents(): Promise<AssistantAgent[]> {
      return Promise.all(this.threads.map((thread) => thread.listing()));
    }
    observe(): void {
      // nothing to watch here
    }
  }

  it("answers assistant.get without an agent with the default (first) agent's snapshot and follows only it for a while", async () => {
    const assistant = new FakeThreads();
    const h = harness({ assistant });
    pair(h);
    expect(h.session.isFollowingAssistant("astra")).toBe(false);
    h.session.receive({ t: "assistant.get" });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toEqual({
      t: "assistant.snapshot",
      agent: "astra",
      snapshot: assistant.astra.snapshotValue,
    });
    expect(h.session.isFollowingAssistant("astra")).toBe(true);
    expect(h.session.isFollowingAssistant("nova")).toBe(false);
    h.clock.advance(ASSISTANT_FOLLOW_MS + 1);
    expect(h.session.isFollowingAssistant("astra")).toBe(false);
    h.session.receive({ t: "assistant.get" });
    expect(h.session.isFollowingAssistant("astra")).toBe(true);
  });

  it("answers assistant.get for a named agent with that agent's snapshot, following each agent separately", async () => {
    const assistant = new FakeThreads();
    const h = harness({ assistant });
    pair(h);
    h.session.receive({ t: "assistant.get", agent: "nova" });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toEqual({
      t: "assistant.snapshot",
      agent: "nova",
      snapshot: assistant.nova.snapshotValue,
    });
    expect(h.session.isFollowingAssistant("nova")).toBe(true);
    expect(h.session.isFollowingAssistant("astra")).toBe(false);
  });

  it("sends a socket that asked for rows only the newest rows, on the answer and on every later push, until it asks for the whole thread", async () => {
    const assistant = new FakeThreads();
    assistant.nova.snapshotValue.messages.push(
      { id: "nova-u2", role: "user", text: "and milk", at: 2 },
      { id: "nova-a3", role: "assistant", text: "added", at: 3 },
    );
    const h = harness({ assistant });
    pair(h);
    h.session.receive({ t: "assistant.get", agent: "nova", rows: 2 });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toMatchObject({
      t: "assistant.snapshot",
      agent: "nova",
      snapshot: { older: 1, messages: [{ id: "nova-u2" }, { id: "nova-a3" }] },
    });
    h.session.sendAssistant({
      t: "assistant.snapshot",
      agent: "nova",
      snapshot: assistant.nova.snapshotValue,
    });
    expect(h.sink.last()).toMatchObject({
      snapshot: { older: 1, messages: [{ id: "nova-u2" }, { id: "nova-a3" }] },
    });
    // A window that covers the thread sends it as it is.
    h.session.receive({ t: "assistant.get", agent: "nova", rows: 400 });
    await h.sink.sentCount(7);
    expect(h.sink.last()).toEqual({
      t: "assistant.snapshot",
      agent: "nova",
      snapshot: assistant.nova.snapshotValue,
    });
    h.session.receive({ t: "assistant.get", agent: "nova", rows: 1 });
    await h.sink.sentCount(8);
    h.session.receive({ t: "assistant.get", agent: "nova" });
    await h.sink.sentCount(9);
    h.session.sendAssistant({
      t: "assistant.snapshot",
      agent: "nova",
      snapshot: assistant.nova.snapshotValue,
    });
    expect(h.sink.last()).toEqual({
      t: "assistant.snapshot",
      agent: "nova",
      snapshot: assistant.nova.snapshotValue,
    });
  });

  it("answers assistant.get for an unknown agent empty and follows nothing; without an agent on a host with no threads, says nothing", async () => {
    const h = harness({ assistant: new FakeThreads() });
    pair(h);
    h.session.receive({ t: "assistant.get", agent: "eva" });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toEqual({
      t: "assistant.snapshot",
      agent: "eva",
      snapshot: { rev: 0, messages: [], busy: false, sessionId: "" },
    });
    expect(h.session.isFollowingAssistant("eva")).toBe(false);
    const bare = harness();
    pair(bare);
    const before = bare.sink.sent.length;
    bare.session.receive({ t: "assistant.get" });
    expect(bare.sink.sent).toHaveLength(before);
    bare.session.receive({ t: "assistant.get", agent: "astra" });
    expect(bare.sink.last()).toEqual({
      t: "assistant.snapshot",
      agent: "astra",
      snapshot: { rev: 0, messages: [], busy: false, sessionId: "" },
    });
  });

  it("lists the agents in registry order with their scope, status and last reply, and none on a host without threads", async () => {
    const h = harness({ assistant: new FakeThreads() });
    pair(h);
    h.session.receive({ t: "assistant.agents" });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toEqual({
      t: "assistant.agents",
      agents: [
        {
          id: "astra",
          title: "Astra",
          scope: "Astra scope",
          status: "idle",
          lastReply: { text: "hi from Astra", at: 1 },
        },
        {
          id: "nova",
          title: "Nova",
          scope: "Nova scope",
          status: "idle",
          lastReply: { text: "hi from Nova", at: 1 },
        },
      ],
    });
    const bare = harness();
    pair(bare);
    bare.session.receive({ t: "assistant.agents" });
    expect(bare.sink.last()).toEqual({ t: "assistant.agents", agents: [] });
  });

  it("hands assistant.turn to the named agent (the default when absent) and acks, passing its launch failure through as a nack", async () => {
    const assistant = new FakeThreads();
    const h = harness({ assistant });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "t1",
      cmd: { kind: "assistant.turn", text: "what did the run do?" },
    });
    h.session.receive({
      t: "cmd",
      id: "t2",
      cmd: { kind: "assistant.turn", agent: "nova", text: "fail" },
    });
    h.session.receive({
      t: "cmd",
      id: "t3",
      cmd: { kind: "assistant.turn", agent: "nova", text: "dinner?" },
    });
    await h.sink.sentCount(7);
    expect(assistant.astra.turns).toEqual(["what did the run do?"]);
    expect(assistant.nova.turns).toEqual(["dinner?"]);
    expect(h.sink.sent.slice(-3)).toEqual([
      { t: "ack", id: "t1" },
      {
        t: "nack",
        id: "t2",
        error: { code: "agent_launch_failed", message: "Nova did not come up" },
      },
      { t: "ack", id: "t3" },
    ]);
  });

  it("nacks assistant.turn and assistant.signin for an unknown agent as agent_not_found", async () => {
    const h = harness({ assistant: new FakeThreads() });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "t1",
      cmd: { kind: "assistant.turn", agent: "eva", text: "hello?" },
    });
    h.session.receive({
      t: "cmd",
      id: "s1",
      cmd: {
        kind: "assistant.signin",
        agent: "eva",
        messageId: "a1",
        url: "https://github.com/login",
        username: "u",
        password: "p",
      },
    });
    await h.sink.sentCount(6);
    expect(h.sink.sent.slice(-2)).toMatchObject([
      { t: "nack", id: "t1", error: { code: "agent_not_found" } },
      { t: "nack", id: "s1", error: { code: "agent_not_found" } },
    ]);
  });

  it("hands assistant.signin to the named agent, and nacks the tool's error as invalid_command", async () => {
    const assistant = new FakeThreads();
    const h = harness({ assistant });
    pair(h);
    const url = "https://github.com/login";
    h.session.receive({
      t: "cmd",
      id: "s1",
      cmd: {
        kind: "assistant.signin",
        agent: "nova",
        messageId: "a1",
        url,
        username: "isaac",
        password: "pw",
      },
    });
    h.session.receive({
      t: "cmd",
      id: "s2",
      cmd: { kind: "assistant.signin", messageId: "a1", url, username: "isaac", password: "wrong" },
    });
    await h.sink.sentCount(6);
    expect(assistant.nova.signins).toEqual([["a1", url, "isaac", "pw"]]);
    expect(assistant.astra.signins).toEqual([]);
    expect(h.sink.sent.slice(-2)).toEqual([
      { t: "ack", id: "s1" },
      { t: "nack", id: "s2", error: { code: "invalid_command", message: "Incorrect password." } },
    ]);
  });

  it("hands assistant.ask.resolve to the named agent, acks an id no longer open, and nacks an unknown agent as invalid_command", async () => {
    const assistant = new FakeThreads();
    const h = harness({ assistant });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "r1",
      cmd: {
        kind: "assistant.ask.resolve",
        agent: "nova",
        id: "0a1b2c3d",
        how: "answered",
        answer: "Book it",
      },
    });
    h.session.receive({
      t: "cmd",
      id: "r2",
      cmd: { kind: "assistant.ask.resolve", agent: "astra", id: "00000000", how: "dismissed" },
    });
    h.session.receive({
      t: "cmd",
      id: "r3",
      cmd: { kind: "assistant.ask.resolve", agent: "ghost", id: "0a1b2c3d", how: "dismissed" },
    });
    await h.sink.sentCount(7);
    expect(assistant.nova.resolved).toEqual([["0a1b2c3d", "answered", "Book it"]]);
    expect(assistant.astra.resolved).toEqual([["00000000", "dismissed", undefined]]);
    expect(h.sink.sent.slice(-3)).toEqual([
      { t: "ack", id: "r1" },
      { t: "ack", id: "r2" },
      {
        t: "nack",
        id: "r3",
        error: { code: "invalid_command", message: "no assistant ghost on this host" },
      },
    ]);
  });

  it("nacks assistant.signin as agent_launch_failed on a host without threads", async () => {
    const h = harness();
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "s1",
      cmd: {
        kind: "assistant.signin",
        messageId: "a1",
        url: "https://github.com/login",
        username: "u",
        password: "p",
      },
    });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toMatchObject({
      t: "nack",
      id: "s1",
      error: { code: "agent_launch_failed" },
    });
  });

  it("hands assistant.configure to the host's threads, nacks what the registry refuses and a host that cannot write it", async () => {
    const set: unknown[] = [];
    const assistant = Object.assign(new FakeThreads(), {
      configure: (agent: string, change: AssistantConfigChange) => {
        set.push([agent, change.model, change.liveVoice]);
        return agent === "ghost"
          ? Promise.reject(
              new AckFailure({ code: "invalid_command", message: "no assistant ghost" }),
            )
          : Promise.resolve();
      },
    });
    const h = harness({ assistant });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "m1",
      cmd: { kind: "assistant.configure", agent: "nova", model: "anthropic/claude-opus-5-5:high" },
    });
    h.session.receive({
      t: "cmd",
      id: "m2",
      cmd: { kind: "assistant.configure", agent: "ghost", model: "a/b" },
    });
    h.session.receive({
      t: "cmd",
      id: "m4",
      cmd: { kind: "assistant.configure", agent: "nova", liveVoice: null },
    });
    await h.sink.sentCount(7);
    expect(set).toEqual([
      ["nova", "anthropic/claude-opus-5-5:high", undefined],
      ["ghost", "a/b", undefined],
      ["nova", undefined, null],
    ]);
    expect(h.sink.sent.slice(-3)).toEqual([
      { t: "ack", id: "m1" },
      { t: "nack", id: "m2", error: { code: "invalid_command", message: "no assistant ghost" } },
      { t: "ack", id: "m4" },
    ]);
    const bare = harness({ assistant: new FakeThreads() });
    pair(bare);
    bare.session.receive({
      t: "cmd",
      id: "m3",
      cmd: { kind: "assistant.configure", agent: "nova", model: "a/b" },
    });
    await bare.sink.sentCount(5);
    expect(bare.sink.last()).toMatchObject({
      t: "nack",
      id: "m3",
      error: { code: "invalid_command", message: "this host cannot change assistants" },
    });
  });

  it("hands assistant.create to the host's threads with its start flag, and nacks where the host cannot add assistants", async () => {
    const created: unknown[] = [];
    const assistant = Object.assign(new FakeThreads(), {
      create: (input: { title: string }, start: boolean) => {
        created.push([input, start]);
        return input.title === "Nova"
          ? Promise.reject(
              new AckFailure({
                code: "invalid_command",
                message: "an assistant called Nova already exists",
              }),
            )
          : Promise.resolve({ id: "vega", title: input.title });
      },
    });
    const h = harness({ assistant });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "c1",
      cmd: { kind: "assistant.create", title: "Vega", scope: "Driving", start: true },
    });
    h.session.receive({
      t: "cmd",
      id: "c2",
      cmd: { kind: "assistant.create", id: "nova2", title: "Nova" },
    });
    await h.sink.sentCount(6);
    expect(created).toEqual([
      [{ title: "Vega", scope: "Driving" }, true],
      [{ title: "Nova", id: "nova2" }, false],
    ]);
    expect(h.sink.sent.slice(-2)).toEqual([
      { t: "ack", id: "c1" },
      {
        t: "nack",
        id: "c2",
        error: { code: "invalid_command", message: "an assistant called Nova already exists" },
      },
    ]);
    const bare = harness({ assistant: new FakeThreads() });
    pair(bare);
    bare.session.receive({ t: "cmd", id: "c3", cmd: { kind: "assistant.create", title: "Vega" } });
    await bare.sink.sentCount(5);
    expect(bare.sink.last()).toMatchObject({
      t: "nack",
      id: "c3",
      error: { code: "invalid_command", message: "this host cannot add assistants" },
    });
  });

  it("passes assistant.turn images through, and nacks a turn with neither text nor images as invalid_command", async () => {
    const assistant = new FakeThreads();
    const h = harness({ assistant });
    pair(h);
    const image = { mimeType: "image/png" as const, data: "AAAA" };
    h.session.receive({
      t: "cmd",
      id: "t1",
      cmd: { kind: "assistant.turn", text: "", images: [image] },
    });
    h.session.receive({ t: "cmd", id: "t2", cmd: { kind: "assistant.turn", text: "" } });
    await h.sink.sentCount(6);
    expect(assistant.astra.turns).toEqual([""]);
    expect(assistant.astra.turnImages).toEqual([[image]]);
    expect(h.sink.sent.slice(-2)).toMatchObject([
      { t: "ack", id: "t1" },
      { t: "nack", id: "t2", error: { code: "invalid_command" } },
    ]);
  });

  it("nacks assistant.turn as agent_launch_failed on a host without threads", async () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "cmd", id: "t1", cmd: { kind: "assistant.turn", text: "hello?" } });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toMatchObject({
      t: "nack",
      id: "t1",
      error: { code: "agent_launch_failed" },
    });
  });
});

describe("AgentsDeltaTracker", () => {
  it("emits upserts for changed sessions, removes for missing ids, and bumps rev", () => {
    const tracker = new AgentsDeltaTracker();
    const a: AgentSession = {
      id: "a",
      provider: "omp",
      title: "a",
      projectPath: "/a",
      status: "idle",
      lastActivity: "",
      lastActivityAt: 1,
      canRespond: true,
    };
    const b: AgentSession = { ...a, id: "b" };
    tracker.seed([a, b]);
    expect(tracker.apply([{ ...a, status: "working" }])).toEqual({
      t: "agents.delta",
      rev: 1,
      upsert: [{ ...a, status: "working" }],
      remove: ["b"],
    });
    expect(tracker.apply([{ ...a, status: "working" }])).toEqual({ t: "agents.delta", rev: 2 });
  });

  it("treats a model or thinking-level change as an upsert", () => {
    const tracker = new AgentsDeltaTracker();
    const a: AgentSession = {
      id: "a",
      provider: "omp",
      title: "a",
      projectPath: "/a",
      status: "idle",
      lastActivity: "",
      lastActivityAt: 1,
      canRespond: true,
      model: "M",
      thinkingLevel: "medium",
    };
    tracker.seed([a]);
    expect(tracker.apply([{ ...a, thinkingLevel: "low" }])).toEqual({
      t: "agents.delta",
      rev: 1,
      upsert: [{ ...a, thinkingLevel: "low" }],
    });
    expect(tracker.apply([{ ...a, thinkingLevel: "low", model: "N" }])).toEqual({
      t: "agents.delta",
      rev: 2,
      upsert: [{ ...a, thinkingLevel: "low", model: "N" }],
    });
  });
});

describe("boards", () => {
  it("board.subscribe answers a snapshot and only subscribed sockets get deltas; board.get re-sends the snapshot", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-boards-"));
    try {
      const boards = new FileBoardStore(dir, () => undefined, null);
      const first = await boards.put("ops", { title: "Ops" });
      // Each harness has its own pairing coordinator, so both phones pair independently.
      const subscribed = harness({ boards });
      pair(subscribed);
      const other = harness({ boards });
      pair(other);
      boards.onChange = (delta) => {
        subscribed.session.boardChanged(delta);
        other.session.boardChanged(delta);
      };
      subscribed.session.receive({ t: "board.subscribe" });
      expect(subscribed.sink.last()).toEqual({ t: "board.snapshot", rev: 1, boards: [first] });
      const otherSent = other.sink.sent.length;
      const next = await boards.apply("ops", [
        { op: "upsert", id: "a", spec: { widget: "divider" } },
      ]);
      expect(subscribed.sink.last()).toEqual({ t: "board.delta", rev: 2, board: next });
      expect(other.sink.sent).toHaveLength(otherSent);
      other.session.receive({ t: "board.get" });
      expect(other.sink.last()).toEqual({ t: "board.snapshot", rev: 2, boards: [next] });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("a host without boards answers subscribe with an empty snapshot", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "board.subscribe" });
    expect(h.sink.last()).toEqual({ t: "board.snapshot", rev: 0, boards: [] });
  });
});

describe("query", () => {
  it("a host with query tools says so on welcome and answers query.req with the caller's device id", async () => {
    const asked: [string, unknown, string][] = [];
    const h = harness({
      query: {
        run: (tool, args, caller) => {
          asked.push([tool, args, caller]);
          return Promise.resolve({ ok: true, data: { total: 3 } });
        },
      },
    });
    pair(h);
    expect(h.sink.last()).toMatchObject({ t: "welcome", features: ["query"] });
    h.session.receive({ t: "query.req", rid: "r1", tool: "work_items", args: { limit: 5 } });
    await Promise.resolve();
    expect(asked).toEqual([["work_items", { limit: 5 }, "phone-1"]]);
    expect(h.sink.last()).toEqual({ t: "query.res", rid: "r1", ok: true, data: { total: 3 } });
  });

  it("a host without them leaves features out and refuses query.req", () => {
    const h = harness();
    pair(h);
    expect(h.sink.last()).not.toHaveProperty("features");
    h.session.receive({ t: "query.req", rid: "r2", tool: "jobs" });
    expect(h.sink.last()).toEqual({
      t: "query.res",
      rid: "r2",
      ok: false,
      error: "This host runs no queries.",
    });
  });
});

describe("tickets", () => {
  const fakeTickets = (writes: boolean) => {
    const asked: [string, string][] = [];
    const tickets: TicketsRelaying = {
      writes,
      onPush: null,
      handle: (deviceId, op) => {
        asked.push([deviceId, op.kind]);
        return Promise.resolve({ ok: true, rev: 3 });
      },
    };
    return { tickets, asked };
  };

  it("advertises tickets (and tickets.writes only when the gate is open) and answers tickets.req as this device", async () => {
    const read = fakeTickets(false);
    const h = harness({ tickets: read.tickets });
    pair(h);
    expect(h.sink.last()).toMatchObject({ t: "welcome", features: ["tickets"] });
    h.session.receive({ t: "tickets.req", rid: "t1", op: { kind: "board" } });
    await Promise.resolve();
    expect(read.asked).toEqual([["phone-1", "board"]]);
    expect(h.sink.last()).toEqual({ t: "tickets.res", rid: "t1", ok: true, rev: 3 });
    const writes = harness({ tickets: fakeTickets(true).tickets });
    pair(writes);
    expect(writes.sink.last()).toMatchObject({ t: "welcome", features: ["tickets", "tickets.writes"] });
  });

  it("advertises reviews.actions only with the gate open and Reviews running, and hands PR ops the device id", async () => {
    const devices: string[] = [];
    const reviews: ReviewsRelaying = {
      handle: (_op, deviceId) => {
        devices.push(deviceId);
        return Promise.resolve({ ok: false, refused: { code: "writesOff", message: "off" } });
      },
      openMedia: () => null,
      observe: () => undefined,
    };
    const open = harness({ tickets: fakeTickets(true).tickets, reviews });
    pair(open);
    expect(open.sink.last()).toMatchObject({ t: "welcome", features: expect.arrayContaining(["tickets", "tickets.writes", "reviews.actions"]) });
    const sent = open.sink.sent.length;
    const mutation = { kind: "comment" as const, repo: "o/r", number: 1, body: "hi" };
    open.session.receive({ t: "reviews.req", rid: "p1", op: { kind: "prPrepare", login: "webdevike", mutation } });
    await open.sink.sentCount(sent + 1);
    expect(devices).toEqual(["phone-1"]);
    expect(open.sink.last()).toEqual({ t: "reviews.res", rid: "p1", ok: false, refused: { code: "writesOff", message: "off" } });
    const closed = harness({ tickets: fakeTickets(false).tickets, reviews });
    pair(closed);
    expect(closed.sink.last()).toMatchObject({ t: "welcome", features: expect.not.arrayContaining(["reviews.actions"]) });
  });

  it("only a socket that subscribed wants pushes, until it unsubscribes", async () => {
    const { tickets } = fakeTickets(false);
    const subscribed = harness({ tickets });
    const other = harness({ tickets });
    pair(subscribed);
    pair(other, "desk-2");
    subscribed.session.receive({ t: "tickets.req", rid: "s1", op: { kind: "subscribe", on: true } });
    other.session.receive({ t: "tickets.req", rid: "b1", op: { kind: "board" } });
    await Promise.resolve();
    expect(subscribed.session.wantsTickets()).toBe(true);
    expect(other.session.wantsTickets()).toBe(false);
    subscribed.session.receive({ t: "tickets.req", rid: "s2", op: { kind: "subscribe", on: false } });
    expect(subscribed.session.wantsTickets()).toBe(false);
  });

  it("a host without tickets leaves the feature out and refuses tickets.req", () => {
    const h = harness();
    pair(h);
    expect(h.sink.last()).not.toHaveProperty("features");
    h.session.receive({ t: "tickets.req", rid: "t2", op: { kind: "board" } });
    expect(h.sink.last()).toEqual({ t: "tickets.res", rid: "t2", ok: false, error: "This host does not sync tickets." });
  });
});

describe("files presence", () => {
  it("says so on welcome, hands files.* to the service as this device, and drops the socket on disconnect", () => {
    const calls: unknown[] = [];
    const h = harness({
      files: {
        open: (client, paths) => calls.push(["open", client.device, client.deviceName, paths]),
        caret: (client, focus) => calls.push(["caret", client.device, focus]),
        saved: (path, hash) => calls.push(["saved", path, hash]),
        drop: (sink) => calls.push(["drop", sink === h.sink]),
      },
    });
    pair(h);
    expect(h.sink.last()).toMatchObject({ t: "welcome", features: ["files.presence"] });
    h.session.receive({ t: "files.open", paths: ["/Users/ike/Eva/a.md"] });
    h.session.receive({
      t: "files.caret",
      focus: { path: "/Users/ike/Eva/a.md", caret: { line: 3, column: 1 } },
    });
    h.session.receive({ t: "files.saved", path: "/Users/ike/Eva/a.md", hash: "abc" });
    h.session.handleDisconnect();
    expect(calls).toEqual([
      ["open", "phone-1", "Isaac's iPhone", ["/Users/ike/Eva/a.md"]],
      ["caret", "phone-1", { path: "/Users/ike/Eva/a.md", caret: { line: 3, column: 1 } }],
      ["saved", "/Users/ike/Eva/a.md", "abc"],
      ["drop", true],
    ]);
  });
});

describe("remote control", () => {
  it("says so on welcome, registers this socket's desktop with where it connects from, and drops it on close", () => {
    const calls: unknown[] = [];
    const control = (address: string) =>
      harness({
        remoteAddress: address,
        control: {
          presence: (client, p) =>
            calls.push(["presence", client.device, client.loopback, p.name, p.idleMs]),
          result: (_sink, rid, result) => calls.push(["result", rid, result]),
          drop: () => calls.push(["drop"]),
        },
      });
    const local = control("127.0.0.1");
    pair(local, "relay-desktop");
    expect(local.sink.last()).toMatchObject({ t: "welcome", features: ["control"] });
    const presence = {
      t: "control.presence",
      name: "Isaacs-Mac-mini",
      instance: "stable",
      idleMs: 40,
      page: "chat",
      focused: true,
      remote: false,
    } as const;
    local.session.receive(presence);
    local.session.receive({
      t: "control.res",
      rid: "ctl-1",
      result: { ok: true, value: { text: "hi" } },
    });
    local.session.handleDisconnect();
    const lan = control("192.168.1.20");
    pair(lan, "relay-desktop-book");
    lan.session.receive({ ...presence, name: "Isaacs-MacBook-Pro" });
    expect(calls).toEqual([
      ["presence", "relay-desktop", true, "Isaacs-Mac-mini", 40],
      ["result", "ctl-1", { ok: true, value: { text: "hi" } }],
      ["drop"],
      ["presence", "relay-desktop-book", false, "Isaacs-MacBook-Pro", 40],
    ]);
  });

  it("closes a client that sends control.req: only the host asks a desktop to act", () => {
    const h = harness({
      control: { presence: () => undefined, result: () => undefined, drop: () => undefined },
    });
    pair(h);
    h.session.receiveRaw(
      JSON.stringify({
        t: "control.req",
        rid: "r1",
        action: "settings.set",
        params: { key: "theme.mode", value: "light" },
      }),
    );
    expect(h.sink.last()).toMatchObject({ t: "error", code: "protocol" });
    expect(h.sink.closed).toBe(true);
  });
});

describe("vnc", () => {
  it("hands an authenticated device a ticket while Screen Sharing is up", async () => {
    const asked: string[] = [];
    const h = harness({
      vnc: {
        open: (deviceId) => {
          asked.push(deviceId);
          return Promise.resolve("t1");
        },
      },
    });
    pair(h);
    const count = h.sink.sent.length;
    h.session.receive({ t: "vnc.open" });
    await h.sink.sentCount(count + 1);
    expect(h.sink.last()).toEqual({ t: "vnc.ticket", ticket: "t1" });
    expect(asked).toEqual(["phone-1"]);
  });

  it("answers unavailable when nothing listens on the VNC port", async () => {
    const h = harness();
    pair(h);
    const count = h.sink.sent.length;
    h.session.receive({ t: "vnc.open" });
    await h.sink.sentCount(count + 1);
    expect(h.sink.last()).toEqual({ t: "vnc.unavailable" });
  });

  it("refuses vnc.open before authentication", () => {
    let asked = false;
    const h = harness({
      vnc: {
        open: () => {
          asked = true;
          return Promise.resolve("t1");
        },
      },
    });
    h.session.receive({ t: "vnc.open" });
    expect(h.sink.last()).toEqual({ t: "error", code: "protocol", message: "expected hello" });
    expect(asked).toBe(false);
  });
});

describe("calls", () => {
  class FakeCalls implements CallRelaying {
    readonly received: { sink: FrameSink; message: CallClientMessage }[] = [];
    readonly dropped: FrameSink[] = [];
    receive(sink: FrameSink, message: CallClientMessage): void {
      this.received.push({ sink, message });
    }
    drop(sink: FrameSink): void {
      this.dropped.push(sink);
    }
    observe(): void {
      // Provider changes reach calls through the server, not the session.
    }
    warms = 0;
    warm(): void {
      this.warms += 1;
    }
  }

  it("warms the speech models when a phone opens an assistant's thread", () => {
    const calls = new FakeCalls();
    const empty: AssistantSnapshot = { rev: 0, messages: [], busy: false, sessionId: "" };
    const astra: AssistantThread = {
      id: "astra",
      title: "Astra",
      snapshot: () => Promise.resolve(empty),
      listing: () => Promise.resolve({ id: "astra", title: "Astra" }),
      turn: () => Promise.resolve(),
      say: () => Promise.resolve(),
      signin: () => Promise.resolve(),
      resolveAsk: () => false,
      addAsk: () => "0a1b2c3d",
      findAsk: () => undefined,
    };
    const assistant: AssistantRelaying = {
      threads: [astra],
      thread: (id) => (id === "astra" ? astra : undefined),
      agents: () => Promise.resolve([]),
      observe: () => undefined,
    };
    const h = harness({ calls, assistant });
    pair(h);
    h.session.receive({ t: "assistant.get", agent: "astra" });
    expect(calls.warms).toBe(1);
    h.session.receive({ t: "assistant.get", agent: "eva" });
    expect(calls.warms).toBe(1);
  });

  it("answers assistant.file.req from the assistants, and refuses it on a host without any", () => {
    const nova: AssistantThread = {
      id: "nova",
      title: "Nova",
      snapshot: () => Promise.resolve({ rev: 0, messages: [], busy: false, sessionId: "" }),
      listing: () => Promise.resolve({ id: "nova", title: "Nova" }),
      turn: () => Promise.resolve(),
      say: () => Promise.resolve(),
      signin: () => Promise.resolve(),
      resolveAsk: () => false,
      addAsk: () => "0a1b2c3d",
      findAsk: () => undefined,
    };
    const asked: unknown[] = [];
    const assistant: AssistantRelaying = {
      threads: [nova],
      thread: () => nova,
      agents: () => Promise.resolve([]),
      observe: () => undefined,
      file: (req) => {
        asked.push(req);
        return {
          ok: true,
          kind: "text",
          text: "You are Nova.",
          version: { mtimeMs: 1, size: 13, hash: "h" },
        };
      },
    };
    const h = harness({ assistant });
    pair(h);
    h.session.receive({
      t: "assistant.file.req",
      rid: "r1",
      agent: "nova",
      file: "prime",
      op: "read",
    });
    expect(asked).toHaveLength(1);
    expect(h.sink.last()).toEqual({
      t: "assistant.file.res",
      rid: "r1",
      ok: true,
      kind: "text",
      text: "You are Nova.",
      version: { mtimeMs: 1, size: 13, hash: "h" },
    });
    const bare = harness();
    pair(bare);
    bare.session.receive({
      t: "assistant.file.req",
      rid: "r2",
      agent: "nova",
      file: "thread",
      op: "read",
    });
    expect(bare.sink.last()).toMatchObject({
      t: "assistant.file.res",
      rid: "r2",
      ok: false,
      code: "invalid",
    });
  });

  it("hands every call frame to the calls with this socket's sink, and hangs up when the socket goes", () => {
    const calls = new FakeCalls();
    const h = harness({ calls });
    pair(h);
    const frames: CallClientMessage[] = [
      { t: "call.start", callId: "c1", agent: "astra" },
      { t: "call.audio", callId: "c1", pcm: "AAAA" },
      { t: "call.mute", callId: "c1", muted: true },
      { t: "call.end", callId: "c1" },
    ];
    for (const frame of frames) h.session.receive(frame);
    expect(calls.received.map((entry) => entry.message)).toEqual(frames);
    expect(calls.received.every((entry) => entry.sink === h.sink)).toBe(true);
    h.session.handleDisconnect();
    expect(calls.dropped).toEqual([h.sink]);
  });

  it("ends a call at once on a host that cannot take calls, and ignores its other frames", () => {
    const h = harness();
    pair(h);
    const before = h.sink.sent.length;
    h.session.receive({ t: "call.audio", callId: "c1", pcm: "AAAA" });
    expect(h.sink.sent).toHaveLength(before);
    h.session.receive({ t: "call.start", callId: "c1", agent: "astra" });
    expect(h.sink.last()).toEqual({
      t: "call.state",
      callId: "c1",
      agent: "astra",
      state: "ended",
      error: "This host cannot take calls",
    });
  });

  it("refuses call frames before authentication", () => {
    const calls = new FakeCalls();
    const h = harness({ calls });
    h.session.receive({ t: "call.start", callId: "c1", agent: "astra" });
    expect(calls.received).toEqual([]);
    expect(h.sink.last()).toMatchObject({ t: "error", code: "protocol" });
  });
});

describe("live calls", () => {
  it("hands live frames to the live calls with this socket's sink, and tells them when the socket goes", () => {
    const received: { sink: FrameSink; message: LiveClientMessage }[] = [];
    const dropped: FrameSink[] = [];
    const live: LiveRelaying = {
      receive: (sink, message) => received.push({ sink, message }),
      drop: (sink) => dropped.push(sink),
      observe: () => undefined,
    };
    const h = harness({ live });
    pair(h);
    const frames: LiveClientMessage[] = [
      { t: "live.start", callId: "l1", agent: "nova", sdp: "v=0" },
      { t: "live.end", callId: "l1" },
      { t: "live.resume", callId: "l1", agent: "nova" },
    ];
    for (const frame of frames) h.session.receive(frame);
    expect(received.map((entry) => entry.message)).toEqual(frames);
    expect(received.every((entry) => entry.sink === h.sink)).toBe(true);
    h.session.handleDisconnect();
    expect(dropped).toEqual([h.sink]);
  });

  it("sends the phone to the local call on a host without live calls", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "live.start", callId: "l1", agent: "nova", sdp: "v=0" });
    expect(h.sink.last()).toEqual({
      t: "live.state",
      callId: "l1",
      agent: "nova",
      state: "ended",
      error: "This host cannot take live calls",
      fallback: true,
    });
    h.session.receive({ t: "live.resume", callId: "l1", agent: "nova" });
    expect(h.sink.last()).toEqual({
      t: "live.state",
      callId: "l1",
      agent: "nova",
      state: "ended",
      error: "This host cannot take live calls",
    });
  });
});

describe("live canvas frames", () => {
  it("answers canvas.get with the host's rooms and canvas.open with a token or why not", () => {
    const opened: string[] = [];
    const canvas: CanvasRelaying = {
      snapshot: () => ({ t: "canvas.rooms", rev: 3, rooms: [] }),
      open: (slug, deviceId) => {
        opened.push(`${slug} ${deviceId}`);
        return slug === "live"
          ? {
              t: "canvas.access",
              slug,
              path: `/canvas/${slug}/?token=tok`,
              token: "tok",
              expiresAt: 5,
            }
          : { t: "canvas.unavailable", slug, reason: "The canvas session on Old has ended." };
      },
    };
    const h = harness({ canvas });
    pair(h);
    h.session.receive({ t: "canvas.get" });
    expect(h.sink.last()).toEqual({ t: "canvas.rooms", rev: 3, rooms: [] });
    h.session.receive({ t: "canvas.open", slug: "live" });
    expect(h.sink.last()).toEqual({
      t: "canvas.access",
      slug: "live",
      path: "/canvas/live/?token=tok",
      token: "tok",
      expiresAt: 5,
    });
    h.session.receive({ t: "canvas.open", slug: "old" });
    expect(h.sink.last()).toEqual({
      t: "canvas.unavailable",
      slug: "old",
      reason: "The canvas session on Old has ended.",
    });
    expect(opened).toEqual(["live phone-1", "old phone-1"]);
  });

  it("answers no rooms and unavailable on a host without live canvas", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "canvas.get" });
    expect(h.sink.last()).toEqual({ t: "canvas.rooms", rev: 0, rooms: [] });
    h.session.receive({ t: "canvas.open", slug: "x" });
    expect(h.sink.last()).toMatchObject({ t: "canvas.unavailable", slug: "x" });
  });
});

describe("session files", () => {
  const sessionFiles = {
    list: () => [
      { dir: "-Eva", name: "a_1.jsonl", size: 3, mtime: 5 },
      { profile: "work", dir: "-Eva", name: "b_2.jsonl", size: 1, mtime: 4 },
    ],
    read: (profile: string | undefined, dir: string, name: string, offset: number) =>
      dir === "-Eva" && name === (profile === "work" ? "b_2.jsonl" : "a_1.jsonl")
        ? { data: "YWI=", size: 3 + offset }
        : null,
    blob: (hash: string) => (hash === "h" ? { mime: "image/png", data: "eA==" } : null),
    fileForSessionId: (id: string) =>
      ({
        "1": { path: "/omp/agent/sessions/-Eva/a_1.jsonl" },
        "2": { profile: "work", path: "/omp/profiles/work/agent/sessions/-Eva/b_2.jsonl" },
      })[id] ?? null,
  } as unknown as SessionFiles;

  it("answers list, read and blob requests for an authenticated device", () => {
    const h = harness({ sessionFiles });
    pair(h);
    h.session.receive({ t: "sessions.list" });
    expect(h.sink.last()).toMatchObject({
      t: "sessions.list",
      files: [
        { dir: "-Eva", name: "a_1.jsonl" },
        { profile: "work", name: "b_2.jsonl" },
      ],
    });
    h.session.receive({ t: "session.read", dir: "-Eva", name: "a_1.jsonl", offset: 1 });
    expect(h.sink.last()).toEqual({
      t: "session.chunk",
      dir: "-Eva",
      name: "a_1.jsonl",
      offset: 1,
      data: "YWI=",
      size: 4,
    });
    h.session.receive({
      t: "session.read",
      profile: "work",
      dir: "-Eva",
      name: "b_2.jsonl",
      offset: 0,
    });
    expect(h.sink.last()).toEqual({
      t: "session.chunk",
      profile: "work",
      dir: "-Eva",
      name: "b_2.jsonl",
      offset: 0,
      data: "YWI=",
      size: 3,
    });
    h.session.receive({ t: "session.read", dir: "..", name: "x.jsonl", offset: 0 });
    expect(h.sink.last()).toEqual({
      t: "session.chunk",
      dir: "..",
      name: "x.jsonl",
      offset: 0,
      data: null,
      size: 0,
    });
    h.session.receive({ t: "blob.read", hash: "h" });
    expect(h.sink.last()).toEqual({ t: "blob.data", hash: "h", mime: "image/png", data: "eA==" });
  });

  it("resumes agent.start {resume} from the session's file in its own profile, and refuses an unknown id", async () => {
    const agents = new FakeProvider();
    const h = harness({ agents, sessionFiles });
    pair(h);
    h.session.receive({
      t: "cmd",
      id: "r1",
      cmd: { kind: "agent.start", resume: "1", profile: "work" },
    });
    await h.sink.sentCount(5);
    expect(h.sink.last()).toEqual({ t: "ack", id: "r1" });
    agents.join("1");
    await h.sink.sentCount(6);
    expect(h.sink.last()).toEqual({ t: "agent.started", id: "r1", sessionId: "1" });
    h.session.receive({ t: "cmd", id: "r2", cmd: { kind: "agent.start", resume: "2" } });
    h.session.receive({ t: "cmd", id: "r3", cmd: { kind: "agent.start", resume: "nope" } });
    await h.sink.sentCount(8);
    expect(agents.launched).toEqual([
      [undefined, undefined, undefined, "/omp/agent/sessions/-Eva/a_1.jsonl"],
      [undefined, undefined, "work", "/omp/profiles/work/agent/sessions/-Eva/b_2.jsonl"],
    ]);
    const answers = h.sink.sent.slice(-2);
    expect(answers).toContainEqual({ t: "ack", id: "r2" });
    expect(answers.find((m) => m.t === "nack")).toMatchObject({
      id: "r3",
      error: { code: "agent_not_found" },
    });
  });

  it("refuses them before authentication", () => {
    const h = harness({ sessionFiles });
    h.session.receive({ t: "sessions.list" });
    expect(h.sink.sent.some((m) => m.t === "sessions.list")).toBe(false);
    expect(h.sink.last()).toMatchObject({ t: "error", code: "protocol" });
    expect(h.sink.closed).toBe(true);
  });
});

describe("studio", () => {
  it("answers studio.list with the state and studio.req with studio.res under the same rid, round-tripping a job", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-session-studio-"));
    try {
      const studio = studioHarness(dir);
      const h = harness({ studio: studio.service });
      pair(h);
      await studio.service.handle({ kind: "refresh" });
      h.session.receive({ t: "studio.list" });
      expect(h.sink.last()).toEqual({ t: "studio.state", ...studio.service.state() });
      expect(studio.service.state().backends.map((backend) => backend.id)).toEqual([
        "ltx",
        "codex-image",
        "codex-edit",
        "moss",
        "kontext",
        "comfyui",
        "comfyui-video",
        "sam",
        "crop",
        "higgsfield",
        "openrouter-image",
      ]);

      const sent = h.sink.sent.length;
      h.session.receive({
        t: "studio.req",
        rid: "r1",
        op: { kind: "create", spec: ltxSpec(), origin: "phone" },
      });
      await h.sink.sentCount(sent + 1);
      const answer = h.sink.last();
      if (answer.t !== "studio.res") throw new Error(`expected studio.res, got ${answer.t}`);
      expect(answer).toMatchObject({
        rid: "r1",
        ok: true,
        job: { state: "running", spec: { prompt: "a fox in snow" } },
      });
      // The job's own frames go to every device through the service's broadcast.
      expect(studio.sent).toContainEqual({ t: "studio.job", job: answer.job });

      h.session.receive({
        t: "studio.req",
        rid: "r2",
        op: { kind: "delete", id: answer.job?.id ?? "" },
      });
      await h.sink.sentCount(sent + 2);
      expect(h.sink.last()).toEqual({
        t: "studio.res",
        rid: "r2",
        ok: false,
        error: "Cancel the job before deleting it",
      });
      studio.service.stop();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("answers empty and refuses requests on a host without Studio", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "studio.list" });
    expect(h.sink.last()).toEqual({
      t: "studio.state",
      jobs: [],
      uploads: [],
      backends: [],
      projects: [],
      references: [],
    });
    h.session.receive({ t: "studio.req", rid: "r9", op: { kind: "refresh" } });
    expect(h.sink.last()).toEqual({
      t: "studio.res",
      rid: "r9",
      ok: false,
      error: "This host runs no Studio.",
    });
  });
});

describe("reviews", () => {
  it("answers reviews.req with reviews.res under the same rid, success or refusal", async () => {
    const ops: unknown[] = [];
    const reviews: ReviewsRelaying = {
      handle: (op) => {
        ops.push(op);
        return Promise.resolve(
          op.kind === "done"
            ? { ok: true, done: { [op.url]: op.updatedAt } }
            : { ok: false, error: "gh pr view failed" },
        );
      },
      openMedia: () => null,
      observe: () => undefined,
    };
    const h = harness({ reviews });
    pair(h);
    const sent = h.sink.sent.length;
    h.session.receive({
      t: "reviews.req",
      rid: "q1",
      op: { kind: "done", url: "https://github.com/o/r/pull/1", updatedAt: 5, done: true },
    });
    await h.sink.sentCount(sent + 1);
    expect(h.sink.last()).toEqual({
      t: "reviews.res",
      rid: "q1",
      ok: true,
      done: { "https://github.com/o/r/pull/1": 5 },
    });
    h.session.receive({ t: "reviews.req", rid: "q2", op: { kind: "pr", repo: "o/r", number: 1 } });
    await h.sink.sentCount(sent + 2);
    expect(h.sink.last()).toEqual({
      t: "reviews.res",
      rid: "q2",
      ok: false,
      error: "gh pr view failed",
    });
    expect(ops).toHaveLength(2);
  });

  it("refuses requests on a host without Reviews", () => {
    const h = harness();
    pair(h);
    h.session.receive({ t: "reviews.req", rid: "r9", op: { kind: "queue", refresh: false } });
    expect(h.sink.last()).toEqual({
      t: "reviews.res",
      rid: "r9",
      ok: false,
      error: "This host runs no Reviews.",
    });
  });
});

// Astra 6c / Sol B2 tail: a turn written to a managed lane whose admission omp never confirmed reaches
// the phone as `turn_unknown` with its clientId, and lands once however often it is sent again.
describe("assistant.turn whose outcome is unknown", () => {
  /** A real `AssistantService` on a managed lane whose `submit` the test settles. */
  function managedNova() {
    const submits: { text: string; images: number }[] = [];
    let settle: { resolve: () => void; reject: (error: unknown) => void } | null = null;
    const lanes: AssistantLaneHooks = {
      managed: () => true,
      sessionOf: () => "nova-child",
      record: () => null,
      submit: (_id, text, _kind, images) => {
        submits.push({ text, images: images?.length ?? 0 });
        // eslint-disable-next-line @typescript-eslint/no-invalid-void-type -- Promise<void> resolver
        const { promise, resolve, reject } = Promise.withResolvers<void>();
        settle = { resolve, reject };
        return promise;
      },
      close: () => Promise.resolve(),
      flipping: () => false,
      everManaged: () => false,
      wouldWait: () => false,
      free: () => false,
    };
    // `turn` reaches only the agent, its lane hooks and the log; the rest of the thread is not under test.
    const nova = new AssistantService({ agent: { id: "nova", title: "Nova" }, lanes, log: () => undefined } as unknown as AssistantServiceDeps);
    const assistant: AssistantRelaying = {
      threads: [nova],
      thread: (id) => (id === undefined || id === "nova" ? nova : undefined),
      agents: () => Promise.resolve([]),
      observe: () => undefined,
    };
    return {
      assistant,
      submits,
      settle: (outcome: "unknown" | "refused" | "taken") => {
        const pending = settle;
        settle = null;
        if (pending === null) throw new Error("no submit in flight");
        if (outcome === "taken") pending.resolve();
        else if (outcome === "unknown") pending.reject(new IndeterminateAck({ code: "agent_cannot_respond", message: "Nova did not confirm it in time; check the thread" }));
        else pending.reject(new AckFailure({ code: "agent_cannot_respond", message: "Nova is switching over; nothing was sent" }));
      },
    };
  }

  const image: AgentImage = { mimeType: "image/png", data: "iVBORw0KGgo=" };
  const turn = (clientId: string): ClientMessage => ({
    t: "cmd",
    id: `turn-${clientId}`,
    cmd: { kind: "assistant.turn", agent: "nova", text: "ship it", images: [image], clientId },
  });
  const nacks = (h: Harness): ServerMessage[] => h.sink.sent.filter((message) => message.t === "nack" || message.t === "ack");
  const unknown = { t: "nack", id: "turn-c1", error: { code: "turn_unknown", message: "Nova did not confirm it in time; check the thread", clientId: "c1" } };

  it("nacks turn_unknown with the clientId, not agent_cannot_respond", async () => {
    const nova = managedNova();
    const h = harness({ assistant: nova.assistant });
    pair(h);
    const before = h.sink.sent.length;
    h.session.receive(turn("c1"));
    await Promise.resolve();
    nova.settle("unknown");
    await h.sink.sentCount(before + 1);
    expect(h.sink.last()).toEqual(unknown);
    expect(nova.submits).toEqual([{ text: "ship it", images: 1 }]);
  });

  it("a definite refusal before omp had it stays agent_cannot_respond (the phone gives the draft back)", async () => {
    const nova = managedNova();
    const h = harness({ assistant: nova.assistant });
    pair(h);
    const before = h.sink.sent.length;
    h.session.receive(turn("c2"));
    await Promise.resolve();
    nova.settle("refused");
    await h.sink.sentCount(before + 1);
    expect(h.sink.last()).toEqual({ t: "nack", id: "turn-c2", error: { code: "agent_cannot_respond", message: "Nova is switching over; nothing was sent" } });
  });

  it("a second tap, a reconnect's replay and a second device get the same unknown and deliver once", async () => {
    const nova = managedNova();
    const dedup = new CommandDedupStore();
    const phone = harness({ assistant: nova.assistant, dedup });
    pair(phone, "phone-1");
    const before = phone.sink.sent.length;
    // Second tap while the first is still out: the same id waits on the first.
    phone.session.receive(turn("c1"));
    phone.session.receive(turn("c1"));
    await Promise.resolve();
    nova.settle("unknown");
    await phone.sink.sentCount(before + 2);
    expect(nacks(phone)).toEqual([unknown, unknown]);

    // The socket drops before the phone heard it; the welcome replays the same command id.
    const reconnected = harness({ assistant: nova.assistant, dedup });
    pair(reconnected, "phone-1");
    reconnected.session.receive(turn("c1"));
    await Promise.resolve();
    expect(nacks(reconnected)).toEqual([unknown]);

    // Another device sending that turn (its dedup is per device): the thread's clientId answers it.
    const ipad = harness({ assistant: nova.assistant, dedup });
    pair(ipad, "ipad-1");
    const ipadBefore = ipad.sink.sent.length;
    ipad.session.receive(turn("c1"));
    await ipad.sink.sentCount(ipadBefore + 1);
    expect(nacks(ipad)).toEqual([unknown]);

    expect(nova.submits).toHaveLength(1);
  });

  it("a late success of the same turn still lands it once: a send after it acks without delivering again", async () => {
    const nova = managedNova();
    const h = harness({ assistant: nova.assistant });
    pair(h);
    const before = h.sink.sent.length;
    h.session.receive(turn("c3"));
    await Promise.resolve();
    nova.settle("taken");
    await h.sink.sentCount(before + 1);
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-c3" });
    const other = harness({ assistant: nova.assistant });
    pair(other, "phone-2");
    const otherBefore = other.sink.sent.length;
    other.session.receive(turn("c3"));
    await other.sink.sentCount(otherBefore + 1);
    expect(other.sink.last()).toEqual({ t: "ack", id: "turn-c3" });
    expect(nova.submits).toHaveLength(1);
  });
});

// r7 contract 4 (Sol B2 / Astra 3a): the phone's real command queue sends a turn whose ack it never heard
// again after the host was replaced (fresh dedup, thread memory and receipt store on the same file).
// A managed lane answers it from the durable receipt and never hands it to the child a second time.
describe("managed turn receipts across a host replacement", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const receiptsPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "relay-receipts-"));
    dirs.push(dir);
    return join(dir, "omp-lanes", "turn-receipts.jsonl");
  };

  /** One host process: a paired session over a fresh thread, dedup and receipt store; `submits` counts what reached the child across processes. */
  function host(path: string, submits: string[], outcome: "taken" | "hang" | "refused" = "taken"): Harness {
    const lanes: AssistantLaneHooks = {
      managed: () => true,
      sessionOf: () => "nova-child",
      record: () => null,
      submit: (_id, text) => {
        submits.push(text);
        if (outcome === "taken") return Promise.resolve();
        if (outcome === "refused") return Promise.reject(new AckFailure({ code: "agent_cannot_respond", message: "Nova is still working on your last message; send this once it replies" }));
        return new Promise<void>(() => undefined);
      },
      close: () => Promise.resolve(),
      flipping: () => false,
      everManaged: () => false,
      wouldWait: () => false,
      free: () => false,
    };
    const nova = new AssistantService({ agent: { id: "nova", title: "Nova" }, lanes, receipts: new TurnReceipts(path), log: () => undefined } as unknown as AssistantServiceDeps);
    const assistant: AssistantRelaying = {
      threads: [nova],
      thread: (id) => (id === undefined || id === "nova" ? nova : undefined),
      agents: () => Promise.resolve([]),
      observe: () => undefined,
    };
    const h = harness({ assistant });
    pair(h);
    return h;
  }

  /** The phone's `send` to host `h`: every frame is kept in `frames` and handed to the host. */
  const wire = (h: Harness, frames: ClientMessage[]) => (message: ClientMessage): boolean => {
    frames.push(message);
    h.session.receive(message);
    return true;
  };
  const turnCmd = { kind: "assistant.turn", agent: "nova", text: "ship it", clientId: "c1" } as const;
  const cmds = (frames: ClientMessage[]): unknown[] => frames.map((frame) => (frame.t === "cmd" ? frame.cmd : frame.t));

  it("a turn the first host delivered but whose ack was lost is acked by the next host from its receipt, not delivered again", async () => {
    const path = receiptsPath();
    const submits: string[] = [];
    const frames: ClientMessage[] = [];
    const queue = new CommandQueue();
    const first = host(path, submits);
    const firstBefore = first.sink.sent.length;
    const sent = queue.enqueue(turnCmd, wire(first, frames));
    await first.sink.sentCount(firstBefore + 1);
    // The ack is written to a socket that dies before the phone reads it; then the host itself is replaced.
    expect(first.sink.last()).toEqual({ t: "ack", id: "turn-c1" });
    queue.onDisconnect();
    const second = host(path, submits);
    const secondBefore = second.sink.sent.length;
    queue.onReconnect(wire(second, frames));
    await second.sink.sentCount(secondBefore + 1);
    expect(second.sink.last()).toEqual({ t: "ack", id: "turn-c1" });
    queue.onAck("turn-c1");
    await expect(sent).resolves.toBeUndefined();
    expect(cmds(frames)).toEqual([turnCmd, { ...turnCmd, retry: true }]);
    expect(submits).toEqual(["ship it"]);
  });

  it("a turn written to the child when the first host died, outcome never recorded, is turn_unknown on the next host", async () => {
    const path = receiptsPath();
    const submits: string[] = [];
    const frames: ClientMessage[] = [];
    const queue = new CommandQueue();
    const first = host(path, submits, "hang");
    const sent = queue.enqueue(turnCmd, wire(first, frames));
    await Promise.resolve();
    expect(submits).toEqual(["ship it"]);
    queue.onDisconnect();
    const second = host(path, submits);
    const before = second.sink.sent.length;
    queue.onReconnect(wire(second, frames));
    await second.sink.sentCount(before + 1);
    const answer = second.sink.last();
    expect(answer).toMatchObject({ t: "nack", id: "turn-c1", error: { code: "turn_unknown", clientId: "c1" } });
    if (answer.t !== "nack") throw new Error("expected a nack");
    queue.onNack("turn-c1", answer.error);
    await expect(sent).rejects.toMatchObject({ code: "turn_unknown" });
    expect(submits).toEqual(["ship it"]);
  });

  it("a retry the host has no receipt for is turn_unknown and reaches no child; a retry after the in-memory ids are evicted is answered from the receipt", async () => {
    const path = receiptsPath();
    const submits: string[] = [];
    const h = host(path, submits);
    // The phone's command id for a turn is `turn-<clientId>` on every send, as `commandIdOf` names it.
    const frame = (clientId: string, retry?: true): ClientMessage => ({ t: "cmd", id: `turn-${clientId}`, cmd: { kind: "assistant.turn", agent: "nova", text: clientId, clientId, ...(retry === true ? { retry } : {}) } });
    let count = h.sink.sent.length;
    h.session.receive(frame("never", true));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: "turn_unknown", clientId: "never" } });
    // 257 turns push the first out of the thread's id map (256) and the device's command dedup (256).
    for (let index = 0; index <= 256; index += 1) {
      h.session.receive(frame(`k${String(index)}`));
      await h.sink.sentCount((count += 1));
    }
    expect(submits).toHaveLength(257);
    h.session.receive(frame("k0", true));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-k0" });
    expect(submits).toHaveLength(257);
    expect(submits).not.toContain("never");
  });

  it("a phone from before `retry` gets its sends again of a recorded turn answered from the receipt; only an unrecorded id is delivered, as before", async () => {
    const path = receiptsPath();
    const submits: string[] = [];
    const legacy = (clientId: string): ClientMessage => ({ t: "cmd", id: `turn-${clientId}`, cmd: { kind: "assistant.turn", agent: "nova", text: clientId, clientId } });
    const first = host(path, submits);
    let count = first.sink.sent.length;
    first.session.receive(legacy("old1"));
    await first.sink.sentCount(count + 1);
    const second = host(path, submits);
    count = second.sink.sent.length;
    second.session.receive(legacy("old1"));
    await second.sink.sentCount((count += 1));
    expect(second.sink.last()).toEqual({ t: "ack", id: "turn-old1" });
    second.session.receive(legacy("old2"));
    await second.sink.sentCount((count += 1));
    expect(submits).toEqual(["old1", "old2"]);
  });

  it("answers a retry of a refused turn with its refusal; a plain send of it again is a new attempt", async () => {
    const path = receiptsPath();
    const submits: string[] = [];
    const first = host(path, submits, "refused");
    let count = first.sink.sent.length;
    first.session.receive({ t: "cmd", id: "turn-c1", cmd: turnCmd });
    await first.sink.sentCount(count + 1);
    const refusal = { code: "agent_cannot_respond", message: "Nova is still working on your last message; send this once it replies" };
    expect(first.sink.last()).toEqual({ t: "nack", id: "turn-c1", error: refusal });
    const second = host(path, submits);
    count = second.sink.sent.length;
    second.session.receive({ t: "cmd", id: "turn-c1", cmd: { ...turnCmd, retry: true } });
    await second.sink.sentCount((count += 1));
    expect(second.sink.last()).toEqual({ t: "nack", id: "turn-c1", error: refusal });
    expect(submits).toHaveLength(1);
    second.session.receive({ t: "cmd", id: "turn-c1b", cmd: turnCmd });
    await second.sink.sentCount((count += 1));
    expect(second.sink.last()).toEqual({ t: "ack", id: "turn-c1b" });
    expect(submits).toHaveLength(2);
  });

  it("refuses a managed turn whose receipt cannot be written, with nothing sent", async () => {
    const dir = mkdtempSync(join(tmpdir(), "relay-receipts-"));
    dirs.push(dir);
    // The receipts' directory is a file: no line can be appended.
    writeFileSync(join(dir, "omp-lanes"), "");
    const submits: string[] = [];
    const h = host(join(dir, "omp-lanes", "turn-receipts.jsonl"), submits);
    const before = h.sink.sent.length;
    h.session.receive({ t: "cmd", id: "turn-c1", cmd: turnCmd });
    await h.sink.sentCount(before + 1);
    // r9 D2: a store that cannot be read (ENOTDIR here) refuses the managed turn before any receipt is attempted.
    expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: "agent_cannot_respond", message: "Nova cannot check whether it already has this message, so nothing was sent. The host's turn receipts need attention." } });
    expect(submits).toEqual([]);
  });

  it("leaves a lane that is not managed on its own path: `retry` is ignored and no receipt is written", async () => {
    const path = receiptsPath();
    const lanes: AssistantLaneHooks = {
      managed: () => false,
      sessionOf: () => null,
      record: () => null,
      submit: () => Promise.reject(new Error("not managed")),
      close: () => Promise.resolve(),
      // The herdr path's first refusal: proves the turn went the herdr way without a herdr fixture.
      flipping: () => true,
      everManaged: () => false,
      wouldWait: () => false,
      free: () => false,
    };
    const astra = new AssistantService({ agent: { id: "astra", title: "Astra" }, lanes, receipts: new TurnReceipts(path), log: () => undefined } as unknown as AssistantServiceDeps);
    await expect(astra.turn("hi", undefined, "c1", true)).rejects.toMatchObject({ error: { code: "agent_cannot_respond", message: "Astra is switching over; nothing was sent. Send again in a minute." } });
    expect(existsSync(path)).toBe(false);
  });

  // Astra 4: unknown is not definitely unwritten. A managed lane's untyped failure reaches every caller (phone, job line,
  // reaction, Catch Up) as `IndeterminateAck`, so none of them repeats or replaces it; its receipt answers a send again `turn_unknown`.
  it("takes a managed lane's untyped failure as unknown on every path, never as a refusal", async () => {
    const path = receiptsPath();
    const submitted: string[] = [];
    const lanes: AssistantLaneHooks = {
      managed: () => true,
      sessionOf: () => "nova-child",
      record: () => null,
      submit: (_id, text) => {
        submitted.push(text);
        return Promise.reject(new Error("write EPIPE"));
      },
      close: () => Promise.resolve(),
      flipping: () => false,
      everManaged: () => false,
      wouldWait: () => false,
      free: () => false,
    };
    const nova = new AssistantService({ agent: { id: "nova", title: "Nova" }, lanes, receipts: new TurnReceipts(path), log: () => undefined } as unknown as AssistantServiceDeps);
    await expect(nova.say("build done")).rejects.toBeInstanceOf(IndeterminateAck);
    await expect(nova.turn("reacted")).rejects.toBeInstanceOf(IndeterminateAck);
    await expect(nova.turn("ship it", undefined, "c1")).rejects.toBeInstanceOf(IndeterminateAck);
    expect(new TurnReceipts(path).get("nova", "c1")?.state).toBe("unknown");
    await expect(new AssistantService({ agent: { id: "nova", title: "Nova" }, lanes, receipts: new TurnReceipts(path), log: () => undefined } as unknown as AssistantServiceDeps).turn("ship it", undefined, "c1")).rejects.toBeInstanceOf(IndeterminateAck);
    expect(submitted).toHaveLength(3);
  });
});

// C4 (Sol r8 B1, Astra r8 (b)2): a receipt belongs to the operation, not to the lane's backend today. Polaris takes a turn
// on its managed lane, the phone never hears the ack, Polaris is backed out to herdr, and the host (or the thread, or
// only its in-memory ids) is replaced: every later send of that turn is answered from its receipt and reaches neither the
// managed lane again nor the herdr pane. A lane that was never managed keeps the herdr path as it is.
describe("C4: receipts answer a turn after its lane was switched back to herdr", () => {
  const dirs: string[] = [];
  afterEach(() => {
    for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
  });
  const receiptsPath = (): string => {
    const dir = mkdtempSync(join(tmpdir(), "relay-receipts-"));
    dirs.push(dir);
    return join(dir, "omp-lanes", "turn-receipts.jsonl");
  };

  /** Where Polaris runs, and every effect any of its threads ever had: `["omp", text]` reached its child, `["herdr", text]` its pane. */
  interface Polaris {
    managed: boolean;
    /** Its backout tombstone's stamp (`Lanes.everManaged` reads it), on `now`'s clock. */
    returnedAt: number | null;
    readonly now: () => number;
    readonly effects: ["omp" | "herdr", string][];
  }
  const polarisOn = (managed: boolean, formerly = false, now: () => number = Date.now): Polaris => ({ managed, returnedAt: formerly ? now() : null, now, effects: [] });
  /** The backout: the lane is herdr again, with its tombstone. */
  const backOut = (polaris: Polaris): void => {
    polaris.managed = false;
    polaris.returnedAt = polaris.now();
  };

  /** One Polaris thread over `receipts` (a host process, or the thread a registry reload builds); its child takes `pending` and never confirms, nacks `unknown` as unknown. */
  function thread(polaris: Polaris, receipts: TurnReceipts, agent = { id: "polaris", title: "Polaris" }): AssistantService {
    const lanes: AssistantLaneHooks = {
      managed: () => polaris.managed,
      sessionOf: () => "polaris-child",
      record: () => null,
      submit: (_id, text) => {
        polaris.effects.push(["omp", text]);
        if (text === "pending") return new Promise<void>(() => undefined);
        if (text === "unknown") return Promise.reject(new IndeterminateAck({ code: "agent_cannot_respond", message: "the lane never confirmed it" }));
        return Promise.resolve();
      },
      close: () => Promise.resolve(),
      flipping: () => false,
      everManaged: () => polaris.managed || polaris.returnedAt !== null,
      wouldWait: () => false,
      free: () => false,
    };
    const agents = {
      sessions: [{ id: `${agent.id}-pane`, kind: "assistant", assistant: agent.id, status: "idle" }],
      reply: (_sessionId: string, text: string): Promise<void> => {
        polaris.effects.push(["herdr", text]);
        return Promise.resolve();
      },
    };
    return new AssistantService({ agent, agents, lanes, receipts, log: () => undefined } as unknown as AssistantServiceDeps);
  }

  /** A paired host process serving `polaris`: fresh session and command dedup. */
  function host(polaris: AssistantService): Harness {
    const assistant: AssistantRelaying = {
      threads: [polaris],
      thread: (id) => (id === undefined || id === "polaris" ? polaris : undefined),
      agents: () => Promise.resolve([]),
      observe: () => undefined,
    };
    const h = harness({ assistant });
    pair(h);
    return h;
  }

  const wire = (h: Harness, frames: ClientMessage[]) => (message: ClientMessage): boolean => {
    frames.push(message);
    h.session.receive(message);
    return true;
  };
  const turnA = { kind: "assistant.turn", agent: "polaris", text: "once", clientId: "id-A" } as const;
  const frame = (clientId: string, text: string, retry?: true, id = `turn-${clientId}`): ClientMessage => ({
    t: "cmd",
    id,
    cmd: { kind: "assistant.turn", agent: "polaris", text, clientId, ...(retry === true ? { retry } : {}) },
  });

  it("Sol: managed turn taken, ack lost, Polaris backed out, host replaced: the phone's retry is acked from the receipt and the herdr pane gets nothing", async () => {
    const path = receiptsPath();
    const polaris = polarisOn(true);
    const frames: ClientMessage[] = [];
    const queue = new CommandQueue();
    const first = host(thread(polaris, new TurnReceipts(path)));
    const before = first.sink.sent.length;
    const sent = queue.enqueue(turnA, wire(first, frames));
    await first.sink.sentCount(before + 1);
    expect(first.sink.last()).toEqual({ t: "ack", id: "turn-id-A" });
    // The ack dies with the socket; Polaris is backed out; the host is replaced (fresh dedup, thread and receipt store on the same file).
    queue.onDisconnect();
    backOut(polaris);
    const second = host(thread(polaris, new TurnReceipts(path)));
    const count = second.sink.sent.length;
    queue.onReconnect(wire(second, frames));
    await second.sink.sentCount(count + 1);
    expect(second.sink.last()).toEqual({ t: "ack", id: "turn-id-A" });
    queue.onAck("turn-id-A");
    await expect(sent).resolves.toBeUndefined();
    expect(frames.map((message) => (message.t === "cmd" ? message.cmd : message.t))).toEqual([turnA, { ...turnA, retry: true }]);
    expect(polaris.effects).toEqual([["omp", "once"]]);
  });

  it("Astra: a delivered receipt answers a fresh thread on herdr, to a retry and to the pre-`retry` phone's plain resend; the legacy reply is never invoked", async () => {
    const path = receiptsPath();
    const polaris = polarisOn(true);
    await thread(polaris, new TurnReceipts(path)).turn("op text", undefined, "op");
    backOut(polaris);
    await expect(thread(polaris, new TurnReceipts(path)).turn("op text", undefined, "op", true)).resolves.toBeUndefined();
    const h = host(thread(polaris, new TurnReceipts(path)));
    const count = h.sink.sent.length;
    h.session.receive(frame("op", "op text"));
    await h.sink.sentCount(count + 1);
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-op" });
    expect(polaris.effects).toEqual([["omp", "op text"]]);
    expect(new TurnReceipts(path).get("polaris", "op")?.state).toBe("delivered");
  });

  it("pending and unknown receipts are turn_unknown on the switched-back lane, to both wire versions, with nothing dispatched", async () => {
    const path = receiptsPath();
    const polaris = polarisOn(true);
    const first = thread(polaris, new TurnReceipts(path));
    void first.turn("pending", undefined, "p").catch(() => undefined);
    await expect(first.turn("unknown", undefined, "u")).rejects.toBeInstanceOf(IndeterminateAck);
    expect(new TurnReceipts(path).get("polaris", "p")?.state).toBe("pending");
    backOut(polaris);
    const h = host(thread(polaris, new TurnReceipts(path)));
    let count = h.sink.sent.length;
    for (const [clientId, text] of [["p", "pending"], ["u", "unknown"]] as const)
      for (const retry of [true, undefined] as const) {
        h.session.receive(frame(clientId, text, retry, `turn-${clientId}-${String(retry)}`));
        await h.sink.sentCount((count += 1));
        expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: "turn_unknown", clientId } });
      }
    expect(polaris.effects).toEqual([["omp", "pending"], ["omp", "unknown"]]);
  });

  it("after the thread's in-memory ids are evicted, a turn of the backed-out lane is still answered from its receipt", async () => {
    const polaris = polarisOn(true);
    const service = thread(polaris, new TurnReceipts(receiptsPath()));
    await service.turn("once", undefined, "id-A");
    backOut(polaris);
    // 256 herdr turns push id-A out of the thread's id map (MAX_TURN_IDS).
    for (let index = 0; index < 256; index += 1) await service.turn(`k${String(index)}`, undefined, `k${String(index)}`);
    await expect(service.turn("once", undefined, "id-A", true)).resolves.toBeUndefined();
    await expect(service.turn("once", undefined, "id-A")).resolves.toBeUndefined();
    expect(polaris.effects.filter(([, text]) => text === "once")).toEqual([["omp", "once"]]);
    expect(polaris.effects).toHaveLength(257);
  });

  it("a second thread over the same receipt store (as a registry reload builds) answers from the receipt", async () => {
    const receipts = new TurnReceipts(receiptsPath());
    const polaris = polarisOn(true);
    await thread(polaris, receipts).turn("once", undefined, "id-A");
    backOut(polaris);
    const second = thread(polaris, receipts);
    await expect(second.turn("once", undefined, "id-A", true)).resolves.toBeUndefined();
    await expect(second.turn("once", undefined, "id-A")).resolves.toBeUndefined();
    expect(polaris.effects).toEqual([["omp", "once"]]);
  });

  it("a retry with no receipt on a lane switched back is turn_unknown and reaches no pane; a new turn goes to herdr", async () => {
    const polaris = polarisOn(false, true);
    const h = host(thread(polaris, new TurnReceipts(receiptsPath())));
    let count = h.sink.sent.length;
    h.session.receive(frame("gone", "gone", true));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", id: "turn-gone", error: { code: "turn_unknown", clientId: "gone" } });
    h.session.receive(frame("new", "new"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-new" });
    expect(polaris.effects).toEqual([["herdr", "new"]]);
  });

  // r9 (no time-based replay): with the receipt gone (the file removed or replaced, which reads as an empty store), a retry of a turn the managed lane took, more than a day after its backout, is still turn_unknown: nothing goes to the pane.
  it("r9: a retry the receipts do not know, 25 h after the lane was switched back, is turn_unknown with nothing dispatched; a new id still reaches the pane", async () => {
    const path = receiptsPath();
    let now = Date.parse("2026-11-28T00:00:00Z");
    const polaris = polarisOn(true, false, () => now);
    await thread(polaris, new TurnReceipts(path, () => now)).turn("once", undefined, "id-A");
    backOut(polaris);
    now += 25 * 60 * 60_000;
    rmSync(path);
    const h = host(thread(polaris, new TurnReceipts(path, () => now)));
    let count = h.sink.sent.length;
    h.session.receive(frame("id-A", "once", true));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", id: "turn-id-A", error: { code: "turn_unknown", clientId: "id-A" } });
    h.session.receive(frame("id-B", "new"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-id-B" });
    expect(polaris.effects).toEqual([
      ["omp", "once"],
      ["herdr", "new"],
    ]);
  });

  it("a lane never managed (Nova) keeps the base path: a retry is delivered to herdr once and no receipt is written", async () => {
    const path = receiptsPath();
    const nova = polarisOn(false);
    const service = thread(nova, new TurnReceipts(path));
    await service.turn("hi", undefined, "c1", true);
    await service.turn("hi", undefined, "c1", true);
    expect(nova.effects).toEqual([["herdr", "hi"]]);
    expect(existsSync(path)).toBe(false);
  });

  // r9 D2 (Sol B5): receipts never expire. Past the old 24 h prune and past the backout window, a fresh host still answers id-A from its receipt.
  it("Sol B5: a fresh host 25 h after a managed turn and its backout answers id-A from the receipt, to a retry and to a plain resend; the pane gets nothing", async () => {
    const path = receiptsPath();
    let now = Date.parse("2026-11-28T00:00:00Z");
    const polaris = polarisOn(true, false, () => now);
    await thread(polaris, new TurnReceipts(path, () => now)).turn("once", undefined, "id-A");
    backOut(polaris);
    now += 25 * 60 * 60_000;
    for (const retry of [true, undefined] as const) {
      const h = host(thread(polaris, new TurnReceipts(path, () => now)));
      const count = h.sink.sent.length;
      h.session.receive(frame("id-A", "once", retry));
      await h.sink.sentCount(count + 1);
      expect(h.sink.last()).toEqual({ t: "ack", id: "turn-id-A" });
    }
    expect(polaris.effects).toEqual([["omp", "once"]]);
  });

  // r9 D2 (Astra 3): the same thread answers id-A from its memory at +23h59m (no receipt written again); a thread rebuilt at +24h01m still finds the receipt.
  it("Astra 3: a cache hit at +23h59m and a reconstructed thread at +24h01m both answer id-A without a herdr effect", async () => {
    const path = receiptsPath();
    let now = Date.parse("2026-11-28T00:00:00Z");
    const polaris = polarisOn(true, false, () => now);
    const service = thread(polaris, new TurnReceipts(path, () => now));
    await service.turn("once", undefined, "id-A");
    backOut(polaris);
    now += 24 * 60 * 60_000 - 60_000;
    await expect(service.turn("once", undefined, "id-A", true)).resolves.toBeUndefined();
    now += 2 * 60_000;
    await expect(thread(polaris, new TurnReceipts(path, () => now)).turn("once", undefined, "id-A", true)).resolves.toBeUndefined();
    expect(polaris.effects).toEqual([["omp", "once"]]);
  });

  // r9 D2: a store that cannot answer dispatches no id-carrying turn of a lane managed now or ever; a lane never managed is untouched.
  // r10 (Astra 4): a `retry` is `turn_unknown` (IndeterminateAck: the phone keeps the echo with its id and photos), a send without `retry` is refused.
  const brokenStores: [string, (path: string) => void][] = [
    [
      "a garbage middle line",
      (path) => {
        writeFileSync(path, `${JSON.stringify({ agent: "polaris", clientId: "id-A", at: 1, state: "delivered" })}\ngarbage\n${JSON.stringify({ agent: "polaris", clientId: "id-B", at: 2, state: "delivered" })}\n`);
      },
    ],
    [
      "an unreadable file (mode 000)",
      (path) => {
        writeFileSync(path, `${JSON.stringify({ agent: "polaris", clientId: "id-A", at: 1, state: "delivered" })}\n`);
        chmodSync(path, 0o000);
      },
    ],
  ];
  for (const [what, breakStore] of brokenStores)
    it(`with ${what}, Polaris (ever managed, now on herdr; or managed) answers a retry turn_unknown and refuses a first send, with nothing dispatched; Nova delivers as before`, async () => {
      const path = receiptsPath();
      mkdirSync(dirname(path), { recursive: true });
      breakStore(path);
      const polaris = polarisOn(false, true);
      const service = thread(polaris, new TurnReceipts(path));
      const h = host(service);
      let count = h.sink.sent.length;
      for (const [clientId, retry] of [["id-A", true], ["id-A", undefined], ["new", true], ["new", undefined]] as const) {
        h.session.receive(frame(clientId, "again", retry, `turn-${clientId}-${String(retry)}`));
        await h.sink.sentCount((count += 1));
        expect(h.sink.last()).toMatchObject(
          retry === true
            ? { t: "nack", id: `turn-${clientId}-${String(retry)}`, error: { code: "turn_unknown", clientId } }
            : { t: "nack", id: `turn-${clientId}-${String(retry)}`, error: { code: "agent_cannot_respond" } },
        );
      }
      await expect(service.turn("again", undefined, "id-A", true)).rejects.toBeInstanceOf(IndeterminateAck);
      polaris.managed = true;
      for (const retry of [true, undefined] as const) {
        h.session.receive(frame("managed", "again", retry, `turn-managed-${String(retry)}`));
        await h.sink.sentCount((count += 1));
        expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: retry === true ? "turn_unknown" : "agent_cannot_respond" } });
      }
      expect(polaris.effects).toEqual([]);
      const nova = polarisOn(false);
      const novaThread = thread(nova, new TurnReceipts(path), { id: "nova", title: "Nova" });
      await expect(novaThread.turn("hi", undefined, "c1", true)).resolves.toBeUndefined();
      await expect(novaThread.turn("hi", undefined, "c2")).resolves.toBeUndefined();
      expect(nova.effects).toEqual([["herdr", "hi"], ["herdr", "hi"]]);
    });

  // r10 (Astra 4): the operator's reload recovers a broken store on the serving host: same receipt store, thread and session, no restart.
  it("recovery of an unreadable store on the same host: a new id is refused until chmod 600 + reload, then delivered once; id-A is answered from its receipt, never replayed", async () => {
    const path = receiptsPath();
    const polaris = polarisOn(true);
    await thread(polaris, new TurnReceipts(path)).turn("once", undefined, "id-A");
    backOut(polaris);
    chmodSync(path, 0o000);
    const receipts = new TurnReceipts(path);
    expect(receipts.broken).toMatch(/cannot read/);
    const h = host(thread(polaris, receipts));
    let count = h.sink.sent.length;
    // The phone's retry of id-A while broken: outcome unknown, not a refusal.
    h.session.receive(frame("id-A", "once", true, "turn-id-A-broken"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: "turn_unknown", clientId: "id-A" } });
    h.session.receive(frame("id-B", "new", undefined, "turn-id-B-broken"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: "agent_cannot_respond" } });
    chmodSync(path, 0o600);
    const after = receipts.reload();
    h.session.receive(frame("id-B", "new", undefined, "turn-id-B-1"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-id-B-1" });
    expect(after).toBeNull();
    for (const retry of [true, undefined] as const) {
      h.session.receive(frame("id-B", "new", retry, `turn-id-B-again-${String(retry)}`));
      await h.sink.sentCount((count += 1));
      expect(h.sink.last()).toEqual({ t: "ack", id: `turn-id-B-again-${String(retry)}` });
      h.session.receive(frame("id-A", "once", retry, `turn-id-A-${String(retry)}`));
      await h.sink.sentCount((count += 1));
      expect(h.sink.last()).toEqual({ t: "ack", id: `turn-id-A-${String(retry)}` });
    }
    expect(polaris.effects).toEqual([
      ["omp", "once"],
      ["herdr", "new"],
    ]);
  });

  it("recovery of a corrupt middle line moved to a kept copy + reload: a new id is delivered once; a retry of the id whose only line was lost is turn_unknown", async () => {
    const path = receiptsPath();
    mkdirSync(dirname(path), { recursive: true });
    const good = [
      JSON.stringify({ agent: "polaris", clientId: "id-A", at: 1, state: "delivered" }),
      JSON.stringify({ agent: "polaris", clientId: "id-Z", at: 3, state: "delivered" }),
    ];
    const corrupt = '{"agent":"polaris","clientId":"id-L","at":2,"state":"deliv';
    writeFileSync(path, `${good[0] ?? ""}\n${corrupt}\n${good[1] ?? ""}\n`);
    const polaris = polarisOn(false, true);
    const receipts = new TurnReceipts(path);
    expect(receipts.broken).toMatch(/line 2/);
    const h = host(thread(polaris, receipts));
    let count = h.sink.sent.length;
    h.session.receive(frame("id-C", "new", undefined, "turn-id-C-broken"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", error: { code: "agent_cannot_respond" } });
    // The operator keeps the corrupt line in a copy and rewrites the file without it (the file itself is never deleted).
    const kept = `${path}.bad-2026-11-28T00:00:00.000Z`;
    writeFileSync(kept, `${corrupt}\n`);
    writeFileSync(path, `${good.join("\n")}\n`);
    const after = receipts.reload();
    h.session.receive(frame("id-C", "new", undefined, "turn-id-C-1"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toEqual({ t: "ack", id: "turn-id-C-1" });
    expect(after).toBeNull();
    h.session.receive(frame("id-L", "lost", true, "turn-id-L"));
    await h.sink.sentCount((count += 1));
    expect(h.sink.last()).toMatchObject({ t: "nack", id: "turn-id-L", error: { code: "turn_unknown", clientId: "id-L" } });
    for (const clientId of ["id-A", "id-Z"]) {
      h.session.receive(frame(clientId, "old", true));
      await h.sink.sentCount((count += 1));
      expect(h.sink.last()).toEqual({ t: "ack", id: `turn-${clientId}` });
    }
    expect(polaris.effects).toEqual([["herdr", "new"]]);
    expect(existsSync(kept)).toBe(true);
  });

  it("a torn final line is skipped, not broken: id-A is still answered from its receipt and a new turn goes to herdr (guard)", async () => {
    const path = receiptsPath();
    mkdirSync(dirname(path), { recursive: true });
    writeFileSync(path, `${JSON.stringify({ agent: "polaris", clientId: "id-A", at: Date.now(), state: "delivered" })}\n{"agent":"polaris","clientId":"torn","at":`);
    const polaris = polarisOn(false, true);
    const service = thread(polaris, new TurnReceipts(path));
    await expect(service.turn("once", undefined, "id-A", true)).resolves.toBeUndefined();
    await expect(service.turn("new", undefined, "new")).resolves.toBeUndefined();
    expect(polaris.effects).toEqual([["herdr", "new"]]);
  });
});
