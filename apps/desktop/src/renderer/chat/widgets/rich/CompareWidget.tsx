import { useRef, useState, type CSSProperties, type PointerEvent } from 'react'
import { Group, Stack, Text } from '@mantine/core'
import { IconArrowsHorizontal } from '@tabler/icons-react'
import type { CompareSpec } from '@evaos/chat-core/widget'
import { mediaUrl } from '../media-url'
import { FramedImage } from './FramedImage'
import { MediaImage, WidgetTitle } from './parts'

/** Arrow keys move the divider this many percent; with Shift, STEP_BIG. */
const STEP = 5
const STEP_BIG = 20
/** Until the after image loads (widgets.rs GALLERY_ASPECT). */
const DEFAULT_ASPECT = 4 / 3
/** Width, height and ratio this close (a share of the larger) still count as one frame. */
const SAME_FRAME = 0.02

export interface Size {
  width: number
  height: number
}

/** Two shots of one frame (same viewport and crop): the only pairs a slider can compare. */
export function sameFrame(a: Size, b: Size): boolean {
  const near = (x: number, y: number): boolean => Math.abs(x - y) <= SAME_FRAME * Math.max(x, y)
  return (
    near(a.width, b.width) &&
    near(a.height, b.height) &&
    near(a.width / a.height, b.width / b.height)
  )
}

/**
 * Before/after slider: the after image fills the frame, the before image is clipped over it up to
 * the divider. Drag (or click) anywhere in the frame, or focus the divider and use the arrows.
 * Only two shots of one frame slide; once both have loaded and their sizes differ (a crop against
 * a full page, phone against desktop), they show apart, side by side. The labels sit under the
 * images in the theme's text color, never over the shots.
 */
export function CompareWidget({ spec }: { spec: CompareSpec }) {
  const [pos, setPos] = useState(50)
  const [sizes, setSizes] = useState<{ before?: Size; after?: Size }>({})
  const aspect =
    Math.max(...[sizes.before, sizes.after].map((s) => (s ? s.width / s.height : 0))) ||
    DEFAULT_ASPECT
  const apart = sizes.before && sizes.after ? !sameFrame(sizes.before, sizes.after) : false
  const frame = useRef<HTMLDivElement>(null)
  const dragging = useRef(false)

  const moveTo = (clientX: number): void => {
    const rect = frame.current?.getBoundingClientRect()
    if (!rect || rect.width <= 0) return
    setPos(Math.min(100, Math.max(0, ((clientX - rect.left) / rect.width) * 100)))
  }
  const onPointerDown = (e: PointerEvent<HTMLDivElement>): void => {
    dragging.current = true
    e.currentTarget.setPointerCapture?.(e.pointerId)
    moveTo(e.clientX)
  }
  const onPointerMove = (e: PointerEvent<HTMLDivElement>): void => {
    if (dragging.current) moveTo(e.clientX)
  }
  const onPointerUp = (e: PointerEvent<HTMLDivElement>): void => {
    dragging.current = false
    e.currentTarget.releasePointerCapture?.(e.pointerId)
  }

  const beforeLabel = spec.before.label ?? 'Before'
  const afterLabel = spec.after.label ?? 'After'
  const label = (text: string) => (
    <Text size="xs" fw={600}>
      {text}
    </Text>
  )
  if (apart)
    return (
      <Stack gap="sm" data-testid="widget-compare">
        {spec.title !== undefined ? <WidgetTitle>{spec.title}</WidgetTitle> : null}
        <div className="eva-w-compare-apart" data-testid="compare-apart">
          {[
            { side: spec.before, text: beforeLabel, id: 'before' },
            { side: spec.after, text: afterLabel, id: 'after' },
          ].map(({ side, text, id }) => (
            <Stack key={id} gap="xs" miw={0}>
              <FramedImage src={side.src} alt={text} testid={`compare-apart-${id}`} />
              {label(text)}
            </Stack>
          ))}
        </div>
      </Stack>
    )
  return (
    <Stack gap="sm" data-testid="widget-compare">
      {spec.title !== undefined ? <WidgetTitle>{spec.title}</WidgetTitle> : null}
      <div
        ref={frame}
        className="eva-w-frame eva-w-compare"
        data-testid="compare-frame"
        style={{ aspectRatio: aspect, '--eva-w-pos': `${pos}%` } as CSSProperties}
        onPointerDown={onPointerDown}
        onPointerMove={onPointerMove}
        onPointerUp={onPointerUp}
        onPointerCancel={onPointerUp}
      >
        <MediaImage
          src={mediaUrl(spec.after.src)}
          alt={afterLabel}
          onSize={(width, height) => setSizes((s) => ({ ...s, after: { width, height } }))}
          origin={{ kind: 'compare', src: spec.after.src }}
        />
        <MediaImage
          src={mediaUrl(spec.before.src)}
          alt={beforeLabel}
          onSize={(width, height) => setSizes((s) => ({ ...s, before: { width, height } }))}
          className="eva-w-compare-before"
          origin={{ kind: 'compare', src: spec.before.src }}
        />
        <div
          className="eva-w-compare-divider"
          role="slider"
          tabIndex={0}
          aria-label="Before and after divider"
          aria-valuemin={0}
          aria-valuemax={100}
          aria-valuenow={Math.round(pos)}
          aria-valuetext={`${Math.round(pos)}% before`}
          onKeyDown={(e) => {
            const step = e.shiftKey ? STEP_BIG : STEP
            const next =
              e.key === 'ArrowLeft'
                ? pos - step
                : e.key === 'ArrowRight'
                  ? pos + step
                  : e.key === 'Home'
                    ? 0
                    : e.key === 'End'
                      ? 100
                      : null
            if (next === null) return
            e.preventDefault()
            setPos(Math.min(100, Math.max(0, next)))
          }}
        >
          <span className="eva-w-compare-handle">
            <IconArrowsHorizontal size={14} stroke={2} />
          </span>
        </div>
      </div>
      <Group justify="space-between" wrap="nowrap" gap="sm">
        {label(beforeLabel)}
        {label(afterLabel)}
      </Group>
    </Stack>
  )
}
