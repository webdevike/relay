import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { blobAgentDirs, readBlobImage } from './media'
import {
  HEAD_BYTES,
  MAX_READS,
  READ_TIMEOUT_MS,
  RECENT_MS,
  RemoteSessions,
  SUBS_POLL_MS,
  remoteSessionsDir,
} from './remote-sessions'

type Frame = Record<string, unknown>

/** A connected host holding `files` (by name) and `blobs` (by hash), answering as Relay Host does. */
class FakeHost {
  files = new Map<string, Buffer>()
  mtimes = new Map<string, number>()
  /** The dir a host lists a file under (default: an omp store's project dir). */
  dirs = new Map<string, string>()
  blobs = new Map<string, Buffer>()
  sent: Frame[] = []
  /** Lists each top-level file's direct subagent files, as a current host does. */
  listSubs = false
  /** Answers to `session.read` lost on the way (Relay Host drops frames past its send buffer). */
  dropReads = 0
  /** While set, `session.read`s wait here unanswered until `release`. */
  held: Frame[] | null = null
  private cb: ((f: Frame) => void) | null = null
  onFrame(cb: (f: Frame) => void): () => void {
    this.cb = cb
    return () => (this.cb = null)
  }
  sendFrame(f: Frame): boolean {
    this.sent.push(f)
    if (f.t === 'session.read' && this.dropReads > 0) this.dropReads--
    else if (f.t === 'session.read' && this.held) this.held.push(f)
    else this.answer(f)
    return true
  }
  /** Answers every held read, and every later one at once. */
  release(): void {
    const held = this.held ?? []
    this.held = null
    for (const f of held) this.answer(f)
  }
  push(f: Frame): void {
    this.cb?.(f)
  }
  private answer(f: Frame): void {
    if (f.t === 'sessions.list') {
      const files = [...this.files]
        .filter(([name]) => !name.includes('/'))
        .map(([name, b]) => {
          const stem = name.replace(/\.jsonl$/, '')
          const subs = [...this.files]
            .filter(([k]) => k.startsWith(`${stem}/`) && !k.slice(stem.length + 1).includes('/'))
            .map(([k, s]) => ({
              name: k.slice(stem.length + 1),
              size: s.length,
              mtime: this.mtimes.get(k) ?? Date.now(),
            }))
          return {
            dir: this.dirs.get(name) ?? '--Users-ike-Eva--',
            name,
            size: b.length,
            mtime: this.mtimes.get(name) ?? Date.now(),
            ...(this.listSubs && subs.length > 0 && { subs }),
          }
        })
      this.push({ t: 'sessions.list', files })
    } else if (f.t === 'session.read') {
      const key = typeof f.parent === 'string' ? `${f.parent}/${f.name}` : (f.name as string)
      const b = this.files.get(key)
      const offset = f.offset as number
      const end = typeof f.limit === 'number' ? offset + f.limit : undefined
      this.push({
        t: 'session.chunk',
        dir: f.dir,
        ...(typeof f.parent === 'string' && { parent: f.parent }),
        name: f.name,
        offset,
        data: b ? b.subarray(offset, end).toString('base64') : null,
        size: b?.length ?? 0,
      })
    } else if (f.t === 'blob.read') {
      const b = this.blobs.get(f.hash as string)
      this.push({
        t: 'blob.data',
        hash: f.hash,
        mime: b ? 'image/png' : null,
        data: b?.toString('base64') ?? null,
      })
    }
  }
}

const OLD = Date.now() - RECENT_MS * 2

let tmp: string
let host: FakeHost
let mirror: RemoteSessions
const local = (name: string): string => path.join(remoteSessionsDir(tmp), name)

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
  tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-sessions-'))
  host = new FakeHost()
  mirror = new RemoteSessions(host, remoteSessionsDir(tmp))
})
afterEach(() => {
  mirror.stop()
  vi.useRealTimers()
  fs.rmSync(tmp, { recursive: true, force: true })
})

describe('RemoteSessions', () => {
  it('mirrors recent files in full and only the head of old ones, with the host mtime', async () => {
    const big = Buffer.from(Array.from({ length: 4000 }, (_, i) => `{"n":${i}}\n`).join(''))
    expect(big.length).toBeGreaterThan(HEAD_BYTES)
    host.files.set('a_recent.jsonl', big)
    host.files.set('b_old.jsonl', big)
    host.mtimes.set('b_old.jsonl', OLD)
    mirror.start()
    expect(fs.readFileSync(local('a_recent.jsonl'))).toEqual(big)
    const head = fs.readFileSync(local('b_old.jsonl'))
    expect(head.length).toBeLessThanOrEqual(HEAD_BYTES)
    expect(head.toString().endsWith('\n')).toBe(true)
    expect(big.subarray(0, head.length)).toEqual(head)
    expect(Math.round(fs.statSync(local('b_old.jsonl')).mtimeMs)).toBe(OLD)
  })

  it('fetches an old file in full on open', async () => {
    const big = Buffer.from('x'.repeat(10) + '\n' + 'y'.repeat(HEAD_BYTES * 2) + '\n')
    host.files.set('old.jsonl', big)
    host.mtimes.set('old.jsonl', OLD)
    mirror.start()
    expect(fs.readFileSync(local('old.jsonl')).toString()).toBe('x'.repeat(10) + '\n')
    await mirror.open(local('old.jsonl'))
    expect(fs.readFileSync(local('old.jsonl'))).toEqual(big)
  })

  it('tails a grown file by offset after activity, appending exactly the new bytes', async () => {
    host.files.set('live.jsonl', Buffer.from('{"a":1}\n'))
    mirror.start()
    host.files.set('live.jsonl', Buffer.from('{"a":1}\n{"b":2}\n'))
    host.sent = []
    host.push({ t: 'agents.delta' })
    vi.advanceTimersByTime(1000)
    expect(host.sent).toContainEqual(expect.objectContaining({ t: 'session.read', offset: 8 }))
    expect(fs.readFileSync(local('live.jsonl'), 'utf8')).toBe('{"a":1}\n{"b":2}\n')
  })

  it('refetches a file the host truncated or rewrote, and drops one it removed', async () => {
    host.files.set('r.jsonl', Buffer.from('{"old":"long line"}\n'))
    host.files.set('gone.jsonl', Buffer.from('{}\n'))
    mirror.start()
    host.files.set('r.jsonl', Buffer.from('{"new":1}\n'))
    host.files.delete('gone.jsonl')
    host.push({ t: 'welcome' })
    expect(fs.readFileSync(local('r.jsonl'), 'utf8')).toBe('{"new":1}\n')
    expect(fs.existsSync(local('gone.jsonl'))).toBe(false)
  })

  it('fetches a missing blob so the image reads from the mirror', async () => {
    // 1x1 png
    const png = Buffer.from(
      'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNk+M9QDwADhgGAWjR9awAAAABJRU5ErkJggg==',
      'base64',
    )
    const hash = 'a'.repeat(64)
    host.blobs.set(hash, png)
    mirror.start()
    const dirs = blobAgentDirs(path.join(tmp, 'no-agent'), [remoteSessionsDir(tmp)])
    expect(() => readBlobImage(dirs, `blob:sha256:${hash}`)).toThrow()
    await mirror.blob(hash)
    expect(readBlobImage(dirs, `blob:sha256:${hash}`).width).toBe(1)
  })

  it('mirrors a subagent transcript named by its host path, then tails it', async () => {
    host.files.set('2026_abc.jsonl', Buffer.from('{}\n'))
    host.files.set('2026_abc/0-Scout.jsonl', Buffer.from('{"a":1}\n'))
    mirror.start()
    const hostPath =
      '/Users/ike/.omp/profiles/personal/agent/sessions/--Users-ike-Eva--/2026_abc/0-Scout.jsonl'
    const got = await mirror.openSubagent(hostPath)
    expect(got).toBe(local('2026_abc/0-Scout.jsonl'))
    expect(fs.readFileSync(got!, 'utf8')).toBe('{"a":1}\n')
    expect(host.sent).toContainEqual(
      expect.objectContaining({
        t: 'session.read',
        profile: 'personal',
        dir: '--Users-ike-Eva--',
        parent: '2026_abc',
      }),
    )
    const changed = vi.fn()
    mirror.onSubagentChange = changed
    host.files.set('2026_abc/0-Scout.jsonl', Buffer.from('{"a":1}\n{"b":2}\n'))
    host.push({ t: 'agents.delta' })
    vi.advanceTimersByTime(1000)
    expect(fs.readFileSync(got!, 'utf8')).toBe('{"a":1}\n{"b":2}\n')
    expect(changed).toHaveBeenCalled()
    // The chat's chip path (already in the mirror) resolves to the same file.
    expect(await mirror.openSubagent(got!)).toBe(got)
  })

  it("mirrors a managed assistant's launches (host dir managed~id~position~launch): thread order, earlier launches opened, subagent by host path (Astra desktop history)", async () => {
    const big = Buffer.from(Array.from({ length: 4000 }, (_, i) => `{"n":${i}}\n`).join(''))
    host.listSubs = true
    for (const [name, at, launch, mtime] of [
      ['2026_aaa.jsonl', 0, 'l1', OLD],
      ['2026_bbb.jsonl', 1, 'l2', OLD],
      ['2026_ccc.jsonl', 2, 'l3', Date.now()],
    ] as const) {
      host.files.set(name, big)
      host.mtimes.set(name, mtime)
      host.dirs.set(name, `managed~nova~${String(at)}~${launch}`)
    }
    host.files.set('2026_ccc/0-Scout.jsonl', Buffer.from('{"s":1}\n'))
    mirror.start()
    // The live launch is recent (mirrored in full); the older two hold only their heads: not shown yet.
    expect([...mirror.managedThreads()]).toEqual([[local('2026_ccc.jsonl'), []]])
    await mirror.open(local('2026_ccc.jsonl'))
    expect(mirror.earlierLaunches(local('2026_ccc.jsonl'))).toEqual([local('2026_bbb.jsonl'), local('2026_aaa.jsonl')])
    await Promise.all(mirror.earlierLaunches(local('2026_ccc.jsonl')).map((f) => mirror.open(f)))
    expect([...mirror.managedThreads()]).toEqual([
      [local('2026_ccc.jsonl'), [local('2026_aaa.jsonl'), local('2026_bbb.jsonl')]],
    ])
    expect(fs.readFileSync(local('2026_aaa.jsonl'))).toEqual(big)
    // The artifact names the host's managed path; the mirror asks under the managed dir.
    const got = await mirror.openSubagent('/h/.config/relay/omp-sessions/nova/l3/2026_ccc/0-Scout.jsonl')
    expect(got).toBe(local('2026_ccc/0-Scout.jsonl'))
    expect(host.sent).toContainEqual(
      expect.objectContaining({ t: 'session.read', dir: 'managed~nova~2~l3', parent: '2026_ccc' }),
    )
    // A managed path of another launch, or a stranger, is not this mirror's.
    expect(await mirror.openSubagent('/h/.config/relay/omp-sessions/nova/l1/2026_ccc/0-Scout.jsonl')).toBeNull()
    expect(await mirror.earlierLaunches(local('2026_zzz.jsonl'))).toEqual([])
  })

  it('answers null for a subagent the host does not have', async () => {
    host.files.set('2026_abc.jsonl', Buffer.from('{}\n'))
    mirror.start()
    expect(await mirror.openSubagent('/h/agent/sessions/d/2026_abc/9-Nope.jsonl')).toBeNull()
  })

  it('mirrors the subagent files the host lists, with their times, and polls while one runs', () => {
    host.listSubs = true
    const at = Date.now() - 60_000
    host.files.set('2026_abc.jsonl', Buffer.from('{}\n'))
    host.files.set('2026_abc/0-Scout.jsonl', Buffer.from('{"a":1}\n'))
    host.mtimes.set('2026_abc/0-Scout.jsonl', at)
    host.files.set('2026_abc/1-Done.jsonl', Buffer.from('{"d":1}\n'))
    host.files.set('2026_abc/1-Done.md', Buffer.from('"All three fixed."'))
    const changed = vi.fn()
    mirror.onSubagentChange = changed
    mirror.start()
    expect(fs.readFileSync(local('2026_abc/0-Scout.jsonl'), 'utf8')).toBe('{"a":1}\n')
    expect(fs.readFileSync(local('2026_abc/1-Done.md'), 'utf8')).toBe('"All three fixed."')
    expect(Math.round(fs.statSync(local('2026_abc/0-Scout.jsonl')).mtimeMs / 1000)).toBe(
      Math.round(at / 1000),
    )
    expect(changed).toHaveBeenCalled()
    // Scout has no result note yet: the list is asked for again without any frame from the host.
    host.files.set('2026_abc/0-Scout.jsonl', Buffer.from('{"a":1}\n{"b":2}\n'))
    host.files.set('2026_abc/0-Scout.md', Buffer.from('done'))
    const lists = (): number => host.sent.filter((f) => f.t === 'sessions.list').length
    const before = lists()
    vi.advanceTimersByTime(SUBS_POLL_MS)
    expect(lists()).toBe(before + 1)
    expect(fs.readFileSync(local('2026_abc/0-Scout.jsonl'), 'utf8')).toBe('{"a":1}\n{"b":2}\n')
    expect(fs.existsSync(local('2026_abc/0-Scout.md'))).toBe(true)
    // Every subagent finished: no more polling, and unchanged files are not read again.
    const reads = host.sent.filter((f) => f.t === 'session.read').length
    vi.advanceTimersByTime(SUBS_POLL_MS * 3)
    expect(lists()).toBe(before + 1)
    host.push({ t: 'agents.delta' })
    vi.advanceTimersByTime(1000)
    expect(host.sent.filter((f) => f.t === 'session.read').length).toBe(reads)
  })

  it("skips omp's change journal an older host lists, so it neither mirrors nor polls", () => {
    host.listSubs = true
    host.files.set('2026_abc.jsonl', Buffer.from('{}\n'))
    host.files.set('2026_abc/changes.jsonl', Buffer.from('{"type":"call"}\n'))
    mirror.start()
    expect(fs.existsSync(local('2026_abc/changes.jsonl'))).toBe(false)
    const lists = host.sent.filter((f) => f.t === 'sessions.list').length
    vi.advanceTimersByTime(SUBS_POLL_MS * 3)
    expect(host.sent.filter((f) => f.t === 'sessions.list').length).toBe(lists)
  })

  it('asks again for a read whose answer never came, so the mirror keeps up', () => {
    host.files.set('nova.jsonl', Buffer.from('{"a":1}\n'))
    host.dropReads = 1
    mirror.start()
    expect(fs.existsSync(local('nova.jsonl'))).toBe(false)
    // Still waiting on the lost answer: activity does not ask twice before the timeout.
    host.files.set('nova.jsonl', Buffer.from('{"a":1}\n{"b":2}\n'))
    host.push({ t: 'agents.delta' })
    vi.advanceTimersByTime(1000)
    expect(host.sent.filter((f) => f.t === 'session.read')).toHaveLength(1)
    vi.advanceTimersByTime(READ_TIMEOUT_MS)
    expect(fs.readFileSync(local('nova.jsonl'), 'utf8')).toBe('{"a":1}\n{"b":2}\n')
  })

  it(`keeps at most ${MAX_READS} reads unanswered and asks the rest as answers come`, () => {
    const names = Array.from({ length: MAX_READS * 3 }, (_, i) => `f${i}.jsonl`)
    for (const name of names) host.files.set(name, Buffer.from(`{"n":"${name}"}\n`))
    host.held = []
    mirror.start()
    expect(host.held).toHaveLength(MAX_READS)
    host.release()
    for (const name of names) {
      expect(fs.readFileSync(local(name), 'utf8')).toBe(`{"n":"${name}"}\n`)
    }
    expect(host.sent.filter((f) => f.t === 'session.read')).toHaveLength(names.length)
  })
})
