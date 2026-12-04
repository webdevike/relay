import { startTransition, useEffect, useLayoutEffect, useState, type RefObject } from 'react'
import { applyLook } from './look'
import { LookBackdrop } from './LookBackdrop'
import { useAppliedLook } from './theme-config'
import './look.css'

/**
 * The theme's shell look on the window: its tokens and attributes on the shell root, and the
 * background behind the whole window. The default look writes nothing and draws nothing.
 */
export function ShellLookLayer({ target }: { target: RefObject<HTMLElement | null> }) {
  // A theme switch changes the palette and the look at once: the look (attributes, tokens, art)
  // lands in the frame after the palette's render commits, so the two restyles of the whole
  // window never share a frame.
  const shown = useAppliedLook()
  const [drawn, setDrawn] = useState(shown)
  useEffect(() => {
    if (drawn === shown) return
    const frame = requestAnimationFrame(() => startTransition(() => setDrawn(shown)))
    return () => cancelAnimationFrame(frame)
  }, [drawn, shown])
  const { look, scheme, colors, accent, primary } = drawn
  useLayoutEffect(() => {
    if (target.current) applyLook(target.current, look, scheme, colors, accent, primary)
  }, [target, look, scheme, colors, accent, primary])
  if (look.background.kind === 'none') return null
  return <LookBackdrop look={look} scheme={scheme} colors={colors} accent={accent} fixed />
}
