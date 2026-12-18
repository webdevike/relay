/**
 * Which tap-to-answer replies an assistant thread shows (`AssistantMessage.replies`, cut by the host
 * from a reply's `[[replies: a | b]]` token). Only the newest shown reply may carry them, and only
 * once it has settled: the thread is not working (so the reply is not streaming and no next one is
 * on its way) and no turn of Isaac's is waiting to land. Older turns never show any. A reply in
 * several bubbles (`lib/bubbleRows.ts`) shows them under the bubble that asks, not always its last.
 * Pure, no React Native imports.
 */
import { bubbleMessageId, type AssistantMessage } from "@relay/protocol";

/**
 * The replies to show and the row they go under, or null. `messages` are the thread's rows, oldest
 * first, each bubble its own row; `busy`: the thread works; `sending`: a turn of Isaac's is still
 * waiting to land.
 */
export function liveReplies(
  messages: readonly AssistantMessage[],
  busy: boolean,
  sending: boolean,
): { id: string; replies: readonly string[] } | null {
  if (busy || sending) return null;
  // Status rows are machinery the thread never shows, so the newest row is the newest other one.
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const newest = messages[i];
    if (newest === undefined || newest.role === "status") continue;
    if (newest.role !== "assistant") return null;
    // The newest reply's bubbles, newest first: the one that carries the replies.
    const reply = bubbleMessageId(newest.id);
    for (let j = i; j >= 0; j -= 1) {
      const bubble = messages[j];
      if (bubble?.role !== "assistant" || bubbleMessageId(bubble.id) !== reply) return null;
      if (bubble.replies !== undefined && bubble.replies.length >= 2)
        return { id: bubble.id, replies: bubble.replies };
    }
    return null;
  }
  return null;
}
