import { act, render } from '@testing-library/react'
import { describe, expect, it, vi } from 'vitest'

vi.mock('../ipc', () => ({ invoke: vi.fn(async () => ({ ok: true, value: { ok: true } })) }))

import { overlayStore, useOccludeBrowser, type Cover } from './overlay-store'

function Probe({ open = true, cover }: { open?: boolean; cover?: Cover }) {
  useOccludeBrowser(open, cover)
  return null
}

describe('overlayStore', () => {
  it('counts open overlays with how each covers the pages', () => {
    const a = render(<Probe />)
    const b = render(<Probe cover="all" />)
    expect([...overlayStore.getState().ids.values()].sort()).toEqual(['all', 'drawn'])
    a.unmount()
    expect([...overlayStore.getState().ids.values()]).toEqual(['all'])
    b.unmount()
    expect(overlayStore.getState().ids.size).toBe(0)
  })

  it('registers nothing while closed', () => {
    const r = render(<Probe open={false} />)
    expect(overlayStore.getState().ids.size).toBe(0)
    act(() => r.rerender(<Probe open />))
    expect(overlayStore.getState().ids.size).toBe(1)
    r.unmount()
  })
})
