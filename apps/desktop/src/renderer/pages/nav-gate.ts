import { createStore, useStore } from 'zustand'
import type { RelayRemoteStatus } from '@evaos/contract'
import { placeOf, type PageKey } from '@evaos/shell-core'
import { CONSUMER_ADVANCED_FEATURE, CONSUMER_PROFILE_FEATURE } from '@relay/protocol'
import { invoke, on } from '../ipc'
import { activePlace, replaceTabPlace, tabsStore } from '../tabs/tabs-store'

/** The remote Relay server this app signs in to and the connected host's profile (main's view). */
export const remoteStore = createStore<{ status: RelayRemoteStatus | null }>(() => ({
  status: null,
}))

export function useRelayRemote<T>(selector: (s: RelayRemoteStatus | null) => T): T {
  return useStore(remoteStore, (s) => selector(s.status))
}

/** How often the first status read retries while main is still registering its handlers. */
const RETRY_MS = 250
const RETRIES = 40

/**
 * Reads the status and keeps it current. Main registers this handler after the window loads, so
 * the first read retries until it answers; an event that arrives first wins over a later read.
 */
export function startRelayRemote(): () => void {
  let live = true
  let heard = false
  let timer: number | undefined
  const read = (left: number): void => {
    invoke('relay.remote.status', {})
      .then((r) => {
        if (!live || heard) return
        if (r.ok) remoteStore.setState({ status: r.value })
        else if (left > 0) timer = window.setTimeout(() => read(left - 1), RETRY_MS)
      })
      .catch(() => {
        if (live && !heard && left > 0) timer = window.setTimeout(() => read(left - 1), RETRY_MS)
      })
  }
  read(RETRIES)
  const off = on('relay.remote.changed', (status) => {
    heard = true
    remoteStore.setState({ status })
  })
  return () => {
    live = false
    window.clearTimeout(timer)
    off()
  }
}

/** The host may offer the "Show advanced pages" switch (Settings > About). */
export function advancedOffered(status: RelayRemoteStatus | null): boolean {
  return (
    status !== null &&
    status.features.includes(CONSUMER_PROFILE_FEATURE) &&
    status.features.includes(CONSUMER_ADVANCED_FEATURE)
  )
}

/**
 * The connected host runs the consumer profile and the advanced pages are not switched on: the
 * nav shows only Assistants and Settings.
 */
export function consumerNav(status: RelayRemoteStatus | null): boolean {
  if (status === null || !status.features.includes(CONSUMER_PROFILE_FEATURE)) return false
  return !(advancedOffered(status) && status.showAdvanced)
}

/** Whether a consumer nav may show `page`: Assistants (threads and rooms) and Settings. */
export function consumerAllows(page: PageKey): boolean {
  return (
    page === 'assistants' ||
    page === 'settings' ||
    page === 'rooms' ||
    page.startsWith('agent:') ||
    page.startsWith('room:')
  )
}

/**
 * Under a consumer nav, a tab that lands on a hidden page (a deep link, a restored tab, Back)
 * shows Assistants instead.
 */
export function startNavGate(): () => void {
  const check = (): void => {
    if (!consumerNav(remoteStore.getState().status)) return
    if (!consumerAllows(activePlace(tabsStore.getState()).page)) {
      replaceTabPlace(placeOf('assistants'))
    }
  }
  const offTabs = tabsStore.subscribe(check)
  const offRemote = remoteStore.subscribe(check)
  check()
  return () => {
    offTabs()
    offRemote()
  }
}
