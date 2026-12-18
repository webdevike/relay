import { describe, expect, it } from 'vitest'
import { render } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
import { cardOf, ticketOf } from '../agents-board/test-cards'
import { RowStatus } from './TicketRail'

const statusOf = (...args: Parameters<typeof RowStatus>) =>
  render(
    <MantineProvider>
      <RowStatus {...args[0]} />
    </MantineProvider>,
  ).container.querySelector<HTMLElement>('[data-testid^=ticket-status-]')

describe('RowStatus', () => {
  it("shows the host's Linear state in its own color, with its type's glyph", () => {
    const s = statusOf({
      card: cardOf({
        key: 'ENG-1',
        column: 'review',
        ticket: ticketOf({
          state: { id: 's', name: 'In Review', type: 'started', color: '#0f783c' },
        }),
        linear: { key: 'ENG-1', url: null, state: 'In Progress', stateType: 'started' },
      }),
      stage: '9 PR (draft)',
    })!
    expect(s.textContent).toBe('In Review')
    expect(s.style.color).toBe('rgb(15, 120, 60)')
    expect(s.querySelector('svg')?.getAttribute('class')).toContain('circle-half-2')
    expect(s.hasAttribute('data-ledger')).toBe(false)
  })

  it("falls back to this Mac's Linear read, colored by the board column", () => {
    const s = statusOf({
      card: cardOf({
        key: 'ENG-2',
        column: 'done',
        linear: { key: 'ENG-2', url: null, state: 'Canceled', stateType: 'canceled' },
      }),
      stage: null,
    })!
    expect(s.textContent).toBe('Canceled')
    expect(s.dataset.column).toBe('done')
    expect(s.querySelector('svg')?.getAttribute('class')).toContain('circle-x')
  })

  it('shows the ledger stage, dimmed, without Linear data; nothing without either', () => {
    const s = statusOf({ card: cardOf({ key: 'relay-x' }), stage: 'build: break-it' })!
    expect(s.textContent).toBe('build: break-it')
    expect(s.hasAttribute('data-ledger')).toBe(true)
    expect(s.querySelector('svg')).toBeNull()
    expect(statusOf({ card: cardOf({ key: 'relay-y' }), stage: null })).toBeNull()
  })
})
