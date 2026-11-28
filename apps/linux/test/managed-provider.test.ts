// `ManagedProvider`: an own child's session takes input and control over omp RPC through its lane;
// every other session goes to the bridge unchanged.
import { describe, expect, it } from "vitest";
import type { AgentProviderChange } from "../src/seams";
import { AckFailure, type AgentProvider } from "../src/seams";
import type { Lanes } from "../src/assistant/lane";
import { ManagedProvider } from "../src/assistant/managed-provider";

function setup(o: { sealed?: string } = {}) {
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
  };
  // Only what ManagedProvider calls on its lanes; `own` is the one session an own child runs.
  const lanes = {
    sealedSession: (sessionId: string) => sessionId === o.sealed,
    owns: (sessionId: string) => sessionId === "own",
    observe: (change: AgentProviderChange) => void observed.push(change),
    submitTo: async (sessionId: string, text: string) => void laneCalls.push(`submit ${sessionId} ${text}`),
    rpcTo: async (sessionId: string, command: Record<string, unknown>) => {
      laneCalls.push(`rpc ${sessionId} ${JSON.stringify(command)}`);
      return { success: true };
    },
    closeSession: async (sessionId: string) => void laneCalls.push(`close ${sessionId}`),
  };
  const provider = new ManagedProvider(bridge as unknown as AgentProvider, lanes as unknown as Lanes);
  return { provider, bridge, bridgeCalls, laneCalls, observed };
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
});
