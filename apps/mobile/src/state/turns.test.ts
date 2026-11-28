import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Command } from "@relay/protocol";
import { sendCommand } from "@/connection";
import { CommandError, CommandQueue, TURN_TIMEOUT_MS, type CommandReport } from "@/connection/commands";
import { threadOf, useAssistantStore } from "./assistant";
import { dismissTurn, retryTurn, sendAgain, startTurn } from "./turns";
import type { Photo } from "@/lib/photo";
import { QUEUED_TIMEOUT_MS } from "@/connection/command.machine";

/** The real queue behind a fake socket: what went on the wire, and its acks. */
const wire: { sent: { id: string; cmd: Command }[]; queue: CommandQueue } = { sent: [], queue: new CommandQueue() };

vi.mock("@/connection", () => ({
  sendCommand: (cmd: Command) =>
    wire.queue.enqueue(cmd, (message) => {
      if (message.t === "cmd") wire.sent.push({ id: message.id, cmd: message.cmd });
    }),
  onCommandReport: (listener: (report: CommandReport) => void) => wire.queue.onReport(listener),
}));

const echoes = () => threadOf(useAssistantStore.getState(), "nova").pending;
/** Lets the delivery promises settle (no time passes). */
const settle = () => vi.advanceTimersByTimeAsync(0);

/** A turn sent as the composer does: the draft goes now, and comes back only through `onRefused`. */
function send(clientId: string, text: string) {
  const restored: string[] = [];
  const command = { kind: "assistant.turn" as const, agent: "nova", text, clientId };
  startTurn({
    agent: "nova",
    clientId,
    text,
    images: [],
    delivery: sendCommand(command),
    command,
    onRefused: () => {
      restored.push(text);
    },
  });
  return { restored };
}

beforeEach(() => {
  vi.useFakeTimers();
  wire.sent = [];
  useAssistantStore.setState({ threads: {} });
});

afterEach(() => {
  wire.queue.cancelAll();
  vi.useRealTimers();
});

describe("turns", () => {
  it("shows the echo synchronously as sending, then sent on the ack", async () => {
    send("k1", "hello");
    expect(echoes()).toMatchObject([{ id: "k1", text: "hello", state: "sending" }]);
    wire.queue.onAck("turn-k1");
    await settle();
    expect(echoes()).toMatchObject([{ id: "k1", state: "sent" }]);
  });

  it("timeout keeps the echo as unconfirmed and does not restore the draft", async () => {
    const { restored } = send("k2", "ship it");
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    expect(echoes()).toMatchObject([{ id: "k2", text: "ship it", state: "unconfirmed" }]);
    expect(restored).toEqual([]);
  });

  it("a late ack after the deadline makes the unconfirmed echo sent", async () => {
    send("k3", "late");
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    expect(echoes()[0]?.state).toBe("unconfirmed");
    wire.queue.onAck("turn-k3");
    expect(echoes()[0]?.state).toBe("sent");
  });

  it("try again resends the same turn with the same clientId and command id", async () => {
    send("k4", "again");
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    retryTurn("nova", "k4");
    expect(echoes()[0]?.state).toBe("sending");
    expect(wire.sent.map((frame) => frame.id)).toEqual(["turn-k4", "turn-k4"]);
    expect(wire.sent.map((frame) => (frame.cmd.kind === "assistant.turn" ? frame.cmd.clientId : null))).toEqual(["k4", "k4"]);
    wire.queue.onAck("turn-k4");
    await settle();
    expect(echoes()[0]?.state).toBe("sent");
  });

  it("refusal drops the echo and restores the draft", async () => {
    const { restored } = send("k5", "nope");
    wire.queue.onNack("turn-k5", { code: "invalid_command", message: "no" });
    await settle();
    expect(echoes()).toEqual([]);
    expect(restored).toEqual(["nope"]);
  });

  it("dismisses a stuck unconfirmed echo", async () => {
    send("k6", "/compact");
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    dismissTurn("nova", "k6");
    expect(echoes()).toEqual([]);
  });

  it("ends the turn once its row lands, so a late ack later is ignored", async () => {
    send("k7", "landed");
    await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
    useAssistantStore.getState().dropPending("nova", "k7");
    wire.queue.onAck("turn-k7");
    expect(echoes()).toEqual([]);
  });

  it("refuses a turn that never got out (unsent), restoring the draft", async () => {
    const restored: string[] = [];
    startTurn({
      agent: "nova",
      clientId: "k8",
      text: "offline",
      images: [],
      delivery: Promise.reject(new CommandError("unsent", "never sent")),
      command: null,
      onRefused: () => {
        restored.push("offline");
      },
    });
    await settle();
    expect(echoes()).toEqual([]);
    expect(restored).toEqual(["offline"]);
  });

  // Astra 6c / Sol B2 tail: the host's `turn_unknown` (written to omp, taking it never seen).
  describe("a turn whose outcome is unknown", () => {
    const photo: Photo = { image: { mimeType: "image/jpeg", data: "/9j/4AAQ" }, uri: "file:///lamp.jpg", width: 4, height: 3 };
    const unknown = { code: "turn_unknown" as const, message: "Nova did not confirm it in time; check the thread" };

    /** A composer send with a photo; `restored` is what a refusal would hand back to the composer. */
    function sendWithPhoto(clientId: string, text: string) {
      const restored: string[] = [];
      const command = { kind: "assistant.turn" as const, agent: "nova", text, clientId, images: [photo.image] };
      startTurn({ agent: "nova", clientId, text, images: [photo], delivery: sendCommand(command), command, onRefused: () => { restored.push(text); } });
      return { restored };
    }
    const turnFrames = () => wire.sent.map((frame) => ({ id: frame.id, clientId: frame.cmd.kind === "assistant.turn" ? frame.cmd.clientId : null, images: frame.cmd.kind === "assistant.turn" ? frame.cmd.images?.length : null }));

    it("keeps the echo with its words and photo, gives nothing back to the composer, and Try again sends it as itself", async () => {
      const { restored } = sendWithPhoto("u1", "the lamp");
      wire.queue.onNack("turn-u1", unknown);
      await settle();
      expect(echoes()).toMatchObject([{ id: "u1", text: "the lamp", images: [photo], state: "unknown" }]);
      expect(restored).toEqual([]);
      retryTurn("nova", "u1");
      expect(echoes()[0]?.state).toBe("sending");
      expect(turnFrames()).toEqual([
        { id: "turn-u1", clientId: "u1", images: 1 },
        { id: "turn-u1", clientId: "u1", images: 1 },
      ]);
      // The host answers the same clientId as unknown again: still the same echo, still nothing restored.
      wire.queue.onNack("turn-u1", unknown);
      await settle();
      expect(echoes()).toMatchObject([{ id: "u1", state: "unknown" }]);
      expect(restored).toEqual([]);
    });

    it("a late turn_unknown after the ack deadline turns Not confirmed into unknown, never a refusal", async () => {
      const { restored } = sendWithPhoto("u2", "late");
      await vi.advanceTimersByTimeAsync(TURN_TIMEOUT_MS);
      expect(echoes()[0]?.state).toBe("unconfirmed");
      wire.queue.onNack("turn-u2", unknown);
      await settle();
      expect(echoes()).toMatchObject([{ id: "u2", state: "unknown" }]);
      expect(restored).toEqual([]);
    });

    it("a socket that drops after the send and stays down keeps the turn its own; the reconnect does not resend it unasked", async () => {
      const { restored } = sendWithPhoto("u3", "offline after send");
      wire.queue.onDisconnect();
      await vi.advanceTimersByTimeAsync(QUEUED_TIMEOUT_MS);
      expect(echoes()).toMatchObject([{ id: "u3", state: "unconfirmed" }]);
      expect(restored).toEqual([]);
      wire.queue.onReconnect((message) => {
        if (message.t === "cmd") wire.sent.push({ id: message.id, cmd: message.cmd });
      });
      expect(turnFrames()).toEqual([{ id: "turn-u3", clientId: "u3", images: 1 }]);
      // Isaac's Try again after reconnecting: the host's answer is unknown; the echo stays.
      retryTurn("nova", "u3");
      wire.queue.onNack("turn-u3", unknown);
      await settle();
      expect(turnFrames()).toEqual([
        { id: "turn-u3", clientId: "u3", images: 1 },
        { id: "turn-u3", clientId: "u3", images: 1 },
      ]);
      expect(echoes()).toMatchObject([{ id: "u3", state: "unknown" }]);
      expect(restored).toEqual([]);
    });

    it("a second tap of the same words is nothing while it is on its way and its Try again once unknown", async () => {
      sendWithPhoto("u4", "again");
      expect(sendAgain("nova", "again", 1)).toBe("waiting");
      expect(turnFrames()).toHaveLength(1);
      wire.queue.onNack("turn-u4", unknown);
      await settle();
      expect(sendAgain("nova", "again", 1)).toBe("resent");
      expect(turnFrames()).toEqual([
        { id: "turn-u4", clientId: "u4", images: 1 },
        { id: "turn-u4", clientId: "u4", images: 1 },
      ]);
      // Other words, or the same words without the photo, are a new turn.
      expect(sendAgain("nova", "again", 0)).toBe("new");
    });

    it("the echo goes once its row lands in the thread", async () => {
      sendWithPhoto("u5", "landed");
      wire.queue.onNack("turn-u5", unknown);
      await settle();
      useAssistantStore.getState().dropPending("nova", "u5");
      expect(echoes()).toEqual([]);
    });

    it("a definite refusal still gives the words back", async () => {
      const { restored } = sendWithPhoto("u6", "refused");
      wire.queue.onNack("turn-u6", { code: "agent_cannot_respond", message: "Nova is switching over; nothing was sent" });
      await settle();
      expect(echoes()).toEqual([]);
      expect(restored).toEqual(["refused"]);
    });
  });
});
