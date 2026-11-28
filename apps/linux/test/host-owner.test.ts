// The owner's host with a host.json (`"owner": true`, e.g. to opt into `features.tickets`) keeps
// every default a host without host.json has: the Catch Up handoff wording, and the agent a plain
// chat is shown as in Files and on a live canvas. Each branch is checked on the host.json the Mini
// runs, then on the same file without `owner` (what any other host gets), so the switch is what
// decides it.
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import type { AgentSession, CatchUpItem } from "@relay/protocol";
import type { AssistantAgentConfig } from "../src/assistant/registry";
import { handoffMessage } from "../src/catchup/service";
import { FilePresence } from "../src/files/presence";
import {
  catchUpHandoffOptions,
  loadHostConfig,
  ownerDefaults,
  plainChatAgentName,
  ticketsFeatures,
  type HostConfig,
} from "../src/host-config";

const dir = mkdtempSync(join(tmpdir(), "relay-host-owner-"));
afterAll(() => rmSync(dir, { recursive: true, force: true }));

/** The Mini's host.json (INSTALL-a.md), optionally without `owner`. */
function miniConfig(owner: boolean): HostConfig {
  const file = join(dir, `host-${String(owner)}.json`);
  writeFileSync(
    file,
    JSON.stringify({
      agentHome: "/Users/ike/Eva",
      name: "Isaac’s Mac Mini",
      port: 7817,
      human: "Isaac",
      ...(owner ? { owner: true } : {}),
      features: {
        feed: true,
        catchup: true,
        voiceLocal: true,
        reviews: true,
        control: true,
        meetings: true,
        studio: true,
        tickets: true,
      },
    }),
  );
  const config = loadHostConfig(file);
  if (config === null) throw new Error("host.json not read");
  return config;
}

const registry: AssistantAgentConfig[] = [
  { id: "polaris", title: "Polaris", scope: "Eva itself" },
  { id: "astra", title: "Astra", scope: "eCard Systems work" },
];

const card: CatchUpItem = {
  id: "c1",
  source: "slack",
  label: "#release-management",
  title: "Ship it",
  body: "Todd asked",
  ts: "2026-11-28T10:00:00Z",
  importance: 2,
};

describe("host.json owner: true", () => {
  it("is read from the file; tickets read-only as written; absent on other hosts", () => {
    const owner = miniConfig(true);
    expect(owner.owner).toBe(true);
    expect(ownerDefaults(owner)).toBe(true);
    expect(ownerDefaults(null)).toBe(true);
    expect(ownerDefaults(miniConfig(false))).toBe(false);
    expect(ticketsFeatures(owner, {})).toEqual({ sync: true, writes: false });
  });

  it("Catch Up handoff: the owner's scopes and Eva's bounce tool, as without host.json", () => {
    const options = catchUpHandoffOptions(miniConfig(true), registry, '"/x/relay-host"');
    expect(options).toBeUndefined();
    const text = handoffMessage(card, undefined, options);
    expect(text).toBe(handoffMessage(card, undefined, catchUpHandoffOptions(null, registry, '"/x/relay-host"')));
    expect(text).toContain("(Astra: eCard Systems work only; Nova: personal only)");
    expect(text).toContain('bun ~/Eva/.omp/tools/catchup.ts bounce c1 "<reason>"');
    // Without the switch the same file words it from the registry and this binary.
    const other = handoffMessage(card, undefined, catchUpHandoffOptions(miniConfig(false), registry, '"/x/relay-host"'));
    expect(other).toContain("(Polaris: Eva itself; Astra: eCard Systems work)");
    expect(other).toContain('"/x/relay-host" catchup bounce c1 "<reason>"');
  });

  it("Files: a plain chat's cursor is Eva, as without host.json", () => {
    const session: AgentSession = {
      id: "s-plain",
      provider: "omp",
      title: "Some chat",
      projectPath: dir,
      status: "working",
      lastActivity: "",
      lastActivityAt: 0,
      canRespond: true,
    };
    const presence = (config: HostConfig | null): FilePresence =>
      new FilePresence({
        sessions: () => [session],
        registry: () => registry,
        defaultAgentName: () => plainChatAgentName(config, registry),
        watchDir: () => () => undefined,
        clock: { now: () => 0, after: () => () => undefined },
        log: () => undefined,
      });
    const owner = presence(miniConfig(true));
    const none = presence(null);
    const other = presence(miniConfig(false));
    try {
      expect(owner.agentOf("s-plain")).toEqual(none.agentOf("s-plain"));
      expect(owner.agentOf("s-plain").name).toBe("Eva");
      expect(other.agentOf("s-plain").name).toBe("Polaris");
    } finally {
      owner.close();
      none.close();
      other.close();
    }
  });

  it("live canvas: no default agent name (Eva's look), as without host.json", () => {
    // liveCanvas passes `defaultAgentName` to CanvasService only when this is defined.
    expect(plainChatAgentName(miniConfig(true), registry)).toBeUndefined();
    expect(plainChatAgentName(null, registry)).toBeUndefined();
    expect(plainChatAgentName(miniConfig(false), registry)).toBe("Polaris");
    expect(plainChatAgentName(miniConfig(false), [])).toBeUndefined();
  });
});
