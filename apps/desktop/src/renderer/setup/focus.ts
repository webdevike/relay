import { createStore } from 'zustand/vanilla'

type Focus = { step: 'phone' | null }

const KEY = 'relay-setup-focus'

/**
 * One wizard step shown on its own (the onboarding chat's `phone.pair` opens the iPhone step
 * beside the chat); null shows the whole wizard. Kept across a relaunch, so the restored pairing
 * panel is still the pairing panel, until its Done or Skip clears it.
 */
export const setupFocusStore = createStore<Focus>(() => {
  try {
    return { step: localStorage.getItem(KEY) === 'phone' ? 'phone' : null }
  } catch {
    return { step: null }
  }
})

setupFocusStore.subscribe(({ step }) => {
  try {
    if (step === null) localStorage.removeItem(KEY)
    else localStorage.setItem(KEY, step)
  } catch {
    // Storage off: the focus lasts until the window closes.
  }
})
