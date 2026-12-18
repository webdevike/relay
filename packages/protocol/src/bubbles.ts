// Chat bubbles: an assistant reply may be several bubbles, iMessage-style. A line holding only
// `[[bubble]]` splits it; the chat shows the parts as consecutive bubbles from that assistant (one
// group, like consecutive messages) and never the marker. A reply's `[[replies: ...]]` line belongs
// to the bubble it ends, so its chips, its open-ask badge and the ask's excerpt are that bubble's.
// Each bubble is reacted to, copied, pinned and replied to on its own (`bubbleAt` keys it). A reply
// without the marker is one bubble, exactly as before. Relay desktop, the phone and the host
// (open asks, push preview, call speech) all split with `splitBubbles`.

/** The marker line's text. */
export const BUBBLE_MARKER = "[[bubble]]";

/** A line holding only the marker (spaces or tabs around it allowed). */
const MARKER_LINE = /^[ \t]*\[\[bubble\]\][ \t\r]*$/;
/** A code fence line: up to three spaces, then three or more backticks or tildes. */
const FENCE = /^ {0,3}(`{3,}|~{3,})(.*)$/;
/** The shortest tail held back while a reply streams in: `[[b` is no longer a replies or sign-in opener. */
const MIN_PARTIAL = 3;

/**
 * `text` cut into bubbles at lines holding only `[[bubble]]`. A marker inside a code fence (a
 * widget, an openui block, code) is left alone, so a fenced block stays whole in its bubble; a
 * marker in a line with other words is text. Each part loses the blank lines around it and empty
 * parts are dropped (all empty: one empty bubble). Text with no marker line comes back whole and
 * untouched as the one bubble. While the reply is `streaming`, a last line that is the start of a
 * marker (`[[b` on) is held back so it never flickers in.
 */
export function splitBubbles(text: string, streaming: boolean): string[] {
  if (!text.includes("[[")) return [text];
  const lines = text.split("\n");
  let held = false;
  if (streaming) {
    const last = lines.at(-1)!.trim();
    if (last.length >= MIN_PARTIAL && last !== BUBBLE_MARKER && BUBBLE_MARKER.startsWith(last)) {
      lines.pop();
      held = true;
    }
  }
  const parts: string[][] = [[]];
  let fence: { char: string; length: number } | null = null;
  for (const line of lines) {
    const fenceLine = FENCE.exec(line);
    if (fence === null && fenceLine !== null) {
      fence = { char: fenceLine[1]!.charAt(0), length: fenceLine[1]!.length };
    } else if (fence !== null && fenceLine !== null && fenceLine[1]!.charAt(0) === fence.char && fenceLine[1]!.length >= fence.length && fenceLine[2]!.trim() === "") {
      fence = null;
    } else if (fence === null && MARKER_LINE.test(line)) {
      parts.push([]);
      continue;
    }
    parts.at(-1)!.push(line);
  }
  if (parts.length === 1) return [held ? lines.join("\n").trimEnd() : text];
  const bubbles = parts.map((part) => part.join("\n").replace(/^(?:[ \t]*\r?\n)+/, "").trimEnd()).filter((part) => part.trim() !== "");
  return bubbles.length === 0 ? [""] : bubbles;
}

/**
 * The omp time (ms) bubble `index` of a reply sent at `at` is keyed by: its reactions, pins,
 * bookmarks and render reports use it as the bubble's `ReactionKey` time. The first bubble keeps
 * the reply's own time (so a reply's reactions from before it had bubbles stay on it); each later
 * one is a millisecond on. Never another message's: omp stamps an assistant message when it starts,
 * and the next one in a thread starts after a whole model call, never within a few milliseconds.
 */
export function bubbleAt(at: number, index: number): number {
  return at + index;
}

/** The row id of bubble `index` of message `id`: the first bubble keeps the message's id. */
export function bubbleId(id: string, index: number): string {
  return index === 0 ? id : `${id}~b${index}`;
}

/** The message id a bubble row id stands for (`bubbleId` undone); any other id as is. */
export function bubbleMessageId(id: string): string {
  const match = /^(.*)~b\d+$/.exec(id);
  return match === null ? id : match[1]!;
}
