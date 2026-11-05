import { placeOf } from '@evaos/shell-core'
import { chatStore } from '../chat/chat-store'
import { frontChatPaneOf } from '../chat/front-chat'
import { invoke } from '../ipc'
import { navigateTo, newChatTab, tabsStore } from '../tabs/tabs-store'

/** The onboarding chat's first message: the skill Relay put in the home base, run by name. */
export const ONBOARDING_PROMPT = '/skill:relay-onboarding'
const READY_MS = 15_000
/** How long omp may take to write the new chat's session file. */
const FILE_MS = 120_000

async function until(check: () => boolean, ms: number): Promise<boolean> {
  for (const end = Date.now() + ms; !check(); ) {
    if (Date.now() > end) return false
    // The web lib has no Promise.withResolvers.
    await new Promise<void>((resolve) => setTimeout(resolve, 100))
  }
  return true
}

/**
 * While onboarding.json says `started`, the onboarding chat is the first thing Relay shows: the
 * chat it already has, or a new one opened with the onboarding skill, whose session file is saved
 * so a quit resumes it. A chat that cannot start falls back to the step-by-step wizard.
 */
export async function startOnboarding(): Promise<void> {
  const r = await invoke('onboarding.state', {})
  if (!r.ok || r.value.status !== 'started' || r.value.fallback) return
  await until(() => tabsStore.getState().loaded, READY_MS)
  if (r.value.chat !== null) {
    navigateTo(placeOf('chat', { chat: r.value.chat }))
    return
  }
  newChatTab()
  const ready = await until(() => {
    const id = frontChatPaneOf()
    return id !== '' && chatStore.getState().panes[id]?.file === ''
  }, READY_MS)
  const paneId = frontChatPaneOf()
  const sent = ready ? await invoke('chat.send', { paneId, text: ONBOARDING_PROMPT }) : null
  if (!sent?.ok) {
    await invoke('onboarding.chat', { fallback: true })
    navigateTo(placeOf('setup'))
    return
  }
  let file = ''
  if (await until(() => (file = chatStore.getState().panes[paneId]?.file ?? '') !== '', FILE_MS)) {
    await invoke('onboarding.chat', { file })
    // Named for what it is, not for the skill command that opened it (the Chat list and tab).
    await invoke('chat.rename', { file, name: 'Set up Relay' })
  }
}
