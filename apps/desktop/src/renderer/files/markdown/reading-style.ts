import type { MarkdownStyle } from '@evaos/contract'
import { defaultConfig } from '@relay/widget-runtime/theme'
import { monaco } from '../monaco-setup'
import type { MdLayout } from './md-layout'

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

type Editor = monaco.editor.IStandaloneCodeEditor

/** Monaco wraps using the base font, before applying inline CSS. Reserve the extra width of
 * larger words as invisible, nonbreaking view text. Cursor motion skips the spacers. */
function reserveWidth(
  out: monaco.editor.IModelDeltaDecoration[],
  line: number,
  text: string,
  base: CanvasRenderingContext2D,
  actual: CanvasRenderingContext2D,
  space: number,
  startColumn = 1,
  stretch = 1,
) {
  let remainder = 0
  for (const m of text.matchAll(/\S{1,12}/gu)) {
    remainder += actual.measureText(m[0]).width * stretch - base.measureText(m[0]).width
    const count = Math.round(remainder / space)
    if (count <= 0) continue
    remainder -= count * space
    const column = m.index + m[0].length + startColumn
    out.push({
      range: new monaco.Range(line, column, line, column),
      options: {
        showIfCollapsed: true,
        before: {
          content: '\u00a0'.repeat(count),
          cursorStops: monaco.editor.InjectedTextCursorStops.None,
          inlineClassName: 'eva-md-conceal',
          inlineClassNameAffectsLetterSpacing: true,
        },
      },
    })
  }
}

/** These decorations affect wrapping. Keep them separate from the caret-dependent syntax. */
export function readingLayout(editor: Editor, layout: MdLayout, style: ReadingStyle) {
  const out: monaco.editor.IModelDeltaDecoration[] = []
  const model = editor.getModel()
  if (!model) return out
  const info = editor.getOption(monaco.editor.EditorOption.fontInfo)
  const width =
    editor.getOption(monaco.editor.EditorOption.wordWrapColumn) *
    info.typicalHalfwidthCharacterWidth
  const space = Math.max(1, info.spaceWidth)
  const base = document.createElement('canvas').getContext('2d')
  const actual = document.createElement('canvas').getContext('2d')
  if (base) base.font = `${style.fontSize}px ${style.body}`
  const indent = Math.ceil((style.fontSize * 1.55) / space)
  editor.getContainerDomNode().style.setProperty('--md-indent', `${indent * space}px`)
  editor.getContainerDomNode().style.setProperty('--md-space', `${space}px`)
  if (base && actual) {
    const mono = getComputedStyle(editor.getContainerDomNode()).getPropertyValue('--eva-font-code')
    actual.font = `${style.codeSize}px ${mono}`
    for (const [line, kinds] of layout.lines) {
      if (!kinds.includes('code')) continue
      const text = model.getLineContent(line)
      if (text.length * style.codeSize > width) reserveWidth(out, line, text, base, actual, space)
    }
    for (const span of layout.spans) {
      if (span.kind !== 'code') continue
      const from = model.getPositionAt(span.start)
      const to = model.getPositionAt(span.end)
      for (let line = from.lineNumber; line <= to.lineNumber; line++) {
        const start = line === from.lineNumber ? from.column : 1
        const end = line === to.lineNumber ? to.column : model.getLineMaxColumn(line)
        reserveWidth(
          out,
          line,
          model.getLineContent(line).slice(start - 1, end - 1),
          base,
          actual,
          space,
          start,
        )
      }
    }
  }
  for (const [line, kinds] of layout.lines) {
    const level = kinds.map((k) => style.levels.get(k)).find(Boolean)
    if (level && base && actual) {
      actual.font = `${level.weight} ${level.size}px ${style.headings}`
      // Balance a short second line instead of leaving a single word under a full title.
      const text = model.getLineContent(line)
      const ratio = actual.measureText(text).width / width
      const stretch = ratio > 1 && ratio < 1.5 ? 1.55 / ratio : 1
      reserveWidth(out, line, text, base, actual, space, 1, stretch)
    }
  }
  // A blank source line separates paragraphs. Keep it editable, and give the
  // next heading more breathing room than the text following it.
  const headingAt = (l: number) => layout.lines.get(l)?.some((k) => style.levels.has(k))
  for (let line = 1; line <= model.getLineCount(); line++) {
    if (model.getLineMaxColumn(line) !== 1 || layout.lines.has(line)) continue
    const height = headingAt(line + 1)
      ? style.gap
      : headingAt(line - 1)
        ? style.fontSize * 0.4
        : style.fontSize * 0.85
    out.push({
      range: new monaco.Range(line, 1, line, 1),
      options: { isWholeLine: true, lineHeight: height / style.lineHeight },
    })
  }
  // Leading spaces participate in Monaco's 'same' wrapping indent. The marker hangs
  // back into the last step, so every continuation starts under the first word.
  for (const [line, depth] of layout.listDepth) {
    const leading = model.getLineFirstNonWhitespaceColumn(line) - 1
    if (leading < 0) continue
    const count = depth * indent - leading
    if (count > 0)
      out.push({
        range: new monaco.Range(line, 1, line, 1),
        options: {
          showIfCollapsed: true,
          before: {
            content: ' '.repeat(count),
            cursorStops: monaco.editor.InjectedTextCursorStops.None,
          },
        },
      })
  }
  return out
}
