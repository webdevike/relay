import { Tooltip as MantineTooltip, type TooltipProps } from '@mantine/core'
import { useMergedRef } from '@mantine/hooks'
import {
  cloneElement,
  isValidElement,
  useEffect,
  useRef,
  useState,
  type PointerEvent,
  type Ref,
  type SyntheticEvent,
} from 'react'

type ChildProps = Record<string, unknown>
type Handler = (e: SyntheticEvent) => void

/**
 * Mantine's Tooltip, mounted the first time its child is hovered (or focused, with
 * `events.focus`). A closed Mantine Tooltip still runs floating-ui, its styles and a portal on
 * every render: pages of cards with a few icon buttons each mounted thousands of them (Feed 3,600,
 * Board 2,400, 2026-12-04) and froze navigation for 100 to 270 ms. Until then only the child
 * renders; after, Mantine's Tooltip shows beside it (`target` mode, opened from here), so the child
 * keeps its DOM node and state. Controlled (`opened`) and `target` tooltips are Mantine's as is.
 */
export function Tooltip(props: TooltipProps & { ref?: Ref<HTMLElement> }) {
  const {
    children,
    opened,
    target,
    events,
    openDelay = 0,
    closeDelay = 0,
    disabled = false,
    refProp = 'ref',
    onMouseEnter,
    onMouseLeave,
    onClick,
    ref,
    ...rest
  } = props
  const [armed, setArmed] = useState(false)
  const [open, setOpen] = useState(false)
  const timer = useRef<number | undefined>(undefined)
  useEffect(() => () => window.clearTimeout(timer.current), [])
  const node = useRef<HTMLElement | null>(null)
  const child = isValidElement<ChildProps>(children) ? children : null
  const merged = useMergedRef(node, child?.props[refProp] as Ref<HTMLElement> | undefined, ref)

  if (opened !== undefined || target !== undefined || child === null) {
    return <MantineTooltip {...props} />
  }

  const show = (on: boolean): void => {
    window.clearTimeout(timer.current)
    if (on) setArmed(true)
    const delay = on ? openDelay : closeDelay
    if (delay > 0) timer.current = window.setTimeout(() => setOpen(on), delay)
    else setOpen(on)
  }
  const own = child.props
  const chain =
    (name: string, fn: Handler): Handler =>
    (e) => {
      ;(own[name] as Handler | undefined)?.(e)
      fn(e)
    }
  const extra: ChildProps = { [refProp]: merged }
  if (events?.hover ?? true) {
    // Mouse and pen only: Mantine's tooltip does not open on touch by default either.
    const mouse = (on: boolean) => (e: SyntheticEvent) => {
      if ((e as PointerEvent).pointerType !== 'touch') show(on)
    }
    extra.onPointerEnter = chain('onPointerEnter', mouse(true))
    extra.onPointerLeave = chain('onPointerLeave', mouse(false))
  }
  if (events?.focus ?? false) {
    extra.onFocus = chain('onFocus', () => show(true))
    extra.onBlur = chain('onBlur', () => show(false))
  }
  if (onMouseEnter) extra.onMouseEnter = chain('onMouseEnter', onMouseEnter as Handler)
  if (onMouseLeave) extra.onMouseLeave = chain('onMouseLeave', onMouseLeave as Handler)
  if (onClick) extra.onClick = chain('onClick', onClick as Handler)

  return (
    <>
      {armed && !disabled ? <MantineTooltip {...rest} target={node} opened={open} /> : null}
      {cloneElement(child, extra)}
    </>
  )
}
