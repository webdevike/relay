import { useCallback, useRef, useState, type KeyboardEvent, type PointerEvent } from 'react'
import { IconArrowsMinimize, IconMinus, IconPlus } from '@tabler/icons-react'
import { EvaModal } from '../../overlay'
import { LightboxButton } from '../../canvas/Lightbox'
import {
  MAX_SCALE,
  ZOOM_STEP,
  clampPan,
  fitScale,
  panBy,
  wheelFactor,
  zoomTo,
  type Size,
  type View,
} from '../../canvas/lightbox-model'

/** A diagram fits the window, at most twice its drawn size (it is vector, so it stays sharp). */
function diagramFit(diagram: Size, stage: Size): View {
  const grow = Math.min(2, stage.width / diagram.width, stage.height / diagram.height)
  return { scale: Math.max(fitScale(diagram, stage), grow), x: 0, y: 0 }
}

/** Where a pointer sits relative to the element's center. */
function fromCenter(el: HTMLElement, clientX: number, clientY: number): { x: number; y: number } {
  const r = el.getBoundingClientRect()
  return { x: clientX - r.left - r.width / 2, y: clientY - r.top - r.height / 2 }
}

/**
 * A chat diagram full window, on the board lightbox's stage and arithmetic: fit to the window,
 * wheel or pinch zooms at the pointer, dragging pans, double-click toggles fit and actual size,
 * + and - zoom, 0 fits, 1 shows actual size, Escape closes.
 */
export function DiagramViewer({
  svg,
  size,
  onClose,
}: {
  svg: string
  /** The diagram's drawn size (its viewBox). */
  size: Size
  onClose: () => void
}) {
  const [shown, setShown] = useState<{ stage: Size; view: View } | null>(null)
  /** Whether the view follows the window: true until the diagram is zoomed or panned. */
  const fitted = useRef(true)
  const drag = useRef<{ x: number; y: number } | null>(null)

  const change = useCallback(
    (fn: (view: View, stage: Size) => View) =>
      setShown((s) => {
        if (s === null) return s
        const view = fn(s.view, s.stage)
        const fit = diagramFit(size, s.stage)
        fitted.current = view.scale === fit.scale && view.x === 0 && view.y === 0
        return { stage: s.stage, view }
      }),
    [size],
  )

  // The stage measures itself, follows the window (refit while fitted), zooms on the wheel with a
  // native listener so the page never zooms, and takes the keys.
  const stageRef = useCallback(
    (el: HTMLDivElement | null) => {
      if (!el) return
      el.focus()
      const measure = (): void => {
        const stage = { width: el.clientWidth, height: el.clientHeight }
        setShown((s) => ({
          stage,
          view:
            s === null || fitted.current ? diagramFit(size, stage) : clampPan(s.view, size, stage),
        }))
      }
      measure()
      const ro = new ResizeObserver(measure)
      ro.observe(el)
      const onWheel = (e: WheelEvent): void => {
        e.preventDefault()
        const at = fromCenter(el, e.clientX, e.clientY)
        change((v, s) => zoomTo(v, v.scale * wheelFactor(e.deltaY, e.ctrlKey), size, s, at))
      }
      el.addEventListener('wheel', onWheel, { passive: false })
      return () => {
        ro.disconnect()
        el.removeEventListener('wheel', onWheel)
      }
    },
    [size, change],
  )

  const zoomBy = (factor: number): void => change((v, s) => zoomTo(v, v.scale * factor, size, s))
  const fit = (): void => change((_v, s) => diagramFit(size, s))
  const actual = (): void => change((v, s) => zoomTo(v, 1, size, s))
  const keys: Record<string, () => void> = {
    '+': () => zoomBy(ZOOM_STEP),
    '=': () => zoomBy(ZOOM_STEP),
    '-': () => zoomBy(1 / ZOOM_STEP),
    _: () => zoomBy(1 / ZOOM_STEP),
    '0': fit,
    '1': actual,
  }
  const onKeyDown = (e: KeyboardEvent): void => {
    const fn = keys[e.key]
    if (!fn || e.metaKey || e.ctrlKey || e.altKey) return
    e.preventDefault()
    fn()
  }

  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    if (e.button !== 0) return
    e.currentTarget.setPointerCapture(e.pointerId)
    drag.current = { x: e.clientX, y: e.clientY }
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    const last = drag.current
    if (!last) return
    drag.current = { x: e.clientX, y: e.clientY }
    change((v, s) => panBy(v, e.clientX - last.x, e.clientY - last.y, size, s))
  }
  const onPointerUp = (): void => {
    drag.current = null
  }

  const view = shown?.view
  const scale = view?.scale ?? 1
  const pannable =
    shown !== null &&
    (size.width * scale > shown.stage.width + 0.5 || size.height * scale > shown.stage.height + 0.5)

  return (
    <EvaModal
      opened
      onClose={onClose}
      fullScreen
      testid="chat-diagram-viewer"
      title="Diagram"
      actions={
        <div className="eva-lb-tools">
          <LightboxButton
            label="Zoom out (-)"
            testid="chat-diagram-zoom-out"
            disabled={!shown || scale <= fitScale(size, shown.stage)}
            onClick={() => zoomBy(1 / ZOOM_STEP)}
          >
            <IconMinus size={16} stroke={1.5} />
          </LightboxButton>
          <span className="eva-lb-zoom">{shown ? `${Math.round(scale * 100)}%` : ''}</span>
          <LightboxButton
            label="Zoom in (+)"
            testid="chat-diagram-zoom-in"
            disabled={!shown || scale >= MAX_SCALE}
            onClick={() => zoomBy(ZOOM_STEP)}
          >
            <IconPlus size={16} stroke={1.5} />
          </LightboxButton>
          <LightboxButton
            label="Fit to window (0)"
            testid="chat-diagram-fit"
            disabled={!shown}
            active={shown !== null && fitted.current}
            onClick={fit}
          >
            <IconArrowsMinimize size={16} stroke={1.5} />
          </LightboxButton>
          <LightboxButton
            label="Actual size (1)"
            testid="chat-diagram-actual"
            disabled={!shown}
            active={shown !== null && scale === 1}
            onClick={actual}
          >
            <span className="eva-lb-actual">1:1</span>
          </LightboxButton>
        </div>
      }
    >
      <div
        ref={stageRef}
        className="eva-lb-stage eva-diagram-stage"
        data-testid="chat-diagram-stage"
        data-pannable={pannable ? 'true' : undefined}
        tabIndex={-1}
        onKeyDown={onKeyDown}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
        onDoubleClick={(e) => {
          const at = fromCenter(e.currentTarget, e.clientX, e.clientY)
          change((v, s) =>
            v.scale > diagramFit(size, s).scale ? diagramFit(size, s) : zoomTo(v, 1, size, s, at),
          )
        }}
      >
        {view ? (
          <div
            className="eva-diagram-full"
            // Mermaid's SVG is sanitized (securityLevel strict); only its own markup is HTML.
            dangerouslySetInnerHTML={{ __html: svg }}
            style={{
              width: size.width * view.scale,
              height: size.height * view.scale,
              transform: `translate(calc(-50% + ${view.x}px), calc(-50% + ${view.y}px))`,
            }}
          />
        ) : null}
      </div>
    </EvaModal>
  )
}
