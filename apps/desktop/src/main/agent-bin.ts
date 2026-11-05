import * as fs from 'node:fs'
import * as path from 'node:path'

/** The agent tools Relay.app ships (scripts/fetch-agent-bin.sh), in Contents/Resources/bin. */
export const BUNDLED_TOOLS = ['omp', 'herdr'] as const

/**
 * The folder holding the bundled omp and herdr: RELAY_BUNDLED_BIN, else Relay.app's Resources/bin
 * (packaged) or resources/agent-bin (a dev checkout that ran fetch-agent-bin.sh). Null when it has
 * no omp.
 */
export function bundledBinDir(
  o: { packaged: boolean; resourcesPath: string; appPath: string; override?: string | undefined },
  exists: (p: string) => boolean = (p) => fs.existsSync(p),
): string | null {
  const dir = o.override
    ? o.override
    : o.packaged
      ? path.join(o.resourcesPath, 'bin')
      : path.join(o.appPath, 'resources/agent-bin')
  return exists(path.join(dir, 'omp')) ? dir : null
}

/**
 * `<relay config>/bin` (`~/.config/relay/bin`): links to the bundled tools. Relay's setup scripts,
 * the Relay Host and herdr LaunchAgents put it LAST on PATH, so a Mac's own omp or herdr always
 * wins and the bundled ones fill in only when there is none. Relay.app may move or update; every
 * launch points the links at the running bundle again.
 */
export function linkDirOf(relayConfigDir: string): string {
  return path.join(relayConfigDir, 'bin')
}

/** Points `<dir>/<tool>` at `<bundled>/<tool>` for each bundled tool; drops links whose tool is gone. */
export function linkBundledTools(bundled: string | null, dir: string): void {
  fs.mkdirSync(dir, { recursive: true })
  for (const tool of BUNDLED_TOOLS) {
    const link = path.join(dir, tool)
    const target = bundled === null ? null : path.join(bundled, tool)
    let current: string | null = null
    try {
      current = fs.readlinkSync(link)
    } catch {
      // absent, or a real file a person put there: a real file is never replaced
      if (fs.existsSync(link)) continue
    }
    if (target !== null && fs.existsSync(target)) {
      if (current === target) continue
      if (current !== null) fs.unlinkSync(link)
      fs.symlinkSync(target, link)
    } else if (current !== null) {
      fs.unlinkSync(link)
    }
  }
}
