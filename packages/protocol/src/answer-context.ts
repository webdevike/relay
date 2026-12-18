// Isaac's reply to a message (a reply target he picked, a reply chip, an open ask's card) reaches the
// agent as `[answer to: "<question excerpt>"] <his words>`, so it knows which message he answers (the
// host's `[answer to ask <id>]` is the same idea for a session's ask). The chat never shows the tag:
// his bubble shows his words under a one-line quote of the message (`replyOf`, `quotedIndex`), and
// the host reads the tag back to close the ask it names (`answerTagOf`).

/** Longest question excerpt in the tag, in characters, ellipsis included. */
export const MAX_ANSWER_CONTEXT = 120;

const TAG = /^\[answer to: "([^"\n]*)"\] /;

/** The question as the tag carries it: whitespace collapsed, double quotes softened, cut with an ellipsis. */
export function answerExcerpt(question: string): string {
  const flat = question.replace(/\s+/g, " ").replace(/"/g, "'").trim();
  if (flat.length <= MAX_ANSWER_CONTEXT) return flat;
  return `${flat.slice(0, MAX_ANSWER_CONTEXT - 1).trimEnd()}…`;
}

/**
 * The text to send for `answer` to the question `question`: tagged when it answers an earlier
 * question (`older`), `answer` unchanged when it answers the newest message or the question is empty.
 */
export function answerText(answer: string, question: string, older: boolean): string {
  if (!older) return answer;
  const q = answerExcerpt(question);
  return q === "" ? answer : `[answer to: "${q}"] ${answer}`;
}

/** `text` without a leading answer tag, for the bubble Isaac sees. */
export function stripAnswerContext(text: string): string {
  return text.replace(TAG, "");
}

/** A turn's leading answer tag: the question excerpt it names (compare with `answerExcerpt`) and the words after it; null without one. */
export function answerTagOf(text: string): { question: string; answer: string } | null {
  const match = TAG.exec(text);
  return match === null ? null : { question: match[1] ?? "", answer: text.slice(match[0].length) };
}

/** Code fences (widgets too), `[[token: ...]]` lines, images, html tags: nothing a preview reads. */
const UNREAD = [
  /```[\s\S]*?(?:```|$)/g,
  /\[\[[a-z-]+:[^\]\n]*\]\]/gi,
  /!\[[^\]]*\]\([^)]*\)/g,
  /<[^>\n]+>/g,
];

/** `markdown` as plain lines: links keep their words, markers and emphasis go, empty lines drop. */
function plainLines(markdown: string): string[] {
  let text = markdown;
  for (const re of UNREAD) text = text.replace(re, " ");
  return text
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}(?:#{1,6}|>|[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/\*\*|__|~~|[*`]/g, "")
    .split("\n")
    .map((line) => line.replace(/\s+/g, " ").trim())
    .filter((line) => line !== "");
}

/** `markdown` as one line of plain text: links keep their words, markers and emphasis go. */
export function plainOf(markdown: string): string {
  return plainLines(markdown).join(" ");
}

/** A sentence with its end punctuation and any closing quote or bracket (the host's `askQuestion` split). */
const SENTENCE = /.+?(?:[.!?…]+["')\]]*(?=\s|$)|$)/g;
/** Longest message gist, in characters (the host's `MAX_ASK_QUESTION`). */
const MAX_GIST = 280;

/**
 * What a reply to message `text` quotes: its question (the last sentence ending in "?") when it asks
 * one, else its plain text, cut to 280 characters. "" for a message with nothing to read.
 */
export function messageGist(text: string): string {
  const lines = plainLines(text);
  const sentences = lines.flatMap((line) => (line.match(SENTENCE) ?? []).map((s) => s.trim()).filter((s) => s !== ""));
  const question = sentences.reverse().find((s) => /\?["')\]]*$/.test(s)) ?? lines.join(" ");
  return question.length <= MAX_GIST ? question : `${question.slice(0, MAX_GIST - 1).trimEnd()}…`;
}

/**
 * What a reply to one bubble of a reply in several bubbles (`splitBubbles`) quotes, and the question
 * of an open ask on it: the bubble's whole plain text, cut to 280 characters, since the bubble
 * already is the question.
 */
export function bubbleGist(text: string): string {
  const plain = plainOf(text);
  return plain.length <= MAX_GIST ? plain : `${plain.slice(0, MAX_GIST - 1).trimEnd()}…`;
}

/** A sent turn's reply: the quote of the message it answers and his words; null for a plain turn. */
export function replyOf(text: string): { quote: string; words: string } | null {
  const tag = answerTagOf(text);
  return tag === null || tag.question === "" ? null : { quote: tag.question, words: tag.answer };
}

/** Words only (lowercase letters and digits, single spaces): how a quote is matched to its message. */
const wordsOf = (text: string): string =>
  text
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();

/**
 * The index in `texts` (the messages before the reply, oldest first) of the newest message that
 * reply `quote` names, -1 when none does: its words hold the quote's (an ellipsis cut aside).
 */
export function quotedIndex(texts: readonly string[], quote: string): number {
  const key = wordsOf(quote.replace(/…$/, ""));
  if (key === "") return -1;
  for (let i = texts.length - 1; i >= 0; i--) {
    const text = texts[i];
    if (text !== undefined && wordsOf(plainOf(text)).includes(key)) return i;
  }
  return -1;
}
