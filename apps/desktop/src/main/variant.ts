import { readFileSync } from 'node:fs'
import * as path from 'node:path'

/**
 * Build variants of the packaged app. `standard` is Relay as it ships. `fresh` ("Relay Fresh") is a
 * side-by-side copy for trying the new-user first run on a Mac that already runs Relay: its own app
 * name and bundle (electron-builder overrides in scripts/package-onboarding.sh), config folder, CDP
 * port, home base, and its own Relay Host (app, LaunchAgent, state folder, port). It never reads
 * ~/Eva, ~/.config/relay or EvaOS data and never self-updates.
 *
 * Chosen at build time: package-onboarding.sh stamps `relayVariant` into package.json;
 * `RELAY_VARIANT` selects it for unpackaged runs. Absent means `standard`.
 */
export type Variant = 'standard' | 'fresh'

export interface VariantProfile {
  variant: Variant
  /** The menu, window title and dialogs. */
  appName: string
  /** The packaged app's config folder under the support folder. */
  configName: string
  /** The live CDP port. */
  cdpPort: number
  /** False: the home base never defaults to ~/Eva and no EvaOS data is read. */
  evaDefaults: boolean
  /** The packaged self-updater and relay:// links. */
  selfUpdate: boolean
  /**
   * The Relay Host this variant installs and talks to, as env for the setup scripts and the host
   * (apps/linux host-config.ts, resources/setup/lib.sh). Empty: the standard host.
   */
  hostEnv: (homedir: string) => Record<string, string>
}

export const FRESH_HOST_PORT = 7827
export const FRESH_CDP_PORT = 9341

const PROFILES: Record<Variant, VariantProfile> = {
  standard: {
    variant: 'standard',
    appName: 'Relay',
    configName: 'Relay Desktop',
    cdpPort: 9339,
    evaDefaults: true,
    selfUpdate: true,
    hostEnv: () => ({}),
  },
  fresh: {
    variant: 'fresh',
    appName: 'Relay Fresh',
    configName: 'Relay Fresh',
    cdpPort: FRESH_CDP_PORT,
    evaDefaults: false,
    selfUpdate: false,
    hostEnv: (homedir) => ({
      RELAY_CONFIG_DIR: path.join(homedir, '.config/relay-fresh'),
      RELAY_SUPPORT_DIR: path.join(homedir, 'Library/Application Support/Relay Fresh Host'),
      RELAY_HOST_APP_NAME: 'Relay Fresh Host',
      RELAY_HOST_LABEL: 'ai.relay.fresh.host',
      RELAY_HERDR_LABEL: 'ai.relay.fresh.herdr',
      RELAY_HOST_PORT: String(FRESH_HOST_PORT),
    }),
  },
}

export function variantProfile(raw: string | undefined): VariantProfile {
  if (raw === undefined || raw === '' || raw === 'standard') return PROFILES.standard
  if (raw === 'fresh') return PROFILES.fresh
  throw new Error(`RELAY_VARIANT must be standard or fresh, got ${raw}`)
}

/** The variant a packaged build carries in package.json (`relayVariant`); null when absent. */
export function ownVariant(appPath: string): string | null {
  try {
    const pkg = JSON.parse(readFileSync(path.join(appPath, 'package.json'), 'utf8')) as {
      relayVariant?: unknown
    }
    return typeof pkg.relayVariant === 'string' ? pkg.relayVariant : null
  } catch {
    return null
  }
}
