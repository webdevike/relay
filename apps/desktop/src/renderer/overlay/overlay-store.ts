import { useEffect, useId } from 'react'
import { useStore } from 'zustand'
import { createStore } from 'zustand/vanilla'
import { pageSlots, type PageSlot } from '../browser/useSlotSync'
import { invoke } from '../ipc'

/**
 * How an open overlay covers the native page views, which paint over the shell: by the rects of
 * what the shell draws (`drawn`: menus, popovers, modals, tooltips), or every page (`all`: a tab
 * drag's drop targets, the habit gate). Divider drags cover nothing: the live pages follow their
 * slots (useSlotSync followSlots).
 */
export type Cover = 'drawn' | 'all'

export interface OverlayState {
  ids: Map<string, Cover>
}

/** Every open overlay registers here; a page view it covers gives way to a still of itself. */
export const overlayStore = createStore<OverlayState>(() => ({ ids: new Map<string, Cover>() }))

/** The still each covered page shows in its view's place, by tab id. */
const stillStore = createStore<{ images: Record<string, string> }>(() => ({ images: {} }))

/** The still drawn in tab `tabId`'s place while an overlay covers it; undefined otherwise. */
export function useBrowserStill(tabId: string): string | undefined {
  return useStore(stillStore, (s) => s.images[tabId])
}

/** What the shell draws over the pages: Mantine's floating layers, and anything marked. */
const OCCLUDER = [
  '[data-occludes-browser]',
  '.mantine-Menu-dropdown',
  '.mantine-Popover-dropdown',
  '.mantine-Combobox-dropdown',
  '.mantine-HoverCard-dropdown',
  '.mantine-Tooltip-tooltip',
  '.mantine-Modal-overlay',
  '.mantine-Modal-content',
  '.mantine-Drawer-overlay',
  '.mantine-Drawer-content',
].join(', ')
/** Room for a layer's shadow. */
const MARGIN = 8

function drawnRects(): DOMRect[] {
  const rects: DOMRect[] = []
  for (const el of document.querySelectorAll(OCCLUDER)) {
    const r = el.getBoundingClientRect()
    if (r.width > 0 && r.height > 0) rects.push(r)
  }
  return rects
}

const overlaps = (r: DOMRect, s: PageSlot): boolean =>
  r.left - MARGIN < s.x + s.width &&
  s.x < r.right + MARGIN &&
  r.top - MARGIN < s.y + s.height &&
  s.y < r.bottom + MARGIN

/** The pages the open overlays cover right now. */
function covered(): Set<string> {
  const covers = [...overlayStore.getState().ids.values()]
  const slots = pageSlots()
  if (covers.length === 0 || slots.length === 0) return new Set()
  const rects = covers.includes('all') ? [] : drawnRects()
  // An overlay that draws nothing measurable yet covers every page rather than sink under one.
  if (rects.length === 0) return new Set(slots.map((s) => s.tabId))
  return new Set(slots.filter((s) => rects.some((r) => overlaps(r, s))).map((s) => s.tabId))
}

/**
 * Each covered page: `capturing` while its still is taken (the live view stays up), `covered`
 * once the still is drawn and the view is off screen.
 */
const phase = new Map<string, 'capturing' | 'covered'>()
let pushed = ''
let pushes = 0
let landed = 0

/** Drops the stills of pages no overlay covers (their live views are up again). */
function dropStills(): void {
  const images = stillStore.getState().images
  const kept = Object.fromEntries(Object.entries(images).filter(([id]) => phase.has(id)))
  if (Object.keys(kept).length !== Object.keys(images).length) stillStore.setState({ images: kept })
}

/** Sends the covered views to the host; once the latest send lands, stills of uncovered pages go. */
function push(): void {
  const ids = [...phase].filter(([, p]) => p === 'covered').map(([id]) => id)
  const key = ids.sort().join(' ')
  if (key === pushed) {
    // A page uncovered before its view ever left: its still goes once no send is in flight.
    if (landed === pushes) dropStills()
    return
  }
  pushed = key
  const seq = ++pushes
  void invoke('browser.setOccluded', { tabIds: ids }).finally(() => {
    landed = seq
    if (seq === pushes) dropStills()
  })
}

/** Takes page `tabId`'s still, draws it under the live view, then takes the view off screen. */
async function capture(tabId: string): Promise<void> {
  const shot = await invoke('browser.still', { tabId }).catch(() => null)
  const image = shot?.ok ? shot.value.image : null
  if (!phase.has(tabId)) return
  if (image !== null) {
    const img = new Image()
    img.src = image
    await img.decode().catch(() => undefined)
    if (!phase.has(tabId)) return
    stillStore.setState((s) => ({ images: { ...s.images, [tabId]: image } }))
    // Two frames: the still is painted before the view leaves (the lib has no withResolvers).
    await new Promise<void>((r) => requestAnimationFrame(() => requestAnimationFrame(() => r())))
    if (!phase.has(tabId)) return
  }
  phase.set(tabId, 'covered')
  push()
}

function apply(want: Set<string>): void {
  for (const id of phase.keys()) if (!want.has(id)) phase.delete(id)
  for (const id of want) {
    if (phase.has(id)) continue
    phase.set(id, 'capturing')
    void capture(id)
  }
  push()
}

// While any overlay is open its layers are measured every frame (they slide, resize and follow
// their targets); the last one closing brings every page back at once.
let frame = 0
const tick = (): void => {
  frame = 0
  if (overlayStore.getState().ids.size === 0) return
  apply(covered())
  frame = requestAnimationFrame(tick)
}
overlayStore.subscribe((s) => {
  if (s.ids.size > 0) {
    if (frame === 0) frame = requestAnimationFrame(tick)
    return
  }
  if (frame !== 0) cancelAnimationFrame(frame)
  frame = 0
  apply(new Set())
})

export function addOverlay(id: string, cover: Cover = 'drawn'): void {
  overlayStore.setState((s) => ({ ids: new Map(s.ids).set(id, cover) }))
}

export function removeOverlay(id: string): void {
  overlayStore.setState((s) => {
    const ids = new Map(s.ids)
    ids.delete(id)
    return { ids }
  })
}

/** While `open`, page views under the overlay give way to stills of themselves (D-08). */
export function useOccludeBrowser(open: boolean, cover: Cover = 'drawn'): void {
  const id = useId()
  useEffect(() => {
    if (!open) return
    addOverlay(id, cover)
    return () => removeOverlay(id)
  }, [open, id, cover])
}
