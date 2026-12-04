import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import {
  chatModes,
  parseChatModes,
  withChatModes,
  type ChatModes,
  type Modes,
} from '@evaos/chat-core/modes'

/** Where each chat's composer modes live (this device, across restarts). */
const MODES_KEY = 'relay.composer-modes'

function load(): ChatModes {
  try {
    return parseChatModes(JSON.parse(localStorage.getItem(MODES_KEY) ?? 'null'))
  } catch {
    return parseChatModes(null)
  }
}

const store = createStore<ChatModes>(load)

/** Chat `chat`'s modes (its draft key; null: no saved chat), the last set anywhere when it has none. */
export function useChatModes(chat: string | null): Modes {
  return useStore(store, (s) => chatModes(s, chat))
}

/** Sets chat `chat`'s modes; they also become what a new chat starts with. */
export function setChatModes(chat: string | null, modes: Modes): void {
  const next = withChatModes(store.getState(), chat, modes)
  store.setState(next, true)
  try {
    localStorage.setItem(MODES_KEY, JSON.stringify(next))
  } catch {
    // Storage off: the choice lasts until the window closes.
  }
}
