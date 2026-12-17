// The Files reading styles' type scale (Settings > Markdown style): pure numbers, so a surface that
// draws rendered Markdown without Monaco (the ticket vault) uses the same type as the Files editor.
import type { MarkdownStyle } from '@evaos/contract'
import { defaultConfig } from '@relay/widget-runtime/theme'

const styles = {
  editorial: {
    body: 16,
    leading: 27,
    measure: 72,
    top: 40,
    gap: 29,
    sizes: [34, 26, 21, 18, 16, 15],
    weights: [700, 700, 700, 600, 600, 600],
  },
  clean: {
    body: 15,
    leading: 23,
    measure: 76,
    top: 26,
    gap: 18,
    sizes: [25, 21, 18, 16, 15, 14],
    weights: [700, 650, 650, 600, 600, 600],
  },
  writer: {
    body: 17,
    leading: 28,
    measure: 68,
    top: 48,
    gap: 25,
    sizes: [26, 22, 20, 18, 17, 16],
    weights: [550, 550, 500, 500, 500, 500],
  },
}

export function readingStyle(name: MarkdownStyle, scale: number, family: string) {
  if (name === 'classic') return undefined
  const s = styles[name]
  const px = (size: number) => Math.round(size * scale)
  // Keep prose proportional even with Relay's monospace theme.
  const body = /monospace|mono\b/i.test(family) ? defaultConfig.fontFamily : family
  const headings = name === 'editorial' ? 'Georgia, serif' : body
  const fontSize = px(s.body)
  const lineHeight = px(s.leading)
  const codeSize = px(s.body - 2)
  const levels = new Map(
    s.sizes.map((size, i) => [
      'h' + String(i + 1),
      {
        size: px(size),
        weight: String(s.weights[i]),
        lineHeight: Math.max(1, Math.round(px(size) * 1.32) / lineHeight),
      },
    ]),
  )
  return {
    name,
    body,
    headings,
    fontSize,
    lineHeight,
    codeSize,
    levels,
    gap: px(s.gap),
    measure: s.measure,
    options: {
      fontFamily: body,
      fontSize,
      lineHeight,
      padding: { top: px(s.top), bottom: px(60) },
    },
  }
}

export type ReadingStyle = NonNullable<ReturnType<typeof readingStyle>>
