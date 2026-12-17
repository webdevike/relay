// fn-key dictation (dictation.machine.ts) wired to the world: the helper (helper.ts) reports the fn
// key, records and transcribes (live while listening, for the indicator; the whole clip once fn is
// let go, for the words that are typed); cleanup.ts tidies the words; they are typed into the
// focused field. In Relay that is the focused page itself (webContents.insertText, no clipboard);
// in any other app the helper pastes them. A small floating window (renderer dictation.html) shows
// what is going on, the live words included. Settings live in dictation.json in the config dir.
import { setTimeout as sleep } from 'node:timers/promises'
import path from 'node:path'
import { BaseWindow, BrowserWindow, screen, webContents } from 'electron'
import { createActor, fromPromise } from 'xstate'
import {
  DEFAULT_DICTATION_SETTINGS,
  DictationSettingsSchema,
  type DictationSettings,
  type DictationStatus,
  type DictationView,
} from '@evaos/contract'
import { readOpenAIKey } from '../computer/brain'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import { cleanUpTranscript, needsCleanup, openCleanupLine, type CleanupLine } from './cleanup'
import { dictationMachine } from './dictation.machine'
import { startDictationHelper, type HelperEvent } from './helper'

const FILE = 'dictation.json'
const INDICATOR = { width: 380, height: 60, bottomGap: 26 }
/** Lets the composer render the inserted words before Return reads them. */
const SUBMIT_DELAY_MS = 80

/**
 * Starts dictation on this Mac. `executable` is null where there is no helper (dev, Linux).
 * `busy` is true from an fn press until the words are typed, so an update restart waits for it.
 */
export function registerDictation(
  ctx: MainContext,
  executable: string | null,
): { busy(): boolean } {
  const stored = DictationSettingsSchema.partial().safeParse(ctx.config.readJson(FILE, {}))
  let settings: DictationSettings = {
    ...DEFAULT_DICTATION_SETTINGS,
    ...(stored.success ? stored.data : {}),
  }
  const status: DictationStatus = {
    helper: false,
    accessibility: false,
    microphone: 'undetermined',
    model: 'loading',
  }
  let view: DictationView = { phase: 'hidden' }
  let indicator: BrowserWindow | null = null
  let transcriptWait: PromiseWithResolvers<string> | null = null
  let pasteWait: PromiseWithResolvers<void> | null = null
  /** Percent of the first-use model download, while there is one. */
  let modelDownload: number | null = null
  /** The live transcript of the press in progress. */
  let liveText = ''
  /** The cleanup socket, opened once a press is listening and used (or closed) when it ends. */
  let line: CleanupLine | null = null

  const setStatus = (patch: Partial<DictationStatus>): void => {
    Object.assign(status, patch)
    emit(ctx, 'dictation.statusChanged', { ...status })
  }

  const onEvent = (e: HelperEvent): void => {
    switch (e.event) {
      case 'fn':
        actor.send({ type: e.down ? 'fn.down' : 'fn.up' })
        return
      case 'chord':
        actor.send({ type: 'fn.chord' })
        return
      case 'level':
        if (view.phase === 'listening' && indicator && !indicator.isDestroyed()) {
          indicator.webContents.send('dictation.level', {
            value: Math.min(1, Math.max(0, e.value)),
          })
        }
        return
      case 'partial':
        if (actor.getSnapshot().matches('recording')) {
          liveText = e.text
          render()
        }
        return
      case 'transcript':
        transcriptWait?.resolve(e.text)
        return
      case 'pasted':
        pasteWait?.resolve()
        return
      case 'error':
        if (e.stage === 'record') actor.send({ type: 'mic.failed', message: e.message })
        else if (e.stage === 'transcribe') transcriptWait?.reject(new Error(e.message))
        else pasteWait?.reject(new Error(e.message))
        return
      case 'permissions':
        setStatus({ accessibility: e.accessibility, microphone: e.microphone })
        return
      case 'model':
        modelDownload =
          e.state === 'downloading' ? Math.round(Math.min(1, e.fraction ?? 0) * 100) : null
        setStatus({ model: e.state === 'downloading' ? 'loading' : e.state })
        return
    }
  }

  const helper = executable
    ? startDictationHelper({
        executable,
        onEvent,
        onStart: (send) => {
          // A (re)started helper loads the model again and reports when it is ready.
          modelDownload = null
          setStatus({ model: 'loading' })
          send({ cmd: 'monitor', on: settings.fn })
        },
        onExit: () => {
          const gone = new Error('Dictation restarted.')
          transcriptWait?.reject(gone)
          pasteWait?.reject(gone)
          actor.send({ type: 'mic.failed', message: gone.message })
        },
        log: (m) => console.warn(`[dictation] ${m}`),
      })
    : null
  status.helper = helper !== null

  const actor = createActor(
    dictationMachine.provide({
      actions: {
        openMic: () => {
          liveText = ''
          helper?.send({ cmd: 'start' })
        },
        discardMic: () => helper?.send({ cmd: 'cancel' }),
      },
      actors: {
        transcribe: fromPromise(async () => {
          // First use on a Mac downloads the model (about 470 MB) and readies it on the Neural
          // Engine, minutes in all: say so at once rather than wait on it. A failed load is
          // retried by the helper on this clip, so that one goes ahead.
          if (status.model === 'loading') {
            helper?.send({ cmd: 'cancel' })
            throw new Error(
              modelDownload === null
                ? 'Speech model still loading'
                : `Speech model downloading (${modelDownload}%)`,
            )
          }
          const wait = Promise.withResolvers<string>()
          transcriptWait = wait
          helper?.send({ cmd: 'stop' })
          return wait.promise
        }),
        cleanUp: fromPromise<string, { text: string }>(async ({ input }) => {
          const taken = line
          line = null
          // Words with nothing to tidy go in at once, as Voz punctuated them.
          if (!settings.cleanup || !needsCleanup(input.text)) {
            taken?.close()
            return input.text
          }
          if (taken) return taken.clean(input.text)
          const key = readOpenAIKey(ctx.env.evaRoot)
          return key ? cleanUpTranscript(input.text, key) : input.text
        }),
        insert: fromPromise<void, { text: string }>(async ({ input }) => {
          const submit = settings.autoSubmit
          // Relay has focus: type into its focused page directly, leaving the clipboard alone.
          const page = BaseWindow.getFocusedWindow() ? webContents.getFocusedWebContents() : null
          if (page && !page.isDestroyed()) {
            await page.insertText(input.text)
            if (!submit) return
            await sleep(SUBMIT_DELAY_MS)
            page.sendInputEvent({ type: 'keyDown', keyCode: 'Return' })
            page.sendInputEvent({ type: 'char', keyCode: '\r' })
            page.sendInputEvent({ type: 'keyUp', keyCode: 'Return' })
            return
          }
          if (!helper) throw new Error('Dictation is not available in this build.')
          const wait = Promise.withResolvers<void>()
          pasteWait = wait
          helper.send({ cmd: 'paste', text: input.text, submit })
          return wait.promise
        }),
      },
    }),
  )

  const openIndicator = (): BrowserWindow => {
    const win = new BrowserWindow({
      width: INDICATOR.width,
      height: INDICATOR.height,
      show: false,
      frame: false,
      transparent: true,
      resizable: false,
      movable: false,
      minimizable: false,
      maximizable: false,
      fullscreenable: false,
      focusable: false,
      skipTaskbar: true,
      hasShadow: false,
      type: 'panel',
      webPreferences: {
        preload: path.join(__dirname, '../preload/index.js'),
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    })
    win.setAlwaysOnTop(true, 'screen-saver')
    // Without skipTransformProcessType, visibleOnFullScreen turns the whole app into a UIElement
    // (Electron runs TransformProcessType, as app.dock.hide() does): on the first fn press Relay
    // lost its Dock icon and menu bar, and its main window was hidden and shown again, popping up
    // over Isaac's current app as if a new window had opened.
    // A non-activating panel floats over full-screen apps on its collection behaviour alone.
    win.setVisibleOnAllWorkspaces(true, {
      visibleOnFullScreen: true,
      skipTransformProcessType: true,
    })
    win.setIgnoreMouseEvents(true)
    const dev = process.env.ELECTRON_RENDERER_URL
    void (dev
      ? win.loadURL(`${dev}/dictation.html`)
      : win.loadFile(path.join(__dirname, '../renderer/dictation.html')))
    win.on('closed', () => {
      indicator = null
    })
    return win
  }

  const show = (next: DictationView): void => {
    if (JSON.stringify(next) === JSON.stringify(view)) return
    const wasHidden = view.phase === 'hidden'
    view = next
    if (next.phase === 'hidden') {
      indicator?.hide()
      return
    }
    indicator ??= openIndicator()
    indicator.webContents.send('dictation.viewChanged', next)
    if (wasHidden) {
      // Bottom centre of the screen Isaac is working on.
      const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea
      indicator.setBounds({
        x: Math.round(area.x + (area.width - INDICATOR.width) / 2),
        y: area.y + area.height - INDICATOR.height - INDICATOR.bottomGap,
        width: INDICATOR.width,
        height: INDICATOR.height,
      })
      indicator.showInactive()
    }
  }

  function render(s = actor.getSnapshot()): void {
    show(
      s.hasTag('listening')
        ? { phase: 'listening', handsFree: s.hasTag('handsFree'), text: liveText }
        : s.hasTag('working')
          ? // The live words until the whole clip's transcript, then the words being typed.
            { phase: 'working', text: s.matches('transcribing') ? liveText : s.context.text }
          : s.hasTag('error')
            ? { phase: 'error', message: s.context.message }
            : { phase: 'hidden' },
    )
  }

  actor.subscribe((s) => {
    if (s.hasTag('listening')) {
      // Connect while the words are still being spoken, so cleanup at the end only waits on the model.
      if (!line && settings.cleanup) {
        const key = readOpenAIKey(ctx.env.evaRoot)
        if (key) line = openCleanupLine(key)
      }
    } else if (!s.hasTag('working')) {
      line?.close()
      line = null
    }
    render(s)
  })
  actor.start()

  handle(ctx, 'dictation.settings', () => settings)
  handle(ctx, 'dictation.save', (patch) => {
    settings = { ...settings, ...patch }
    ctx.config.writeJson(FILE, settings)
    if (patch.fn !== undefined) helper?.send({ cmd: 'monitor', on: settings.fn })
    // Turning fn dictation on is the moment to ask for Accessibility (the helper never asks on its own).
    if (patch.fn === true && !status.accessibility) {
      helper?.send({ cmd: 'permissions', prompt: true })
    }
    return settings
  })
  handle(ctx, 'dictation.status', () => status)
  handle(ctx, 'dictation.requestPermissions', () => {
    helper?.send({ cmd: 'permissions', prompt: true })
    return status
  })
  handle(ctx, 'dictation.view', () => view)

  ctx.onBeforeQuit(async () => {
    actor.stop()
    indicator?.destroy()
    await helper?.stop()
  })
  return {
    busy: () => {
      const s = actor.getSnapshot()
      return !s.matches('idle') && !s.hasTag('error')
    },
  }
}
