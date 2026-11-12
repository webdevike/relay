import { afterEach, describe, expect, it, vi } from 'vitest'
import type { RelayRemoteStatus } from '@evaos/contract'
import { placeOf } from '@evaos/shell-core'
import { NAV_PAGES } from './page-meta'
import { advancedOffered, consumerAllows, consumerNav, remoteStore, startNavGate } from './nav-gate'
import { activePlace, navigateTo, tabsStore } from '../tabs/tabs-store'

vi.mock('../ipc', () => ({ invoke: vi.fn(), on: vi.fn(() => () => {}) }))

const status = (features: string[], showAdvanced = false): RelayRemoteStatus => ({
  loginEnabled: true,
  url: 'https://relay.example.com',
  active: 'https://relay.example.com',
  restartNeeded: false,
  connected: true,
  needsSignIn: false,
  hostName: 'Family',
  features,
  showAdvanced,
})

afterEach(() => remoteStore.setState({ status: null }))

describe('consumer nav', () => {
  it('trims the nav only on a consumer host, unless advanced pages are allowed and on', () => {
    expect(consumerNav(null)).toBe(false)
    expect(consumerNav(status([]))).toBe(false)
    expect(consumerNav(status(['profile.consumer']))).toBe(true)
    // The switch counts only when the host offers it.
    expect(consumerNav(status(['profile.consumer'], true))).toBe(true)
    expect(consumerNav(status(['profile.consumer', 'profile.consumer.advanced']))).toBe(true)
    expect(consumerNav(status(['profile.consumer', 'profile.consumer.advanced'], true))).toBe(false)
  })

  it('offers the advanced switch only with profile.consumer.advanced', () => {
    expect(advancedOffered(null)).toBe(false)
    expect(advancedOffered(status(['profile.consumer']))).toBe(false)
    expect(advancedOffered(status(['profile.consumer.advanced']))).toBe(false)
    expect(advancedOffered(status(['profile.consumer', 'profile.consumer.advanced']))).toBe(true)
  })

  it('keeps only Assistants and Settings of the nav pages', () => {
    expect(NAV_PAGES.filter((n) => consumerAllows(n.page)).map((n) => n.slug)).toEqual([
      'assistants',
      'setting',
    ])
    expect(consumerAllows('agent:meals')).toBe(true)
    expect(consumerAllows('room:r1')).toBe(true)
    for (const page of [
      'skills',
      'test-bench',
      'jobs',
      'chat',
      'board:x',
      'review:pr:a/b#1',
    ] as const) {
      expect(consumerAllows(page), page).toBe(false)
    }
  })

  it('sends a tab that lands on a hidden page to Assistants', () => {
    const stop = startNavGate()
    navigateTo(placeOf('skills'))
    expect(activePlace(tabsStore.getState()).page).toBe('skills')
    remoteStore.setState({ status: status(['profile.consumer']) })
    expect(activePlace(tabsStore.getState()).page).toBe('assistants')
    navigateTo(placeOf('test-bench'))
    expect(activePlace(tabsStore.getState()).page).toBe('assistants')
    navigateTo(placeOf('agent:meals'))
    expect(activePlace(tabsStore.getState()).page).toBe('agent:meals')
    stop()
  })
})
