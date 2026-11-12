// Content-free pushes for a managed host (host.json `managed` present). A push leaves the server
// through Expo and Apple, which the household never agreed to show what it says or asks, so every
// visible title and body is replaced with a fixed line naming only what kind of thing happened.
// An assistant's push keeps its title: that is the assistant's configured name ("Meals"), not
// content. Tap routing (`data`), grouping and silent pushes pass through unchanged.

import type { PushData, PushMessage, PushOutcome, PushSender } from "./notifier";

export const NEUTRAL_TITLE = "Relay";

/** The fixed line a push of this kind shows instead of its text. */
export function neutralBody(data: PushData): string {
  if ("assistant" in data) return "New message";
  if ("dropId" in data) return "New drop";
  if ("meeting" in data) return "Meeting update";
  if ("canvas" in data) return "Board invitation";
  if ("withdraw" in data) return "Update";
  if ("kind" in data) return "Something needs your answer";
  return "Something needs your attention";
}

/** `message` with no content in what the lock screen shows; a silent push is returned as is. */
export function contentFree(message: PushMessage): PushMessage {
  if (message.title === undefined && message.body === undefined) return message;
  const assistant = "assistant" in message.data;
  return {
    ...message,
    title: assistant && message.title !== undefined ? message.title : NEUTRAL_TITLE,
    body: neutralBody(message.data),
  };
}

export class ContentFreePushSender implements PushSender {
  constructor(private readonly inner: PushSender) {}

  send(messages: readonly PushMessage[]): Promise<readonly PushOutcome[]> {
    return this.inner.send(messages.map(contentFree));
  }
}
