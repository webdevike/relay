import { describe, expect, it } from "vitest";
import { ContentFreePushSender } from "../src/push/content-free";
import type { PushMessage, PushOutcome, PushSender } from "../src/push/notifier";

const CANARY = "CANARY-PURPLE-OTTER-7731";

function capture(): { sender: PushSender; sent: PushMessage[] } {
  const sent: PushMessage[] = [];
  return {
    sent,
    sender: {
      send(messages: readonly PushMessage[]): Promise<readonly PushOutcome[]> {
        sent.push(...messages);
        return Promise.resolve(messages.map(() => ({ ok: true }) as const));
      },
    },
  };
}

describe("ContentFreePushSender (managed host)", () => {
  it("sends no reply, ask, session, meeting or board text to the push service", async () => {
    const { sender, sent } = capture();
    const messages: PushMessage[] = [
      { to: "t1", title: "Meals", body: `Here is ${CANARY} for dinner`, data: { assistant: true, agent: "meals" }, threadId: "assistant:meals" },
      { to: "t1", title: `Session ${CANARY}`, body: `Waiting: ${CANARY}?`, data: { sessionId: "s1" } },
      { to: "t1", title: CANARY, body: CANARY, data: { id: "n1", kind: "question", sessionId: "s1" }, categoryId: "inbox" },
      { to: "t1", title: `Meeting ${CANARY}`, body: CANARY, data: { meeting: "m1" } },
      { to: "t1", title: `Board ${CANARY}`, body: CANARY, data: { canvas: "b1" } },
    ];
    await new ContentFreePushSender(sender).send(messages);
    expect(JSON.stringify(sent)).not.toContain(CANARY);
    expect(sent.map((message) => [message.title, message.body])).toEqual([
      ["Meals", "New message"],
      ["Relay", "Something needs your attention"],
      ["Relay", "Something needs your answer"],
      ["Relay", "Meeting update"],
      ["Relay", "Board invitation"],
    ]);
    // Tap routing and grouping still work.
    expect(sent[0]?.data).toEqual({ assistant: true, agent: "meals" });
    expect(sent[0]?.threadId).toBe("assistant:meals");
    expect(sent[2]?.categoryId).toBe("inbox");
  });

  it("passes a silent push through without adding a visible title", async () => {
    const { sender, sent } = capture();
    const silent: PushMessage = { to: "t1", data: { withdraw: "n1" }, contentAvailable: true };
    await new ContentFreePushSender(sender).send([silent]);
    expect(sent).toEqual([silent]);
  });
});
