import './shell.css'
import { useLayoutEffect, useState } from 'react'
import { GAP, RAIL_W } from '@evaos/shell-core'
import { AssistantRail } from '../assistants/AssistantRail'
import { TestOverlay, useTestOverlayOpener } from '../overlay/TestOverlay'
import { ShellLookLayer } from '../theme/ShellLookLayer'
import { SidebarColumn } from '../sidebar/SidebarColumn'
import { DockRoot } from '../tiling/dock/DockRoot'
import { Footer } from './Footer'
import { Grip } from './Grip'
import { layoutStore, setWindowWidth, useLayout } from './layout-store'

export function Shell() {
  const state = useLayout((s) => s.state)
  const [overlayOpen, setOverlayOpen] = useState(false)
  useTestOverlayOpener(() => setOverlayOpen(true))
  // The look writes onto the shell root from a child's layout effect, which runs before this
  // element's ref attaches: held in state, so the mount commit re-renders with it (before paint).
  const [shellEl, setShellEl] = useState<HTMLDivElement | null>(null)

  // Widths go to CSS variables imperatively, never through React state per frame (Pitfall 8).
  useLayoutEffect(() => {
    const root = document.querySelector<HTMLElement>('[data-testid=shell]')
    let lastFitted = layoutStore.getState().sidebarWidth
    let previous = layoutStore.getState()
    const write = (): void => {
      if (!root) return
      const s = layoutStore.getState()
      // Manual sidebar toggles animate (ecard-table-lab shell). Window fitting, live resize and
      // pane changes that fold the sidebar stay under the pointer.
      root.dataset['sidebarTransition'] = String(
        s.sidebarWanted !== previous.sidebarWanted &&
          s.windowWidth === previous.windowWidth &&
          s.contentMin === previous.contentMin,
      )
      previous = s
      if (s.sidebarPx > 0) lastFitted = s.sidebarPx
      // Sidebar content keeps its width while the column folds or hides (D-17).
      root.style.setProperty('--eva-sidebar-inner-w', `${Math.max(lastFitted - GAP, 0)}px`)
      root.style.setProperty('--eva-sidebar-w', `${s.sidebarPx}px`)
      root.style.setProperty('--eva-main-left', s.sidebarPx > 0 ? '0px' : `${GAP}px`)
    }
    setWindowWidth(window.innerWidth - RAIL_W)
    write()
    const off = layoutStore.subscribe(write)
    let frame = 0
    const onResize = (): void => {
      if (frame) return
      frame = requestAnimationFrame(() => {
        frame = 0
        setWindowWidth(window.innerWidth - RAIL_W)
      })
    }
    window.addEventListener('resize', onResize)
    return () => {
      off()
      window.removeEventListener('resize', onResize)
      cancelAnimationFrame(frame)
    }
  }, [])

  return (
    <div className="eva-shell" data-testid="shell" data-sidebar-state={state} ref={setShellEl}>
      <ShellLookLayer target={shellEl} />
      <div className="eva-shell-body">
        <AssistantRail />
        <SidebarColumn />
        {state === 'open' ? <Grip /> : null}
        <DockRoot />
      </div>
      <Footer />
      <TestOverlay opened={overlayOpen} onClose={() => setOverlayOpen(false)} />
    </div>
  )
}
