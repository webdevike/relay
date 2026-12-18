import { describe, expect, it } from "vitest";
import { bubbleAt, bubbleId, bubbleMessageId, splitBubbles } from "../src/bubbles";

describe("splitBubbles", () => {
  it("splits at lines holding only the marker and drops the marker", () => {
    expect(splitBubbles("Done with X.\n[[bubble]]\nDetail Y.\n[[bubble]]\nShip it?\n[[replies: Yes | No]]", false)).toEqual([
      "Done with X.",
      "Detail Y.",
      "Ship it?\n[[replies: Yes | No]]",
    ]);
    expect(splitBubbles("One.\n  [[bubble]]\t\r\nTwo.", false)).toEqual(["One.", "Two."]);
  });

  it("leaves text without a marker line whole and untouched", () => {
    for (const text of ["", "  plain reply \n\n", "Ship it?\n[[replies: Yes | No]]", "a\n\n\nb\n"]) expect(splitBubbles(text, false)).toEqual([text]);
  });

  it("splits only on a marker that is its own line", () => {
    for (const text of ["Use [[bubble]] to split.", "[[bubble]] at the start", "at the end [[bubble]]", "`[[bubble]]`", "[[bubbles]]", "[[ bubble ]]"]) {
      expect(splitBubbles(text, false)).toEqual([text]);
    }
  });

  it("drops empty bubbles and the blank lines around each one", () => {
    expect(splitBubbles("[[bubble]]\n\nA\n\n[[bubble]]\n\n  \n[[bubble]]\n[[bubble]]\nB\n\n[[bubble]]\n", false)).toEqual(["A", "B"]);
    expect(splitBubbles("[[bubble]]\n[[bubble]]", false)).toEqual([""]);
  });

  it("keeps the indentation and inner blank lines of a bubble", () => {
    expect(splitBubbles("A\n[[bubble]]\n\n    indented code\n\n- list\n  - nested", false)).toEqual(["A", "    indented code\n\n- list\n  - nested"]);
  });

  it("never splits inside a code fence", () => {
    const code = "```md\nfirst\n[[bubble]]\nsecond\n```";
    expect(splitBubbles(code, false)).toEqual([code]);
    expect(splitBubbles(`Intro.\n[[bubble]]\n${code}\n[[bubble]]\nOutro.`, false)).toEqual(["Intro.", code, "Outro."]);
    // A longer fence closes only on a fence at least as long, a tilde fence only on tildes.
    const long = "````\n```\n[[bubble]]\n```\n````";
    expect(splitBubbles(`${long}\n[[bubble]]\nB`, false)).toEqual([long, "B"]);
    const tilde = "~~~\n```\n[[bubble]]\n~~~";
    expect(splitBubbles(`${tilde}\n[[bubble]]\nB`, false)).toEqual([tilde, "B"]);
    // An unclosed fence (still streaming in) holds everything after it.
    expect(splitBubbles("A\n[[bubble]]\n```ts\nx\n[[bubble]]\ny", true)).toEqual(["A", "```ts\nx\n[[bubble]]\ny"]);
  });

  it("keeps a widget or openui block whole inside its bubble", () => {
    const openui = '```openui\nroot = Stack([a, b])\na = Text("[[bubble]]")\n[[bubble]]\nb = Text("two")\n```';
    const widget = '```ui\n{"type": "stat", "label": "Builds"}\n[[bubble]]\n```';
    expect(splitBubbles(`Here is the chart.\n${openui}\n[[bubble]]\n${widget}\nAnd a stat.\n[[bubble]]\nLooks right?`, false)).toEqual([
      `Here is the chart.\n${openui}`,
      `${widget}\nAnd a stat.`,
      "Looks right?",
    ]);
  });

  it("holds back a marker still streaming in, never other text", () => {
    for (const tail of ["[[b", "[[bu", "[[bubble", "[[bubble]"]) {
      expect(splitBubbles(`One.\n[[bubble]]\nTwo.\n${tail}`, true)).toEqual(["One.", "Two."]);
      expect(splitBubbles(`One.\n${tail}`, true)).toEqual(["One."]);
      expect(splitBubbles(`One.\n${tail}`, false)).toEqual([`One.\n${tail}`]);
    }
    // `[` and `[[` may still become a replies or sign-in token: those parsers hold them back.
    expect(splitBubbles("One.\n[[", true)).toEqual(["One.\n[["]);
    expect(splitBubbles("array[[bu", true)).toEqual(["array[[bu"]);
    expect(splitBubbles("One.\n[[bubble]]", true)).toEqual(["One."]);
  });
});

describe("bubble keys", () => {
  it("keeps the first bubble's time and id, and moves later ones on", () => {
    expect([0, 1, 2].map((index) => bubbleAt(1_700_000_000_000, index))).toEqual([1_700_000_000_000, 1_700_000_000_001, 1_700_000_000_002]);
    expect([0, 1, 12].map((index) => bubbleId("m7", index))).toEqual(["m7", "m7~b1", "m7~b12"]);
    expect(["m7", "m7~b1", "m7~b12", "m~bx"].map(bubbleMessageId)).toEqual(["m7", "m7", "m7", "m~bx"]);
  });
});
