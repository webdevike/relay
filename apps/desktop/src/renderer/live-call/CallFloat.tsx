import { useRef, useState, type PointerEvent } from 'react'
import { createPortal } from 'react-dom'
import { useSelector } from '@xstate/react'
import { activeTab, appPanelId, placeOf } from '@evaos/shell-core'
import { agentIdOf } from '../assistants/assistants-store'
import { onPageSlots, pageSlots } from '../browser/useSlotSync'
import { useDrillTrail } from '../chat/drill-store'
import { useFrontChatPane } from '../chat/front-chat'
import { openPlace } from '../navigation/navigate'
import { addOverlay, removeOverlay } from '../overlay/overlay-store'
import { useMountEffect } from '../lib/use-mount-effect'
import { activeTabId, tabsStore, useTabs } from '../tabs/tabs-store'
import { LAYOUT_EVENT } from '../tiling/layout-event'
import { focusAppTab, tilingStore, useTiling } from '../tiling/tiling-store'
import { CallCard, callPhase, type CallPhase } from './CallBar'
import {
  CORNERS,
  clampTo,
  nearestCorner,
  placeCard,
  type Box,
  type Corner,
  type Point,
} from './call-float-place'
import { liveCall, type LiveCallSnapshot } from './live-call'

const CORNER_KEY = 'eva-call-float-corner'
/** A press that moves less than this is a click (back to the thread), not a drag. */
const DRAG_SLOP = 4
/** While the card drags, the pages show as stills: a live page view would take the pointer. */
const DRAG_OVERLAY = 'call-float-drag'
/**
 * What the card keeps clear of besides the live page views: composers (and the call's own bar
 * above one), pane headers, the assistant's notch under a thread's header, and web pages with
 * their address rows.
 */
const AVOID = [
  '[data-testid=composer]',
  '[data-testid=live-call-bar]',
  '[data-testid=chat-header]',
  '[data-testid=agent-notch]',
  '[data-testid=web-panel]',
  '.dv-tabs-and-actions-container',
].join(', ')

const selectAgent = (s: LiveCallSnapshot): string | null =>
  s.matches('idle') ? null : s.context.agent

function savedCorner(): Corner {
  const saved = localStorage.getItem(CORNER_KEY)
  return CORNERS.find((c) => c === saved) ?? 'bottom-right'
}

const boxOf = (r: DOMRect): Box => ({ x: r.x, y: r.y, w: r.width, h: r.height })

/**
 * The call's thread is where Isaac is: its app tab is the one in front of the focused pane, and
 * that pane shows the thread itself (not a transcript drilled into from it).
 */
function useThreadFocused(agent: string): boolean {
  const tab = useTabs((s) => {
    const t = activeTab(s.tabs)
    return agentIdOf(t.here) === agent ? t.id : null
  })
  const front = useTiling((s) => s.panes.find((p) => p.id === s.focus)?.active ?? null)
  const drilled = useDrillTrail(useFrontChatPane()).length > 0
  return tab !== null && front === appPanelId(tab) && !drilled
}

/** Back to the call's thread, focused, with its bar above the composer. */
function openCallThread(agent: string): void {
  openPlace(placeOf(`agent:${agent}`))
  requestAnimationFrame(() => focusAppTab(activeTabId(tabsStore.getState())))
}

/**
 * The live call, floating over the panes while its thread is not where Isaac is (another app
 * tab, another page or assistant, a tool pane focused): the call bar's card, compact, docked to a
 * corner of the panes (bottom right until he drags it to another; the corner is remembered). It
 * keeps clear of every composer, pane header and live page view, so it never covers where he
 * types. A click goes back to the thread, where the bar above the composer takes over. Only in
 * this window, gone when the call ends.
 */
export function CallFloat() {
  const agent = useSelector(liveCall, selectAgent)
  const phase = useSelector(liveCall, callPhase)
  if (agent === null || phase === null) return null
  return <FloatWhenAway agent={agent} phase={phase} />
}

function FloatWhenAway({ agent, phase }: { agent: string; phase: CallPhase }) {
  if (useThreadFocused(agent)) return null
  return createPortal(<FloatingCard agent={agent} phase={phase} />, document.body)
}

interface Drag {
  pointer: number
  startX: number
  startY: number
  /** The pointer's offset inside the card. */
  dx: number
  dy: number
  moved: boolean
}

function FloatingCard({ agent, phase }: { agent: string; phase: CallPhase }) {
  const ref = useRef<HTMLDivElement>(null)
  const [corner, setCorner] = useState(savedCorner)
  const cornerNow = useRef(corner)
  const [at, setAt] = useState<Point | null>(null)
  const [dragging, setDragging] = useState(false)
  const drag = useRef<Drag | null>(null)
  /** Places the card again on the next frame (set while mounted). */
  const relayout = useRef<() => void>(() => {})
  /** The click that ends a drag is not a click on the card. */
  const swallowClick = useRef(false)

  const bounds = (): Box | null => {
    const tiling = document.querySelector('[data-testid=tiling]')
    return tiling ? boxOf(tiling.getBoundingClientRect()) : null
  }

  // Docked: placed in its corner clear of what it must not cover, again whenever the panes,
  // composers or page views move. Hidden until the first placement.
  useMountEffect(() => {
    const el = ref.current
    if (!el) return
    let frame = 0
    const observed = new Set<Element>()
    const measure = (): void => {
      frame = 0
      if (drag.current?.moved) return
      const area = bounds()
      if (!area) return
      const avoid: Box[] = []
      const seen = new Set<Element>()
      for (const node of document.querySelectorAll(AVOID)) {
        if (node.closest('.eva-call-float')) continue
        const r = node.getBoundingClientRect()
        if (r.width > 0 && r.height > 0) avoid.push(boxOf(r))
        // A composer grows with what Isaac types.
        if (node.matches('[data-testid=composer]')) seen.add(node)
      }
      for (const node of observed) {
        if (seen.has(node)) continue
        ro.unobserve(node)
        observed.delete(node)
      }
      for (const node of seen) {
        if (observed.has(node)) continue
        ro.observe(node)
        observed.add(node)
      }
      for (const s of pageSlots()) avoid.push({ x: s.x, y: s.y, w: s.width, h: s.height })
      const r = el.getBoundingClientRect()
      setAt(placeCard(cornerNow.current, { w: r.width, h: r.height }, area, avoid))
    }
    const schedule = (): void => {
      if (!frame) frame = requestAnimationFrame(measure)
    }
    relayout.current = schedule
    const ro = new ResizeObserver(schedule)
    ro.observe(el)
    const tiling = document.querySelector('[data-testid=tiling]')
    if (tiling) ro.observe(tiling)
    const onShellSlide = (e: Event): void => {
      if (e.target instanceof Element && e.target.matches('.eva-sidebar, .eva-tiling')) schedule()
    }
    window.addEventListener('resize', schedule)
    window.addEventListener(LAYOUT_EVENT, schedule)
    document.addEventListener('transitionend', onShellSlide)
    const offSlots = onPageSlots(schedule)
    const offTiling = tilingStore.subscribe(schedule)
    const offTabs = tabsStore.subscribe(schedule)
    measure()
    return () => {
      if (frame) cancelAnimationFrame(frame)
      ro.disconnect()
      window.removeEventListener('resize', schedule)
      window.removeEventListener(LAYOUT_EVENT, schedule)
      document.removeEventListener('transitionend', onShellSlide)
      offSlots()
      offTiling()
      offTabs()
      // The call ended mid-drag: the pages come back live.
      if (drag.current?.moved) removeOverlay(DRAG_OVERLAY)
    }
  })

  // A press on the card (not its buttons) that moves is a drag: the card follows the pointer
  // anywhere in the window (listened for on the window, since the pointer can outrun the card,
  // never captured, so a plain click still lands on the card's row) and snaps to the corner of
  // the quarter it is dropped in.
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    swallowClick.current = false
    const el = ref.current
    if (!el || e.button !== 0 || (e.target as Element).closest('button')) return
    const r = el.getBoundingClientRect()
    const d: Drag = {
      pointer: e.pointerId,
      startX: e.clientX,
      startY: e.clientY,
      dx: e.clientX - r.left,
      dy: e.clientY - r.top,
      moved: false,
    }
    drag.current = d
    const move = (ev: globalThis.PointerEvent): void => {
      if (ev.pointerId !== d.pointer) return
      if (!d.moved) {
        if (Math.hypot(ev.clientX - d.startX, ev.clientY - d.startY) < DRAG_SLOP) return
        d.moved = true
        addOverlay(DRAG_OVERLAY, 'all')
        setDragging(true)
      }
      const area = bounds()
      const size = { w: el.offsetWidth, h: el.offsetHeight }
      const to = { x: ev.clientX - d.dx, y: ev.clientY - d.dy }
      setAt(area ? clampTo(to, size, area) : to)
    }
    const end = (ev: globalThis.PointerEvent): void => {
      if (ev.pointerId !== d.pointer) return
      window.removeEventListener('pointermove', move)
      window.removeEventListener('pointerup', end)
      window.removeEventListener('pointercancel', end)
      drag.current = null
      if (!d.moved) return
      removeOverlay(DRAG_OVERLAY)
      swallowClick.current = true
      setDragging(false)
      const area = bounds()
      const size = { w: el.offsetWidth, h: el.offsetHeight }
      const dropped = { x: ev.clientX - d.dx, y: ev.clientY - d.dy }
      const next = area ? nearestCorner(dropped, size, area) : cornerNow.current
      localStorage.setItem(CORNER_KEY, next)
      cornerNow.current = next
      setCorner(next)
      relayout.current()
    }
    window.addEventListener('pointermove', move)
    window.addEventListener('pointerup', end)
    window.addEventListener('pointercancel', end)
  }

  return (
    <div
      ref={ref}
      className="eva-call-float"
      data-testid="live-call-float"
      data-corner={corner}
      data-placing={at === null || undefined}
      data-dragging={dragging || undefined}
      style={at ? { transform: `translate(${Math.round(at.x)}px, ${Math.round(at.y)}px)` } : {}}
      onPointerDown={onPointerDown}
      onClickCapture={(e) => {
        if (!swallowClick.current) return
        swallowClick.current = false
        e.stopPropagation()
      }}
    >
      <CallCard
        agent={agent}
        phase={phase}
        testId="live-call-float-card"
        label={(name) => `Call with ${name}: go back to the call`}
        onOpen={() => openCallThread(agent)}
      />
    </div>
  )
}
