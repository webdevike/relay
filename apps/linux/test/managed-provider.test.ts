// `ManagedProvider`: an own child's session takes input and control over omp RPC through its lane;
// every other session goes to the bridge unchanged.
import { describe, expect, it } from "vitest";
import type { AgentProviderChange } from "../src/seams";
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { AckFailure } from "../src/seams";
import { Lanes, type LanesDeps } from "../src/assistant/lane";
import { ManagedProvider } from "../src/assistant/managed-provider";
import type { AgentApproval, AgentAsk, AgentSession } from "@relay/protocol";
import { AttentionNotifier, type PushMessage } from "../src/push/notifier";
import type { BridgeProvider } from "../src/assistant/managed-provider";

function setup(o: { sealed?: string; observeThrows?: boolean } = {}) {
  const bridgeCalls: string[] = [];
  const laneCalls: string[] = [];
  const observed: AgentProviderChange[] = [];
  const bridge = {
    id: "omp",
    isAvailable: true,
    sessions: [],
    gate: null,
    onChange: null as ((change: AgentProviderChange) => void) | null,
    start: () => undefined,
    reply: async (sessionId: string, text: string, submit: boolean) => void bridgeCalls.push(`reply ${sessionId} ${text} ${String(submit)}`),
    abort: async (sessionId: string) => void bridgeCalls.push(`abort ${sessionId}`),
    end: async (sessionId: string) => void bridgeCalls.push(`end ${sessionId}`),
    configure: async (change: { sessionId: string }) => void bridgeCalls.push(`configure ${change.sessionId}`),
    options: (sessionId: string) => Promise.resolve({ models: [{ id: "opus", name: "Opus", provider: "anthropic" }], skills: [{ name: `tui-${sessionId}`, description: "", command: "/tui", takesText: false }] }),
  };
  // Only what ManagedProvider calls on its lanes; `own` is the one session an own child runs.
  const admitted: string[] = [];
  const lanes: Record<string, unknown> = {
    // The mutation gate: a session whose assistant is sealed (flipping) is refused before anything is sent.
    admit: (sessionId: string, what: string) => {
      if (sessionId === o.sealed) throw new AckFailure({ code: "agent_cannot_respond", message: "switching over; nothing was sent" });
      admitted.push(`${sessionId} ${what}`);
      return () => void admitted.push(`released ${sessionId}`);
    },
    assertModelBoundary: () => undefined,
    owns: (sessionId: string) => sessionId === "own",
    observe: (change: AgentProviderChange) => {
      if (o.observeThrows === true) throw new Error("EACCES polaris.lane.json");
      observed.push(change);
    },
    submitTo: async (sessionId: string, text: string) => void laneCalls.push(`submit ${sessionId} ${text}`),
    rpcTo: async (sessionId: string, command: Record<string, unknown>) => {
      laneCalls.push(`rpc ${sessionId} ${JSON.stringify(command)}`);
      return { success: true };
    },
    closeSession: async (sessionId: string) => void laneCalls.push(`close ${sessionId}`),
    skillsOf: (sessionId: string) => (sessionId === "own" ? [{ name: "compact", description: "Compact", command: "/compact", takesText: true, hint: "[instructions]" }] : null),
  };
  const provider = new ManagedProvider(bridge as unknown as BridgeProvider, lanes as unknown as Lanes);
  return { provider, bridge, bridgeCalls, laneCalls, observed, admitted, lanes };
}

describe("ManagedProvider", () => {
  it("routes an own child's reply, abort, model change and end over its lane; others to the bridge", async () => {
    const h = setup();
    await h.provider.reply("own", "/compact", true);
    await h.provider.abort("own");
    await h.provider.configure({ sessionId: "own", model: { provider: "anthropic", id: "opus" }, thinkingLevel: "high" } as never);
    await h.provider.end("own");
    await h.provider.reply("herdr-1", "hi", true);
    await h.provider.abort("herdr-1");
    await h.provider.end("herdr-1");
    expect(h.laneCalls).toEqual([
      "submit own /compact",
      'rpc own {"type":"abort"}',
      'rpc own {"type":"set_model","provider":"anthropic","modelId":"opus"}',
      'rpc own {"type":"set_thinking_level","level":"high"}',
      "close own",
    ]);
    expect(h.bridgeCalls).toEqual(["reply herdr-1 hi true", "abort herdr-1", "end herdr-1"]);
  });

  it("refuses every mutating control on a pane whose flip is closing it, sending nothing to the bridge", async () => {
    const h = setup({ sealed: "herdr-1" });
    for (const call of [
      () => h.provider.reply("herdr-1", "hi", true),
      () => h.provider.note("herdr-1", "note"),
      () => h.provider.abort("herdr-1"),
      () => h.provider.end("herdr-1"),
      () => h.provider.configure({ sessionId: "herdr-1", thinkingLevel: "high" } as never),
    ])
      await expect(call()).rejects.toBeInstanceOf(AckFailure);
    expect(h.bridgeCalls).toEqual([]);
    await h.provider.reply("herdr-2", "hi", true);
    expect(h.bridgeCalls).toEqual(["reply herdr-2 hi true"]);
  });

  it("refuses an editor-only draft (submit false) for an own child, and sends nothing", async () => {
    const h = setup();
    await expect(h.provider.reply("own", "draft", false)).rejects.toBeInstanceOf(AckFailure);
    expect(h.laneCalls).toEqual([]);
    expect(h.bridgeCalls).toEqual([]);
  });

  it("passes every bridge change to the lanes first, then to the transport", () => {
    const h = setup();
    const seen: string[] = [];
    h.provider.onChange = (change) => seen.push(change.kind);
    h.bridge.onChange?.({ kind: "sessions" });
    expect(h.observed).toEqual([{ kind: "sessions" }]);
    expect(seen).toEqual(["sessions"]);
  });

  it("Sol B1 one gate: every write, herdr pane or own child (notes, guest and canvas rows, settings, stop, answers), is admitted first and released once settled", async () => {
    const h = setup();
    const extra = h.bridge as unknown as Record<string, unknown>;
    extra["note"] = () => Promise.resolve(true);
    extra["guest"] = () => Promise.resolve(true);
    extra["canvas"] = () => Promise.resolve(true);
    extra["answerAsk"] = () => Promise.resolve();
    extra["decideApproval"] = () => Promise.resolve();
    await h.provider.note("herdr-1", "n");
    await h.provider.guest("herdr-1", "g", {} as never);
    await h.provider.canvas("herdr-1", "c", {} as never);
    await h.provider.answerAsk("herdr-1", "a1", []);
    await h.provider.decideApproval("herdr-1", "p1", false);
    await h.provider.abort("own");
    await h.provider.note("own", "quiet");
    expect(h.admitted).toEqual([
      "herdr-1 a note",
      "released herdr-1",
      "herdr-1 a guest row",
      "released herdr-1",
      "herdr-1 a canvas row",
      "released herdr-1",
      "herdr-1 an answer",
      "released herdr-1",
      "herdr-1 an approval",
      "released herdr-1",
      "own a stop",
      "released own",
      "own a note",
      "released own",
    ]);
  });

  it("Astra 7 fence: an own child's answer is acked once sent, but its admission is held until omp's handling settled (walk steps and barrier); a refused answer releases at once", async () => {
    const h = setup();
    const lanes = h.lanes;
    const walk = Promise.withResolvers<"observed" | "cancelled" | "unknown">();
    lanes["answerAsk"] = () => walk.promise;
    lanes["decideApproval"] = () => {
      throw new AckFailure({ code: "biometric_required", message: "approving needs Face ID or the desktop" });
    };
    lanes["cancelAsk"] = () => Promise.resolve("cancelled");
    await h.provider.answerAsk("own", "a1", []);
    // Sent: the caller has its answer, the write is still counted against the lane.
    expect(h.admitted).toEqual(["own an answer"]);
    walk.resolve("observed");
    await walk.promise;
    await Promise.resolve();
    expect(h.admitted).toEqual(["own an answer", "released own"]);
    await expect(h.provider.decideApproval("own", "p1", true)).rejects.toBeInstanceOf(AckFailure);
    expect(h.admitted.slice(2)).toEqual(["own an approval", "released own"]);
    await h.provider.cancelAsk("own", "a2");
    await Promise.resolve();
    await Promise.resolve();
    expect(h.admitted.slice(4)).toEqual(["own a cancel", "released own"]);
  });

  it("Sol B1 containment: a lane failing on a bridge change never keeps the change from the transport", () => {
    const h = setup({ observeThrows: true });
    const seen: string[] = [];
    h.provider.onChange = (change) => seen.push(change.kind);
    expect(() => h.bridge.onChange?.({ kind: "sessions" })).not.toThrow();
    expect(seen).toEqual(["sessions"]);
  });

  it("S request / Sol B4 parity: an own child's command menu is the lane's (what its slash input does); models and other sessions' menus come from the bridge", async () => {
    const h = setup();
    expect(await h.provider.options("own")).toEqual({
      models: [{ id: "opus", name: "Opus", provider: "anthropic" }],
      skills: [{ name: "compact", description: "Compact", command: "/compact", takesText: true, hint: "[instructions]" }],
    });
    expect((await h.provider.options("herdr-1"))?.skills.map((s) => s.name)).toEqual(["tui-herdr-1"]);
  });
});

describe("ManagedProvider + Lanes: direct writes and the mutation gate (Sol B1 / Astra 5)", () => {
  function real() {
    const root = mkdtempSync(join(tmpdir(), "mp-gate-"));
    const assistantsDir = join(root, "relay", "assistants");
    mkdirSync(assistantsDir, { recursive: true });
    const sessions = [{ id: "herdr-p", kind: "assistant", assistant: "polaris", status: "idle" } as unknown as AgentSession];
    const lanes = new Lanes({
      assistantsDir,
      sessionsRoot: join(root, "relay", "omp-sessions"),
      agent: (id: string) => (id === "polaris" ? { id, title: "Polaris" } : undefined),
      sessions: () => sessions,
      paneOf: () => null,
      row: () => undefined,
      log: () => undefined,
      now: Date.now,
    } as unknown as LanesDeps);
    const notes = Promise.withResolvers<boolean>();
    const sent: string[] = [];
    const bridge = {
      id: "omp",
      isAvailable: true,
      sessions,
      gate: null,
      onChange: null,
      note: (sessionId: string, text: string) => (sent.push(`note ${sessionId} ${text}`), notes.promise),
      guest: (sessionId: string) => (sent.push(`guest ${sessionId}`), Promise.resolve(true)),
      reply: (sessionId: string, text: string) => (sent.push(`reply ${sessionId} ${text}`), Promise.resolve()),
    };
    const provider = new ManagedProvider(bridge as unknown as BridgeProvider, lanes);
    return { root, lanes, provider, notes, sent };
  }

  it("a note, guest row or render reply in flight counts against the assistant until it settles; a lane-ending fence waits for it, then refuses every new write with nothing sent", async () => {
    const h = real();
    try {
      const note = h.provider.note("herdr-p", "quiet context");
      expect(h.lanes.inFlight("polaris")).toBe(1);
      let fenced: (() => void) | null = null;
      const fencing = h.lanes.exclusive("polaris", "closing", 5_000).then((lift) => (fenced = lift));
      // New writes are refused at once, even before the one in flight settles.
      await expect(h.provider.guest("herdr-p", "joined", {} as never)).rejects.toBeInstanceOf(AckFailure);
      await expect(h.provider.reply("herdr-p", "render failed; retry", true)).rejects.toBeInstanceOf(AckFailure);
      expect(fenced).toBeNull();
      h.notes.resolve(true);
      expect(await note).toBe(true);
      await fencing;
      expect(h.lanes.inFlight("polaris")).toBe(0);
      expect(h.sent).toEqual(["note herdr-p quiet context"]);
      const lift = await fencing;
      lift?.();
      await h.provider.guest("herdr-p", "joined", {} as never);
      expect(h.sent).toEqual(["note herdr-p quiet context", "guest herdr-p"]);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });

  it("a write to a session of no assistant passes the gate untouched", async () => {
    const h = real();
    try {
      await h.provider.reply("plain-omp", "hi", true);
      expect(h.lanes.inFlight("polaris")).toBe(0);
      expect(h.sent).toEqual(["reply plain-omp hi"]);
    } finally {
      rmSync(h.root, { recursive: true, force: true });
    }
  });
});

// Slice U: an own child's dialogs have one producer (its lane) and push like a herdr session's.
describe("ManagedProvider dialogs of an own child (Sol B4 / Astra parity: one producer, off-screen push)", () => {
  const session = (id: string, status: AgentSession["status"]): AgentSession => ({
    id,
    provider: "omp",
    title: id === "own" ? "Eva" : "Pane",
    projectPath: "/home",
    status,
    lastActivity: "working on it",
    lastActivityAt: 0,
    canRespond: true,
    kind: "assistant",
    assistant: "eva",
  });
  function dialogSetup() {
    const open: { ask: AgentAsk | null; approval: AgentApproval | null } = { ask: null, approval: null };
    const bridge = {
      id: "omp",
      isAvailable: true,
      sessions: [session("own", "working"), session("herdr-1", "working")],
      gate: null,
      onChange: null as ((change: AgentProviderChange) => void) | null,
      start: () => undefined,
    };
    const lanes = {
      owns: (sessionId: string) => sessionId === "own",
      observe: () => undefined,
      pendingAsk: (sessionId: string) => (sessionId === "own" ? open.ask : null),
      pendingApproval: (sessionId: string) => (sessionId === "own" ? open.approval : null),
    };
    const provider = new ManagedProvider(bridge as unknown as BridgeProvider, lanes as unknown as Lanes);
    const seen: AgentProviderChange[] = [];
    provider.onChange = (change) => seen.push(change);
    return { provider, bridge, open, seen };
  }
  const ask: AgentAsk = { id: "ui-1", questions: [{ id: "ui-1", question: "Which colour?", options: [{ label: "red" }] }] };
  const approval: AgentApproval = { id: "ui-2", toolName: "bash", command: "ls", requiresBiometric: true };

  it("drops the relay-bridge extension's ask/approval mirrors for an own session; a herdr session's pass", () => {
    const h = dialogSetup();
    h.bridge.onChange?.({ kind: "approval", sessionId: "own", approval: { ...approval, id: "toolu_1" } });
    h.bridge.onChange?.({ kind: "approval.resolved", sessionId: "own", id: "toolu_1" });
    h.bridge.onChange?.({ kind: "ask", sessionId: "own", ask: { ...ask, id: "bridge-7" } });
    h.bridge.onChange?.({ kind: "ask.resolved", sessionId: "own", id: "bridge-7", answered: true });
    expect(h.seen).toEqual([]);
    h.bridge.onChange?.({ kind: "approval", sessionId: "herdr-1", approval });
    h.bridge.onChange?.({ kind: "sessions" });
    expect(h.seen.map((change) => change.kind)).toEqual(["approval", "sessions"]);
  });

  it("an open lane dialog makes the own session waiting / needs_permission, and its card change is followed by a sessions change", () => {
    const h = dialogSetup();
    h.open.ask = ask;
    h.provider.emit({ kind: "ask", sessionId: "own", ask });
    expect(h.seen.map((change) => change.kind)).toEqual(["ask", "sessions"]);
    expect(h.provider.sessions.map((s) => [s.id, s.status, s.lastActivity])).toEqual([
      ["own", "waiting", "Which colour?"],
      ["herdr-1", "working", "working on it"],
    ]);
    h.open.approval = approval;
    expect(h.provider.sessions[0]).toMatchObject({ status: "needs_permission", statusDetail: "bash" });
    h.open.ask = null;
    h.open.approval = null;
    expect(h.provider.sessions[0]?.status).toBe("working");
  });

  it("pushes a managed ask to an off-screen phone, not to the phone looking at that thread (server.ts notifier path)", () => {
    const h = dialogSetup();
    const sent: PushMessage[] = [];
    const notifier = new AttentionNotifier({
      tokens: { tokens: () => new Map([["phone-away", "tok-away"], ["phone-here", "tok-here"]]), unregister: () => undefined },
      sender: {
        send: (messages) => {
          sent.push(...messages);
          return Promise.resolve(messages.map(() => ({ ok: true as const })));
        },
      },
      isViewing: (deviceId, sessionId) => deviceId === "phone-here" && sessionId === "own",
      clock: { now: () => 0, after: () => () => undefined },
      log: () => undefined,
    });
    notifier.seed(h.provider.sessions);
    // What server.ts does on a `sessions` change: the notifier reads the provider's sessions.
    h.provider.onChange = (change) => {
      if (change.kind === "sessions") notifier.observe(h.provider.sessions);
    };
    h.open.ask = ask;
    h.provider.emit({ kind: "ask", sessionId: "own", ask });
    expect(sent.map((message) => [message.to, message.title, message.body])).toEqual([["tok-away", "Eva", "Which colour?"]]);
    h.open.ask = null;
    h.provider.emit({ kind: "ask.resolved", sessionId: "own", id: ask.id, answered: true });
    h.open.approval = approval;
    h.provider.emit({ kind: "approval", sessionId: "own", approval });
    expect(sent.map((message) => [message.to, message.body])).toEqual([
      ["tok-away", "Which colour?"],
      ["tok-away", "Needs permission: bash"],
    ]);
  });
});
