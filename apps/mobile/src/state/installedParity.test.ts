/**
 * What the INSTALLED phone does (the base build, `61a5b2e6`) when it meets the new host's frames. The
 * base's own protocol, command queue, turn machine and `settlePending` are loaded from git into a
 * temp folder and run as they ship; nothing here is the current phone code. These tests record the
 * behavior the flip has to live with (r7 Sol B2, Astra 3b): they pass when the base still behaves
 * this way, and they say so when it does not.
 *
 * The phone does not tell the host its app version: its `hello` is `{ t, v: PROTOCOL_VERSION,
 * deviceId, deviceName, platform: "ios" }` (the last test pins that on the base schema), so a flip
 * precondition cannot read a build from the connection. Features flow the other way, in `welcome.features`.
 */
import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { createActor, fromPromise, type AnyStateMachine } from "xstate";
import type { AssistantMessage, AssistantSnapshot, Command } from "@relay/protocol";

const BASE = "61a5b2e6";
const here = dirname(fileURLToPath(import.meta.url));
const repo = execFileSync("git", ["rev-parse", "--show-toplevel"], { cwd: here, encoding: "utf8" }).trim();
const out = join(here, `.installed-base-${BASE}`);
const baseHasCommit = ((): boolean => {
  try {
    execFileSync("git", ["cat-file", "-e", `${BASE}^{commit}`], { cwd: repo, stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
})();

/** Loaded base modules, typed only as far as the tests use them. */
interface BaseProtocol {
  parseServerMessage: (raw: string) => { ok: true; value: unknown } | { ok: false; error: unknown };
  ClientHello: { shape: Record<string, unknown> };
}
interface BaseQueue {
  enqueue: (cmd: Command, send: (message: { t: string; id?: string; cmd?: Command }) => boolean | void) => Promise<void>;
  onAck: (id: string) => void;
  onNack: (id: string, error: { code: string; message: string }) => void;
  cancelAll: () => void;
}
interface BaseCommands {
  CommandQueue: new () => BaseQueue;
  TURN_TIMEOUT_MS: number;
}
interface BaseTurnMachine {
  turnMachine: AnyStateMachine;
}
interface BaseAssistant {
  settlePending: (snapshot: AssistantSnapshot, pending: unknown[]) => unknown[];
  pendingTurn: (snapshot: AssistantSnapshot | null, turn: { id: string; text: string; images: unknown[] }) => unknown;
}

let protocol: BaseProtocol;
let commands: BaseCommands;
let turn: BaseTurnMachine;
let assistant: BaseAssistant;

function load(): void {
  rmSync(out, { recursive: true, force: true });
  mkdirSync(out, { recursive: true });
  // The base protocol package, as shipped.
  execFileSync("bash", ["-c", `git archive ${BASE} packages/protocol/src | tar -x -C "${out}"`], { cwd: repo });
  for (const [from, to] of [
    ["apps/mobile/src/connection/commands.ts", "commands.ts"],
    ["apps/mobile/src/connection/command.machine.ts", "command.machine.ts"],
    ["apps/mobile/src/state/turn.machine.ts", "turn.machine.ts"],
    ["apps/mobile/src/state/assistant.ts", "assistant.ts"],
  ] as const)
    writeFileSync(join(out, to), execFileSync("git", ["show", `${BASE}:${from}`], { cwd: repo, encoding: "utf8", maxBuffer: 64 * 1024 * 1024 }));
}

const frame = (clientId: string) => ({ t: "nack", id: `turn-${clientId}`, error: { code: "turn_unknown", message: "Polaris did not confirm it in time; check the thread", clientId } });

describe.skipIf(!baseHasCommit)(`installed phone (${BASE}) against the new host's frames`, () => {
  beforeAll(async () => {
    load();
    // Runtime-selected on purpose: these modules are the base build's files, extracted from git by `load` just above.
    protocol = (await import(/* @vite-ignore */ join(out, "packages/protocol/src/index.ts"))) as BaseProtocol;
    commands = (await import(/* @vite-ignore */ join(out, "commands.ts"))) as BaseCommands;
    turn = (await import(/* @vite-ignore */ join(out, "turn.machine.ts"))) as BaseTurnMachine;
    assistant = (await import(/* @vite-ignore */ join(out, "assistant.ts"))) as BaseAssistant;
  });
  afterAll(() => {
    rmSync(out, { recursive: true, force: true });
  });
  beforeEach(() => {
    vi.useFakeTimers();
  });
  afterEach(() => {
    vi.useRealTimers();
  });

  it("the base build is the one under test (its schema has no turn_unknown code)", () => {
    expect(existsSync(join(out, "packages/protocol/src/index.ts"))).toBe(true);
    expect(readFileSync(join(out, "packages/protocol/src/index.ts"), "utf8")).not.toContain("turn_unknown");
  });

  it("drops the host's turn_unknown nack as a malformed frame (the connection only warns), so the turn is never told", () => {
    const result = protocol.parseServerMessage(JSON.stringify(frame("c1")));
    expect(result.ok).toBe(false);
    // A refusal it knows is delivered as usual.
    const known = protocol.parseServerMessage(JSON.stringify({ t: "nack", id: "turn-c2", error: { code: "agent_cannot_respond", message: "Polaris is switching over; nothing was sent" } }));
    expect(known.ok).toBe(true);
  });

  it("a turn whose nack was dropped times out as Not confirmed; its Try again resends the same clientId with no retry marker", async () => {
    const queue = new commands.CommandQueue();
    const sent: { id: string; cmd: Command }[] = [];
    const send = (message: { t: string; id?: string; cmd?: Command }): boolean => {
      if (message.t === "cmd" && message.id !== undefined && message.cmd !== undefined) sent.push({ id: message.id, cmd: message.cmd });
      return true;
    };
    const command = { kind: "assistant.turn" as const, agent: "polaris", text: "hello", clientId: "c3" };
    const machine = turn.turnMachine.provide({
      actors: {
        deliver: fromPromise<null, { attempt: number }>(async () => {
          await queue.enqueue(command, send);
          return null;
        }),
      },
      actions: { reportRefusal: () => undefined },
    });
    const actor = createActor(machine, { input: { agent: "polaris", clientId: "c3", canRetry: true } });
    actor.start();
    // The host answers turn_unknown; the installed phone drops that frame, so nothing reaches the queue.
    expect(protocol.parseServerMessage(JSON.stringify(frame("c3"))).ok).toBe(false);
    await vi.advanceTimersByTimeAsync(commands.TURN_TIMEOUT_MS);
    expect(actor.getSnapshot().value).toBe("unconfirmed");
    actor.send({ type: "turn.retry" });
    expect(actor.getSnapshot().value).toBe("sending");
    expect(sent.map((s) => s.id)).toEqual(["turn-c3", "turn-c3"]);
    for (const s of sent) {
      expect(s.cmd).toMatchObject({ kind: "assistant.turn", clientId: "c3" });
      // The installed phone cannot mark a resend as a retry: the host must treat a clientId it has a receipt for as the retry.
      expect(s.cmd).not.toHaveProperty("retry");
    }
    queue.cancelAll();
    actor.stop();
  });

  it("an unconfirmed turn of the installed phone is retired by ANOTHER device's newer row (the B2 hazard the new phone fixes)", () => {
    const user = (id: string, at: number): AssistantMessage => ({ id, role: "user", text: "x", at });
    const before: AssistantSnapshot = { rev: 1, busy: false, sessionId: "s", messages: [] };
    const echo = assistant.pendingTurn(before, { id: "a1", text: "from the phone", images: [] });
    const withOtherDevice: AssistantSnapshot = { rev: 2, busy: false, sessionId: "s", messages: [user("b-from-mac", Date.now() + 10)] };
    // Base phone: the other device's row settles the phone's turn, whatever the turn's real outcome.
    expect(assistant.settlePending(withOtherDevice, [echo])).toEqual([]);
  });

  it("the base hello carries no app version: only device id, name and platform", () => {
    expect(Object.keys(protocol.ClientHello.shape).sort()).toEqual(["deviceId", "deviceName", "platform", "t", "v"]);
  });
});
