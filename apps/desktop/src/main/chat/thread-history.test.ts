import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, beforeEach, describe, expect, it } from 'vitest'
import { ThreadHistory } from './thread-history'

const j = (o: unknown): string => JSON.stringify(o)

let dir: string
let relay: string
let sessions: string

beforeEach(() => {
  dir = fs.mkdtempSync(path.join(os.tmpdir(), 'thread-history-'))
  relay = path.join(dir, 'relay')
  sessions = path.join(dir, 'sessions')
  fs.mkdirSync(path.join(relay, 'assistants'), { recursive: true })
  fs.mkdirSync(sessions)
})

afterEach(() => {
  fs.rmSync(dir, { recursive: true, force: true })
})

/** A session file of user turns `texts` (ids `<name>-<n>`); answers its path. */
function session(name: string, texts: string[]): string {
  const file = path.join(sessions, `${name}.jsonl`)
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

function record(id: string, history: string[], sessionFile: string): void {
  fs.writeFileSync(path.join(relay, 'assistants', `${id}.json`), j({ history, sessionFile }))
}

const texts = (thread: ThreadHistory, file: string): string[] =>
  thread.read(file).messages.map((m) => m.text)

describe('ThreadHistory', () => {
  it("shows an assistant's earlier contexts, oldest first, above its live session", () => {
    const monday = session('monday', ['m1', 'm2'])
    const tuesday = session('tuesday', ['t1'])
    const live = session('live', ['now'])
    record('nova', [monday, tuesday], live)
    // The open asks beside the record are no thread.
    fs.writeFileSync(path.join(relay, 'assistants', 'nova.asks.json'), j({ asks: [] }))
    const thread = new ThreadHistory(relay)
    expect(texts(thread, live)).toEqual(['m1', 'm2', 't1', 'now'])
    // Any other chat, an earlier context opened on its own, or no host on this Mac: just the file.
    const other = session('other', ['hello'])
    expect(texts(thread, other)).toEqual(['hello'])
    expect(texts(thread, tuesday)).toEqual(['t1'])
    expect(texts(new ThreadHistory(null), live)).toEqual(['now'])
  })

  it('skips a context whose file is gone and the live file listed in history', () => {
    const gone = path.join(sessions, 'gone.jsonl')
    const before = session('before', ['b'])
    const live = session('live', ['now'])
    record('astra', [gone, before, live], live)
    expect(texts(new ThreadHistory(relay), live)).toEqual(['b', 'now'])
  })

  it('takes whole contexts, newest first, up to the row budget; the newest always shows', () => {
    const one = session('one', ['1a', '1b'])
    const two = session('two', ['2a', '2b'])
    const three = session('three', ['3a', '3b', '3c'])
    const live = session('live', ['now'])
    record('nova', [one, two, three], live)
    expect(texts(new ThreadHistory(relay, 5), live)).toEqual(['2a', '2b', '3a', '3b', '3c', 'now'])
    expect(texts(new ThreadHistory(relay, 1), live)).toEqual(['3a', '3b', '3c', 'now'])
  })

  it('answers the same earlier rows while the contexts are unchanged, and rereads a changed one', () => {
    const before = session('before', ['b'])
    const live = session('live', ['now'])
    record('nova', [before], live)
    const thread = new ThreadHistory(relay)
    const first = thread.earlier(live)
    expect(thread.earlier(live)).toBe(first)
    session('live', ['now', 'next'])
    expect(thread.earlier(live)).toBe(first)
    session('before', ['b', 'b2 written later'])
    expect(thread.earlier(live).map((m) => m.text)).toEqual(['b', 'b2 written later'])
  })

  it('follows a rollover: the new live session carries the old one', () => {
    const before = session('before', ['b'])
    const old = session('old', ['o'])
    record('nova', [before], old)
    const thread = new ThreadHistory(relay)
    expect(texts(thread, old)).toEqual(['b', 'o'])
    const fresh = session('fresh', ['f'])
    record('nova', [before, old], fresh)
    expect(texts(thread, fresh)).toEqual(['b', 'o', 'f'])
    expect(texts(thread, old)).toEqual(['o'])
  })

  it('keeps the live row when an earlier one has its id', () => {
    const before = session('same', ['earlier'])
    const live = path.join(sessions, 'live.jsonl')
    fs.writeFileSync(
      live,
      [
        j({ type: 'session', id: 'live', cwd: '/x' }),
        j({
          type: 'message',
          id: 'same-0',
          parentId: null,
          message: { role: 'user', content: 'live', attribution: 'user' },
        }),
      ].join('\n'),
    )
    record('nova', [before], live)
    expect(texts(new ThreadHistory(relay), live)).toEqual(['live'])
  })
})

// Astra "Desktop read-only chat, history and artifacts": a managed lane's transcripts sit under
// `<relay>/omp-sessions/<id>/<launch>/` and only `<id>.lane.json` names them.
describe('ThreadHistory managed lanes', () => {
  let omp: string
  beforeEach(() => {
    omp = path.join(relay, 'omp-sessions')
  })
  /** A managed launch's session file `<omp>/<id>/<launch>/<name>.jsonl`. */
  function launch(id: string, launchId: string, name: string, texts: string[]): string {
    const dir = path.join(omp, id, launchId)
    fs.mkdirSync(dir, { recursive: true })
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
    const file = path.join(dir, `${name}.jsonl`)
    fs.writeFileSync(file, lines.join('\n') + '\n')
    return file
  }
  function lane(id: string, history: string[], sessionFile?: string): void {
    fs.writeFileSync(
      path.join(relay, 'assistants', `${id}.lane.json`),
      j({ v: 1, history, ...(sessionFile === undefined ? {} : { sessionFile }) }),
    )
  }

  it("shows a managed assistant's earlier launches above its live file after a rotation (Astra desktop history)", () => {
    const first = launch('nova', 'l1', 'first', ['a1', 'a2'])
    const second = launch('nova', 'l2', 'second', ['b1'])
    const live = launch('nova', 'l3', 'live', ['now'])
    lane('nova', [first, second], live)
    const thread = new ThreadHistory(relay)
    expect(texts(thread, live)).toEqual(['a1', 'a2', 'b1', 'now'])
  })

  it('reads the lane record over a herdr-era record the flip left beside it', () => {
    const herdr = session('herdr-era', ['old pane'])
    const first = launch('nova', 'l1', 'first', ['m1'])
    const live = launch('nova', 'l2', 'live', ['now'])
    record('nova', [], herdr)
    lane('nova', [herdr, first], live)
    const thread = new ThreadHistory(relay)
    expect(texts(thread, live)).toEqual(['old pane', 'm1', 'now'])
    // The stale pane file is no thread's live file any more.
    expect(texts(thread, herdr)).toEqual(['old pane'])
  })

  it('allows only transcripts a lane record names under omp-sessions, and subagents below their launch', () => {
    const first = launch('nova', 'l1', 'first', ['m1'])
    const live = launch('nova', 'l2', 'live', ['now'])
    const unlisted = launch('nova', 'l9', 'unlisted', ['x'])
    const herdr = session('herdr-era', ['old pane'])
    lane('nova', [herdr, first], live)
    fs.mkdirSync(path.join(omp, 'nova', 'l2', 'live'))
    const sub = path.join(omp, 'nova', 'l2', 'live', '0-Scout.jsonl')
    fs.writeFileSync(sub, '')
    const stranger = path.join(omp, 'nova', 'l9', 'unlisted', '0-Scout.jsonl')
    fs.mkdirSync(path.dirname(stranger))
    fs.writeFileSync(stranger, '')
    const outside = path.join(dir, 'outside.jsonl')
    fs.writeFileSync(outside, '')
    const link = path.join(omp, 'nova', 'l2', 'link.jsonl')
    fs.symlinkSync(outside, link)
    const thread = new ThreadHistory(relay)
    const real = (f: string): string => fs.realpathSync(f)
    expect(thread.managedTranscript(live)).toBe(real(live))
    expect(thread.managedTranscript(first)).toBe(real(first))
    expect(thread.managedSubagent(sub)).toBe(real(sub))
    expect(thread.managedLive()).toEqual([real(live)])
    // Refused: a launch file no record names, a herdr-era file (a store's, not this root's), a file elsewhere,
    // a symlink out, a subagent of an unlisted launch, a top-level file as a subagent, a non-transcript.
    for (const f of [unlisted, herdr, outside, link, path.join(omp, 'nova', 'l2', 'gone.jsonl'), omp])
      expect(thread.managedTranscript(f)).toBeNull()
    expect(thread.managedSubagent(stranger)).toBeNull()
    expect(thread.managedSubagent(live)).toBeNull()
    expect(thread.managedSubagent(link)).toBeNull()
    expect(thread.managedSubagent(path.join(omp, 'nova', 'l2', 'live', 'notes.md'))).toBeNull()
    // A host with no managed lane on this Mac allows nothing.
    expect(new ThreadHistory(null).managedTranscript(live)).toBeNull()
    fs.rmSync(path.join(relay, 'assistants', 'nova.lane.json'))
    expect(new ThreadHistory(relay).managedTranscript(live)).toBeNull()
  })

  it("skips a lane whose live pointer is still its launch directory, and a held record it cannot read", () => {
    const first = launch('nova', 'l1', 'first', ['m1'])
    lane('nova', [first], path.join(omp, 'nova', 'l2'))
    fs.writeFileSync(path.join(relay, 'assistants', 'luna.lane.json'), '{ not json')
    const thread = new ThreadHistory(relay)
    expect(thread.managedLive()).toEqual([])
    expect(thread.managedTranscript(first)).toBe(fs.realpathSync(first))
    expect(thread.earlier(first)).toEqual([])
  })

  it("shows a remote host's mirrored launches above its live one", () => {
    const first = session('mirror-first', ['m1'])
    const live = session('mirror-live', ['now'])
    const thread = new ThreadHistory(null, undefined, () => new Map([[live, [first]]]))
    expect(texts(thread, live)).toEqual(['m1', 'now'])
  })

  // Sol B6 / Astra 8: after a backout the lane file is `<id>.lane.returned-<iso>.json` and the history lives in
  // the herdr record. The same read-only allowlist keeps covering the managed era, never as a pane or resume.
  describe('after a backout (returned lane)', () => {
    function returned(id: string, history: string[], sessionFile?: string): void {
      fs.writeFileSync(
        path.join(relay, 'assistants', `${id}.lane.returned-2026-11-27T03-00-00-000Z.json`),
        j({ v: 1, history, ...(sessionFile === undefined ? {} : { sessionFile }) }),
      )
    }

    it("opens the managed era directly (older launch, subagent) and shows it above the herdr thread once the herdr record holds it", () => {
      const herdrOld = session('herdr-era', ['old pane'])
      const first = launch('nova', 'l1', 'first', ['m1'])
      const second = launch('nova', 'l2', 'second', ['m2'])
      fs.mkdirSync(path.join(omp, 'nova', 'l1', 'first'))
      const sub = path.join(omp, 'nova', 'l1', 'first', '0-Scout.jsonl')
      fs.writeFileSync(sub, '')
      const herdrLive = session('herdr-live', ['back on herdr'])
      returned('nova', [herdrOld, first], second)
      record('nova', [herdrOld, first, second], herdrLive)
      const thread = new ThreadHistory(relay)
      const real = (f: string): string => fs.realpathSync(f)
      // Local direct open: both managed launches and a subagent below the older one.
      expect(thread.managedTranscript(first)).toBe(real(first))
      expect(thread.managedTranscript(second)).toBe(real(second))
      expect(thread.managedSubagent(sub)).toBe(real(sub))
      // The thread the herdr pane shows has the managed era above it, oldest first.
      expect(texts(thread, herdrLive)).toEqual(['old pane', 'm1', 'm2', 'back on herdr'])
      // Read-only: a returned launch is no pane's live file, and the herdr-era store file is still outside the root.
      expect(thread.managedLive()).toEqual([])
      expect(thread.managedTranscript(herdrOld)).toBeNull()
    })

    it("allows the managed era from the tombstone alone, before any herdr record holds it, and nothing a record does not name", () => {
      const first = launch('nova', 'l1', 'first', ['m1'])
      const second = launch('nova', 'l2', 'second', ['m2'])
      const unlisted = launch('nova', 'l9', 'unlisted', ['x'])
      returned('nova', [first], second)
      const thread = new ThreadHistory(relay)
      expect(thread.managedTranscript(first)).toBe(fs.realpathSync(first))
      expect(thread.managedTranscript(second)).toBe(fs.realpathSync(second))
      expect(thread.managedTranscript(unlisted)).toBeNull()
      expect(thread.managedLive()).toEqual([])
    })

    it('ignores an unreadable tombstone and one for a name that is not a lane record', () => {
      const first = launch('nova', 'l1', 'first', ['m1'])
      fs.writeFileSync(path.join(relay, 'assistants', 'nova.lane.returned-bad.json'), '{ nope')
      fs.writeFileSync(path.join(relay, 'assistants', 'nova.returned-2026.json'), j({ v: 1, history: [first] }))
      expect(new ThreadHistory(relay).managedTranscript(first)).toBeNull()
    })
  })
})
