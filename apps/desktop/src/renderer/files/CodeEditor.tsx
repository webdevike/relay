import type { MarkdownStyle } from '@evaos/contract'
import { readingStyle } from './markdown/reading-style'
import { useEffect, useRef, useState } from 'react'
import { changedRanges } from '@relay/protocol/text-diff'
import { useAppliedConfig, useColorScheme } from '../theme/theme-config'
import { registerPageChord } from '../hotkeys/router'
import { openLink } from '../navigation/open-link'
import {
  openFile,
  saveTab,
  setDirty,
  setEditorBridge,
  setSourceView,
  useFiles,
  useSpace,
  type EditorTab,
  type Reveal,
} from './files-store'
import { nameOf, parentOf } from './tree-model'
import { applyEvaTheme, languageFor, monaco } from './monaco-setup'
import { focusHeld } from '../agent/focus-safety'
import { drawAgentHighlights, drawAgentMarks } from './agent-cursors'
import { lineEdits, rebase } from './buffer-edits'
import {
  dismissHighlight,
  editHighlights,
  setLocalFocus,
  useHighlights,
  useMarks,
  type AgentMark,
} from './presence-store'
import { CodeComment, draftOf, type CodeDraft } from './CodeComment'
import {
  attachLivePreview,
  PROSE_OPTIONS,
  type BlockSlot,
  type LivePreview,
} from './markdown/live-preview'
import { isMarkdownPath } from './markdown/md-layout'
import { RenderedBlocks } from './markdown/RenderedBlocks'
import { AgentFollow } from './markdown/AgentFollow'

type Model = monaco.editor.ITextModel

/** Buffers outlive tab switches: one model per open file, with its clean version and view. */
const models = new Map<string, Model>()
const cleanVersion = new Map<string, number>()
const viewStates = new Map<string, monaco.editor.ICodeEditorViewState | null>()
/** The disk load each model last took in, so a reload applies once. */
const loadedId = new Map<string, number>()
/** The last quick-open or search jump applied, so switching tabs never repeats one. */
let appliedReveal = 0
/** Set while the app itself rewrites a buffer (an agent's write, a disk reload), not Isaac. */
let syncing = false

const keyOf = (root: string, path: string): string => `${root}\0${path}`

/** Runs a buffer rewrite that is not Isaac's typing (see `syncing`). */
function rewrite(run: () => void): void {
  syncing = true
  try {
    run()
  } finally {
    syncing = false
  }
}

function modelFor(root: string, path: string, text: string): Model {
  const key = keyOf(root, path)
  let model = models.get(key)
  if (!model || model.isDisposed()) {
    const uri = monaco.Uri.file(`${root}/${path}`)
    monaco.editor.getModel(uri)?.dispose()
    model = monaco.editor.createModel(text, languageFor(nameOf(path)), uri)
    models.set(key, model)
    cleanVersion.set(key, model.getAlternativeVersionId())
    // Lines an agent points at follow the code they name; Isaac editing them clears them.
    model.onDidChangeContent((e) => {
      if (e.isFlush) return
      editHighlights(
        key,
        e.changes.map((c) => ({
          startLine: c.range.startLineNumber,
          endLine: c.range.endLineNumber,
          delta: c.text.split('\n').length - 1 - (c.range.endLineNumber - c.range.startLineNumber),
        })),
        !syncing,
      )
    })
  }
  return model
}

/** Drops the buffers of tabs that closed. */
function pruneModels(root: string, open: ReadonlySet<string>): void {
  for (const [key, model] of models) {
    const [r, p] = key.split('\0') as [string, string]
    if (r !== root || open.has(p)) continue
    model.dispose()
    models.delete(key)
    cleanVersion.delete(key)
    viewStates.delete(key)
    loadedId.delete(key)
  }
}

setEditorBridge({
  text: (root, path) => models.get(keyOf(root, path))?.getValue() ?? null,
  markClean: (root, path) => {
    const key = keyOf(root, path)
    const model = models.get(key)
    if (model) cleanVersion.set(key, model.getAlternativeVersionId())
  },
  sync: (root, path, base, next) => {
    const key = keyOf(root, path)
    const model = models.get(key)
    if (!model || model.isDisposed()) return { ok: true, ranges: null, dirty: false }
    const ours = model.getValue()
    const clean = model.getAlternativeVersionId() === cleanVersion.get(key)
    const r = rebase(ours, clean, base, next)
    if (!r.ok) return r
    if (r.text !== ours) {
      // Line by line, so carets and selections outside the change stay put; undo takes it back.
      rewrite(() =>
        model.pushEditOperations(
          [],
          lineEdits(ours, r.text).map((e) => ({
            range: monaco.Range.fromPositions(
              model.getPositionAt(e.start),
              model.getPositionAt(e.end),
            ),
            text: e.text,
          })),
          () => null,
        ),
      )
    }
    if (!r.dirty) cleanVersion.set(key, model.getAlternativeVersionId())
    return { ok: true, ranges: changedRanges(ours, r.text), dirty: r.dirty }
  },
})

/** Isaac's caret and selection in `editor` as the host should hear it. */
function publishFocus(editor: monaco.editor.IStandaloneCodeEditor, key: string | null): void {
  const model = editor.getModel()
  const sel = editor.getSelection()
  if (key === null || !model || !sel) return
  const [root, path] = key.split('\0') as [string, string]
  setLocalFocus({
    root,
    path,
    caret: { line: sel.positionLineNumber, column: sel.positionColumn },
    ...(sel.isEmpty()
      ? {}
      : {
          selection: {
            start: { line: sel.startLineNumber, column: sel.startColumn },
            end: { line: sel.endLineNumber, column: sel.endColumn },
          },
          selectedText: model.getValueInRange(sel).slice(0, 2000),
        }),
  })
}

/** The nearest painted background above `el`, so the editor sits on the panel's surface. */
function surfaceOf(el: HTMLElement): HTMLElement {
  for (let n: HTMLElement | null = el; n; n = n.parentElement) {
    const bg = getComputedStyle(n).backgroundColor
    if (bg && !/rgba?\(.*[,/]\s*0\s*\)$/.test(bg) && bg !== 'transparent') return n
  }
  return el
}

function applyReveal(editor: monaco.editor.IStandaloneCodeEditor, r: Reveal): void {
  const model = editor.getModel()
  if (!model) return
  const last = model.getLineCount()
  const line = Math.min(Math.max(1, r.line), last)
  const col = Math.min(Math.max(1, r.column), model.getLineMaxColumn(line))
  // A link back to a comment selects its whole lines; a jump puts the cursor on its match.
  const end = r.endLine === undefined ? null : Math.min(Math.max(line, r.endLine), last)
  const range =
    end === null
      ? new monaco.Range(line, col, line, Math.min(col + r.length, model.getLineMaxColumn(line)))
      : new monaco.Range(line, 1, end, model.getLineMaxColumn(end))
  editor.setSelection(range)
  editor.revealRangeInCenterIfOutsideViewport(range, monaco.editor.ScrollType.Immediate)
  if (!focusHeld()) editor.focus()
}

export interface CodeEditorProps {
  root: string
  tab: EditorTab & { content: { kind: 'text'; text: string } }
  /**
   * Markdown drawn rendered (markdown/live-preview.ts) on the same buffer. Switching remounts the
   * editor (EditorArea keys it by mode); the buffer, its undo and its dirty state stay.
   */
  rendered: boolean
  markdownStyle: MarkdownStyle
}

const NO_MARKS: readonly AgentMark[] = []

/** A link in a rendered file: a URL opens like any link, a relative path opens here in Files. */
function followLink(root: string, path: string, url: string): void {
  if (/^[a-z][\w+.-]*:/i.test(url)) {
    openLink(url)
    return
  }
  const target = decodeURI(url.split('#')[0] ?? '')
  if (target === '') return
  const parts: string[] = []
  for (const p of `${parentOf(path)}/${target}`.split('/')) {
    if (p === '..') parts.pop()
    else if (p !== '' && p !== '.') parts.push(p)
  }
  openFile(root, parts.join('/'), { pin: true })
}

/** One Monaco editor for the active text tab; switching tabs swaps models and view state. */
export function CodeEditor({ root, tab, rendered, markdownStyle }: CodeEditorProps) {
  const host = useRef<HTMLDivElement>(null)
  const editorRef = useRef<monaco.editor.IStandaloneCodeEditor | null>(null)
  const current = useRef<string | null>(null)
  const [editorOn, setEditorOn] = useState<monaco.editor.IStandaloneCodeEditor | null>(null)
  const [draft, setDraft] = useState<CodeDraft | null>(null)
  const [slots, setSlots] = useState<readonly BlockSlot[]>([])
  const preview = useRef<LivePreview | null>(null)
  const markdownKey = useRef<monaco.editor.IContextKey<boolean> | null>(null)
  const scheme = useColorScheme()
  const config = useAppliedConfig()
  const reveal = useSpace(root, (w) => w.reveal, null)
  const quickOpen = useFiles((s) => s.quickOpen)
  const openPaths = useSpace(root, (w) => w.tabs.map((t) => t.path).join('\0'), '')
  const marks = useMarks(root, tab.path)
  const highlights = useHighlights(root, tab.path)

  // Create once per mode.
  useEffect(() => {
    const el = host.current
    if (!el) return
    const style = getComputedStyle(el)
    const font = style.getPropertyValue(rendered ? '--eva-font-ui' : '--eva-font-code').trim()
    const reading = readingStyle(markdownStyle, config.scale, config.fontFamily)
    const editor = monaco.editor.create(el, {
      model: null,
      automaticLayout: true,
      minimap: { enabled: false },
      multiCursorModifier: 'alt',
      fontFamily: font || undefined,
      fontSize: 13,
      lineHeight: 20,
      fontLigatures: false,
      scrollBeyondLastLine: false,
      smoothScrolling: true,
      renderLineHighlight: 'line',
      roundedSelection: true,
      cursorBlinking: 'smooth',
      padding: { top: 8, bottom: 8 },
      fixedOverflowWidgets: true,
      tabSize: 2,
      detectIndentation: true,
      bracketPairColorization: { enabled: true },
      guides: { indentation: true, bracketPairs: false },
      stickyScroll: { enabled: true },
      scrollbar: { verticalScrollbarSize: 10, horizontalScrollbarSize: 10, useShadows: false },
      overviewRulerLanes: 2,
      hideCursorInOverviewRuler: true,
      find: { addExtraSpaceOnTop: false, seedSearchStringFromSelection: 'selection' },
      ...(rendered ? PROSE_OPTIONS : {}),
      ...reading?.options,
    })
    editorRef.current = editor
    setEditorOn(editor)
    // Comment on the selected lines (also the button by the selection, CodeComment).
    const comment = editor.addAction({
      id: 'eva.files.comment',
      label: 'Comment',
      contextMenuGroupId: 'navigation',
      contextMenuOrder: 0,
      precondition: 'editorHasSelection',
      run: () => setDraft(draftOf(editor, current.current)),
    })
    // A Markdown file's other view, in the editor's command palette (F1) as in the tab menu.
    markdownKey.current = editor.createContextKey('evaMarkdown', false)
    const otherView = editor.addAction({
      id: rendered ? 'eva.files.openSource' : 'eva.files.openRendered',
      label: rendered ? 'Open as Source' : 'Open Rendered',
      precondition: 'evaMarkdown',
      run: () => {
        const key = current.current
        if (key === null) return
        const [r, p] = key.split('\0') as [string, string]
        setSourceView(r, p, rendered)
      },
    })
    if (rendered)
      preview.current = attachLivePreview(editor, {
        reading,
        onBlocks: setSlots,
        openLink: (url) => {
          const key = current.current
          if (key === null) return
          const [r, p] = key.split('\0') as [string, string]
          followLink(r, p, url)
        },
      })
    const offContent = editor.onDidChangeModelContent(() => {
      const model = editor.getModel()
      const key = current.current
      if (!model || key === null) return
      const [r, p] = key.split('\0') as [string, string]
      setDirty(r, p, model.getAlternativeVersionId() !== cleanVersion.get(key))
    })
    const offCursor = editor.onDidChangeCursorSelection(() => publishFocus(editor, current.current))
    editor.addCommand(monaco.KeyMod.CtrlCmd | monaco.KeyCode.KeyS, () => {
      const key = current.current
      if (key === null) return
      const [r, p] = key.split('\0') as [string, string]
      void saveTab(r, p, false)
    })
    // Cmd+F is the app's search chord; inside the editor it opens the editor's own find. Esc
    // closes the editor's find widget and extra cursors before any app overlay.
    const inEditor = (): 'yield' | false => (editor.hasWidgetFocus() ? 'yield' : false)
    const offFind = registerPageChord('cmd+f', inEditor)
    const offEsc = registerPageChord('escape', inEditor)
    return () => {
      offFind()
      offEsc()
      offContent.dispose()
      comment.dispose()
      otherView.dispose()
      offCursor.dispose()
      preview.current?.dispose()
      preview.current = null
      setLocalFocus(null)
      const key = current.current
      if (key !== null) viewStates.set(key, editor.saveViewState())
      editor.dispose()
      editorRef.current = null
      setEditorOn(null)
      current.current = null
    }
  }, [rendered])

  // Theme follows the app (light/dark and the theme settings).
  useEffect(() => {
    const el = host.current
    if (el) applyEvaTheme(surfaceOf(el), scheme === 'dark')
  }, [scheme, config])

  // Swap in the tab's model; reload a clean buffer when the disk version changed.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor) return
    const key = keyOf(root, tab.path)
    const model = modelFor(root, tab.path, tab.content.text)
    if (loadedId.get(key) === undefined) loadedId.set(key, tab.loadId)
    else if (loadedId.get(key) !== tab.loadId) {
      loadedId.set(key, tab.loadId)
      if (model.getValue() !== tab.content.text) {
        rewrite(() =>
          model.pushEditOperations(
            [],
            [{ range: model.getFullModelRange(), text: tab.content.text }],
            () => null,
          ),
        )
      }
      cleanVersion.set(key, model.getAlternativeVersionId())
      setDirty(root, tab.path, false)
    }
    if (current.current !== key) {
      if (current.current !== null) viewStates.set(current.current, editor.saveViewState())
      current.current = key
      setDraft(null)
      editor.setModel(model)
      markdownKey.current?.set(isMarkdownPath(tab.path))
      const view = viewStates.get(key)
      if (view) editor.restoreViewState(view)
      // From the other view of the same file the caret carries; its line shows.
      const at = editor.getPosition()
      if (view && at) editor.revealPositionInCenterIfOutsideViewport(at)
      if (!quickOpen && !focusHeld()) editor.focus()
      publishFocus(editor, key)
    }
  }, [root, tab.path, tab.loadId, tab.content.text, quickOpen])

  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !reveal || reveal.path !== tab.path || reveal.nonce === appliedReveal) return
    appliedReveal = reveal.nonce
    applyReveal(editor, reveal)
  }, [reveal, tab.path])

  // Agents' carets and changed lines in this file, until their marks fade.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || current.current !== keyOf(root, tab.path)) return
    preview.current?.setAgents(marks ?? NO_MARKS)
    return marks ? drawAgentMarks(editor, marks) : undefined
  }, [marks, root, tab.path])

  // Lines agents point at (files.highlight), until replaced, cleared, edited or dismissed.
  useEffect(() => {
    const editor = editorRef.current
    if (!editor || !highlights || current.current !== keyOf(root, tab.path)) return
    return drawAgentHighlights(editor, highlights, (id) => dismissHighlight(root, tab.path, id))
  }, [highlights, root, tab.path])

  useEffect(() => {
    pruneModels(root, new Set(openPaths.split('\0')))
  }, [root, openPaths])

  // `monaco-component` puts Monaco's theme variables on the host: the context menu renders in a
  // shadow root hung off it (outside `.monaco-editor`), and reads its colors from them.
  return (
    <div className="eva-files-code">
      <div ref={host} className="eva-files-monaco monaco-component" data-testid="files-editor" />
      <CodeComment editor={editorOn} current={current} draft={draft} onDraft={setDraft} />
      {rendered ? <RenderedBlocks slots={slots} file={`${root}/${tab.path}`} /> : null}
      {rendered && editorOn ? <AgentFollow editor={editorOn} marks={marks ?? NO_MARKS} /> : null}
    </div>
  )
}
