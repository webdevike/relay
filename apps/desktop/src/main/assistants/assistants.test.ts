import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterEach, describe, expect, it } from 'vitest'
import type { Assistant } from '@evaos/contract'
import type { RelaySession, RelayStatus } from '../relay/feed'
import {
  assistantIdFrom,
  AssistantsService,
  REGISTRY_FILE,
  parseHostAgents,
  parseHostHealth,
  parseHostStatus,
  parseRegistry,
  readTail,
  visibleReplies,
  type Agent,
  type HostStatus,
} from './assistants'

const dirs: string[] = []
afterEach(() => {
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true })
})

const rec = (o: unknown): string => JSON.stringify(o)
const reply = (content: unknown, timestamp = '2026-10-23T10:00:00.000Z'): string =>
  rec({ type: 'message', timestamp, message: { role: 'assistant', content } })
const user = (text: string): string =>
  rec({
    type: 'message',
    timestamp: '2026-10-23T09:00:00.000Z',
    message: { role: 'user', content: text },
  })

function thread(id: string, agent: string, status: RelayStatus): RelaySession {
  return {
    id,
    status,
    detail: null,
    canRespond: true,
    kind: 'assistant',
    title: '',
    assistant: agent,
    activity: null,
    activityAt: null,
  }
}

/** An Eva root with the registry and a sessions dir; Relay reads `relay.sessions`. */
function setup(
  agents: unknown[] = [
    { id: 'astra', title: 'Astra', scope: 'eCard Systems work', avatar: 'astra-2' },
    { id: 'nova', title: 'Nova' },
  ],
) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'assistants-'))
  dirs.push(root)
  fs.mkdirSync(path.join(root, '.omp/assistant'), { recursive: true })
  fs.writeFileSync(path.join(root, REGISTRY_FILE), JSON.stringify({ agents }))
  const sessionsDir = path.join(root, 'sessions')
  fs.mkdirSync(sessionsDir)
  const relay: { sessions: Map<string, RelaySession> | null } = { sessions: new Map() }
  const host: { status: Map<string, HostStatus> | null } = { status: null }
  const svc = new AssistantsService({
    evaRoot: root,
    sessionsDirs: [sessionsDir],
    relay: () => relay.sessions,
    hostStatus: () => host.status,
  })
  const write = (id: string, lines: string[]): string => {
    const file = path.join(sessionsDir, `2026-10-23T08-00-00-000Z_${id}.jsonl`)
    fs.writeFileSync(file, lines.join('\n') + '\n')
    return file
  }
  return { root, svc, relay, host, write }
}

describe('assistant status like native', () => {
  it('reads each agent from the Relay session tagged with its id', () => {
    const s = setup([
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' },
      { id: 'c', title: 'C' },
      { id: 'd', title: 'D' },
      { id: 'e', title: 'E' },
      { id: 'f', title: 'F' },
      { id: 'g', title: 'G' },
      { id: 'h', title: 'H' },
    ])
    s.relay.sessions = new Map(
      [
        thread('s-a', 'a', 'working'),
        thread('s-b', 'b', 'waiting'),
        thread('s-c', 'c', 'needs_permission'),
        thread('s-d', 'd', 'idle'),
        thread('s-e', 'e', 'ended'),
        // A hand-started chat that happens to name an agent is not its thread.
        { ...thread('s-f', 'f', 'working'), kind: 'manual' as const },
        // omp's ask tool blocks while Relay still says working: it waits on Isaac.
        { ...thread('s-g', 'g', 'working'), detail: 'ask' },
        { ...thread('s-h', 'h', 'working'), detail: 'bash' },
      ].map((t) => [t.id, t]),
    )
    expect(s.svc.list().agents.map((a) => [a.id, a.status, a.tool])).toEqual([
      ['a', 'working', null],
      ['b', 'needs-you', null],
      ['c', 'needs-you', null],
      ['d', 'idle', null],
      ['e', 'idle', null],
      ['f', 'not-started', null],
      ['g', 'needs-you', null],
      // While it works, Relay's detail names the running tool.
      ['h', 'working', 'bash'],
    ])
  })

  it('says Not started, with no file and no preview, while Relay is down', () => {
    const s = setup()
    s.write('s-astra', [reply('Done.')])
    s.relay.sessions = null
    expect(s.svc.list()).toEqual({
      relayUp: false,
      agents: [
        {
          id: 'astra',
          title: 'Astra',
          scope: 'eCard Systems work',
          avatar: { style: 'notionists', seed: 'astra-2' },
          liveVoice: null,
          status: 'not-started',
          background: 0,
          turn: false,
          tool: null,
          file: null,
          reply: null,
          replies: [],
        },
        {
          id: 'nova',
          title: 'Nova',
          scope: '',
          avatar: { style: 'notionists', seed: 'nova' },
          liveVoice: null,
          status: 'not-started',
          background: 0,
          turn: false,
          tool: null,
          file: null,
          reply: null,
          replies: [],
        },
      ],
    })
  })

  it("takes the host's status, which counts the work the agent owns, over its own session's", () => {
    const s = setup()
    s.relay.sessions = new Map([
      ['s-astra', thread('s-astra', 'astra', 'idle')],
      ['s-nova', { ...thread('s-nova', 'nova', 'working'), detail: 'bash' }],
    ])
    // A host from before the count lists none: the session alone decides.
    s.host.status = parseHostStatus([
      { id: 'astra', title: 'Astra', status: 'idle' },
      { id: 'nova', title: 'Nova', status: 'working' },
    ])
    expect(s.svc.list().agents.map((a) => [a.id, a.status, a.background, a.tool])).toEqual([
      ['astra', 'idle', 0, null],
      ['nova', 'working', 0, 'bash'],
    ])
    // Astra's thread rests while two sessions she started run; Nova works on her own turn.
    s.host.status = parseHostStatus([
      { id: 'astra', title: 'Astra', status: 'working', background: 2 },
      { id: 'nova', title: 'Nova', status: 'working', background: 0 },
    ])
    expect(s.svc.list().agents.map((a) => [a.id, a.status, a.background, a.tool])).toEqual([
      ['astra', 'working', 2, null],
      ['nova', 'working', 0, 'bash'],
    ])
    // They finished.
    s.host.status = parseHostStatus([
      { id: 'astra', title: 'Astra', status: 'idle', background: 0 },
      { id: 'nova', title: 'Nova', status: 'needs_you', background: 0 },
    ])
    expect(s.svc.list().agents.map((a) => [a.id, a.status, a.background])).toEqual([
      ['astra', 'idle', 0],
      ['nova', 'needs-you', 0],
    ])
    // Relay down: the host's last word is stale, nothing reads as running.
    s.host.status = parseHostStatus([
      { id: 'astra', title: 'Astra', status: 'working', background: 2 },
    ])
    s.relay.sessions = null
    expect(s.svc.list().agents[0]).toMatchObject({ status: 'not-started', background: 0 })
  })

  it("previews a started thread's newest reply from its session file", () => {
    const s = setup()
    const file = s.write('s-astra', [
      user('hi'),
      reply([{ type: 'text', text: 'First   reply\nover lines' }], '2026-10-23T10:00:00.000Z'),
      reply([{ type: 'text', text: 'Pushed the fix.' }], '2026-10-23T11:00:00.000Z'),
    ])
    s.relay.sessions = new Map([['s-astra', thread('s-astra', 'astra', 'idle')]])
    const [astra, nova] = s.svc.list().agents
    expect(astra).toMatchObject({
      status: 'idle',
      file,
      reply: { text: 'Pushed the fix.', at: Date.parse('2026-10-23T11:00:00.000Z') },
      replies: [Date.parse('2026-10-23T10:00:00.000Z'), Date.parse('2026-10-23T11:00:00.000Z')],
    })
    // Relay lists no thread for Nova yet: its page is the start card.
    expect(nova).toMatchObject({ status: 'not-started', file: null, reply: null })
  })

  it('follows the file as omp appends a newer reply', () => {
    const s = setup()
    const file = s.write('s-astra', [reply('Old.')])
    s.relay.sessions = new Map([['s-astra', thread('s-astra', 'astra', 'working')]])
    expect(s.svc.list().agents[0]!.reply?.text).toBe('Old.')
    fs.appendFileSync(file, reply('New and longer.', '2026-10-23T12:00:00.000Z') + '\n')
    expect(s.svc.list().agents[0]!.reply?.text).toBe('New and longer.')
  })

  it("shows the file the host reports for the thread, not the frozen one named after its omp's id, once omp resumed into a new file", () => {
    const s = setup()
    // Before the reboot: the thread's transcript ends on a question with reply chips.
    const frozen = s.write('s-nova', [reply('Should he heal on green?\n[[replies: Yes | No]]')])
    // omp resumed it after the reboot: same session id, new file, the conversation goes on there.
    const resumed = path.join(s.root, 'sessions', '2026-10-23T17-08-38-522Z_s-nova-fork.jsonl')
    fs.writeFileSync(
      resumed,
      [
        rec({ type: 'session', id: 's-nova-fork', parentSession: 's-nova' }),
        reply('Should he heal on green?\n[[replies: Yes | No]]'),
        user('Yes'),
        reply('Noted, he heals on green.', '2026-10-23T18:55:00.000Z'),
      ].join('\n') + '\n',
    )
    const nova = (file?: string): Assistant | undefined => {
      const t = { ...thread('s-nova', 'nova', 'idle'), ...(file === undefined ? {} : { file }) }
      s.relay.sessions = new Map([['s-nova', t]])
      return s.svc.list().agents.find((a) => a.id === 'nova')
    }
    expect(nova(resumed)).toMatchObject({
      file: resumed,
      reply: { text: 'Noted, he heals on green.' },
    })
    // A host that predates the field, or a file that is not on this Mac (a thin client): the id.
    expect(nova()?.file).toBe(frozen)
    expect(nova('/on/the/mini/s-nova-fork.jsonl')?.file).toBe(frozen)
  })

  it('rereads the registry when its file changes', () => {
    const s = setup([{ id: 'astra', title: 'Astra' }])
    expect(s.svc.list().agents.map((a) => a.title)).toEqual(['Astra'])
    const file = path.join(s.root, REGISTRY_FILE)
    fs.writeFileSync(file, JSON.stringify({ agents: [{ id: 'polaris', title: 'Polaris' }] }))
    const later = Date.now() / 1000 + 5
    fs.utimesSync(file, later, later)
    expect(s.svc.list().agents.map((a) => a.title)).toEqual(['Polaris'])
  })
})

describe("the host's word on an agent's sign-in", () => {
  const FAILURE = {
    at: 1_700_000_000_000,
    kind: 'auth',
    title: "Nova couldn't reply",
    text: 'No API key found for anthropic. Sign in again under the personal profile.',
    fix: { kind: 'signin', provider: 'anthropic', profile: 'personal' },
  }
  const AUTH = {
    profile: 'personal',
    provider: 'anthropic',
    state: 'signed_out',
    detail: 'oauth refresh failed: 400 invalid_grant, Refresh token expired',
    account: 'isaac@example.com',
  }

  it('reads profile, auth and failure per agent, dropping only a field it cannot read', () => {
    const health = parseHostHealth([
      { id: 'nova', title: 'Nova', profile: 'personal', auth: AUTH, failure: FAILURE },
      // A broken fix is dropped with the failure kept; a bad profile name is dropped alone.
      {
        id: 'astra',
        title: 'Astra',
        profile: 'Not A Profile',
        auth: { provider: 'anthropic', state: 'ok' },
        failure: { ...FAILURE, title: "Astra couldn't reply", fix: { kind: 'other' } },
      },
      // An older host says nothing of sign-ins.
      { id: 'iris', title: 'Iris', status: 'idle', background: 0 },
    ])
    expect(health?.get('nova')).toEqual({ profile: 'personal', auth: AUTH, failure: FAILURE })
    const astra = health?.get('astra')
    expect(astra?.profile).toBeUndefined()
    expect(astra?.auth).toEqual({ provider: 'anthropic', state: 'ok' })
    expect(astra?.failure?.title).toBe("Astra couldn't reply")
    expect(astra?.failure?.fix).toBeUndefined()
    expect(health?.has('iris')).toBe(false)
    expect(parseHostHealth({})).toBeNull()
  })

  it('carries them onto the listed agent, even while Relay is down, and names a thin client host', () => {
    const s = setup()
    const health = {
      map: parseHostHealth([
        { id: 'nova', title: 'Nova', profile: 'personal', auth: AUTH, failure: FAILURE },
      ]),
    }
    const svc = new AssistantsService({
      evaRoot: s.root,
      sessionsDirs: [],
      relay: () => s.relay.sessions,
      hostHealth: () => health.map,
      hostMac: () => 'Mac mini',
    })
    const list = svc.list()
    expect(list.hostMac).toBe('Mac mini')
    expect(list.agents.find((a) => a.id === 'nova')).toMatchObject({
      profile: 'personal',
      auth: AUTH,
      failure: FAILURE,
    })
    const astra = list.agents.find((a) => a.id === 'astra')!
    expect('auth' in astra || 'failure' in astra || 'profile' in astra).toBe(false)
    s.relay.sessions = null
    expect(svc.list().agents.find((a) => a.id === 'nova')?.failure).toEqual(FAILURE)
    // The host's next list clears the failure once a reply landed.
    health.map = parseHostHealth([{ id: 'nova', title: 'Nova', profile: 'personal', auth: AUTH }])
    expect(svc.list().agents.find((a) => a.id === 'nova')?.failure).toBeUndefined()
    // On the host's own Mac the list names no host Mac.
    expect('hostMac' in s.svc.list()).toBe(false)
  })
})

describe('visible replies', () => {
  it('skips tool-only turns, thinking and user messages', () => {
    const tail = [
      reply([{ type: 'text', text: 'The answer is 4.' }]),
      user('thanks'),
      reply([
        { type: 'thinking', thinking: 'hmm' },
        { type: 'toolCall', name: 'bash', arguments: {} },
      ]),
      '{"type":"message","message":{"role":"assistant"', // a line omp is still writing
    ].join('\n')
    expect(visibleReplies(tail)).toEqual([
      { text: 'The answer is 4.', at: Date.parse('2026-10-23T10:00:00.000Z') },
    ])
  })

  it('skips background replies of (nothing to report)', () => {
    const tail = [
      reply([{ type: 'text', text: 'ENG-6409 needs review.' }]),
      user("[From Astra's background jobs] Heartbeat"),
      reply([{ type: 'text', text: '(nothing to report)' }], '2026-10-24T10:00:00.000Z'),
    ].join('\n')
    expect(visibleReplies(tail).map((r) => r.text)).toEqual(['ENG-6409 needs review.'])
  })

  it('skips every reply to a probe line, and only those', () => {
    const tail = [
      user('hi'),
      reply([{ type: 'text', text: 'Hello.' }]),
      user(
        "[From Nova's background jobs] [probe] Relay Host install check: reply with just NOVA-1",
      ),
      reply([{ type: 'text', text: 'Checking.' }]),
      reply([{ type: 'text', text: 'NOVA-1' }], '2026-10-24T10:00:00.000Z'),
    ].join('\n')
    expect(visibleReplies(tail).map((r) => r.text)).toEqual(['Hello.'])
    // Without the marker the same line is an ordinary job line whose answers count.
    expect(visibleReplies(tail.replace('[probe] ', '')).map((r) => r.text)).toEqual([
      'Hello.',
      'Checking.',
      'NOVA-1',
    ])
  })

  it('joins text blocks on one line, clips long ones and keeps no time when none is readable', () => {
    const long = 'word '.repeat(100)
    const [r] = visibleReplies(
      rec({
        type: 'message',
        message: {
          role: 'assistant',
          content: [
            { type: 'text', text: 'a' },
            { type: 'text', text: long },
          ],
        },
      }),
    )
    expect(r?.at).toBeNull()
    expect(Array.from(r!.text)).toHaveLength(200)
    expect(r!.text.startsWith('a word word')).toBe(true)
    expect(r!.text.endsWith('…')).toBe(true)
  })

  it('has none for a thread with no reply yet', () => {
    expect(visibleReplies(user('hi'))).toEqual([])
    expect(visibleReplies('')).toEqual([])
  })

  it('reads only the end of a long file, from its first whole line', () => {
    const s = setup()
    const file = s.write('big', [reply('x'.repeat(50)), reply('Last.')])
    const tail = readTail(file, reply('Last.').length + 10)!
    expect(tail).toBe(reply('Last.') + '\n')
  })
})

describe('registry', () => {
  it("makes a new assistant's id the way Relay Host does", () => {
    expect(assistantIdFrom('Vega')).toBe('vega')
    expect(assistantIdFrom('  Drive Buddy! ')).toBe('drive-buddy')
    expect(assistantIdFrom('Zoë')).toBe('zoe')
    expect(assistantIdFrom('4x4')).toBe('a-4x4')
    expect(assistantIdFrom('!!!')).toBe('')
  })

  it('keeps file order, its model and live voice, gives an absent scope as empty and drops entries without an id', () => {
    expect(
      parseRegistry(
        JSON.stringify({
          agents: [
            { id: 'astra', title: 'Astra', scope: 'Work', model: 'x', liveVoice: 'cedar' },
            { title: 'No id' },
            { id: 'nova', title: 'Nova' },
          ],
        }),
        '/eva',
      ),
    ).toEqual([
      {
        id: 'astra',
        title: 'Astra',
        scope: 'Work',
        avatar: { style: 'notionists', seed: 'astra' },
        model: 'x',
        liveVoice: 'cedar',
      },
      {
        id: 'nova',
        title: 'Nova',
        scope: '',
        avatar: { style: 'notionists', seed: 'nova' },
        liveVoice: null,
      },
    ])
  })

  it("takes an agent's portrait: designed, else a seed, else its id when absent, blank or unreadable", () => {
    const nova = {
      style: 'micah',
      seed: 'nova-17',
      options: { glasses: ['round'], glassesProbability: 100 },
      colors: { paper: '#e7f5ff', accent: '#f76707' },
    }
    expect(
      parseRegistry(
        JSON.stringify({
          agents: [
            { id: 'astra', title: 'Astra', avatar: 'astra-2' },
            { id: 'nova', title: 'Nova', avatar: nova },
            { id: 'blank', title: 'Blank', avatar: '  ' },
            { id: 'polaris', title: 'Polaris', avatar: 11 },
            { id: 'pixel', title: 'Pixel', avatar: { style: 'pixel-art', seed: 'x' } },
            { id: 'vega', title: 'Vega' },
          ],
        }),
        '/eva',
      ).map((a) => [a.id, a.avatar]),
    ).toEqual([
      ['astra', { style: 'notionists', seed: 'astra-2' }],
      ['nova', nova],
      ['blank', { style: 'notionists', seed: 'blank' }],
      ['polaris', { style: 'notionists', seed: 'polaris' }],
      ['pixel', { style: 'notionists', seed: 'pixel' }],
      ['vega', { style: 'notionists', seed: 'vega' }],
    ])
  })

  it("resolves a portrait's photo under the Eva root, keeps a drop path and drops an escape", () => {
    const face = (image: string) => ({ style: 'micah', seed: 'mint', image })
    const avatars = parseRegistry(
      JSON.stringify({
        agents: [
          { id: 'rel', title: 'Rel', avatar: face('.omp/assistant/agents/rel/avatar.png') },
          { id: 'up', title: 'Up', avatar: face('../secret.png') },
          { id: 'abs', title: 'Abs', avatar: face('/etc/passwd') },
          { id: 'drop', title: 'Drop', avatar: face('/drops/mint/tok') },
        ],
      }),
      '/eva',
    ).map((a) => a.avatar)
    expect(avatars).toEqual([
      face('/eva/.omp/assistant/agents/rel/avatar.png'),
      { style: 'micah', seed: 'mint' },
      { style: 'micah', seed: 'mint' },
      face('/drops/mint/tok'),
    ])
  })

  it('keeps a host portrait photo path as the host gave it', () => {
    const image = '/assistant/avatar/mint/abc'
    const [agent] = parseHostAgents([
      { id: 'mint', title: 'Mint', portrait: { style: 'micah', seed: 'mint', image } },
    ])!
    expect(agent!.avatar.image).toBe(image)
  })

  it('is empty when missing or unreadable', () => {
    expect(parseRegistry('not json', '/eva')).toEqual([])
    expect(parseRegistry('{}', '/eva')).toEqual([])
    const s = setup()
    fs.rmSync(path.join(s.root, REGISTRY_FILE))
    expect(s.svc.list().agents).toEqual([])
  })

  it("on a thin client lists the Mini host's agents once it answered, the Eva root's file until then", () => {
    const micah = { style: 'micah', seed: 'vega-3' }
    // A host before the voice field sends none (the voice choice hides); a newer one null or a name.
    const hosted = parseHostAgents([
      { id: 'astra', title: 'Astra', scope: 'eCard', avatar: 'astra-2', status: 'idle' },
      { id: 'vega', title: 'Vega', avatar: 'old', portrait: micah, liveVoice: 'cedar' },
      { title: 'No id' },
    ])
    expect(hosted).toEqual([
      {
        id: 'astra',
        title: 'Astra',
        scope: 'eCard',
        avatar: { style: 'notionists', seed: 'astra-2' },
      },
      { id: 'vega', title: 'Vega', scope: '', avatar: micah, liveVoice: 'cedar' },
    ])
    expect(parseHostAgents([{ id: 'mint', title: 'Mint', liveVoice: null }])?.[0]?.liveVoice).toBe(
      null,
    )
    expect(parseHostAgents({})).toBeNull()
    const s = setup()
    let fromHost: Agent[] | null = null
    const svc = new AssistantsService({
      evaRoot: s.root,
      sessionsDirs: [],
      relay: () => null,
      hostAgents: () => fromHost,
    })
    expect(svc.agents().map((a) => a.id)).toEqual(['astra', 'nova'])
    fromHost = hosted
    expect(svc.agents().map((a) => a.id)).toEqual(['astra', 'vega'])
  })
})
