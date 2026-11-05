import { invoke } from '../ipc'

/**
 * Whom agent toasts name. Eva's home base: Isaac, and Eva for anything not an assistant's thread.
 * A starter home base: the person and their first assistant as onboarding named them (main reads
 * them from the home base, so they change mid-onboarding), with neutral words until then.
 */
interface Who {
  person: string | null
  assistant: string
}

let who: Who = { person: 'Isaac', assistant: 'Eva' }

/** Reads the names again; agent actions call it before they show anything. */
export async function refreshWho(): Promise<Who> {
  const r = await invoke('app.info', {})
  if (r.ok && r.value.profile === 'starter') {
    who = { person: r.value.userName, assistant: r.value.assistantName ?? 'Your assistant' }
  }
  return who
}

/** The assistant that acts for a chat that is not an assistant's thread. */
export function defaultActor(): string {
  return who.assistant
}

/** "Sam is typing", or neutral words while the person has no name yet. */
export function personTyping(): string {
  return who.person === null ? 'The person is typing' : `${who.person} is typing`
}
