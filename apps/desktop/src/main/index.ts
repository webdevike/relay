import { app, screen } from 'electron'
import { join } from 'node:path'
import { UPDATE_RESTART_EXIT_CODE } from '@evaos/contract'
import { APP_NAME, appName, moveLegacyConfig } from './app-name'
import { createConfigStore } from './config-store'
import type { MainContext } from './context'
import { loadEnv } from './env'
import { registerAboutIpc, registerAppIpc } from './app-ipc'
import { registerBrowser, registerDesignMode } from './browser'
import { registerChat } from './chat'
import { registerEvaIpc } from './eva-ipc'
import { registerCanvasIpc } from './canvas/canvas-ipc'
import { registerTicketsIpc } from './tickets'
import { shippedReader } from './timeline/shipped'
import { registerLayoutIpc } from './layout-ipc'
import { startWorkspaceMirror } from './workspace/mirror'
import { registerDraftsIpc } from './drafts-ipc'
import { installQuitGuard } from './quit-guard'
import { wireSwipeHistory } from './swipe'
import { loadSettings, registerSettingsIpc } from './settings-ipc'
import { registerLinksIpc } from './links/links-ipc'
import { readLastBackground, registerThemeIpc } from './theme-ipc'
import { createWriteQueue } from './write-queue'
import { installAppMenu } from './menu'
import { installWriteGuard } from './eva/write-guard'
import { startEvaWatch } from './eva/watch'
import { installTestHooks, registerTestHook } from './test-hooks'
import { WINDOW_MIN, createMainWindow } from './window'
import { WINDOW_STATE_FILE, restorableWindow, trackWindowState } from './window-state'
import { registerExperimentsIpc } from './experiments/experiments-ipc'
import {
  registerWidgetFrames,
  registerWidgetMedia,
  registerWidgetSchemes,
} from './chat/widget-protocols'
import { registerUsageIpc } from './usage/usage-ipc'
import { registerMediaIpc } from './media/media-ipc'
import { apiKey, linearReader, localLinearIssue, registerLinearIpc } from './linear/linear-ipc'
import { registerReviewsIpc } from './reviews/reviews-ipc'
import { hostLinearIssue, hostPrFacts } from './reviews/remote-reviews'
import { createHostReviews } from './relay/host-reviews'
import { createPrSource, localPrFacts, toolRunner } from './context-popover/pr-source'
import { startStatusReader } from './relay/artifacts-status'
import { registerRoomsIpc, roomsAgentDeps } from './rooms/rooms-ipc'
import { roomsRunners } from './rooms/rooms-agent'
import { startRoomsBridge } from './relay/rooms-bridge'
import { registerFilesIpc } from './files/files-ipc'
import { registerFilesPresenceIpc } from './files/presence-ipc'
import { registerTerminalIpc } from './terminal/terminal-ipc'
import { registerAgentControl } from './agent-control'
import { registerAgentNotes } from './agent-presence/notes'
import { registerBrowserAnnotate } from './browser/annotate'
import { reportFatal } from './fatal'
import { registerUpdate } from './update'
import { registerContext } from './context-popover'
import { registerAgentsBoard } from './agents-board'
import { registerVault } from './vault'
import { createHostVault } from './vault/host'
import { vaultMedia } from './vault/host-files'
import { createLinearStates, hostBatch, localBatch } from './agents-board/linear-states'
import { createPackagedUpdater, type PackagedUpdater } from './update/packaged'
import { assistExecutable, startAssist } from './assist'
import { registerMeetingsIpc } from './eva/meetings-ipc'
import { meetingsExecutable, startMeetingsCapture, type MeetingsCapture } from './meetings-capture'
import { registerDictation } from './dictation'
import { registerFloat } from './float'
import { dictationExecutable } from './dictation/helper'
import { openAppLink, showNotice } from './notice'
import { registerSetup } from './setup'
import { registerConnections } from './connections'
import { listenForDeepLinks } from './deep-links'
import { autostartHost } from './host-autostart'

/** Marks that the packaged app registered itself as a login item once. */
const LOGIN_ITEM_FILE = 'login-item.json'

// A packaged app relaunched by the updater (or started from a terminal that closed) can lose its
// stdout/stderr pipe; a later console.log then throws EPIPE and Electron shows a fatal dialog.
for (const stream of [process.stdout, process.stderr]) {
  stream.on('error', (e: NodeJS.ErrnoException) => {
    if (e.code !== 'EPIPE') throw e
  })
}

function bootstrap(): void {
  let env
  try {
    env = loadEnv(app)
  } catch (e) {
    // No env yet: read the hidden flag straight from the environment.
    reportFatal(
      process.env.EVAOS_HIDDEN_WINDOW === '1',
      APP_NAME,
      e instanceof Error ? e.message : String(e),
    )
    app.exit(2)
    return
  }

  const name = appName(env)
  app.setName(name)
  if (env.instance === 'dev') {
    console.warn(`Relay Dev: config ${env.configDir}, CDP ${env.cdpPort ?? 'off'}`)
  }
  moveLegacyConfig(env.legacyConfigDir, env.configDir)
  // Chromium profile, persist:browser and extension storage live under the config dir.
  app.setPath('userData', env.configDir)
  // Off macOS nothing stops a second launch (a relay:// link click starts the app again): one app
  // per config folder, keyed on userData, so the stable app and Relay Dev never block each other.
  // The second one hands its argv to the first (deep-links.ts) and quits. Test launches each
  // have their own config folder and never take the lock.
  if (process.platform !== 'darwin' && !env.e2e && !app.requestSingleInstanceLock()) {
    app.exit(0)
    return
  }
  installWriteGuard(env)
  registerWidgetSchemes()
  // relay:// links from outside the app; only the packaged live app claims the scheme.
  // A side-by-side variant (Relay Fresh) leaves relay:// to the standard app.
  const deepLinks = listenForDeepLinks(
    app.isPackaged &&
      env.instance === 'stable' &&
      env.variant.selfUpdate &&
      !env.hiddenWindow &&
      !env.e2e,
  )

  // macOS reports a window as occluded while the screen is locked, on another Space or under
  // a full-screen app. Chromium then backgrounds every WebContentsView in it and never
  // composites a frame, so a window opened in that state stays an empty #17181c box. The shell
  // streams live chat and must paint whenever its window is shown.
  app.commandLine.appendSwitch('disable-backgrounding-occluded-windows')
  // Eva drives the running app over CDP (Playwright connectOverCDP); Chromium binds it to
  // 127.0.0.1 only. Any local process can attach, which Isaac accepted on 2026-10-22.
  if (env.cdpPort) app.commandLine.appendSwitch('remote-debugging-port', String(env.cdpPort))

  // Test and proof runs happen while Isaac works on the same Mac: run as an accessory app (no
  // Dock icon, never becomes the active app) so launches don't steal focus. window.ts keeps the
  // window itself transparent, click-through and inactive.
  if (env.hiddenWindow && process.platform === 'darwin') app.setActivationPolicy('accessory')

  void app.whenReady().then(async () => {
    try {
      if (process.platform === 'darwin' && !env.hiddenWindow) {
        app.dock?.setIcon(join(app.getAppPath(), 'resources/icon.png'))
      }
      installAppMenu(name)
      const config = createConfigStore(env.configDir)
      const prev = config.readJson<{ launchCount?: number }>('app-state.json', {})
      config.writeJson('app-state.json', {
        launchCount: (prev.launchCount ?? 0) + 1,
        lastLaunch: new Date().toISOString(),
      })

      const savedWindow = restorableWindow(
        config.readJson<unknown>(WINDOW_STATE_FILE, null),
        screen.getAllDisplays().map((d) => d.workArea),
        WINDOW_MIN,
      )
      const { win, shell } = createMainWindow(env, readLastBackground(config), savedWindow)
      trackWindowState(win, config)
      const quitHooks: Array<() => Promise<void>> = []
      const ctx: MainContext = {
        env,
        win,
        shell,
        config,
        onBeforeQuit: (fn) => {
          quitHooks.push(fn)
        },
      }

      wireSwipeHistory(ctx, win)
      const guard = installQuitGuard(ctx)
      // 75 once Isaac (or the idle auto-restart) restarts into a pending update; the
      // supervisor relaunches the stable app on 75 only. Every other quit exits 0.
      let exitCode = 0
      let quitting = false
      app.on('before-quit', (event) => {
        if (quitting || quitHooks.length === 0 || !guard.approved()) return
        quitting = true
        event.preventDefault()
        const all = Promise.allSettled(quitHooks.map((h) => h()))
        const cap = new Promise((r) => setTimeout(r, 12_000))
        void Promise.race([all, cap]).finally(() => app.exit(exitCode))
      })
      // A quit with no hooks ends without app.exit; carry the restart code through it too.
      app.on('will-quit', (event) => {
        if (exitCode === 0) return
        event.preventDefault()
        app.exit(exitCode)
      })
      let packagedUpdater: PackagedUpdater | undefined
      let restarting = false
      const restartForUpdate = (): void => {
        if (restarting || quitting) return
        restarting = true
        // Unsaved edits ask first; Cancel keeps the app open and the update pending.
        void guard.guardedClose().then((ok) => {
          restarting = false
          if (!ok) return
          // A packaged app swaps its staged bundle in and reopens itself once this process is gone.
          packagedUpdater?.scheduleSwap()
          exitCode = UPDATE_RESTART_EXIT_CODE
          app.quit()
        })
      }

      const queue = createWriteQueue()
      registerAppIpc(ctx)
      deepLinks.attach(ctx)
      registerSetup(ctx)
      // Linux has no LaunchAgent: the stable app starts an installed Relay Host that is down.
      void autostartHost(env, (m) => console.warn(m))
      const layout = registerLayoutIpc(ctx, queue)
      registerDraftsIpc(ctx)
      registerThemeIpc(ctx, queue)
      const settings = registerSettingsIpc(ctx, queue)
      registerLinksIpc(ctx, queue)
      registerEvaIpc(ctx)
      const chat = registerChat(ctx, queue)
      // Meetings: the host's recordings and records when it runs Meetings, else this Mac's records.
      const offMeetings = registerMeetingsIpc(ctx, chat.frames)
      ctx.onBeforeQuit(async () => offMeetings())
      const experiments = registerExperimentsIpc(ctx)
      const run = toolRunner(ctx)
      // A thin client (remote mode) has no gh login or Linear key: the Mini's Relay Host reads
      // GitHub, Linear and the rest of Reviews for it.
      const host = ctx.env.relayRemote ? createHostReviews(chat.frames) : null
      // Ticket folders, ledgers and the assistants' state files: the Mini's Relay Host reads them
      // for a thin client (vault/host.ts).
      const vault = ctx.env.relayRemote ? createHostVault(chat.frames) : null
      if (vault) ctx.onBeforeQuit(async () => vault.close())
      // One PR cache for the context popover and the Artifacts status reader.
      const prs = createPrSource(ctx, host ? hostPrFacts(host) : localPrFacts(ctx, run))
      const linear = linearReader(
        host ? hostLinearIssue(host) : localLinearIssue(ctx.env.evaRoot, ctx.env.configDir),
      )
      registerContext(ctx, queue, chat, experiments, run, prs)
      // The Board page: one Linear request for every ticket on it (a thin client asks its host).
      const tracking = registerAgentsBoard(
        ctx,
        chat,
        prs,
        createLinearStates(
          !prs.allowed
            ? null
            : host
              ? hostBatch(linear)
              : localBatch(() => apiKey(ctx.env.evaRoot, ctx.env.configDir)),
        ),
        vault,
      )
      // The ticket vault: the chat rail's ticket keys and Files' ticket overview.
      registerVault(ctx, vault, chat.transcript)
      // Linear and PR status polling is Isaac's eCard workflow; a starter home never starts it.
      if (ctx.env.profile === 'eva') {
        const stopStatuses = startStatusReader({
          relay: chat.artifacts,
          pr: (repo, number) => prs.get(repo, number, false),
          onPrChange: (cb) => prs.onChange(cb),
          linear: prs.allowed ? linear : null,
        })
        ctx.onBeforeQuit(async () => stopStatuses())
      }
      registerMediaIpc(
        ctx,
        registerWidgetMedia(
          ctx,
          () => chat.canvas.canvasOrigin(),
          vault ? vaultMedia(vault, join(ctx.env.configDir, 'vault-media')) : undefined,
        ),
      )
      registerWidgetFrames()
      const evaWatch = startEvaWatch(ctx)
      ctx.onBeforeQuit(() => evaWatch.close())
      registerCanvasIpc(ctx, chat.frames)
      // Synced Linear tickets from the host (only from one that serves them), and the Timeline's
      // shipped work read with this Mac's gh.
      const offTickets = registerTicketsIpc(
        ctx,
        chat.frames,
        () => chat.canvas.canvasOrigin(),
        shippedReader(ctx, host ? null : run),
      )
      ctx.onBeforeQuit(async () => offTickets())
      registerUsageIpc(ctx, chat.mini)
      registerLinearIpc(ctx, linear)
      registerReviewsIpc(
        ctx,
        run,
        host
          ? {
              host,
              frames: chat.frames,
              origin: () => chat.canvas.canvasOrigin(),
              sessionFile: (id) => chat.sessionFile(id),
            }
          : null,
        chat.frames,
        () => chat.canvas.canvasOrigin(),
      )
      // Rooms on the phone: the Relay Host relays this app's rooms and the phone's commands.
      const rooms = registerRoomsIpc(ctx)
      const roomsBridge = startRoomsBridge({ client: chat.frames, service: rooms })
      ctx.onBeforeQuit(async () => roomsBridge.stop())
      // Agent cursors in the Files editor and Isaac's caret, through the Relay Host; Files tells
      // presence which host file a host-backed root shows, presence tells Files' saves apart.
      let files: { hostPathOf(root: string, rel: string): string | null } | null = null
      const presence = registerFilesPresenceIpc(
        ctx,
        chat.frames,
        () => chat.canvas.canvasOrigin(),
        (root, rel) => files?.hostPathOf(root, rel) ?? null,
      )
      const filesIpc = registerFilesIpc(ctx, chat, presence.noteSave, vault)
      files = filesIpc
      registerTerminalIpc(ctx, chat)
      const browser = registerBrowser(ctx)
      // The live app (and e2e runs) mirror the window with every other Mac on the same Relay Host.
      if (env.stable || env.e2e) {
        const stopMirror = startWorkspaceMirror(ctx, { layout, frames: chat.frames, browser })
        ctx.onBeforeQuit(async () => stopMirror())
      }
      // Isaac's notes on boards and web pages, and his Design Mode changes, go into the chat
      // that owns them.
      const notes = registerAgentNotes(ctx, chat)
      registerBrowserAnnotate(ctx, browser, notes.send)
      registerDesignMode(ctx, browser, notes)
      // fn-key dictation (dictation/index.ts). The helper ships in the packaged macOS app only;
      // RELAY_DICTATION_HELPER points a dev run at a local build (apps/dictation/build.sh).
      const dictation = registerDictation(
        ctx,
        process.platform !== 'darwin'
          ? null
          : (process.env.RELAY_DICTATION_HELPER ??
              (app.isPackaged ? dictationExecutable(process.resourcesPath) : null)),
      )
      // Started below with the packaged helpers; the idle restart reads it when it checks.
      let meetings: MeetingsCapture | null = null
      const update = registerUpdate(ctx, {
        // Hands-free dictation and a recorded call are minutes with no key pressed: the idle
        // restart must not end either.
        chatWorking: () => chat.anyWorking() || dictation.busy() || meetings?.recording() === true,
        restart: restartForUpdate,
        checkNow: async () => (await packagedUpdater?.checkNow()) ?? 'unavailable',
        changelog: async () => (await packagedUpdater?.changelog()) ?? [],
        announce: (s) => chat.notifier.onUpdate(s),
      })
      registerTestHook('update', update)
      registerAboutIpc(ctx, chat.hostInfo)
      // The packaged app is a signed macOS bundle: its self-updater swaps the .app, and Relay
      // Assist and Relay Meetings are macOS helper apps. A Linux install (Nix) updates with its
      // package manager and has none of the helpers.
      // Relay Fresh never updates itself: the feed carries the standard Relay.app.
      if (app.isPackaged && process.platform === 'darwin') {
        if (env.variant.selfUpdate) {
          packagedUpdater = createPackagedUpdater({
            configDir: env.configDir,
            appPath: app.getAppPath(),
            execPath: process.execPath,
            pid: process.pid,
            offer: (u) => update.offer(u),
            log: (m) => console.warn(m),
          })
          packagedUpdater.start()
        }
        // Relay Assist runs as Relay's child so its privacy grants are Relay's (assist.ts).
        const assist = startAssist(assistExecutable(process.resourcesPath), (m) => console.warn(m))
        if (assist) ctx.onBeforeQuit(() => assist.stop())
        // Relay Meetings records calls and streams them to the Relay Host (meetings-capture.ts).
        if (ctx.env.profile === 'eva') {
          meetings = startMeetingsCapture({
            executable: meetingsExecutable(process.resourcesPath),
            spoolDir: join(ctx.env.configDir, 'meetings', 'spool'),
            frames: chat.frames,
            origin: () => chat.canvas.canvasOrigin(),
            notify: (notice, onAnswer) => showNotice(ctx, notice, onAnswer),
            openMeeting: (id) =>
              openAppLink(ctx, `relay://open/meetings?meeting=${encodeURIComponent(id)}`),
            log: (m) => console.warn(m),
            snapshotChange: loadSettings(ctx.config).meeting_snapshot_change,
          })
          if (meetings) {
            const capture = meetings
            // A changed threshold applies to calls already being recorded, from their next sample.
            settings.onSaved((s) => capture.setSnapshotChange(s.meeting_snapshot_change))
            ctx.onBeforeQuit(() => capture.close())
          }
        }
        // The packaged app opens at login (and starts Assist); registered once, so turning it
        // off in System Settings > General > Login Items stays off.
        if (!config.readJson(LOGIN_ITEM_FILE, false)) {
          app.setLoginItemSettings({ openAtLogin: true })
          config.writeJson(LOGIN_ITEM_FILE, true)
        }
      }
      const connections = registerConnections(ctx, chat.hostInfo)
      registerAgentControl(
        ctx,
        update,
        chat.artifacts,
        chat.canvas,
        chat.studio,
        connections,
        chat.frames,
        browser,
        notes,
        roomsRunners(rooms, roomsAgentDeps(ctx)),
        tracking,
      )
      // Assistants popped out into their own floating panels (the rail head's Pop out).
      registerFloat(ctx)
      installTestHooks(ctx)
    } catch (e) {
      // A half-started app (no window, no IPC) is worse than a clear failure.
      reportFatal(env.hiddenWindow, name, e instanceof Error ? e.message : String(e))
      app.exit(2)
    }
  })

  app.on('window-all-closed', () => app.quit())
}

bootstrap()
