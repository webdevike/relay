import { describe, expect, it } from "vitest";
import type { AssistantMessage } from "@relay/protocol";
import { liveReplies } from "./replyChips";
import { expandBubbles } from "./bubbleRows";

const REPLIES = ["Yes, push it", "Not yet"];
const ask: AssistantMessage = { id: "a2", role: "assistant", text: "Push it?", at: 2, replies: REPLIES };
const live = { id: "a2", replies: REPLIES };

describe("liveReplies", () => {
  it("shows the newest assistant row's replies once the thread is settled", () => {
    expect(liveReplies([{ id: "u1", role: "user", text: "Ready?", at: 1 }, ask], false, false)).toEqual(live);
  });

  it("shows none while the reply streams or the thread works, or while a sent turn waits to land", () => {
    expect(liveReplies([ask], true, false)).toBeNull();
    expect(liveReplies([ask], false, true)).toBeNull();
  });

  it("shows none for an older turn: a later user row or a later reply without replies", () => {
    expect(liveReplies([ask, { id: "u3", role: "user", text: "Not yet", at: 3 }], false, false)).toBeNull();
    expect(liveReplies([ask, { id: "a3", role: "assistant", text: "Ok.", at: 3 }], false, false)).toBeNull();
    expect(liveReplies([ask, { id: "c3", role: "card", text: "Canvas", at: 3 }], false, false)).toBeNull();
  });

  it("looks past status rows, which the thread never shows, and ignores a lone reply", () => {
    expect(liveReplies([ask, { id: "s3", role: "status", text: "job done", at: 3 }], false, false)).toEqual(live);
    expect(liveReplies([{ ...ask, replies: ["Yes"] }], false, false)).toBeNull();
    expect(liveReplies([], false, false)).toBeNull();
  });

  it("puts them under the bubble of the newest reply that asks, not its last bubble", () => {
    const reply: AssistantMessage = {
      id: "a4",
      role: "assistant",
      text: "Done with X.\n[[bubble]]\nShip it?\n[[bubble]]\nDetails below.",
      at: 40,
      replies: REPLIES,
      repliesBubble: 1,
    };
    expect(liveReplies(expandBubbles([ask, reply], null).rows, false, false)).toEqual({ id: "a4~b1", replies: REPLIES });
    // An older reply's chips never come back because the newest reply's bubbles carry none.
    const plain: AssistantMessage = { id: "a5", role: "assistant", text: "One.\n[[bubble]]\nTwo.", at: 50 };
    expect(liveReplies(expandBubbles([ask, plain], null).rows, false, false)).toBeNull();
  });
});
