import { createStore } from 'zustand/vanilla'

/**
 * One wizard step shown on its own (the onboarding chat's `phone.pair` opens the iPhone step
 * beside the chat); null shows the whole wizard.
 */
export const setupFocusStore = createStore<{ step: 'phone' | null }>(() => ({ step: null }))
