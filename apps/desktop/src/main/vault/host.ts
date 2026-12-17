// The ticket vault on a thin client: ticket folders and ledgers live in the Mini's Eva root, so the
// rail's ticket keys, their previews, Files' ticket overview and the Agents board's ledgers read
// them through the Mini's Relay Host with `vault.req {rid, op, ...}`, answered by `vault.res` with
// the same rid (relay packages/protocol vault.ts). Changes come back as `vault.changed` once this
// launch asked for them with `vault.watch`, sent again after every reconnect.
import { VAULT_FEATURE, VaultRes, type VaultReq } from '@relay/protocol'
import { CodedError } from '../chat/session-ops'
import { NOT_CONNECTED, type RelayFeatures, type RelayFrames } from '../relay/client'

/** A host connected but without VAULT_FEATURE. */
export const OLD_HOST_VAULT =
  'The Mini’s Relay Host can’t share ticket folders yet. Update it to open them on this Mac.'
export const NO_VAULT_ANSWER = 'The Mini’s Relay Host didn’t answer in time.'
export const VAULT_TIMEOUT_MS = 15_000

export type VaultAsk = Omit<VaultReq, 't' | 'rid'>

export interface VaultChange {
  keys: string[]
  /** A ledger or an assistant's state file changed (the Agents board reads them). */
  board: boolean
}

export interface HostVault {
  /** One op; rejects with a CodedError: `relay-unavailable`, `host-outdated`, `timeout`, or the host's code. */
  req(ask: VaultAsk): Promise<VaultRes>
  /** Hears the host's changes, and `{keys: [], board: true}` after each (re)connect to a host that serves the vault. */
  onChange(cb: (change: VaultChange) => void): () => void
  close(): void
}

export function createHostVault(
  frames: RelayFrames & RelayFeatures,
  timeoutMs: number = VAULT_TIMEOUT_MS,
): HostVault {
  let seq = 0
  const listeners = new Set<(change: VaultChange) => void>()
  const tell = (change: VaultChange): void => {
    for (const cb of listeners) cb(change)
  }
  const watch = (): boolean =>
    frames.hostHas(VAULT_FEATURE) && frames.sendFrame({ t: 'vault.watch' })
  // A reconnect may have missed changes: everything is read again.
  const off = frames.onFrame((f) => {
    if (f.t === 'welcome') {
      if (watch()) tell({ keys: [], board: true })
      return
    }
    if (f.t !== 'vault.changed') return
    const keys = Array.isArray(f.keys) ? f.keys.filter((k) => typeof k === 'string') : []
    tell({ keys, board: f.board === true })
  })
  watch()

  return {
    req(ask) {
      if (!frames.hostHas(VAULT_FEATURE)) {
        // hostHas is false both offline and on an old host; a ping goes out only on a live connection.
        const connected = frames.sendFrame({ t: 'ping', ts: Date.now() })
        return Promise.reject(
          connected
            ? new CodedError('host-outdated', OLD_HOST_VAULT)
            : new CodedError('relay-unavailable', NOT_CONNECTED),
        )
      }
      seq += 1
      const rid = `relay-desktop-vault-${Date.now().toString(36)}-${seq}`
      const { promise, resolve, reject } = Promise.withResolvers<VaultRes>()
      const timer = setTimeout(() => {
        stop()
        reject(new CodedError('timeout', NO_VAULT_ANSWER))
      }, timeoutMs)
      const stop = frames.onFrame((f) => {
        if (f.t !== 'vault.res' || f.rid !== rid) return
        clearTimeout(timer)
        stop()
        const res = VaultRes.safeParse(f)
        if (!res.success) {
          reject(
            new CodedError(
              'host-refused',
              'The Mini’s Relay Host sent an answer this app can’t read.',
            ),
          )
        } else if (res.data.ok) {
          resolve(res.data)
        } else {
          reject(
            new CodedError(
              res.data.code ?? 'host-refused',
              res.data.error ?? 'The Mini’s Relay Host refused that.',
            ),
          )
        }
      })
      if (!frames.sendFrame({ t: 'vault.req', rid, ...ask })) {
        clearTimeout(timer)
        stop()
        reject(new CodedError('relay-unavailable', NOT_CONNECTED))
      }
      return promise
    },
    onChange(cb) {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    close() {
      off()
      listeners.clear()
    },
  }
}
