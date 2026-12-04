import { useLayoutEffect, type RefObject } from 'react'
import { applyLook } from './look'
import { LookBackdrop } from './LookBackdrop'
import { useAppliedLook } from './theme-config'
import './look.css'

/**
 * The theme's shell look on the window: its tokens and attributes on the shell root, and the
 * background behind the whole window. The default look writes nothing and draws nothing.
 */
export function ShellLookLayer({ target }: { target: RefObject<HTMLElement | null> }) {
  const { look, scheme, colors, accent } = useAppliedLook()
  useLayoutEffect(() => {
    if (target.current) applyLook(target.current, look, scheme, colors)
  }, [target, look, scheme, colors])
  if (look.background.kind === 'none') return null
  return <LookBackdrop look={look} colors={colors} accent={accent} fixed />
}
