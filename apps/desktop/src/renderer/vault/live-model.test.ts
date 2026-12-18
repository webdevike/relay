import { describe, expect, it } from 'vitest'
import { VAULT_STAGES, type AgentCard, type VaultLive } from '@evaos/contract'
import type { CardTimelinePr } from '@relay/protocol'
import { overallLine, resultLine, stageLives, type LiveInput } from './live-model'
import { STAGE_LABEL } from './StageStrip'
import { parseLedger, type StageStatus, type StageView } from './ticket-detail-model'

const NOW = Date.parse('2026-12-18T21:30:00.000Z')
const min = 60_000

/** Stages 0..passed-1 passed, the one at `passed` with `at`'s status, the rest not started. */
function stages(passed: number, at: StageStatus = 'upcoming'): StageView[] {
  return VAULT_STAGES.map((id, index) => ({
    index,
    label: STAGE_LABEL[id],
    status: index < passed ? 'pass' : index === passed ? at : 'upcoming',
    reason: null,
    files: [],
    check: null,
    checkPath: null,
    report: null,
    time: '',
    since: null,
  }))
}

const passed = (index: number, notes: string, headline = 'X passed'): StageView => ({
  ...stages(7)[index]!,
  check: { summary: notes.split('\n')[0]!, rest: notes.split('\n').slice(1).join('\n'), at: null },
  report: {
    verdict: 'pass',
    headline,
    summary: '',
    impactCounts: {},
    next: '',
    findings: [],
    files: [],
  },
})

const live = (over: Partial<VaultLive> = {}): VaultLive => ({
  agent: 'astra',
  kickoff: null,
  watch: null,
  requestedAt: null,
  slots: [],
  maxSlots: 3,
  session: null,
  ...over,
})

const kickoff = (over: Partial<NonNullable<VaultLive['kickoff']>>) => ({
  state: 'running',
  phase: 'pre-review',
  at: NOW - 30 * min,
  endedAt: null,
  note: null,
  retries: 0,
  escalatedAt: null,
  sessionFile: '/s.jsonl',
  ...over,
})

const watch = (
  over: Partial<NonNullable<VaultLive['watch']>>,
): NonNullable<VaultLive['watch']> => ({
  phase: 'pre-review',
  pr: null,
  review: null,
  qa: null,
  handoff: null,
  needs: null,
  go: false,
  mergedAt: null,
  qaHandoffAt: null,
  ...over,
})

const input = (over: Partial<LiveInput>): LiveInput => ({
  stages: stages(0),
  ledger: null,
  live: null,
  card: null,
  prs: [],
  now: NOW,
  ...over,
})

const pr = (over: Partial<CardTimelinePr>): CardTimelinePr => ({
  tag: 'app#1',
  url: 'https://github.com/o/r/pull/1',
  title: 'T',
  state: 'OPEN',
  draft: false,
  base: 'develop',
  createdAt: '2026-12-18T00:00:00.000Z',
  mergedAt: null,
  ci: 'SUCCESS',
  reviewers: [],
  approvals: [],
  changes: [],
  ...over,
})

describe('resultLine', () => {
  it('a PR check reads as words, never its URL', () => {
    const line = resultLine(
      passed(
        4,
        'https://git.dev.example.com/eng/app/pulls/291: draft, title, .changeset/eng-8420.md, CI success, proof in the body',
        'PR passed',
      ),
    )
    expect(line).toBe('Draft PR 291, CI green, proof in the body')
  })
  it("break-it rounds read as a count, with Isaac's call on the last", () => {
    const line = resultLine(
      passed(
        3,
        "round 1: BROKEN (4 demonstrated); round 2: BROKEN (4 demonstrated); round 3: BROKEN (1 demonstrated)\nround 3's breaks each carry Isaac's decision: keep",
        'Break it passed',
      ),
    )
    expect(line).toBe('Passed after 3 rounds; Isaac decided the last break')
  })
  it('a headline that tells more than "<stage> passed" is kept', () => {
    expect(resultLine(passed(3, 'round 1: BROKEN', "Passed on Isaac's decision: round 4"))).toBe(
      "Passed on Isaac's decision: round 4",
    )
  })
  it('build commits and an unknown note without its links', () => {
    expect(resultLine(passed(1, 'app feat/ENG-1-x at 74a657e (3 commit(s))', 'Build passed'))).toBe(
      '3 commits on feat/ENG-1-x',
    )
    expect(resultLine(passed(6, 'ran https://x.example.com/run/1 fine', 'Self-QA passed'))).toBe(
      'ran fine',
    )
  })
})

const rows = (i: LiveInput) => stageLives(i).stages

describe('stageLives', () => {
  it('a running session sits on the first stage not done, with the break-it round and its step', () => {
    const lives = rows(
      input({
        stages: stages(3, 'fail'),
        ledger: parseLedger(
          '---\nkey: ENG-1\n---\n\n## Log\n- 2026-12-18: break-it round 2 (agent)\n- 2026-12-18: break-it round 3 (agent)\n',
        ),
        live: live({
          kickoff: kickoff({ phase: 'intake' }),
          session: {
            file: '/s.jsonl',
            open: '/s.jsonl',
            steps: [
              {
                at: NOW - min,
                kind: 'tool',
                text: 'Running the unit tests',
                detail: null,
                done: false,
              },
            ],
          },
        }),
      }),
    )
    expect(lives[3]).toMatchObject({
      kind: 'running',
      title: 'Break it round 3',
      activity: 'Running the unit tests',
      feed: true,
    })
    expect(overallLine({ stages: lives, after: null }, NOW)?.text).toBe(
      'Running Break it round 3 · 30m',
    )
    expect(lives.filter((l) => l !== null)).toHaveLength(1)
  })

  it('a session handed a CI fix says so', () => {
    const lives = rows(
      input({
        stages: stages(5),
        live: live({
          kickoff: kickoff({}),
          watch: watch({
            handoff: { kind: 'ci', at: NOW - 31 * min, detail: 'Validate', consumed: true },
          }),
        }),
      }),
    )
    expect(lives[5]).toMatchObject({ kind: 'running', title: 'Fixing the failing CI' })
  })

  it('self-QA running goes on Self-QA, and a review that ran marks Self-review', () => {
    const lives = rows(
      input({
        stages: stages(5),
        live: live({
          kickoff: kickoff({ state: 'idle' }),
          watch: watch({
            review: {
              rounds: 1,
              startedAt: NOW - 90 * min,
              handed: true,
              outcome: null,
              note: null,
            },
            qa: {
              stage: 'pre-ready',
              runs: 1,
              startedAt: NOW - 4 * min,
              handed: false,
              outcome: null,
              note: null,
            },
          }),
        }),
      }),
    )
    expect(lives[5]).toMatchObject({ kind: 'noted' })
    expect(lives[6]).toMatchObject({ kind: 'running', title: 'Self-QA run 1 of 2', feed: false })
    expect(overallLine({ stages: lives, after: null }, NOW)?.text).toBe(
      'Running Self-QA run 1 of 2 · 4m',
    )
  })

  it('a crashed session waits for its restart', () => {
    const lives = rows(
      input({
        stages: stages(1),
        live: live({
          kickoff: kickoff({ state: 'failed', endedAt: NOW - 2 * min }),
          watch: watch({}),
        }),
      }),
    )
    expect(lives[1]).toEqual({ kind: 'waiting', on: 'retry', text: 'Retry in 8m after a crash' })
  })

  it('handed work with every slot taken is queued behind those tickets', () => {
    const lives = rows(
      input({
        stages: stages(2),
        live: live({
          kickoff: kickoff({ state: 'ended' }),
          watch: watch({ handoff: { kind: 'qa', at: NOW, detail: '3', consumed: false } }),
          slots: ['ENG-2', 'ENG-3', 'ENG-4'],
        }),
      }),
    )
    expect(lives[2]).toMatchObject({
      kind: 'waiting',
      on: 'queue',
      text: 'Queued: ENG-2, ENG-3 and ENG-4 have the session slots',
    })
  })

  it('a draft past its PR stage with no review loop waits on Isaac to approve ready', () => {
    const lives = rows(
      input({
        stages: stages(5),
        live: live({ kickoff: kickoff({ state: 'idle' }), watch: watch({}) }),
        prs: [pr({ draft: true })],
      }),
    )
    expect(lives[5]).toEqual({
      kind: 'waiting',
      on: 'you',
      text: 'Waiting on you: approve ready for review',
    })
  })

  it('CI under way, then reviewers, in that order', () => {
    const base = { stages: stages(7), live: live({ watch: watch({ phase: 'in-review' }) }) }
    // Every stage passed: the ticket as a whole waits.
    expect(stageLives(input({ ...base, prs: [pr({ ci: 'PENDING' })] }))).toEqual({
      stages: Array(7).fill(null),
      after: { kind: 'waiting', on: 'ci', text: 'Waiting for CI' },
    })
    const at = stages(6)
    expect(rows(input({ ...base, stages: at, prs: [pr({ ci: 'PENDING' })] }))[6]).toEqual({
      kind: 'waiting',
      on: 'ci',
      text: 'Waiting for CI',
    })
    expect(
      rows(input({ ...base, stages: at, prs: [pr({ reviewers: ['Noah Champoux'] })] }))[6],
    ).toEqual({ kind: 'waiting', on: 'review', text: 'Waiting for Noah’s review' })
  })

  it('a stage past the ledger’s runs from the check before it', () => {
    const at = stages(4)
    at[3] = {
      ...at[3]!,
      check: { summary: '', rest: '', at: new Date(NOW - 13 * min).toISOString() },
    }
    const lives = stageLives(input({ stages: at, live: live({ kickoff: kickoff({}) }) }))
    expect(overallLine(lives, NOW)?.text).toBe('Running PR · 13m')
  })

  it('a merged ticket the ledger moved past the flow waits on nothing but QA', () => {
    const ledger = parseLedger(
      '---\nkey: ENG-1\nstage: 11 After merge\nmove: isaac\nnext: none: Done\n---\n',
    )
    expect(stageLives(input({ stages: stages(7), ledger })).after).toBeNull()
    expect(
      stageLives(
        input({
          stages: stages(7),
          ledger,
          live: live({ watch: watch({ phase: 'post-review' }) }),
        }),
      ).after,
    ).toMatchObject({ text: 'Merged; QA handoff next' })
  })

  it("a question the host says is Isaac's comes before the PR's state", () => {
    const card = {
      ticket: {
        needsYou: { text: 'reply to Chris', kind: 'waiting' },
        state: { type: 'started' },
        prs: [],
      },
    } as unknown as AgentCard
    expect(rows(input({ stages: stages(2), card, prs: [pr({ ci: 'PENDING' })] }))[2]).toEqual({
      kind: 'waiting',
      on: 'you',
      text: 'Waiting on you: reply to Chris',
    })
  })
})
