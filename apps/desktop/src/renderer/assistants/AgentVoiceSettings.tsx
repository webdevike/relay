import { useRef, useState } from 'react'
import { ActionIcon, Select } from '@mantine/core'
import { IconCheck, IconPlayerPlay, IconPlayerStop } from '@tabler/icons-react'
import { DEFAULT_LIVE_VOICE, LIVE_VOICES } from '@relay/protocol'
import { invoke } from '../ipc'
import { agentOf, useAssistants } from './assistants-store'
import './assistants.css'

/** The Select's value for "no registry voice": the host's default. */
const DEFAULT = 'default'

// A short sample of each voice (OpenAI's own preview, cut to its first phrase), bundled so playing
// one is offline and free.
const SAMPLES = import.meta.glob<string>('../assets/voices/*.mp3', {
  eager: true,
  query: '?url',
  import: 'default',
})

const OPTIONS = [
  { value: DEFAULT, label: `Default (${DEFAULT_LIVE_VOICE})` },
  ...LIVE_VOICES.map((v) => ({ value: v, label: v.charAt(0).toUpperCase() + v.slice(1) })),
]

/** The voice a choice speaks in: Default is the host's default voice. */
const voiceOf = (value: string): string => (value === DEFAULT ? DEFAULT_LIVE_VOICE : value)

/**
 * The voice an assistant's live calls speak in, in its avatar menu: Default or one of the host's
 * GPT-Live voices, each with a short sample to hear first. Choosing one writes the registry's
 * `liveVoice` (`assistants.configure`, the way `relay-linux assistant set --live-voice` does); the
 * next call speaks in it. Hidden when a remote host from before the voice field lists the agents.
 */
export function AgentVoiceSettings({ id }: { id: string }) {
  const registry = useAssistants((s) => agentOf(s, id)?.liveVoice)
  const [error, setError] = useState<string | null>(null)
  const [playing, setPlaying] = useState<string | null>(null)
  const audio = useRef<HTMLAudioElement | null>(null)
  if (registry === undefined) return null
  const value = registry ?? DEFAULT

  /** Plays `voice`'s sample, stopping any other; pressed again while it plays, stops it. */
  const play = (voice: string): void => {
    audio.current?.pause()
    audio.current = null
    setPlaying(null)
    const src = SAMPLES[`../assets/voices/${voice}.mp3`]
    if (playing === voice || src === undefined) return
    const sample = new Audio(src)
    audio.current = sample
    setPlaying(voice)
    const done = (): void => {
      if (audio.current !== sample) return
      audio.current = null
      setPlaying(null)
    }
    sample.addEventListener('ended', done)
    sample.play().catch(done)
  }
  const choose = (next: string | null): void => {
    if (next === null || next === value) return
    setError(null)
    void invoke('assistants.configure', {
      agent: id,
      liveVoice: next === DEFAULT ? null : next,
    }).then((r) => {
      if (!r.ok) setError(r.error.message)
    })
  }
  // In an option or the field: hearing a voice never picks it, opens the list or moves focus.
  const playButton = (voice: string, name: string) => (
    <ActionIcon
      variant="subtle"
      color="gray"
      size="sm"
      radius="xl"
      aria-label={playing === voice ? `Stop ${name}` : `Play ${name}`}
      data-testid={`agent-voice-play-${voice}`}
      data-playing={playing === voice || undefined}
      onMouseDown={(e) => {
        e.preventDefault()
        e.stopPropagation()
      }}
      onClick={(e) => {
        e.preventDefault()
        e.stopPropagation()
        play(voice)
      }}
    >
      {playing === voice ? (
        <IconPlayerStop size={12} stroke={1.75} />
      ) : (
        <IconPlayerPlay size={12} stroke={1.75} />
      )}
    </ActionIcon>
  )

  return (
    <div
      className="eva-as-model"
      data-testid="agent-voice-settings"
      // The menu around it moves focus on arrow keys; the select keeps them.
      onKeyDown={(e) => {
        e.stopPropagation()
      }}
    >
      <Select
        size="xs"
        label="Call voice"
        allowDeselect={false}
        value={value}
        data={OPTIONS}
        maxDropdownHeight={160}
        // Above the field and its label, over Model and Thinking: below it the menu's own scroll clips
        // the list.
        comboboxProps={{
          withinPortal: false,
          position: 'top',
          offset: 26,
          middlewares: { flip: false },
        }}
        leftSection={playButton(
          voiceOf(value),
          OPTIONS.find((o) => o.value === value)?.label ?? value,
        )}
        leftSectionPointerEvents="all"
        renderOption={({ option, checked }) => (
          <span className="eva-as-voice-option">
            <span className="eva-as-voice-check">
              {checked === true ? <IconCheck size={14} stroke={1.75} aria-hidden /> : null}
            </span>
            <span className="eva-as-voice-name">{option.label}</span>
            {playButton(voiceOf(option.value), option.label)}
          </span>
        )}
        onChange={choose}
        data-testid="agent-voice-select"
      />
      <p className="eva-as-model-note" role={error === null ? undefined : 'alert'}>
        {error ?? 'Used from the next call.'}
      </p>
    </div>
  )
}
