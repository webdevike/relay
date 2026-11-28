/**
 * What the INSTALLED desktop (the base build, `61a5b2e6`) does with a managed lane and with the
 * history a backout leaves (r7 Sol B6, Astra 8). The base `thread-history.ts` and `remote-sessions.ts`
 * are loaded from git into a temp folder next to this test and run as they shipped; nothing here is
 * the current desktop code. The tests record the behavior the flip has to live with.
 *
 * The desktop does not tell the host its app version either: its relay `hello` is
 * `{ t: 'hello', v: 1, deviceId, deviceName: 'Relay Desktop', platform: 'ios' }` (`relay/feed.ts`
 * `hello()`), so a flip precondition cannot read a build from the connection.
 */
import { execFileSync } from 'node:child_process'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { fileURLToPath } from 'node:url'
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest'

const BASE = '61a5b2e6'
const here = path.dirname(fileURLToPath(import.meta.url))
const repo = execFileSync('git', ['rev-parse', '--show-toplevel'], { cwd: here, encoding: 'utf8' }).trim()
const out = path.join(here, `.installed-base-${BASE}`)
const baseHasCommit = ((): boolean => {
  try {
    execFileSync('git', ['cat-file', '-e', `${BASE}^{commit}`], { cwd: repo, stdio: 'ignore' })
    return true
  } catch {
    return false
  }
})()

interface BaseThread {
  read: (file: string) => { messages: Array<{ text: string }> }
  managedTranscript?: unknown
}
interface BaseMirror {
  start: () => void
  stop: () => void
  managedThreads?: unknown
}
type Frame = Record<string, unknown>
let ThreadHistory: new (relayDir: string | null) => BaseThread
let RemoteSessions: new (link: unknown, dir: string) => BaseMirror

const j = (o: unknown): string => JSON.stringify(o)
function session(dir: string, name: string, texts: string[]): string {
  fs.mkdirSync(dir, { recursive: true })
  const file = path.join(dir, `${name}.jsonl`)
  const lines = [j({ type: 'session', id: name, cwd: '/x' })]
  texts.forEach((text, i) =>
    lines.push(
      j({
        type: 'message',
        id: `${name}-${String(i)}`,
        parentId: i === 0 ? null : `${name}-${String(i - 1)}`,
        message: { role: 'user', content: text, attribution: 'user' },
      }),
    ),
  )
  fs.writeFileSync(file, lines.join('\n') + '\n')
  return file
}

describe.skipIf(!baseHasCommit)(`installed desktop (${BASE}) against managed and returned lanes`, () => {
  let tmp: string
  let relay: string
  beforeAll(async () => {
    fs.rmSync(out, { recursive: true, force: true })
    fs.mkdirSync(out, { recursive: true })
    for (const name of ['thread-history', 'remote-sessions'])
      fs.writeFileSync(
        path.join(out, `${name}.ts`),
        execFileSync('git', ['show', `${BASE}:apps/desktop/src/main/chat/${name}.ts`], { cwd: repo, encoding: 'utf8' }),
      )
    // Runtime-selected on purpose: these modules are the base build's files, extracted from git just above.
    ThreadHistory = (await import(/* @vite-ignore */ path.join(out, 'thread-history.ts'))).ThreadHistory
    RemoteSessions = (await import(/* @vite-ignore */ path.join(out, 'remote-sessions.ts'))).RemoteSessions
  })
  afterAll(() => {
    fs.rmSync(out, { recursive: true, force: true })
  })
  beforeEach(() => {
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout'] })
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'installed-desktop-'))
    relay = path.join(tmp, 'relay')
    fs.mkdirSync(path.join(relay, 'assistants'), { recursive: true })
  })
  afterEach(() => {
    vi.useRealTimers()
    fs.rmSync(tmp, { recursive: true, force: true })
  })

  it('has no managed allowlist at all: an `<id>.lane.json` is not a thread record, so a live managed file shows no earlier launches', () => {
    const omp = path.join(relay, 'omp-sessions', 'polaris')
    const first = session(path.join(omp, 'l1'), 'first', ['m1'])
    const live = session(path.join(omp, 'l2'), 'live', ['now'])
    fs.writeFileSync(path.join(relay, 'assistants', 'polaris.lane.json'), j({ v: 1, history: [first], sessionFile: live }))
    const thread = new ThreadHistory(relay)
    expect(thread.managedTranscript).toBeUndefined()
    expect(thread.read(live).messages.map((m) => m.text)).toEqual(['now'])
  })

  it('after a backout it reads the managed era only through the herdr record `<id>.json` the handback writes', () => {
    const omp = path.join(relay, 'omp-sessions', 'polaris')
    const first = session(path.join(omp, 'l1'), 'first', ['m1'])
    const second = session(path.join(omp, 'l2'), 'second', ['m2'])
    const herdrLive = session(path.join(tmp, 'store'), 'herdr-live', ['back on herdr'])
    // Tombstone (not read by the installed desktop) and the herdr record that now holds the history.
    fs.writeFileSync(path.join(relay, 'assistants', 'polaris.lane.returned-2026-11-27T03-00-00-000Z.json'), j({ v: 1, history: [first], sessionFile: second }))
    const thread = new ThreadHistory(relay)
    expect(thread.read(herdrLive).messages.map((m) => m.text)).toEqual(['back on herdr'])
    fs.writeFileSync(path.join(relay, 'assistants', 'polaris.json'), j({ history: [first, second], sessionFile: herdrLive }))
    expect(new ThreadHistory(relay).read(herdrLive).messages.map((m) => m.text)).toEqual(['m1', 'm2', 'back on herdr'])
  })

  it('mirrors a managed lane listing as ordinary chats: no thread grouping, so earlier launches do not join the live one', () => {
    const files = new Map<string, Buffer>([
      ['2026_aaa.jsonl', Buffer.from('{"n":1}\n')],
      ['2026_bbb.jsonl', Buffer.from('{"n":2}\n')],
    ])
    const dirs = new Map([
      ['2026_aaa.jsonl', 'managed~polaris~0~l1'],
      ['2026_bbb.jsonl', 'managed~polaris~1~l2'],
    ])
    let listener: ((f: Frame) => void) | null = null
    const link = {
      onFrame: (cb: (f: Frame) => void) => {
        listener = cb
        return () => {
          listener = null
        }
      },
      sendFrame: (f: Frame): boolean => {
        if (f.t === 'sessions.list')
          listener?.({
            t: 'sessions.list',
            files: [...files].map(([name, b]) => ({ dir: dirs.get(name), name, size: b.length, mtime: Date.now() })),
          })
        else if (f.t === 'session.read') {
          const b = files.get(f.name as string)
          listener?.({ t: 'session.chunk', dir: f.dir, name: f.name, offset: f.offset, data: b?.toString('base64') ?? null, size: b?.length ?? 0 })
        }
        return true
      },
    }
    const dir = path.join(tmp, 'mirror')
    const mirror = new RemoteSessions(link, dir)
    mirror.start()
    // Both launches are mirrored as plain top-level chats; nothing groups them into one thread.
    expect(fs.readdirSync(dir).sort()).toEqual(['2026_aaa.jsonl', '2026_bbb.jsonl'])
    expect(mirror.managedThreads).toBeUndefined()
    mirror.stop()
  })
})
