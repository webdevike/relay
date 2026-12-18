import { MantineProvider } from '@mantine/core'
import { fireEvent, render, screen, waitFor } from '@testing-library/react'
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest'

const invoke = vi.hoisted(() => vi.fn())
vi.mock('../ipc', () => ({ invoke, on: () => () => {} }))

import { assistantsStore } from './assistants-store'
import { AgentVoiceSettings } from './AgentVoiceSettings'

/** Nova with registry voice `liveVoice`; undefined is a remote host from before the voice field. */
function seed(liveVoice: string | null | undefined) {
  assistantsStore.setState({
    data: {
      agents: [
        {
          id: 'nova',
          title: 'Nova',
          scope: '',
          avatar: { style: 'notionists', seed: 'nova' },
          ...(liveVoice === undefined ? {} : { liveVoice }),
          status: 'idle',
          background: 0,
          turn: false,
          tool: null,
          file: null,
          reply: null,
          replies: [],
        },
      ],
      relayUp: true,
    },
  })
}

const play = vi.fn(() => Promise.resolve())

beforeEach(() => {
  // jsdom has no scrollIntoView, which the select's list calls when it opens.
  Element.prototype.scrollIntoView = vi.fn()
  vi.spyOn(window.HTMLMediaElement.prototype, 'play').mockImplementation(play)
  vi.spyOn(window.HTMLMediaElement.prototype, 'pause').mockImplementation(() => {})
  play.mockClear()
  invoke.mockReset()
  invoke.mockResolvedValue({ ok: true, value: { set: true } })
})
afterEach(() => {
  vi.restoreAllMocks()
})

function show() {
  render(
    <MantineProvider>
      <AgentVoiceSettings id="nova" />
    </MantineProvider>,
  )
}

describe('the avatar menu call voice', () => {
  it('shows the registry voice, and a picked one writes it to the registry', async () => {
    seed('cedar')
    show()
    expect(screen.getByTestId('agent-voice-select')).toHaveValue('Cedar')
    fireEvent.click(screen.getByTestId('agent-voice-select'))
    fireEvent.click(await screen.findByText('Ballad'))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('assistants.configure', {
        agent: 'nova',
        liveVoice: 'ballad',
      }),
    )
  })

  it('shows Default without a registry voice, and Default clears it', async () => {
    seed(null)
    show()
    expect(screen.getByTestId('agent-voice-select')).toHaveValue('Default (marin)')
    seed('ash')
    fireEvent.click(screen.getByTestId('agent-voice-select'))
    fireEvent.click(await screen.findByText('Default (marin)'))
    await waitFor(() =>
      expect(invoke).toHaveBeenCalledWith('assistants.configure', {
        agent: 'nova',
        liveVoice: null,
      }),
    )
  })

  it("plays a voice's sample from the list without picking it", async () => {
    seed('cedar')
    show()
    fireEvent.click(screen.getByTestId('agent-voice-select'))
    fireEvent.click(await screen.findByLabelText('Play Verse'))
    expect(play).toHaveBeenCalledTimes(1)
    expect(screen.getByLabelText('Stop Verse')).toBeInTheDocument()
    expect(invoke).not.toHaveBeenCalled()
  })

  it("shows the host's refusal under the select", async () => {
    seed('cedar')
    invoke.mockResolvedValue({ ok: false, error: { message: 'liveVoice must be one of marin' } })
    show()
    fireEvent.click(screen.getByTestId('agent-voice-select'))
    fireEvent.click(await screen.findByText('Echo'))
    expect(await screen.findByRole('alert')).toHaveTextContent('liveVoice must be one of marin')
  })

  it('hides for a remote host that cannot set it', () => {
    seed(undefined)
    show()
    expect(screen.queryByTestId('agent-voice-settings')).toBeNull()
  })
})
