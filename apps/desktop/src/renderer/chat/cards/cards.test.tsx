import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'
import { act, render as rtlRender, screen } from '@testing-library/react'
import { MantineProvider } from '@mantine/core'
import type { ReactElement } from 'react'
import userEvent from '@testing-library/user-event'
import type { Dialog } from '@evaos/chat-core/message'

const invoke = vi.fn(async (..._a: unknown[]) => ({ ok: true, value: { sent: true } }))
vi.mock('../../ipc', () => ({
  invoke: (...a: unknown[]) => invoke(...a),
  on: () => () => undefined,
}))

import { startHotkeyRouter } from '../../hotkeys/router'
import { chatStore } from '../chat-store'
import { ExtensionUiCard } from './ExtensionUiCard'
import { QuestionCard } from './QuestionCard'
import { dialogAnswerOf, dialogQuestions } from '@evaos/chat-core/question-card'
import { cardAnswerOf } from '../reply/reply-store'

const render = (ui: ReactElement) => rtlRender(ui, { wrapper: MantineProvider })

const meta = { model: null, thinking: null, contextTokens: null }
const ask: Dialog = {
  kind: 'ask',
  id: 'u1',
  questions: [
    {
      id: 'q1',
      question: 'Which database?',
      options: [
        { label: 'Postgres' },
        { label: 'SQLite' },
        { label: 'MySQL' },
        { label: 'DuckDB' },
      ],
      multi: false,
    },
  ],
}
const select: Dialog = {
  kind: 'select',
  id: 'u2',
  title: 'Pick one',
  options: ['A', 'B', 'C', 'D', 'E'].map((label) => ({ label })),
}

let stop: () => void
beforeEach(() => {
  invoke.mockClear()
  stop = startHotkeyRouter()
})
afterEach(() => stop())

/** The card as the stack draws a choice dialog, with omp's answer frame captured. */
function card(d: Extract<Dialog, { kind: 'select' | 'ask' }>, onAnswer = vi.fn()) {
  const questions = dialogQuestions(d)
  render(
    <QuestionCard
      paneId="pane-q"
      head="Waiting on you"
      questions={questions}
      free={d.kind === 'ask'}
      onSend={(s) => onAnswer(dialogAnswerOf(d, questions, s))}
      dismissLabel="Skip this question"
      onDismiss={() => onAnswer({ kind: 'cancel' })}
      onClose={() => undefined}
    />,
  )
  return onAnswer
}

describe('QuestionCard', () => {
  it('a click answers a lone single-choice question at once, once', async () => {
    const onAnswer = card(select)
    await userEvent.click(screen.getByRole('radio', { name: /B/ }))
    await userEvent.click(screen.getByRole('radio', { name: /C/ }))
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'select', value: 'B' })
  })

  it('pages through questions and sends every answer together', async () => {
    const d: Dialog = {
      kind: 'ask',
      id: 'u3',
      questions: [
        { ...ask.questions[0]!, recommended: 1 },
        {
          id: 'f',
          question: 'Features?',
          options: [{ label: 'Auth' }, { label: 'Search' }],
          multi: true,
        },
      ],
    }
    const onAnswer = card(d)
    expect(screen.getByText('1 of 2')).toBeTruthy()
    expect(screen.getByText('Recommended')).toBeTruthy()
    const send = screen.getByRole('button', { name: 'Send 2 answers' }) as HTMLButtonElement
    expect(send.disabled).toBe(true)
    await userEvent.click(screen.getByRole('radio', { name: /SQLite/ }))
    expect(screen.getByText('2 of 2')).toBeTruthy()
    await userEvent.click(screen.getByRole('checkbox', { name: /Auth/ }))
    await userEvent.click(screen.getByRole('checkbox', { name: /Search/ }))
    expect(onAnswer).not.toHaveBeenCalled()
    await userEvent.click(send)
    expect(onAnswer).toHaveBeenCalledTimes(1)
    expect(onAnswer).toHaveBeenCalledWith({
      kind: 'ask',
      answers: [
        { id: 'q1', picked: ['SQLite'] },
        { id: 'f', picked: ['Auth', 'Search'] },
      ],
    })
  })

  it("the composer's send is the typed answer: it replaces the options for that question", () => {
    const onAnswer = card(ask)
    expect(screen.queryByRole('textbox')).toBeNull()
    act(() => cardAnswerOf('pane-q')!('Turso'))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'ask', answers: [{ id: 'q1', typed: 'Turso' }] })
  })

  it('renders omp text as text, never as HTML', () => {
    const { container } = render(
      <QuestionCard
        paneId="pane-q"
        head="Waiting on you"
        questions={dialogQuestions({ ...select, title: '<img src=x onerror=alert(1)>' })}
        free={false}
        onSend={() => undefined}
        dismissLabel="Skip this question"
        onDismiss={() => undefined}
        onClose={() => undefined}
      />,
    )
    expect(container.querySelector('img')).toBeNull()
  })
})

describe('ExtensionUiCard', () => {
  it('confirm focuses Decline; Decline cancels and Confirm confirms', async () => {
    const onAnswer = vi.fn()
    const d: Dialog = { kind: 'confirm', id: 'c', title: 'Proceed?', message: 'm' }
    render(<ExtensionUiCard dialog={d} onAnswer={onAnswer} />)
    const decline = screen.getByRole('button', { name: 'Decline' })
    expect(document.activeElement).toBe(decline)
    await userEvent.click(decline)
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'cancel' })
  })

  it('confirm sends confirmed true', async () => {
    const onAnswer = vi.fn()
    render(
      <ExtensionUiCard
        dialog={{ kind: 'confirm', id: 'c', title: 'Proceed?', message: '' }}
        onAnswer={onAnswer}
      />,
    )
    await userEvent.click(screen.getByRole('button', { name: 'Confirm' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'confirm', confirmed: true })
  })

  it('input sends text', async () => {
    const onAnswer = vi.fn()
    render(
      <ExtensionUiCard dialog={{ kind: 'input', id: 'i', title: 'Name' }} onAnswer={onAnswer} />,
    )
    await userEvent.type(screen.getByRole('textbox'), 'abc')
    await userEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'text', value: 'abc' })
  })

  it('editor is focused, prefilled, mono and can send or discard', async () => {
    const onAnswer = vi.fn()
    const d: Dialog = { kind: 'editor', id: 'e', title: 'Edit', prefill: 'draft' }
    const { rerender } = render(<ExtensionUiCard dialog={d} onAnswer={onAnswer} />)
    const box = screen.getByRole('textbox') as HTMLTextAreaElement
    expect(document.activeElement).toBe(box)
    expect(box.value).toBe('draft')
    expect(box.rows).toBeGreaterThanOrEqual(4)
    expect(box.className).toContain('eva-mono')
    await userEvent.click(screen.getByRole('button', { name: 'Discard input' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'cancel' })
    onAnswer.mockClear()
    rerender(<ExtensionUiCard key="2" dialog={d} onAnswer={onAnswer} />)
    await userEvent.click(screen.getByRole('button', { name: 'Send answer' }))
    expect(onAnswer).toHaveBeenCalledWith({ kind: 'text', value: 'draft' })
  })
})

describe('the store and the session dialog', () => {
  it('a dialog cleared by an answer or by omp exiting is gone, with nothing left to answer', () => {
    chatStore.setState({ panes: {} })
    chatStore.getState().openPane('pane-1', { file: '/f', title: 't', messages: [], meta })
    act(() => {
      chatStore.getState().applyOps('pane-1', [{ op: 'meta', patch: { dialog: select } }], 1)
    })
    expect(chatStore.getState().panes['pane-1']!.dialog).toMatchObject({ id: 'u2' })
    act(() => {
      chatStore
        .getState()
        .applyOps(
          'pane-1',
          [{ op: 'meta', patch: { dialog: null, connected: false, running: false } }],
          2,
        )
    })
    expect(chatStore.getState().panes['pane-1']!.dialog).toBeNull()
  })
})
