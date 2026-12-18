import { describe, expect, it } from 'vitest'
import {
  activelyTracked,
  TrackingOverrideSchema,
  trackingVerdicts,
  type AgentCard,
  type TrackingOverride,
} from '@evaos/contract'
import { NOW, cardOf, ticketOf } from '../agents-board/test-cards'

// The rail's "Currently tracking" rule (contract tracking.ts), case by case: what Isaac asked for
// on 2026-12-18 (only what is actively worked) and the per-assistant override.

const HOUR = 3_600_000
const DAY = 24 * HOUR

const state = (name: string, type = 'started') => ({ id: name, name, type, color: '#000' })

/** An Astra ticket In Progress in Linear, worked 2 hours ago. */
const worked = (over: Partial<AgentCard> = {}, linear = state('In Progress')): AgentCard =>
  cardOf({
    key: 'ENG-8192',
    agent: 'Astra',
    column: 'progress',
    stage: '9 PR (draft)',
    move: 'isaac',
    workAt: NOW - 2 * HOUR,
    activityAt: NOW - 2 * HOUR,
    ticket: ticketOf({ state: linear }),
    ...over,
  })

const keep = (c: AgentCard) => activelyTracked(c, NOW)

describe('activelyTracked (the default rule)', () => {
  it('keeps In Progress and In Review with agent work in the last three days', () => {
    expect(keep(worked())).toEqual({ keep: true, why: 'In Progress, worked 2h ago' })
    expect(keep(worked({}, state('In Review'))).keep).toBe(true)
    expect(keep(worked({ workAt: NOW - 3 * DAY + HOUR })).keep).toBe(true)
  })

  it('keeps a ticket a session is running on, however old its ledger', () => {
    expect(keep(worked({ running: true, workAt: NOW - 20 * DAY }))).toEqual({
      keep: true,
      why: 'In Progress, running now',
    })
  })

  it('drops Done, Canceled and Duplicate', () => {
    expect(keep(worked({}, state('Done', 'completed')))).toEqual({
      keep: false,
      why: 'Done in Linear',
    })
    expect(keep(worked({}, state('Canceled', 'canceled'))).keep).toBe(false)
    expect(keep(worked({}, state('Duplicate', 'canceled'))).why).toBe('Duplicate in Linear')
  })

  it('drops Parking Lot, Backlog and Todo', () => {
    for (const s of [
      state('Parking Lot', 'backlog'),
      state('Backlog', 'backlog'),
      state('Todo', 'unstarted'),
    ])
      expect(keep(worked({}, s))).toEqual({ keep: false, why: `${s.name} in Linear` })
  })

  it('drops In QA in Linear', () => {
    expect(keep(worked({ move: 'steve' }, state('In QA')))).toEqual({
      keep: false,
      why: 'In QA in Linear',
    })
  })

  it('drops a ticket the ledger handed to QA while Linear still says In Progress', () => {
    expect(keep(worked({ move: 'steve' })).why).toBe('handed to QA')
    expect(keep(worked({ move: 'isaac', next: 'Handed to Steve 12-17 with QA steps' })).why).toBe(
      'handed to QA',
    )
    expect(keep(worked({ next: 'none: In QA in Linear (auto, 2026-12-08)' })).why).toBe(
      'handed to QA',
    )
  })

  it('drops a ticket the ledger folded into another (ENG-6309 into ENG-8354)', () => {
    const c = worked({ key: 'ENG-6309', next: 'UI folded into ENG-8354; hold' })
    expect(keep(c)).toEqual({ keep: false, why: 'folded into ENG-8354' })
    expect(keep(worked({ next: 'closed as Duplicate of ENG-8192' })).keep).toBe(true)
    expect(keep(worked({ key: 'ENG-1', next: 'closed as Duplicate of ENG-8192' })).why).toBe(
      'folded into ENG-8192',
    )
  })

  it('drops a parent ticket with sub-issues no agent works directly (ENG-6804)', () => {
    const c = worked({
      key: 'ENG-6804',
      ticket: ticketOf({ state: state('In Progress'), sub: { done: 7, total: 12 } }),
    })
    expect(keep({ ...c, stage: null })).toEqual({ keep: false, why: 'parent of 12 sub-issues' })
  })

  it('keeps a parent an agent works itself: its own ledger or a running session (ENG-7985)', () => {
    const sub = { done: 0, total: 1 }
    const c = worked({ key: 'ENG-7985', ticket: ticketOf({ state: state('In Progress'), sub }) })
    expect(keep({ ...c, stage: '6 Implement' }).keep).toBe(true)
    expect(keep({ ...c, stage: null, running: true }).keep).toBe(true)
  })

  it('drops In Progress with no agent work in three days, even when Linear changed since', () => {
    const c = worked({ workAt: NOW - 4 * DAY, activityAt: NOW - HOUR })
    expect(keep(c)).toEqual({ keep: false, why: 'no agent work in 3 days (last 4d ago)' })
    expect(keep(worked({ workAt: null })).why).toBe('no agent work in 3 days (last none)')
  })

  describe('with no Linear state yet, the ledger stands in', () => {
    const ledgerOnly = (over: Partial<AgentCard>) => worked({ ticket: null, linear: null, ...over })

    it('keeps an open stage with recent work', () => {
      expect(keep(ledgerOnly({ stage: '1 Intake' }))).toEqual({
        keep: true,
        why: 'ledger stage 1 Intake, worked 2h ago',
      })
    })

    it('never shows a finished or archived ledger', () => {
      for (const stage of ['11 After merge', 'Done', 'closed', 'shipped', 'archived'])
        expect(keep(ledgerOnly({ stage })).keep).toBe(false)
      expect(keep(ledgerOnly({ stage: null, column: 'done' })).keep).toBe(false)
    })

    it('still drops one handed to QA or idle', () => {
      expect(keep(ledgerOnly({ stage: '9 PR', move: 'steve' })).why).toBe('handed to QA')
      expect(keep(ledgerOnly({ stage: '9 PR', workAt: NOW - 5 * DAY })).keep).toBe(false)
    })

    it("reads the board's local Linear state when the host has not synced one", () => {
      const c = worked({
        ticket: null,
        linear: { key: 'ENG-8192', url: null, state: 'Todo', stateType: 'unstarted' },
      })
      expect(keep(c)).toEqual({ keep: false, why: 'Todo in Linear' })
    })
  })

  it("keeps the override's states and days instead of the default's", () => {
    const review = { states: ['In Review'], activityDays: 3 }
    expect(activelyTracked(worked(), NOW, review).keep).toBe(false)
    expect(activelyTracked(worked({}, state('In Review')), NOW, review).keep).toBe(true)
    const qa = { states: ['In QA'], activityDays: 3 }
    expect(activelyTracked(worked({ move: 'steve' }, state('In QA')), NOW, qa).keep).toBe(true)
    const week = { states: ['In Progress'], activityDays: 7 }
    expect(activelyTracked(worked({ workAt: NOW - 5 * DAY }), NOW, week).keep).toBe(true)
  })
})

describe('trackingVerdicts (the rule merged with the override)', () => {
  const ASTRA = new Set(['astra'])
  const override = (o: Partial<TrackingOverride>): TrackingOverride =>
    TrackingOverrideSchema.parse(o)
  const shown = (cards: AgentCard[], o: TrackingOverride | null) =>
    trackingVerdicts(cards, ASTRA, NOW, o)
      .filter((v) => v.shown)
      .map((v) => v.key)

  // Astra's rail on 2026-12-18 in small: two tickets actively worked, the rest dropped.
  const board = [
    worked({ key: 'ENG-7985', stage: '1 Intake' }),
    worked({ key: 'ENG-8192' }),
    worked({ key: 'ENG-8316', move: 'steve' }, state('In QA')),
    worked({ key: 'ENG-8354', stage: '1 Intake' }, state('Todo', 'unstarted')),
    worked({ key: 'ENG-6309' }, state('Duplicate', 'canceled')),
    worked({ key: 'ENG-7964', workAt: NOW - 4 * DAY }),
    worked({ key: 'ENG-9001', agent: 'Nova' }),
  ]

  it("shows only the assistant's actively worked tickets by default", () => {
    expect(shown(board, null)).toEqual(['ENG-7985', 'ENG-8192'])
  })

  it('says why each one is shown or not, shown first', () => {
    const v = trackingVerdicts(board, ASTRA, NOW, null)
    expect(v.map((x) => [x.key, x.shown, x.by, x.why])).toEqual([
      ['ENG-7985', true, 'rule', 'In Progress, worked 2h ago'],
      ['ENG-8192', true, 'rule', 'In Progress, worked 2h ago'],
      ['ENG-6309', false, 'rule', 'Duplicate in Linear'],
      ['ENG-7964', false, 'rule', 'no agent work in 3 days (last 4d ago)'],
      ['ENG-8316', false, 'rule', 'In QA in Linear'],
      ['ENG-8354', false, 'rule', 'Todo in Linear'],
    ])
  })

  it('include beats the rule, also for a ticket on another assistant', () => {
    const v = trackingVerdicts(board, ASTRA, NOW, override({ include: ['ENG-8316', 'ENG-9001'] }))
    expect(v.filter((x) => x.shown).map((x) => [x.key, x.by])).toEqual([
      ['ENG-7985', 'rule'],
      ['ENG-8192', 'rule'],
      ['ENG-8316', 'include'],
      ['ENG-9001', 'include'],
    ])
  })

  it('exclude beats include and the rule', () => {
    const o = override({ include: ['ENG-8316'], exclude: ['ENG-8316', 'ENG-8192'] })
    expect(shown(board, o)).toEqual(['ENG-7985'])
    const v = trackingVerdicts(board, ASTRA, NOW, o)
    expect(v.find((x) => x.key === 'ENG-8316')).toMatchObject({ shown: false, by: 'exclude' })
  })

  it('an included key the board has no card for is listed, not shown', () => {
    const v = trackingVerdicts(board, ASTRA, NOW, override({ include: ['ENG-1234'] }))
    expect(v.find((x) => x.key === 'ENG-1234')).toEqual({
      key: 'ENG-1234',
      card: null,
      shown: false,
      by: 'include',
      why: 'included, but no ledger or Linear issue for it',
    })
  })

  it("the override's states and days replace the default's", () => {
    const review = [...board, worked({ key: 'ENG-8400' }, state('In Review'))]
    expect(shown(review, override({ states: ['In Review'] }))).toEqual(['ENG-8400'])
    expect(shown(board, override({ activityDays: 7 }))).toEqual([
      'ENG-7985',
      'ENG-8192',
      'ENG-7964',
    ])
  })

  it('orders the rail by Linear priority, then most recent activity', () => {
    const cards = [
      worked({
        key: 'ENG-1',
        activityAt: NOW - HOUR,
        ticket: ticketOf({ state: state('In Progress'), priority: 3 }),
      }),
      worked({
        key: 'ENG-2',
        activityAt: NOW - 2 * HOUR,
        ticket: ticketOf({ state: state('In Progress'), priority: 1 }),
      }),
      worked({
        key: 'ENG-3',
        activityAt: NOW,
        ticket: ticketOf({ state: state('In Progress'), priority: 3 }),
      }),
      worked({
        key: 'ENG-4',
        activityAt: NOW,
        ticket: ticketOf({ state: state('In Progress'), priority: 0 }),
      }),
    ]
    expect(shown(cards, null)).toEqual(['ENG-2', 'ENG-3', 'ENG-1', 'ENG-4'])
  })
})

describe('TrackingOverrideSchema (tracking.json)', () => {
  it('fills what a file leaves out with the default', () => {
    expect(TrackingOverrideSchema.parse({ exclude: ['ENG-8273'] })).toEqual({
      include: [],
      exclude: ['ENG-8273'],
      states: null,
      activityDays: null,
    })
  })

  it('refuses a bad file, so the rail keeps the default rule', () => {
    for (const bad of [
      { include: ['eng-1'] },
      { exlude: ['ENG-1'] },
      { activityDays: 0 },
      { states: [] },
      [],
    ])
      expect(TrackingOverrideSchema.safeParse(bad).success).toBe(false)
  })
})
