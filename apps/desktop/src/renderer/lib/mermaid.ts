/**
 * Mermaid diagrams in the renderer (chat ```mermaid fences, canvas explainers), drawn in the app's
 * palette and type by the config the phone shares (@relay/widget-runtime/mermaid). Mermaid loads
 * as its own chunk on the first diagram. Its config is global, so draws run one at a time, and
 * drawings are kept by source and theme: a row the virtual list remounts shows at once.
 */
import { useMemo, useSyncExternalStore } from 'react'
import type { FrameTheme } from '@relay/widget-runtime/frame'
import { mermaidConfig } from '@relay/widget-runtime/mermaid'
import { useAppliedConfig, useColorScheme } from '../theme/theme-config'
import { frameThemeFor } from '../chat/widgets/frame-theme'

export type Drawn =
  | { state: 'loading' }
  | { state: 'ready'; svg: string; width: number; height: number }
  | { state: 'failed' }

const LOADING: Drawn = { state: 'loading' }
const MAX_KEPT = 100
const drawn = new Map<string, Drawn>()
const listeners = new Set<() => void>()
let queue: Promise<unknown> = Promise.resolve()
let counter = 0

/** The SVG's drawn size from its viewBox (Mermaid sizes it by `max-width` only). */
function sizeOf(svg: string): { width: number; height: number } {
  const box = /viewBox="([^"]+)"/
    .exec(svg)?.[1]
    ?.trim()
    .split(/[\s,]+/)
    .map(Number)
  const width = box?.[2]
  const height = box?.[3]
  return width && height && width > 0 && height > 0
    ? { width, height }
    : { width: 600, height: 400 }
}

function settle(key: string, value: Drawn): void {
  drawn.delete(key)
  drawn.set(key, value)
  if (drawn.size > MAX_KEPT) drawn.delete(drawn.keys().next().value!)
  for (const listener of listeners) listener()
}

function draw(key: string, source: string, theme: FrameTheme): void {
  drawn.set(key, LOADING)
  const run = queue.then(async () => {
    // Dynamic on purpose: Mermaid is large, so it stays its own chunk until a diagram draws.
    const { default: mermaid } = await import('mermaid')
    mermaid.initialize(mermaidConfig(theme))
    counter += 1
    const { svg } = await mermaid.render(`eva-mermaid-${counter}`, source)
    return svg
  })
  queue = run.catch(() => undefined)
  run.then(
    (svg) => settle(key, { state: 'ready', svg, ...sizeOf(svg) }),
    () => settle(key, { state: 'failed' }),
  )
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

/** The app's palette and type as a diagram draws with them (Settings > Theme, light or dark). */
export function useDiagramTheme(): FrameTheme {
  const config = useAppliedConfig()
  const scheme = useColorScheme()
  return useMemo(() => frameThemeFor(config, scheme), [config, scheme])
}

/** `source` drawn in the app's theme: loading until Mermaid answers, then the SVG or failed. */
export function useMermaid(source: string): Drawn {
  const theme = useDiagramTheme()
  const key = useMemo(() => JSON.stringify([source, theme]), [source, theme])
  // Starting the draw here is idempotent: the first reader of a key starts it, later ones wait.
  if (!drawn.has(key)) draw(key, source, theme)
  return useSyncExternalStore(subscribe, () => drawn.get(key) ?? LOADING)
}
