// Settings > Connections' sign-in to a managed Relay server, and the host profile the renderer
// trims its nav by. The server this run dials is fixed at launch (env.relayRemote), so a sign-in
// or sign-out writes `relay-remote.json` and offers a restart.
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { app } from 'electron'
import type { RelayRemoteStatus } from '@evaos/contract'
import { CONSUMER_ADVANCED_FEATURE, CONSUMER_PROFILE_FEATURE } from '@relay/protocol'
import type { MainContext } from '../context'
import { parseRelayRemote } from '../env'
import { emit, handle } from '../ipc/handle'
import type { RelayDown, RelayFeatures, RelayHostInfo, RelaySource } from './client'
import { REMOTE_FILE, remoteAuthority, remoteUrl, type RelayRemote } from './device'
import { SIGN_IN_AGAIN } from './feed'
import { login, serverAddress } from './remote-login'

/** Settings > About's "Show advanced pages" switch. */
const PREFS_FILE = 'managed-prefs.json'
const PROFILE_FEATURES = [CONSUMER_PROFILE_FEATURE, CONSUMER_ADVANCED_FEATURE]

export function registerRelayRemoteIpc(
  ctx: MainContext,
  relay: RelaySource & RelayFeatures & RelayHostInfo & RelayDown,
  restart: () => void,
): void {
  const enabled = ctx.env.managedLogin
  // Only an https (managed) server counts here; a `host:port` Mac stays the PIN pairing it was.
  const managed = (r: RelayRemote | null): string | null =>
    enabled && r !== null && r.secure ? remoteUrl(r) : null
  const active = managed(ctx.env.relayRemote)
  let changedThisRun = false

  /** The managed server `relay-remote.json` names now, null when none (or it does not parse). */
  const savedUrl = (): string | null => {
    const host = ctx.config.readJson<{ host?: unknown }>(REMOTE_FILE, {}).host
    try {
      return managed(parseRelayRemote(host))
    } catch {
      return null
    }
  }
  /** Sign-in, sign-out and restart exist only with the opt-in on. */
  const requireEnabled = (): void => {
    if (!enabled) {
      throw Object.assign(new Error('Signing in to a Relay server is not switched on.'), {
        code: 'not-enabled',
      })
    }
  }

  const status = (): RelayRemoteStatus => {
    const url = savedUrl()
    const connected = relay.sessions() !== null
    return {
      loginEnabled: enabled,
      url,
      active,
      // A sign-in issues a new device id, read only at launch: even the same server needs one.
      restartNeeded: changedThisRun && !(url === null && active === null),
      connected,
      needsSignIn: relay.down() === SIGN_IN_AGAIN,
      hostName: connected ? (relay.host()?.name ?? null) : null,
      features: PROFILE_FEATURES.filter((f) => relay.hostHas(f)),
      showAdvanced:
        ctx.config.readJson<{ showAdvanced?: unknown }>(PREFS_FILE, {}).showAdvanced === true,
    }
  }

  let last = JSON.stringify(status())
  const changed = (): void => {
    const now = status()
    const text = JSON.stringify(now)
    if (text === last) return
    last = text
    emit(ctx, 'relay.remote.changed', now)
  }
  const off = relay.onChange(changed)
  ctx.onBeforeQuit(async () => off())

  handle(ctx, 'relay.remote.status', () => status())

  handle(ctx, 'relay.remote.login', async ({ url, username, password }) => {
    requireEnabled()
    const address = serverAddress(url)
    if ('error' in address) return { ok: false as const, error: address.error }
    const issued = await login({
      url: address.url,
      username,
      password,
      deviceName: os.hostname(),
      appVersion: app.getVersion(),
    })
    if (!issued.ok) {
      console.warn(`relay sign-in failed: ${address.url}`)
      return issued
    }
    // The file holds the device secret: owner-only, like the host's own devices.json.
    ctx.config.writeJson(
      REMOTE_FILE,
      {
        host: address.url,
        paired: {
          id: remoteAuthority(address.remote),
          secretHex: issued.secretHex,
          deviceId: issued.deviceId,
        },
      },
      0o600,
    )
    console.warn(`relay sign-in ok: ${address.url} ${issued.deviceId}`)
    changedThisRun = true
    changed()
    return { ok: true as const, hostName: issued.hostName || new URL(address.url).hostname }
  })

  handle(ctx, 'relay.remote.signOut', () => {
    requireEnabled()
    // Only a managed server's sign-in; a `host:port` Mac's PIN pairing is never removed here.
    if (savedUrl() === null) return {}
    fs.rmSync(path.join(ctx.config.dir, REMOTE_FILE), { force: true })
    changedThisRun = true
    changed()
    return {}
  })

  handle(ctx, 'relay.remote.setAdvanced', ({ on }) => {
    ctx.config.writeJson(PREFS_FILE, { ...ctx.config.readForMerge(PREFS_FILE), showAdvanced: on })
    changed()
    return {}
  })

  handle(ctx, 'relay.remote.restart', () => {
    requireEnabled()
    restart()
    return {}
  })
}
