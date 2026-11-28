import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({
  app: {},
  ipcMain: {},
  BaseWindow: class {},
  WebContentsView: class {},
}))

import { resolveInsideSessionsDir, resolveOpenable, resolveSubagentTranscript } from './transcript-ipc'
import { ThreadHistory } from './thread-history'

let root: string
let sessions: string
let session: string
let sub: string
beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-tr-')))
  sessions = path.join(root, 'sessions')
  fs.mkdirSync(path.join(sessions, 'chat'), { recursive: true })
  session = path.join(sessions, 'chat.jsonl')
  sub = path.join(sessions, 'chat', '0-Scout.jsonl')
  fs.writeFileSync(session, '')
  fs.writeFileSync(sub, '')
})

describe('resolveSubagentTranscript', () => {
  it('accepts a subagent .jsonl inside a session folder', () => {
    expect(resolveSubagentTranscript([sessions], sub)).toBe(sub)
  })

  it('rejects a top-level session, a file outside, a non-jsonl and a folder', () => {
    const outside = path.join(root, 'x.jsonl')
    fs.writeFileSync(outside, '')
    const txt = path.join(sessions, 'chat', 'notes.txt')
    fs.writeFileSync(txt, '')
    const dir = path.join(sessions, 'chat', 'nested.jsonl')
    fs.mkdirSync(dir)
    for (const f of [session, outside, txt, dir, path.join(sessions, 'chat', 'gone.jsonl')]) {
      expect(() => resolveSubagentTranscript([sessions], f)).toThrow()
    }
  })

  it('rejects a symlink in the session folder that points outside', () => {
    const outside = path.join(root, 'secret.jsonl')
    fs.writeFileSync(outside, '')
    const link = path.join(sessions, 'chat', 'link.jsonl')
    fs.symlinkSync(outside, link)
    expect(() => resolveSubagentTranscript([sessions], link)).toThrow()
  })
})

describe('resolveInsideSessionsDir', () => {
  it('still accepts top-level sessions only', () => {
    expect(resolveInsideSessionsDir([sessions], session)).toBe(session)
    expect(() => resolveInsideSessionsDir([sessions], sub)).toThrow()
  })
})

describe('resolveOpenable (managed lane history, Astra desktop read-only chat)', () => {
  function managedThread(): { thread: ThreadHistory; live: string; earlier: string; unlisted: string } {
    const relay = path.join(root, 'relay')
    const mk = (launch: string, name: string): string => {
      const dir = path.join(relay, 'omp-sessions', 'nova', launch)
      fs.mkdirSync(dir, { recursive: true })
      const file = path.join(dir, `${name}.jsonl`)
      fs.writeFileSync(file, '')
      return file
    }
    const earlier = mk('l1', 'a')
    const live = mk('l2', 'b')
    const unlisted = mk('l3', 'c')
    fs.mkdirSync(path.join(relay, 'assistants'), { recursive: true })
    fs.writeFileSync(
      path.join(relay, 'assistants', 'nova.lane.json'),
      JSON.stringify({ v: 1, history: [earlier], sessionFile: live }),
    )
    return { thread: new ThreadHistory(relay), live, earlier, unlisted }
  }

  it('opens the live managed file and an earlier launch, outside the chat list dirs', () => {
    const { thread, live, earlier } = managedThread()
    expect(() => resolveInsideSessionsDir([sessions], live)).toThrow()
    expect(resolveOpenable([sessions], live, thread)).toBe(fs.realpathSync(live))
    expect(resolveOpenable([sessions], earlier, thread)).toBe(fs.realpathSync(earlier))
    // Plain sessions still open as before.
    expect(resolveOpenable([sessions], session, thread)).toBe(session)
  })

  it('refuses a path outside the allowlist: an unlisted launch file, any other file, or without a thread history', () => {
    const { thread, live, unlisted } = managedThread()
    const outside = path.join(root, 'x.jsonl')
    fs.writeFileSync(outside, '')
    expect(() => resolveOpenable([sessions], unlisted, thread)).toThrow()
    expect(() => resolveOpenable([sessions], outside, thread)).toThrow()
    expect(() => resolveOpenable([sessions], sub, thread)).toThrow()
    expect(() => resolveOpenable([sessions], live, undefined)).toThrow()
  })

  it('opens a returned launch directly after a backout, from the herdr record and the tombstone, still read-only', () => {
    const { live: liveFile, earlier } = managedThread()
    const relay = path.join(root, 'relay')
    // Backout: the lane file is renamed to a tombstone and the herdr record holds the history.
    fs.renameSync(
      path.join(relay, 'assistants', 'nova.lane.json'),
      path.join(relay, 'assistants', 'nova.lane.returned-2026-11-27T03-00-00-000Z.json'),
    )
    fs.writeFileSync(path.join(relay, 'assistants', 'nova.json'), JSON.stringify({ history: [earlier, liveFile] }))
    const thread = new ThreadHistory(relay)
    expect(thread.managedTranscript(liveFile)).not.toBeNull()
    expect(resolveOpenable([sessions], liveFile, thread)).toBe(fs.realpathSync(liveFile))
    expect(resolveOpenable([sessions], earlier, thread)).toBe(fs.realpathSync(earlier))
    // Tombstone only (the herdr record not written yet): still readable.
    fs.rmSync(path.join(relay, 'assistants', 'nova.json'))
    expect(resolveOpenable([sessions], earlier, new ThreadHistory(relay))).toBe(fs.realpathSync(earlier))
    // Never a pane's live file.
    expect(thread.managedLive()).toEqual([])
  })
})
