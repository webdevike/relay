// Files' view of the Mini's ticket folders on a thin client: a virtual root (VAULT_HOST_ROOT)
// whose tree is the vault's (`work/ecard/ENG-n/...` without its git worktrees, `work/items`
// ledgers), listed and read through the Mini's Relay Host (host.ts). Read only. The host's
// `vault.changed` reloads the watched folders and open files of the tickets it names.
import { createHash, randomUUID } from 'node:crypto'
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import { VAULT_HOST_ROOT, type FileContent, type FileEntry } from '@evaos/contract'
import { CodedError } from '../chat/session-ops'
import { MediaError } from '../chat/widget-media'
import type { HostVault } from './host'

export const isVaultRoot = (root: string): boolean => root === VAULT_HOST_ROOT

/** Whether `rel` (Eva-relative) is ticket `key`'s, or a folder that lists it. */
function touches(rel: string, key: string): boolean {
  return (
    rel === '' ||
    rel === 'work' ||
    rel === 'work/ecard' ||
    rel === 'work/items' ||
    rel === `work/items/${key}.md` ||
    rel === `work/ecard/${key}` ||
    rel.startsWith(`work/ecard/${key}/`)
  )
}

/**
 * The vault's images for `relay-media` (an overview's proof shots, a ledger's inline images): a src
 * under VAULT_HOST_ROOT is read from the host each time it loads, so a retaken shot shows, and
 * kept in `dir` for the protocol to serve. Null for any other src.
 */
export function vaultMedia(host: HostVault, dir: string): (src: string) => Promise<string> | null {
  const prefix = `${VAULT_HOST_ROOT}/`
  return (src) => {
    if (!src.startsWith(prefix)) return null
    return (async () => {
      const { content } = await host.req({ op: 'read', path: src.slice(prefix.length) })
      if (content?.kind !== 'image') throw new MediaError(403, `Not an image: ${src}`)
      await fs.mkdir(dir, { recursive: true })
      const name = createHash('sha256').update(src).digest('hex')
      const file = path.join(dir, `${name}${path.extname(src).toLowerCase()}`)
      const part = `${file}.${randomUUID().slice(0, 8)}.part`
      await fs.writeFile(part, Buffer.from(content.data, 'base64'))
      await fs.rename(part, file)
      return file
    })()
  }
}

export interface VaultFiles {
  list(dir: string): Promise<{ entries: FileEntry[] }>
  read(path: string): Promise<FileContent>
  watch(paths: readonly string[]): Record<string, never>
  close(): void
}

export function createVaultFiles(
  host: HostVault,
  emitChanged: (root: string, paths: string[]) => void,
): VaultFiles {
  let watched: readonly string[] = []
  const off = host.onChange(({ keys }) => {
    const hit = keys.length === 0 ? watched : watched.filter((p) => keys.some((k) => touches(p, k)))
    if (hit.length > 0) emitChanged(VAULT_HOST_ROOT, [...hit])
  })
  return {
    async list(dir) {
      let entries
      try {
        entries = (await host.req({ op: 'list', path: dir })).entries ?? []
      } catch (e) {
        // A file: Files then opens it (files-store locate).
        if (e instanceof CodedError && e.code === 'invalid' && e.message === 'Not a folder.')
          throw new CodedError('not-a-folder', 'This is not a folder.')
        throw e
      }
      return {
        entries: entries.map((e) => ({
          name: e.name,
          path: e.path,
          kind: e.kind,
          symlink: false,
          locked: false,
        })),
      }
    },
    async read(rel) {
      const c = (await host.req({ op: 'read', path: rel })).content
      if (c === undefined)
        throw new CodedError('host-refused', 'The Mini’s Relay Host sent no file.')
      switch (c.kind) {
        case 'text':
          return {
            kind: 'text',
            text: c.text,
            version: { mtimeMs: c.mtimeMs, size: c.size, hash: c.hash },
          }
        case 'image':
          return {
            kind: 'image',
            mime: c.mime,
            dataUrl: `data:${c.mime};base64,${c.data}`,
            size: c.size,
          }
        default:
          return { kind: c.kind, size: c.size }
      }
    },
    watch(paths) {
      watched = paths
      return {}
    },
    close() {
      off()
    },
  }
}
