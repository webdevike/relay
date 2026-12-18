import { describe, expect, it } from 'vitest'
import { commandWords, sessionTail, toolWords } from './live-steps'

const line = (at: string, message: Record<string, unknown>): string =>
  JSON.stringify({ type: 'message', timestamp: at, message })

const call = (id: string, name: string, args: Record<string, unknown>) => ({
  type: 'toolCall',
  id,
  name,
  arguments: args,
})

describe('commandWords', () => {
  it('reads past the cd and export set-up', () => {
    expect(
      commandWords('cd ~/Eva/work/x && export PATH="/a:$PATH"; pnpm vitest run src/a.test.ts'),
    ).toBe('Running the unit tests')
  })
  it('names a stage check, git work and the fallback plainly', () => {
    expect(
      commandWords('bun workspaces/ecardsystems/flows/build/_tools/check-prove-it.ts ENG-1'),
    ).toBe('Running the Prove it check')
    expect(commandWords('git push origin HEAD')).toBe('Pushing the branch')
    expect(commandWords('npx playwright test e2e/devices.spec.ts')).toBe(
      'Running the end-to-end tests',
    )
    expect(commandWords('true')).toBe('Running a command')
  })
})

describe('toolWords', () => {
  it('names ticket files by what they are', () => {
    expect(toolWords('write', { path: 'work/ecard/ENG-1/05_pr/pr-body.md' }).text).toBe(
      'Writing the PR description',
    )
    expect(toolWords('edit', { path: 'work/ecard/ENG-1/ENG-1.md' }).text).toBe('Editing the ledger')
  })
  it('a break-it task is an attack, other tasks helpers', () => {
    expect(toolWords('task', { tasks: [{ agent: 'break-it' }] }).text).toBe(
      'Starting a break-it attack',
    )
    expect(toolWords('task', { tasks: [{ name: 'A' }, { name: 'B' }] }).text).toBe(
      'Handing work to 2 helpers',
    )
  })
})

describe('sessionTail', () => {
  const start = line('2026-12-18T20:00:00.000Z', { role: 'user', content: 'go' })
  const test = line('2026-12-18T20:01:00.000Z', {
    role: 'assistant',
    stopReason: 'toolUse',
    content: [
      { type: 'text', text: 'Running the tests now.' },
      call('t1', 'bash', { command: 'cd repo && pnpm test' }),
    ],
  })

  it('a call with no result yet is under way; a cut first line is skipped', () => {
    const steps = sessionTail(['{"cut half', start, test].join('\n'))
    expect(steps.map((s) => [s.kind, s.text, s.done])).toEqual([
      ['said', 'Running the tests now.', true],
      ['tool', 'Running the unit tests', false],
    ])
    expect(steps[1]?.detail).toBe('pnpm test')
    expect(steps[1]?.at).toBe(Date.parse('2026-12-18T20:01:00.000Z'))
  })

  it('marks a call done by its result', () => {
    const steps = sessionTail(
      [
        start,
        test,
        line('2026-12-18T20:02:00.000Z', { role: 'toolResult', toolCallId: 't1', content: [] }),
        line('2026-12-18T20:02:05.000Z', {
          role: 'assistant',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'All green.' }],
        }),
      ].join('\n'),
    )
    expect(steps[1]?.done).toBe(true)
    expect(steps.at(-1)?.text).toBe('All green.')
  })

  it('folds a run of the same step into one row', () => {
    const wait = (id: string, at: string, result: string): string[] => [
      line(at, { role: 'assistant', stopReason: 'toolUse', content: [call(id, 'wait', {})] }),
      line(result, { role: 'toolResult', toolCallId: id, content: [] }),
    ]
    const steps = sessionTail(
      [
        start,
        ...wait('w1', '2026-12-18T20:03:00.000Z', '2026-12-18T20:04:00.000Z'),
        ...wait('w2', '2026-12-18T20:05:00.000Z', '2026-12-18T20:06:00.000Z'),
      ].join('\n'),
    )
    expect(steps).toHaveLength(1)
    expect(steps[0]).toMatchObject({
      text: 'Waiting for a background job',
      at: Date.parse('2026-12-18T20:05:00.000Z'),
      done: true,
    })
  })
})
