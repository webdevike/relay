/**
 * Composer modes per chat thread (`@evaos/chat-core/modes`), persisted. Keys are `draftKey(...)`
 * values, as drafts use; a thread with no choice of its own takes the last one set anywhere.
 */
import { useCallback } from "react";
import { create } from "zustand";
import { createJSONStorage, persist } from "zustand/middleware";
import { chatModes, NO_CHAT_MODES, parseChatModes, withChatModes, type ChatModes, type Modes } from "@evaos/chat-core/modes";
import { fileStorage } from "./storage";

interface ModesStore extends ChatModes {
  setModes: (thread: string, modes: Modes) => void;
}

export const useModesStore = create<ModesStore>()(
  persist(
    (set) => ({
      ...NO_CHAT_MODES,
      setModes: (thread, modes) => {
        set((state) => withChatModes(state, thread, modes));
      },
    }),
    {
      name: "relay-modes",
      storage: createJSONStorage(() => fileStorage),
      partialize: (state) => ({ chats: state.chats, last: state.last }),
      merge: (saved, current) => ({ ...current, ...parseChatModes(saved) }),
    },
  ),
);

/** Thread `thread`'s modes right now (for a send). */
export function threadModes(thread: string): Modes {
  return chatModes(useModesStore.getState(), thread);
}

/** `useState` for a thread's modes, kept in the store under `thread`. */
export function useThreadModes(thread: string): [Modes, (modes: Modes) => void] {
  const modes = useModesStore((state) => chatModes(state, thread));
  const setModes = useCallback(
    (next: Modes) => {
      useModesStore.getState().setModes(thread, next);
    },
    [thread],
  );
  return [modes, setModes];
}
