import { describe, expect, it } from "vitest";
import type { AgentImageRef, AgentMessage, AssistantMessage, OpenAsk } from "@relay/protocol";
import { asksOnBubbles, expandAgentBubbles, expandBubbles, hostRowOf, rowGist } from "./bubbleRows";

const T0 = 1_800_000_000_000;
const YES_NO = ["Yes", "No"];
const say = (id: string, role: AssistantMessage["role"], text: string, at: number, extra: Partial<AssistantMessage> = {}): AssistantMessage => ({ id, role, text, at, ...extra });
const image: AgentImageRef = { id: "img1", mimeType: "image/png" };
const ask = (extra: Partial<OpenAsk>): OpenAsk => ({ id: "0000000a", source: "replies", label: "Ship it?", question: "Ship it?", replies: YES_NO, at: T0, ...extra });
/** What a row shows: id, at, text and chips. */
const shown = (rows: readonly AssistantMessage[]) => rows.map((row) => [row.id, row.at, row.text, row.replies ?? null]);

describe("expandBubbles", () => {
  it("hands rows without a marker back untouched: the same array and the same objects", () => {
    const rows = [say("u", "user", "hi [[bubble]] there", T0), say("a", "assistant", "Ship it?", T0 + 1, { replies: YES_NO }), say("b", "assistant", "A [[bubble]] in a line is text.", T0 + 2)];
    const out = expandBubbles(rows, null);
    expect(out.rows).toBe(rows);
    expect(out.questions.size).toBe(0);
  });

  it("cuts a reply into one row per bubble, chips on the last bubble when the host names none", () => {
    const reply = say("a", "assistant", "Done with X.\n[[bubble]]\nDetail Y.\n[[bubble]]\nShip it?", T0, { replies: YES_NO, images: [image], signin: { url: "https://x.test/login", host: "x.test" } });
    const rows = expandBubbles([say("u", "user", "go", T0 - 5), reply], null).rows;
    expect(shown(rows)).toEqual([
      ["u", T0 - 5, "go", null],
      ["a", T0, "Done with X.", null],
      ["a~b1", T0 + 1, "Detail Y.", null],
      ["a~b2", T0 + 2, "Ship it?", YES_NO],
    ]);
    expect(rows.map((row) => [row.images !== undefined, row.signin !== undefined])).toEqual([[false, false], [true, false], [false, false], [false, true]]);
    expect(rows.every((row) => row.repliesBubble === undefined)).toBe(true);
    // Cut once per host row: the next snapshot with the same row draws the same bubble objects.
    expect(expandBubbles([reply], null).rows[1]).toBe(rows[2]);
    expect(rows.map(hostRowOf)).toEqual([rows[0], reply, reply, reply]);
  });

  it("puts the chips and the question on bubble `repliesBubble`", () => {
    const reply = say("a", "assistant", "Done.\n[[bubble]]\nShip it?\n[[bubble]]\nNotes after.", T0, { replies: YES_NO, repliesBubble: 1 });
    const out = expandBubbles([reply], null);
    expect(shown(out.rows)).toEqual([
      ["a", T0, "Done.", null],
      ["a~b1", T0 + 1, "Ship it?", YES_NO],
      ["a~b2", T0 + 2, "Notes after.", null],
    ]);
    expect([...out.questions]).toEqual([["a", "a~b1"]]);
  });

  it("cuts a token an older host left in mid-text from its bubble, as that bubble's chips", () => {
    const reply = say("a", "assistant", "Done.\n[[bubble]]\nShip it?\n[[ask-label: Ship]]\n[[replies: Yes | No]]\n[[bubble]]\nMore later.", T0);
    const out = expandBubbles([reply], null);
    expect(shown(out.rows)).toEqual([
      ["a", T0, "Done.", null],
      ["a~b1", T0 + 1, "Ship it?", YES_NO],
      ["a~b2", T0 + 2, "More later.", null],
    ]);
    expect([...out.questions]).toEqual([["a", "a~b1"]]);
    // A token alone in its bubble gives its chips to the bubble before it.
    const alone = expandBubbles([say("b", "assistant", "Ship it?\n[[bubble]]\n[[replies: Yes | No]]\n[[bubble]]\nMore.", T0)], null);
    expect(shown(alone.rows)).toEqual([
      ["b", T0, "Ship it?", YES_NO],
      ["b~b1", T0 + 1, "More.", null],
    ]);
  });

  it("never shows a marker or token that has only partly streamed in, and settles once the reply ends", () => {
    const partial = say("a", "assistant", "Done.\n[[bubble]]\nShip it?\n[[bu", T0);
    expect(shown(expandBubbles([partial], partial).rows)).toEqual([
      ["a", T0, "Done.", null],
      ["a~b1", T0 + 1, "Ship it?", null],
    ]);
    const lone = say("b", "assistant", "Working on it.\n[[bub", T0);
    expect(shown(expandBubbles([lone], lone).rows)).toEqual([["b", T0, "Working on it.", null]]);
    const token = say("c", "assistant", "Done.\n[[bubble]]\nShip it?\n[[replies: Ye", T0);
    expect(shown(expandBubbles([token], token).rows)).toEqual([
      ["c", T0, "Done.", null],
      ["c~b1", T0 + 1, "Ship it?", null],
    ]);
    // The same row no longer streaming: cut again, as settled.
    expect(shown(expandBubbles([partial], null).rows).at(-1)).toEqual(["a~b1", T0 + 1, "Ship it?\n[[bu", null]);
  });
});

describe("asksOnBubbles", () => {
  it("points an open ask at the bubble that asks it, and leaves every other ask alone", () => {
    const reply = say("a", "assistant", "Done.\n[[bubble]]\nShip it?\n[[bubble]]\nNotes.", T0, { replies: YES_NO, repliesBubble: 1 });
    const { questions } = expandBubbles([reply], null);
    const other = ask({ id: "0000000b", messageId: "z" });
    const asks = [ask({ messageId: "a" }), other];
    const moved = asksOnBubbles(asks, questions);
    expect(moved?.map((entry) => entry.messageId)).toEqual(["a~b1", "z"]);
    expect(moved?.[1]).toBe(other);
    expect(asksOnBubbles(asks, questions)?.[0]).toBe(moved?.[0]);
    expect(asksOnBubbles([other], questions)).toEqual([other]);
    expect(asksOnBubbles(undefined, questions)).toBeUndefined();
  });

  it("points an ask on a reply with no `repliesBubble` at its last bubble", () => {
    const reply = say("a", "assistant", "Done.\n[[bubble]]\nShip it?", T0, { replies: YES_NO });
    const { questions } = expandBubbles([reply], null);
    expect(asksOnBubbles([ask({ messageId: "a" })], questions)?.[0]?.messageId).toBe("a~b1");
  });
});

describe("rowGist", () => {
  it("quotes a bubble whole, and any other row by its question sentence", () => {
    const reply = say("a", "assistant", "Done.\n[[bubble]]\nOne thing left. Ship it?", T0);
    const rows = expandBubbles([reply], null).rows;
    expect(rows.map(rowGist)).toEqual(["Done.", "One thing left. Ship it?"]);
    expect(rowGist(say("b", "assistant", "One thing left. Ship it?", T0))).toBe("Ship it?");
  });
});

describe("expandAgentBubbles", () => {
  const msg = (id: string, text: string, extra: Partial<AgentMessage> = {}): AgentMessage => ({ id, role: "assistant", text, at: T0, ...extra });

  it("cuts a transcript reply into its bubbles, only the last streaming, and leaves other rows alone", () => {
    const rows = [msg("u", "plain"), msg("a", "One.\n[[bubble]]\nTwo.\n[[bub", { streaming: true })];
    const out = expandAgentBubbles(rows);
    expect(out.map((row) => [row.id, row.at, row.text, row.streaming ?? false])).toEqual([
      ["u", T0, "plain", false],
      ["a", T0, "One.", false],
      ["a~b1", T0 + 1, "Two.", true],
    ]);
    expect(out[0]).toBe(rows[0]);
    const plain = [msg("u", "plain")];
    expect(expandAgentBubbles(plain)).toBe(plain);
  });
});
