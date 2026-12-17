import { app, type BaseWindow } from 'electron'
import * as path from 'node:path'

interface FloatPanelAddon {
  preventActivation(handle: Buffer): boolean
}

/** Loaded on first use; null when it would not load (a build without it, not macOS). */
let addon: FloatPanelAddon | null | undefined

/**
 * Keeps a click in `win` from making Relay the active app (native/float-panel.m: Electron's panel
 * type alone does not, electron/electron#53889). Call it before the window first shows. Without the
 * addon (`node scripts/build-native.mjs` builds it) the panel works but a click brings Relay forward.
 */
export function preventActivation(win: BaseWindow): void {
  if (process.platform !== 'darwin') return
  if (addon === undefined) {
    const file = path.join(app.getAppPath(), 'resources/native/float-panel.node')
    try {
      const m = { exports: {} as FloatPanelAddon }
      process.dlopen(m, file)
      addon = m.exports
    } catch (e) {
      addon = null
      console.warn(
        `[float] ${file} did not load, so a click in a floating assistant brings Relay forward: ${e instanceof Error ? e.message : String(e)}`,
      )
    }
  }
  if (addon && !addon.preventActivation(win.getNativeWindowHandle())) {
    console.warn('[float] this macOS has no -[NSWindow _setPreventsActivation:]')
  }
}
