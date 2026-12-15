import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { placeOf } from '@evaos/shell-core'
import { openPlace } from '../navigation/navigate'
import { createAgent } from './assistants-store'

interface NewAssistantState {
  creating: boolean
  /** Why the last New assistant failed (Relay's reason), until the next one. */
  failed: string | null
}

const newAssistantStore = createStore<NewAssistantState>(() => ({ creating: false, failed: null }))

export function useNewAssistant<T>(selector: (s: NewAssistantState) => T): T {
  return useStore(newAssistantStore, selector)
}

/**
 * New assistant, from the rail's + or Settings > Assistants: Relay Host adds one and this opens its
 * thread, where it gets to know Isaac by chatting. Resolves with Relay's reason when it failed.
 */
export async function newAssistant(): Promise<string | null> {
  if (newAssistantStore.getState().creating) return null
  newAssistantStore.setState({ creating: true, failed: null })
  try {
    const id = await createAgent()
    openPlace(placeOf(`agent:${id}`))
    return null
  } catch (err) {
    const failed = err instanceof Error ? err.message : String(err)
    newAssistantStore.setState({ failed })
    return failed
  } finally {
    newAssistantStore.setState({ creating: false })
  }
}
