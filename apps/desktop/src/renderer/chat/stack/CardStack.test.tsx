import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render, screen, within } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MantineProvider } from '@mantine/core'
import type { OpenAsk } from '@evaos/contract'
import type { Dialog } from '@evaos/chat-core/message'

const invoke = vi.fn(async (..._a: unknown[]) => ({ ok: true, value: { sent: true } }))
vi.mock('../../ipc', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  on: () => () => undefined,
}))

import { answerAsk } from '../asks/asks-store'
import { CardStack, type CardStackProps } from './CardStack'
import { stackCards, type StackSources } from './stack-cards'
import { cardAnswerOf, replyTargetOf, setReplyTarget } from '../reply/reply-store'

const ask = (id: string, over: Partial<OpenAsk> = {}): OpenAsk => ({
  id,
  source: 'replies',
  label: `Ask ${id}`,
  question: `Which way for ${id}?`,
  replies: ['Left', 'Right'],
  at: 1,
  ...over,
})
const cardsOf = (over: Partial<StackSources>) => stackCards({ dialog: null, asks: [], ...over })

const props = (over: Partial<CardStackProps> = {}): CardStackProps => ({
  paneId: 'pane-1',
  cards: [],
  onAnswerAsk: vi.fn(),
  onDismissAsk: vi.fn(),
  ...over,
})
const show = (p: CardStackProps) =>
  render(
    <MantineProvider>
      <CardStack {...p} />
    </MantineProvider>,
  )

beforeEach(() => {
  invoke.mockClear()
  // The app's motion setting off: every move settles at once.
  document.documentElement.dataset['evaMotion'] = 'off'
})
afterEach(() => {
  delete document.documentElement.dataset['evaMotion']
})

describe('CardStack', () => {
  afterEach(() => setReplyTarget('pane-1', null))

  it('shows no badges and no card without questions', () => {
    show(props())
    expect(screen.queryByTestId('ask-badges')).toBeNull()
    expect(screen.queryByTestId('card-stack')).toBeNull()
  })

  it('a badge per question; a badge opens its card as the reply target, again closes it', async () => {
    const user = userEvent.setup()
    show(props({ cards: cardsOf({ asks: [ask('aaaaaaaa'), ask('bbbbbbbb', { at: 2 })] }) }))
    const badges = screen.getAllByTestId('ask-badge')
    expect(badges.map((b) => b.textContent)).toEqual(['Ask aaaaaaaa', 'Ask bbbbbbbb'])
    await user.click(badges[1]!)
    expect(screen.getByTestId('card-stack')).toHaveAttribute('data-front', 'ask:bbbbbbbb')
    expect(screen.getByText('Which way for bbbbbbbb?')).toBeInTheDocument()
    expect(replyTargetOf('pane-1')).toMatchObject({ kind: 'card', id: 'ask:bbbbbbbb' })
    await user.click(screen.getAllByTestId('ask-badge')[1]!)
    expect(screen.queryByTestId('card-stack')).toBeNull()
    expect(replyTargetOf('pane-1')).toBeNull()
  })

  it("answering a replies ask sends Isaac's turn and resolves it on the host", async () => {
    const user = userEvent.setup()
    const send = vi.fn()
    const replies = ask('aaaaaaaa')
    const session = ask('bbbbbbbb', { source: 'session', at: 2 })
    show(
      props({
        cards: cardsOf({ asks: [replies, session] }),
        onAnswerAsk: (a, reply) => void answerAsk('nova', a, reply, send),
      }),
    )
    await user.click(screen.getAllByTestId('ask-badge')[0]!)
    await user.click(screen.getByRole('radio', { name: 'Right' }))
    expect(send).toHaveBeenCalledWith('[answer to: "Which way for aaaaaaaa?"] Right')
    expect(invoke).toHaveBeenCalledWith('asks.resolve', {
      agent: 'nova',
      id: 'aaaaaaaa',
      how: 'answered',
      answer: 'Right',
    })
    // A session's ask only resolves: the host hands the answer to the asking session. The composer's
    // send is its typed answer (the card has no field of its own).
    send.mockClear()
    await user.click(screen.getAllByTestId('ask-badge')[1]!)
    expect(screen.queryByRole('textbox')).toBeNull()
    act(() => cardAnswerOf('pane-1')!('Neither'))
    expect(send).not.toHaveBeenCalled()
    expect(invoke).toHaveBeenCalledWith('asks.resolve', {
      agent: 'nova',
      id: 'bbbbbbbb',
      how: 'answered',
      answer: 'Neither',
    })
  })

  it("the session's new question opens its card and answers through chat.answerUi", async () => {
    const user = userEvent.setup()
    const select: Dialog = {
      kind: 'select',
      id: 'u2',
      title: 'Pick one',
      options: [{ label: 'A' }, { label: 'B' }],
    }
    show(props({ cards: cardsOf({ dialog: select, asks: [ask('aaaaaaaa')] }) }))
    const card = screen.getByTestId('card-stack')
    expect(card).toHaveAttribute('data-front', 'dialog:u2')
    // The badge names the question too; the card leads with it.
    expect(within(card).getByText('Pick one')).toBeInTheDocument()
    await user.click(within(card).getByRole('radio', { name: /B/ }))
    expect(invoke).toHaveBeenCalledWith('chat.answerUi', {
      paneId: 'pane-1',
      id: 'u2',
      response: { kind: 'select', value: 'B' },
    })
  })
})
