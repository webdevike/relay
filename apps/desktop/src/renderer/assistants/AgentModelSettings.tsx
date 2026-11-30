import { useState } from 'react'
import { Select } from '@mantine/core'
import { OMP_THINKING_LEVELS, fitThinking, levelsFor, type OmpThinking } from '@evaos/contract'
import { ASSISTANT_PRIMARY, ASSISTANT_FALLBACK, ROUTED_ASSISTANTS } from '@relay/protocol'
import type { ModelInfo } from '@evaos/chat-core/launch'
import { specOf, useModelCatalog } from '../rooms/model-catalog'
import { invoke } from '../ipc'
import { thinkingLabel } from '../chat/composer/ModelPicker'
import { agentOf, useAssistants } from './assistants-store'
import './assistants.css'

const isLevel = (v: string): v is OmpThinking =>
  (OMP_THINKING_LEVELS as readonly string[]).includes(v)

/** `provider/id[:level]` as its model and level; a colon that belongs to the id (`x:free`) stays in the model. */
export function splitModel(model: string): { spec: string; level: OmpThinking | null } {
  const colon = model.lastIndexOf(':')
  const level = colon < 0 ? '' : model.slice(colon + 1)
  return isLevel(level) ? { spec: model.slice(0, colon), level } : { spec: model, level: null }
}

/** Both selectors are desired registry settings, never a report of runtime eligibility. */
export function AgentModelSettings({ id }: { id: string }) {
  if (id === 'dot') return null
  return ROUTED_ASSISTANTS.includes(id) ? <Settings id={id} /> : <LegacySettings id={id} />
}

// Never fetch the desktop's ambient catalog for a subscription-routed assistant.
function LegacySettings({ id }: { id: string }) {
  const { models } = useModelCatalog()
  return <Settings id={id} models={models} />
}

function Settings({ id, models }: { id: string; models?: readonly ModelInfo[] | null }) {
  const agent = useAssistants((s) => agentOf(s, id))
  const [error, setError] = useState<string | null>(null)
  if (!agent || agent.external) return null
  const routed = models === undefined
  const primary = agent.model ?? (routed ? ASSISTANT_PRIMARY : '')
  const fallback = agent.fallback === undefined ? ASSISTANT_FALLBACK : agent.fallback
  const { spec, level } = splitModel(primary)
  const current = models?.find((entry) => specOf(entry) === spec)
  const levels = routed ? OMP_THINKING_LEVELS : levelsFor(current)
  const shown = !level || routed ? level : fitThinking(level, levels)
  const options = routed
    ? [...new Set([ASSISTANT_PRIMARY, ASSISTANT_FALLBACK, spec, ...(fallback ? [fallback] : [])])]
    : (models ?? []).map((entry) => ({ value: specOf(entry), label: entry.name }))

  const write = (model: string, nextFallback = fallback): void => {
    setError(null)
    void invoke('assistants.configure', { agent: id, model, ...(routed && { fallback: nextFallback }) }).then((r) => {
      if (!r.ok) setError(r.error.message)
    })
  }
  const chooseModel = (next: string | null): void => {
    if (!next || next === spec) return
    const picked = models?.find((entry) => specOf(entry) === next)
    const nextLevel = picked ? fitThinking(shown ?? 'medium', levelsFor(picked)) : level
    write(nextLevel ? `${next}:${nextLevel}` : next)
  }
  const chooseLevel = (next: string | null): void => {
    if (next === null || !isLevel(next) || next === level) return
    write(`${spec}:${next}`)
  }

  return (
    <div
      className="eva-as-model"
      data-testid="agent-model-settings"
      // The menu around it moves focus on arrow keys; the selects keep theirs.
      onKeyDown={(e) => {
        e.stopPropagation()
      }}
    >
      <Select
        size="xs"
        label={routed ? 'Primary' : 'Model'}
        searchable
        allowDeselect={false}
        value={spec}
        disabled={models === null}
        data={options}
        comboboxProps={{ withinPortal: false }}
        onChange={chooseModel}
        data-testid="agent-model-select"
      />
      {routed && <Select size="xs" label="Fallback" allowDeselect={false} value={fallback ?? ' '}
        data={[{ value: ' ', label: 'Disabled' }, ...options]}
        comboboxProps={{ withinPortal: false }}
        onChange={(next) => { if (next) write(primary, next === ' ' ? null : next) }} />}
      <Select
        size="xs"
        label="Thinking"
        allowDeselect={false}
        value={shown}
        disabled={!routed && (!current || levels.length < 2)}
        placeholder="Not set"
        comboboxProps={{ withinPortal: false }}
        data={levels.map((l) => ({ value: l, label: thinkingLabel(l) }))}
        onChange={chooseLevel}
        data-testid="agent-thinking-select"
      />
      <p className="eva-as-model-note" role={error === null ? undefined : 'alert'}>
        {error ?? (routed ? `Desired only. Profile binding unverified; not applied. Effective: ${agent.effectiveModel ?? 'not reported'}.` : 'Applies the next time it starts.')}
      </p>
    </div>
  )
}
