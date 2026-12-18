/**
 * An assistant reply in several bubbles (a line holding only `[[bubble]]`, protocol `splitBubbles`)
 * as the rows a chat draws: one row per bubble, so each is a bubble of its own in the sender's run,
 * with its own reaction key, copy, pin, reply and bookmark. Bubble `i` of host row `id` sent at `at`
 * is row `bubbleId(id, i)` at `bubbleAt(at, i)`. A row without the marker is not touched: the same
 * array and the same objects come back, so nothing redraws. Pure, no React Native imports.
 */
import {
  bubbleAt,
  bubbleGist,
  bubbleId,
  messageGist,
  splitBubbles,
  type AgentMessage,
  type AssistantMessage,
  type OpenAsk,
} from "@relay/protocol";
import { splitReplies } from "@evaos/chat-core/replies";

/** Where a bubble row came from: its host row, its place among the bubbles, how many there are. */
interface Origin {
  source: AssistantMessage;
  index: number;
  count: number;
}

/** A host row's bubbles, as last cut (`rows` null: one bubble, the row itself), and the row id its question sits on. */
interface Split {
  streaming: boolean;
  rows: readonly AssistantMessage[] | null;
  question: string;
}

const origins = new WeakMap<AssistantMessage, Origin>();
const splits = new WeakMap<AssistantMessage, Split>();
const agentSplits = new WeakMap<AgentMessage, readonly AgentMessage[] | null>();
const movedAsks = new WeakMap<OpenAsk, OpenAsk>();
const NO_QUESTIONS: ReadonlyMap<string, string> = new Map();

/**
 * `message` cut into its bubbles, once per row object. Each bubble's own replies token (a host that
 * cuts only a token at the very end leaves one in mid-text) is cut from it like the host cuts a
 * reply's; a bubble that held nothing else gives its answers to the one before it. The replies
 * (`message.replies`, else the last bubble's own token) go on bubble `repliesBubble`, else on the
 * bubble whose token held them, else the last; images on the first, a sign-in card on the last.
 * While the reply `streaming`, a marker or token that has only partly arrived never shows.
 */
function splitRow(message: AssistantMessage, streaming: boolean): Split {
  const known = splits.get(message);
  if (known?.streaming === streaming) return known;
  const parts = splitBubbles(message.text, streaming);
  if (parts.length === 1 && parts[0] === message.text) {
    const split = { streaming, rows: null, question: message.id };
    splits.set(message, split);
    return split;
  }
  const kept: { text: string; replies?: string[] }[] = [];
  parts.forEach((part, index) => {
    const cut = splitReplies(part, streaming && index === parts.length - 1);
    const before = kept[kept.length - 1];
    if (cut.text.trim() !== "") kept.push(cut);
    else if (cut.replies !== undefined && before !== undefined) before.replies = cut.replies;
  });
  if (kept.length === 0) kept.push({ text: "" });
  const last = kept.length - 1;
  let parsed = last;
  while (parsed >= 0 && kept[parsed]?.replies === undefined) parsed -= 1;
  const question = Math.min(
    message.repliesBubble ?? (message.replies === undefined && parsed >= 0 ? parsed : last),
    last,
  );
  const replies = message.replies ?? kept[question]?.replies;
  const rows = kept.map((part, index): AssistantMessage => {
    const row: AssistantMessage = {
      ...message,
      id: bubbleId(message.id, index),
      at: bubbleAt(message.at, index),
      text: part.text,
    };
    delete row.replies;
    delete row.repliesBubble;
    if (index !== 0) delete row.images;
    if (index !== last) delete row.signin;
    if (index === question && replies !== undefined) row.replies = replies;
    origins.set(row, { source: message, index, count: kept.length });
    return row;
  });
  const split = { streaming, rows, question: bubbleId(message.id, question) };
  splits.set(message, split);
  return split;
}

/**
 * The thread's rows (oldest first) with every reply in several bubbles cut into its bubble rows;
 * `streaming` is the reply still streaming in, if any. `questions` maps the id of each such host row
 * to the bubble its question (replies, open ask) sits on, where that is not the first. `messages`
 * itself when no row has bubbles.
 */
export function expandBubbles(
  messages: readonly AssistantMessage[],
  streaming: AssistantMessage | null,
): { rows: readonly AssistantMessage[]; questions: ReadonlyMap<string, string> } {
  let rows: AssistantMessage[] | null = null;
  let questions: Map<string, string> | null = null;
  for (const [index, message] of messages.entries()) {
    // `splitBubbles` hands back any text without `[[` whole: those rows are never looked at again.
    const split =
      message.role === "assistant" && message.text.includes("[[")
        ? splitRow(message, message === streaming)
        : null;
    if (split?.rows == null) {
      rows?.push(message);
      continue;
    }
    rows ??= messages.slice(0, index);
    rows.push(...split.rows);
    if (split.question !== message.id) (questions ??= new Map()).set(message.id, split.question);
  }
  return { rows: rows ?? messages, questions: questions ?? NO_QUESTIONS };
}

/**
 * `asks` with each one asked by a reply in several bubbles pointing at the bubble that asks it
 * (`questions`, from `expandBubbles`): its badge jumps there, its accent and tag sit there. `asks`
 * itself when none moves.
 */
export function asksOnBubbles(
  asks: readonly OpenAsk[] | undefined,
  questions: ReadonlyMap<string, string>,
): readonly OpenAsk[] | undefined {
  if (asks === undefined || questions.size === 0) return asks;
  if (!asks.some((ask) => ask.messageId !== undefined && questions.has(ask.messageId))) return asks;
  return asks.map((ask) => {
    const bubble = ask.messageId === undefined ? undefined : questions.get(ask.messageId);
    if (bubble === undefined) return ask;
    const known = movedAsks.get(ask);
    if (known?.messageId === bubble) return known;
    const moved = { ...ask, messageId: bubble };
    movedAsks.set(ask, moved);
    return moved;
  });
}

/** The host row a drawn row stands for: a bubble's whole reply, any other row itself. */
export function hostRowOf(row: AssistantMessage): AssistantMessage {
  return origins.get(row)?.source ?? row;
}

/**
 * What a reply to `row` quotes when no open ask names the question: a bubble of a reply in several
 * bubbles is the question itself (`bubbleGist`), any other row its question sentence (`messageGist`).
 */
export function rowGist(row: AssistantMessage): string {
  return (origins.get(row)?.count ?? 1) > 1 ? bubbleGist(row.text) : messageGist(row.text);
}

/**
 * A session transcript's rows (oldest first) with every assistant reply in several bubbles cut into
 * its bubbles, keyed as in an assistant thread; only the last streams and carries the images (they
 * sit under the words there). The transcript shows replies tokens as they are, so none is cut.
 * `messages` itself when no row has bubbles.
 */
export function expandAgentBubbles(messages: readonly AgentMessage[]): readonly AgentMessage[] {
  let rows: AgentMessage[] | null = null;
  for (const [index, message] of messages.entries()) {
    const bubbles = agentBubbles(message);
    if (bubbles === null) {
      rows?.push(message);
      continue;
    }
    rows ??= messages.slice(0, index);
    rows.push(...bubbles);
  }
  return rows ?? messages;
}

function agentBubbles(message: AgentMessage): readonly AgentMessage[] | null {
  if (message.role !== "assistant" || !message.text.includes("[[")) return null;
  const known = agentSplits.get(message);
  if (known !== undefined) return known;
  const parts = splitBubbles(message.text, message.streaming === true);
  const last = parts.length - 1;
  const rows: readonly AgentMessage[] | null =
    parts.length === 1 && parts[0] === message.text
      ? null
      : parts.map((text, index): AgentMessage => {
          const row: AgentMessage = {
            ...message,
            id: bubbleId(message.id, index),
            at: bubbleAt(message.at, index),
            text,
          };
          if (index !== last) {
            delete row.images;
            delete row.streaming;
          }
          return row;
        });
  agentSplits.set(message, rows);
  return rows;
}
