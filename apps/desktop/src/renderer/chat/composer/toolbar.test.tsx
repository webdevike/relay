import { beforeEach, describe, expect, it, vi } from 'vitest'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { MantineProvider } from '@mantine/core'
import type { LaunchState } from '@evaos/contract'

const baseState: LaunchState = {
  approval: 'yolo',
  profile: null,
  model: ['anthropic', 'claude-opus-5-5'],
  thinking: 'off',
  fast: false,
  unsent: true,
  harness: 'omp',
  imagesAllowed: true,
}
let current: LaunchState = baseState
const models = [
  {
    provider: 'anthropic',
    id: 'claude-opus-5-5',
    name: 'Opus 5.5',
    contextWindow: 200000,
    images: true,
    levels: ['off', 'low'],
  },
  {
    provider: 'fake',
    id: 'text-only',
    name: 'Text Only',
    contextWindow: 1,
    images: false,
    levels: [],
  },
]
let favorites: string[] = []
const invoke = vi.fn((channel: string, input?: Record<string, unknown>) => {
  if (channel === 'chat.models')
    return Promise.resolve({ ok: true, value: { models, thinking: 'low' } })
  if (channel === 'chat.launchState') return Promise.resolve({ ok: true, value: current })
  if (channel === 'settings.load' || channel === 'settings.save') {
    if (Array.isArray(input?.favorite_models)) favorites = input.favorite_models as string[]
    return Promise.resolve({
      ok: true,
      value: {
        show_thinking: false,
        show_tools: false,
        harness: 'omp',
        favorite_models: favorites,
      },
    })
  }
  if (channel === 'chat.setLaunch') {
    return Promise.resolve({ ok: true, value: current })
  }
  return Promise.resolve({ ok: true, value: {} })
})
vi.mock('../../ipc', () => ({
  invoke: (...a: unknown[]) => (invoke as (...x: unknown[]) => unknown)(...a),
}))

import { Composer } from '../Composer'
import { ContextRing, contextLabel, contextNumbers } from './ContextRing'
import { chatStore } from '../chat-store'
import { resetSettingsForTest } from '../../settings/settings-store'
import { dispatchChord } from '../../hotkeys/router'
import { keyLabel } from '@evaos/shell-core'

const open = (tokens: number | null, window: number | null) => {
  chatStore.setState({ panes: {} })
  chatStore.getState().openPane('pane-1', {
    file: '/f',
    title: 't',
    messages: [],
    meta: { model: ['anthropic', 'claude-opus-5-5'], thinking: null, contextTokens: tokens },
  })
  chatStore.setState((s) => ({
    panes: { ...s.panes, 'pane-1': { ...s.panes['pane-1']!, contextWindow: window } },
  }))
}
const wrap = (disabled = false) =>
  render(
    <MantineProvider>
      <Composer paneId="pane-1" disabled={disabled} />
    </MantineProvider>,
  )

beforeEach(() => {
  invoke.mockClear()
  favorites = []
  resetSettingsForTest()
  current = baseState
})

describe('ContextRing', () => {
  const arc = (c: HTMLElement) => c.querySelectorAll('circle')[1]?.getAttribute('stroke')
  const ring = (tokens: number | null, window: number | null) =>
    render(
      <MantineProvider>
        <ContextRing tokens={tokens} window={window} />
      </MantineProvider>,
    )

  it('42000 of 200000 reads 21% with the accent arc, and a click shows the numbers', async () => {
    const { container } = ring(42000, 200000)
    const button = screen.getByTestId('composer-context')
    expect(button).toHaveAttribute('aria-label', 'Context 21% used')
    expect(button).toHaveTextContent('21%')
    expect(arc(container)).toBe('var(--eva-c-primary-background)')
    await userEvent.setup().click(button)
    expect(await screen.findByTestId('composer-context-details')).toHaveTextContent(
      '42,000 of 200,000 tokens, 158,000 left',
    )
  })
  it('85% is warning and 96% is danger', () => {
    const w = ring(85, 100)
    expect(arc(w.container)).toBe('var(--eva-c-warning-background)')
    w.unmount()
    const d = ring(96, 100)
    expect(arc(d.container)).toBe('var(--eva-c-danger-background)')
  })
  it('an unknown window shows the token count, no reading says Unavailable and never 0%', () => {
    expect(contextLabel(5000, null)).toBe('Context 5,000 tokens used')
    expect(contextNumbers(5000, null)).toBe('5,000 tokens used')
    expect(contextLabel(null, null)).toBe('Unavailable')
    expect(contextLabel(null, 200000)).toBe('Unavailable')
    expect(contextLabel(0, 200000)).toBe('Context 0% used')
  })
})

describe('Composer toolbar', () => {
  it('the account selector is hidden once the chat has been prompted, or on Claude', async () => {
    current = { ...baseState, unsent: false }
    open(1, 100)
    wrap()
    await screen.findByTestId('composer-model')
    expect(screen.queryByTestId('composer-account')).toBeNull()
  })

  it('the bar holds attach, model and send; Modes, account and context sit in the row below', async () => {
    open(1, 100)
    wrap()
    await screen.findByTestId('composer-account')
    const bar = document.querySelector('.eva-composer-frame') as HTMLElement
    const row = screen.getByTestId('composer-row')
    for (const id of ['composer-model', 'composer-send'])
      expect(bar).toContainElement(screen.getByTestId(id))
    expect(bar).toContainElement(screen.getByRole('button', { name: 'Attach image' }))
    for (const id of ['composer-modes', 'composer-account', 'composer-context'])
      expect(row).toContainElement(screen.getByTestId(id))
  })

  it("an assistant's thread has no model or thinking picker (its avatar menu holds them)", async () => {
    open(1, 100)
    render(
      <MantineProvider>
        <Composer paneId="pane-1" disabled={false} agent="nova" />
      </MantineProvider>,
    )
    await screen.findByTestId('composer-context')
    expect(screen.queryByTestId('composer-model')).toBeNull()
  })

  it('a failed model load is retried, so the picker recovers from raw ids to names', async () => {
    let calls = 0
    const base = invoke.getMockImplementation()!
    invoke.mockImplementation((channel: string, input?: Record<string, unknown>) =>
      channel === 'chat.models' && ++calls === 1
        ? (Promise.resolve({
            ok: false,
            error: { code: 'unavailable', message: 'omp failed' },
          }) as never)
        : base(channel, input),
    )
    try {
      open(1, 100)
      wrap()
      await waitFor(() =>
        expect(screen.getByTestId('composer-model')).toHaveTextContent('claude-opus-5-5'),
      )
      await waitFor(
        () => expect(screen.getByTestId('composer-model')).toHaveTextContent('Opus 5.5'),
        {
          timeout: 4000,
        },
      )
      expect(calls).toBe(2)
    } finally {
      invoke.mockImplementation(base)
    }
  })

  it('picking a model calls chat.setLaunch with provider and model id', async () => {
    open(1, 100)
    wrap()
    const user = userEvent.setup()
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('Opus 5.5'))
    await user.click(screen.getByTestId('composer-model'))
    // Nothing starred: the picker opens on the first provider's tab.
    expect(await screen.findByTestId('model-option-anthropic-claude-opus-5-5')).toBeInTheDocument()
    expect(screen.queryByTestId('model-option-fake-text-only')).toBeNull()
    expect(screen.getByPlaceholderText('Search Anthropic...')).toBeInTheDocument()
    await user.click(screen.getByTestId('model-tab-fake'))
    await user.click(await screen.findByTestId('model-option-fake-text-only'))
    expect(invoke).toHaveBeenCalledWith('chat.setLaunch', {
      paneId: 'pane-1',
      patch: { model: { provider: 'fake', modelId: 'text-only' } },
    })
  })

  it('a star saves favorite_models and the starred tab numbers ⌘1-⌘9', async () => {
    open(1, 100)
    wrap()
    const user = userEvent.setup()
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('Opus 5.5'))
    await user.click(screen.getByTestId('composer-model'))
    await user.click(await screen.findByTestId('model-tab-fake'))
    await user.click(screen.getByTestId('model-star-fake-text-only'))
    expect(invoke).toHaveBeenCalledWith('settings.save', { favorite_models: ['fake/text-only'] })
    // The star is not a pick.
    expect(invoke).not.toHaveBeenCalledWith('chat.setLaunch', expect.anything())
    await user.click(screen.getByTestId('model-tab-starred'))
    expect(screen.getByPlaceholderText('Search starred...')).toBeInTheDocument()
    expect(screen.getByTestId('model-option-fake-text-only')).toHaveTextContent(keyLabel('⌘ 1'))
    expect(dispatchChord('cmd+1', { fromGuest: false })).toBe(true)
    expect(invoke).toHaveBeenCalledWith('chat.setLaunch', {
      paneId: 'pane-1',
      patch: { model: { provider: 'fake', modelId: 'text-only' } },
    })
    // Nothing at ⌘2: the chord passes through.
    expect(dispatchChord('cmd+2', { fromGuest: false })).toBe(false)
  })

  it('the thinking level shows on the trigger and resets to omp’s default', async () => {
    open(1, 100)
    wrap()
    const user = userEvent.setup()
    await waitFor(() => expect(screen.getByTestId('composer-model')).toHaveTextContent('Off'))
    await user.click(screen.getByTestId('composer-model'))
    expect(await screen.findByTestId('thinking-level')).toHaveTextContent('Off')
    // The popover is still mid-transition for jsdom's accessibility tree.
    const slider = screen.getByRole('slider', { name: 'Thinking level', hidden: true })
    fireEvent.keyDown(slider, { key: 'ArrowRight' })
    expect(invoke).toHaveBeenCalledWith('chat.setLaunch', {
      paneId: 'pane-1',
      patch: { thinking: 'low' },
    })
    invoke.mockClear()
    await user.click(screen.getByTestId('thinking-reset'))
    expect(invoke).toHaveBeenCalledWith('chat.setLaunch', {
      paneId: 'pane-1',
      patch: { thinking: 'low' },
    })
  })

  it('controls are aria-disabled at half opacity class with no pane, and attach follows imagesAllowed', async () => {
    chatStore.setState({ panes: {} })
    const { unmount } = wrap(true)
    expect(screen.getByTestId('composer-model')).toHaveAttribute('aria-disabled', 'true')
    expect(screen.getByRole('button', { name: 'Attach image' })).toHaveAttribute(
      'aria-disabled',
      'true',
    )
    unmount()
    open(1, 100)
    chatStore.setState((st) => ({
      panes: { ...st.panes, 'pane-1': { ...st.panes['pane-1']!, stopped: true } },
    }))
    const closed = wrap()
    expect(screen.getByTestId('composer-model')).toHaveAttribute('aria-disabled', 'true')
    closed.unmount()
    current = { ...baseState, imagesAllowed: false }
    open(1, 100)
    wrap()
    await waitFor(() =>
      expect(screen.getByRole('button', { name: 'Attach image' })).toHaveAttribute(
        'aria-disabled',
        'true',
      ),
    )
  })
})
