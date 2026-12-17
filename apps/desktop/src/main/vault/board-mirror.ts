// The Agents board on a thin client: its ledgers and the assistants' state files (thread.md,
// followups.json, sessions.json, auto-work.json) are the Mini's, so main keeps a read-only copy of
// just those under `dir`, laid out as the Eva root (work/items, work/ecard/ENG-n/ENG-n.md,
// work/eva/agents/<id>/...), with the Mini's mtimes. The board reads the copy as its Eva root.
// `vault.req board` sends only files whose mtime the copy does not hold; a host `vault.changed`
// with `board: true` (and every reconnect) brings it up to date.
import * as fs from 'node:fs/promises'
import * as path from 'node:path'
import type { HostVault } from './host'

export interface BoardMirror {
  close(): void
}

/** Copies the host's board files into `dir` (emptied first); `changed` runs after a sync that wrote or removed any. */
export function startBoardMirror(host: HostVault, dir: string, changed: () => void): BoardMirror {
  const have = new Map<string, number>()
  let running: Promise<void> | null = null
  let again = false
  let closed = false
  // Until the copy left by an earlier launch is gone.
  let ready = false

  const sync = async (): Promise<void> => {
    const { files = [] } = await host.req({ op: 'board', have: Object.fromEntries(have) })
    let wrote = false
    const present = new Set<string>()
    for (const f of files) {
      const parts = f.path.split('/')
      if (path.isAbsolute(f.path) || parts.some((p) => p === '' || p === '.' || p === '..'))
        continue
      present.add(f.path)
      if (f.text === undefined || closed) continue
      const file = path.join(dir, ...parts)
      await fs.mkdir(path.dirname(file), { recursive: true })
      const part = `${file}.part`
      await fs.writeFile(part, f.text)
      const at = new Date(f.mtimeMs)
      await fs.utimes(part, at, at)
      await fs.rename(part, file)
      have.set(f.path, f.mtimeMs)
      wrote = true
    }
    for (const p of [...have.keys()]) {
      if (present.has(p)) continue
      have.delete(p)
      await fs.rm(path.join(dir, ...p.split('/')), { force: true })
      wrote = true
    }
    if (wrote && !closed) changed()
  }

  /** One sync at a time; a change during one runs another after it. */
  const kick = (): void => {
    if (closed || !ready) return
    if (running !== null) {
      again = true
      return
    }
    running = sync()
      .catch((e: unknown) => {
        // Not connected or an old host: the next reconnect or change tries again.
        console.warn(`board mirror: ${e instanceof Error ? e.message : String(e)}`)
      })
      .finally(() => {
        running = null
        if (again) {
          again = false
          kick()
        }
      })
  }

  const off = host.onChange(({ board }) => {
    if (board) kick()
  })
  void fs
    .rm(dir, { recursive: true, force: true })
    .then(() => fs.mkdir(dir, { recursive: true }))
    .then(() => {
      ready = true
      kick()
    })
  return {
    close() {
      closed = true
      off()
    },
  }
}
