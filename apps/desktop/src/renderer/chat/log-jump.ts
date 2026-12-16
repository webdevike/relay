import type { OpenAsk } from '@evaos/contract'

/** How a chat log brings a row into view and flashes it; each answers the row's message id, null when it has none in the log. */
export interface LogJumps {
  /** The bubble an open ask sits on. */
  ask(ask: OpenAsk): string | null
  /** Message `id`. */
  message(id: string): string | null
  /** The message reply `quote` (on Isaac's message `from`) names: the newest before it. */
  quote(quote: string, from: string): string | null
  /** The newest row, following the log again from there. */
  end(): void
}

const jumpers = new Map<string, LogJumps>()

/** A chat log says how to bring its rows into view. */
export function registerLogJump(paneId: string, jumps: LogJumps): () => void {
  jumpers.set(paneId, jumps)
  return () => {
    if (jumpers.get(paneId) === jumps) jumpers.delete(paneId)
  }
}

/** Scrolls the chat in `paneId` to `ask`'s bubble and flashes it: its message id, null when the ask has no bubble in the log. */
export function jumpToAsk(paneId: string, ask: OpenAsk): string | null {
  return jumpers.get(paneId)?.ask(ask) ?? null
}

/** Scrolls the chat in `paneId` to message `id` and flashes it; null when it is not in the log. */
export function jumpToMessage(paneId: string, id: string): string | null {
  return jumpers.get(paneId)?.message(id) ?? null
}

/** Scrolls the chat in `paneId` to its newest row and follows it again (the live call bar's click). */
export function jumpToEnd(paneId: string): void {
  jumpers.get(paneId)?.end()
}

/** Scrolls the chat in `paneId` to the message Isaac's reply `from` quotes and flashes it; null when it is not in the log. */
export function jumpToQuote(paneId: string, quote: string, from: string): string | null {
  return jumpers.get(paneId)?.quote(quote, from) ?? null
}
