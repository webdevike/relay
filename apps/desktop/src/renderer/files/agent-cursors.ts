import type { AgentHighlight, AgentMark } from './presence-store'
import { monaco } from './monaco-setup'

// Agents in the open buffer: each agent's labeled caret (a content widget at the end of its last
// change) and a highlight on the lines it changed, in its color, fading out with its mark
// (presence-store.ts). Colors are per agent, so their classes are written into one style sheet.

const styled = new Set<string>()
let sheet: HTMLStyleElement | null = null

/** The class suffix for `#rrggbb`, with its rules written once. */
function colorClass(color: string): string {
  const hex = color.slice(1).toLowerCase()
  if (!styled.has(hex)) {
    styled.add(hex)
    sheet ??= document.head.appendChild(document.createElement('style'))
    sheet.append(
      `.eva-agent-line-${hex}{background:#${hex}1f}` +
        `.eva-agent-gutter-${hex}{border-left:3px solid #${hex};margin-left:2px}`,
    )
  }
  return hex
}

function caretWidget(
  id: string,
  mark: AgentMark,
  line: number,
  column: number,
): monaco.editor.IContentWidget {
  const node = document.createElement('div')
  node.className = `eva-agent-caret${mark.fading ? ' is-fading' : ''}${line === 1 ? ' is-below' : ''}`
  node.style.setProperty('--who', mark.agent.color)
  node.dataset.testid = `agent-caret-${mark.agent.name}`
  const label = document.createElement('div')
  label.className = 'eva-agent-label'
  if (mark.agent.avatarUrl) {
    const img = document.createElement('img')
    img.className = 'eva-agent-avatar'
    img.src = mark.agent.avatarUrl
    img.alt = ''
    label.append(img)
  }
  label.append(mark.agent.name)
  if (mark.intent) {
    // The caption shows in rendered Markdown (files.css); code keeps the tag to the name.
    label.title = mark.intent
    const intent = document.createElement('span')
    intent.className = 'eva-agent-intent'
    intent.textContent = mark.intent
    label.append(intent)
  }
  node.append(label)
  return {
    getId: () => id,
    getDomNode: () => node,
    getPosition: () => ({
      position: { lineNumber: line, column },
      preference: [monaco.editor.ContentWidgetPositionPreference.EXACT],
    }),
  }
}

/** Draws `marks` in `editor`'s model; returns the undo. */
export function drawAgentMarks(
  editor: monaco.editor.IStandaloneCodeEditor,
  marks: readonly AgentMark[],
): () => void {
  const model = editor.getModel()
  if (!model || marks.length === 0) return () => undefined
  const lines = model.getLineCount()
  const clampLine = (n: number): number => Math.min(Math.max(1, n), lines)
  const decorations: monaco.editor.IModelDeltaDecoration[] = []
  const widgets: monaco.editor.IContentWidget[] = []
  for (const mark of marks) {
    const hex = colorClass(mark.agent.color)
    const fade = mark.fading ? ' is-fading' : ''
    for (const r of mark.ranges) {
      decorations.push({
        range: new monaco.Range(clampLine(r.startLine), 1, clampLine(r.endLine), 1),
        options: {
          isWholeLine: true,
          className: `eva-agent-line eva-agent-line-${hex}${fade}`,
          linesDecorationsClassName: `eva-agent-gutter eva-agent-gutter-${hex}${fade}`,
          overviewRuler: {
            color: mark.agent.color,
            position: monaco.editor.OverviewRulerLane.Right,
          },
        },
      })
    }
    const line = clampLine(mark.caret.line)
    const column = Math.min(Math.max(1, mark.caret.column), model.getLineMaxColumn(line))
    widgets.push(caretWidget(`eva-agent-caret-${hex}-${mark.seq}`, mark, line, column))
  }
  const collection = editor.createDecorationsCollection(decorations)
  for (const w of widgets) editor.addContentWidget(w)
  return () => {
    collection.clear()
    for (const w of widgets) editor.removeContentWidget(w)
  }
}

/** The note row above a highlighted range: the agent's face, its note (else its name) and a dismiss. */
function noteRow(h: AgentHighlight, note: string | undefined, onDismiss: () => void): HTMLElement {
  const row = document.createElement('div')
  row.className = 'eva-agent-note'
  row.style.setProperty('--who', h.agent.color)
  const pill = document.createElement('div')
  pill.className = 'eva-agent-note-pill'
  pill.title = `${h.agent.name}${note ? `: ${note}` : ''}`
  if (h.agent.avatarUrl) {
    const img = document.createElement('img')
    img.className = 'eva-agent-avatar'
    img.src = h.agent.avatarUrl
    img.alt = ''
    pill.append(img)
  } else {
    const who = document.createElement('b')
    who.textContent = h.agent.name
    pill.append(who)
  }
  const text = document.createElement('span')
  text.className = 'eva-agent-note-text'
  text.textContent = note ?? h.agent.name
  pill.append(text)
  const close = document.createElement('button')
  close.type = 'button'
  close.className = 'eva-agent-note-close'
  close.setAttribute('aria-label', 'Dismiss')
  close.textContent = '×'
  close.addEventListener('mousedown', (e) => e.preventDefault())
  close.addEventListener('click', (e) => {
    e.stopPropagation()
    onDismiss()
  })
  pill.append(close)
  row.append(pill)
  return row
}

/**
 * Draws the ranges agents point at (files.highlight) in `editor`'s model: a tint and gutter bar
 * in each agent's color, its note in a row of its own above the range. Returns the undo.
 */
export function drawAgentHighlights(
  editor: monaco.editor.IStandaloneCodeEditor,
  highlights: readonly AgentHighlight[],
  onDismiss: (id: number) => void,
): () => void {
  const model = editor.getModel()
  if (!model || highlights.length === 0) return () => undefined
  const lines = model.getLineCount()
  const clampLine = (n: number): number => Math.min(Math.max(1, n), lines)
  const decorations: monaco.editor.IModelDeltaDecoration[] = []
  const zones: string[] = []
  editor.changeViewZones((acc) => {
    for (const h of highlights) {
      const hex = colorClass(h.agent.color)
      for (const r of h.ranges) {
        const start = clampLine(r.startLine)
        decorations.push({
          range: new monaco.Range(start, 1, clampLine(r.endLine), 1),
          options: {
            isWholeLine: true,
            className: `eva-agent-line eva-agent-line-${hex}`,
            linesDecorationsClassName: `eva-agent-gutter eva-agent-gutter-${hex}`,
            overviewRuler: {
              color: h.agent.color,
              position: monaco.editor.OverviewRulerLane.Right,
            },
          },
        })
        zones.push(
          acc.addZone({
            afterLineNumber: start - 1,
            heightInPx: 24,
            domNode: noteRow(h, r.note, () => onDismiss(r.id)),
            suppressMouseDown: true,
          }),
        )
      }
    }
  })
  const collection = editor.createDecorationsCollection(decorations)
  return () => {
    collection.clear()
    editor.changeViewZones((acc) => {
      for (const id of zones) acc.removeZone(id)
    })
  }
}
