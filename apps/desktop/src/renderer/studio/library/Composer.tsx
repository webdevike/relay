import { useEffect, useMemo, useRef, useState } from 'react'
import { NumberInput, SegmentedControl } from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import {
  IconAdjustmentsHorizontal,
  IconCheck,
  IconChevronDown,
  IconFolder,
  IconInbox,
  IconPhotoPlus,
  IconPlus,
  IconSparkles,
} from '@tabler/icons-react'
import {
  STUDIO_ASPECTS,
  STUDIO_UNSORTED,
  MAX_STUDIO_COUNT,
  studioPriceLabel,
} from '@evaos/contract'
import { EvaMenu, EvaPopover } from '../../overlay'
import { usePrice } from '../paid'
import { createJobs, newProjectModal, plural, projectName, toast, useLibrary } from './actions'
import {
  createChoices,
  modelOf,
  refsUseKlein,
  routeCreate,
  videoSeconds,
  type CreateChoice,
  type RoutedCreate,
} from './create-models'
import { LabMark, ModelPicker } from './ModelPicker'
import { destinationOf, localStore, openView, setComposer, useLocal, VIEW_FAV } from './local'
import { AtPicker, RefChips } from './menus'

const RECENT_IMAGES = 14
const PROMPT_MAX_HEIGHT = 140

/** The create bar: prompt, @ references, model, aspect, count, settings, project, Generate. */
export function Composer() {
  const c = useLocal((s) => s.composer)
  const view = useLocal((s) => s.view)
  const { items, projects, references, backends } = useLibrary()
  const choices = useMemo(() => createChoices(backends), [backends])
  const choice: CreateChoice | undefined = choices.find((x) => x.key === c.choice) ?? choices[0]
  const dest = destinationOf(
    { view, composer: c },
    projects.map((p) => p.id),
  )
  const [at, setAt] = useState(false)
  const [modelOpen, setModelOpen] = useState(false)
  const [secondsOpen, setSecondsOpen] = useState(false)
  const [aspectOpen, setAspectOpen] = useState(false)
  const [settingsOpen, setSettingsOpen] = useState(false)
  const [destOpen, setDestOpen] = useState(false)
  const [busy, setBusy] = useState(false)
  const ta = useRef<HTMLTextAreaElement>(null)

  useEffect(() => {
    if (c.focus > 0) ta.current?.focus()
  }, [c.focus])

  const backend = choice ? backends.find((b) => b.id === choice.backend) : undefined
  const clip = videoSeconds(choice, backends, c.seconds)
  const noun = choice?.mode === 'video' ? 'video' : 'image'
  const stepsInput = modelOf(backend, choice?.model)?.inputs?.find(
    (i) => i.id === 'steps' && i.kind === 'number',
  )
  const input = {
    prompt: c.prompt,
    aspect: c.aspect,
    refs: c.refs,
    ...(c.seedMode === 'fixed' ? { seed: c.seed } : {}),
    steps: c.steps,
    seconds: c.seconds,
  }
  const routed = choice
    ? routeCreate({ ...input, choice }, backends, references)
    : 'This Relay host has no models'
  const blocked = typeof routed === 'string' ? routed : (choice?.off ?? null)
  // A paid model's estimate shows before the prompt is written: the price never depends on it.
  const priced =
    choice?.paid && choice.off === undefined
      ? routeCreate({ ...input, choice, prompt: c.prompt.trim() || 'Price' }, backends, references)
      : null
  const price = usePrice(priced !== null && typeof priced !== 'string' ? priced.spec : null)

  const queue = async (r: RoutedCreate): Promise<void> => {
    const a = await createJobs({
      spec: r.spec,
      count: c.count,
      project: dest,
      ...(r.parent ? { parent: r.parent } : {}),
    })
    if (!a.ok) return
    setComposer({ prompt: '', refs: [] })
    if (ta.current) ta.current.style.height = 'auto'
    toast(`Queued ${plural(c.count, noun)}`, undefined, 2500)
    const s = localStore.getState()
    // The loading tile shows in the project the image lands in, so a create for a project opens it.
    if (dest !== STUDIO_UNSORTED && s.view !== dest) openView(dest)
    else if (s.view === VIEW_FAV) openView('all')
    else if (s.view !== 'all' && s.view !== dest) {
      toast(`Queued in ${projectName(dest, projects)}`, {
        label: 'Open',
        run: () => openView(dest),
      })
    }
    document.querySelector('.sl-feed')?.scrollTo({ top: 0, behavior: 'smooth' })
  }

  /** Sends now; a paid model goes out at the host's price, shown beside Generate. */
  const run = async (): Promise<void> => {
    if (busy) return
    if (blocked !== null || typeof routed === 'string') {
      if (blocked) toast(blocked, undefined, 3000)
      return
    }
    setBusy(true)
    try {
      await queue(routed)
    } finally {
      setBusy(false)
    }
  }

  const recent = items
    .filter((i) => i.asset.kind === 'image')
    .slice(0, RECENT_IMAGES)
    .map((i) => ({ id: i.asset.id, thumb: i.asset.thumb }))
  const addRef = (id: string): void => {
    const { refs } = localStore.getState().composer
    if (!refs.includes(id)) setComposer({ refs: [...refs, id] })
  }
  const closeAt = (): void => {
    setAt(false)
    const { prompt } = localStore.getState().composer
    if (prompt.endsWith('@')) setComposer({ prompt: prompt.slice(0, -1) })
  }

  return (
    <div className="sl-composer" data-testid="studio-composer">
      {at ? (
        <AtPicker
          images={recent}
          onImage={addRef}
          onReference={(r) => addRef(r.asset.id)}
          onDone={closeAt}
        />
      ) : null}
      <RefChips
        ids={c.refs}
        onRemove={(id) => setComposer({ refs: c.refs.filter((x) => x !== id) })}
      />
      <div className="sl-composer-top">
        <Tooltip label="Add a reference" openDelay={400}>
          <button
            type="button"
            className="sl-chip-btn sl-icon"
            aria-label="Add a reference"
            data-testid="studio-add-ref"
            onClick={() => setAt((o) => !o)}
          >
            <IconPhotoPlus size={18} />
          </button>
        </Tooltip>
        <textarea
          ref={ta}
          className="sl-prompt"
          rows={1}
          value={c.prompt}
          aria-label="Prompt"
          data-testid="studio-prompt"
          placeholder={
            c.refs.length
              ? 'Describe what to make with the references'
              : choice?.mode === 'video'
                ? 'Describe the clip'
                : choice?.modalities.includes('image') === false
                  ? 'Describe the edit, then add the image with @'
                  : 'Describe what to make'
          }
          onChange={(e) => {
            const value = e.currentTarget.value
            if (value.endsWith('@') && !c.prompt.endsWith('@')) setAt(true)
            setComposer({ prompt: value })
            e.currentTarget.style.height = 'auto'
            e.currentTarget.style.height = `${Math.min(e.currentTarget.scrollHeight, PROMPT_MAX_HEIGHT)}px`
          }}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && (e.metaKey || e.ctrlKey)) {
              e.preventDefault()
              void run()
            } else if (e.key === 'Escape' && at) {
              e.stopPropagation()
              closeAt()
            }
          }}
        />
      </div>
      <div className="sl-composer-row">
        <EvaPopover opened={modelOpen} onChange={setModelOpen} position="top-start" width={440}>
          <EvaPopover.Target>
            <button
              type="button"
              className={`sl-chip-btn${modelOpen ? ' on' : ''}`}
              aria-label="Model"
              aria-haspopup="dialog"
              data-testid="studio-model"
              onClick={() => setModelOpen((o) => !o)}
            >
              {choice ? <LabMark lab={choice.lab} size="sm" /> : null}
              <span className="sl-model-name">{choice?.label ?? 'No model'}</span>
              <IconChevronDown size={13} />
            </button>
          </EvaPopover.Target>
          <EvaPopover.Dropdown className="sl-pop">
            <ModelPicker
              choices={choices}
              current={choice}
              onPick={(x) => {
                setComposer({ choice: x.key, steps: null, seconds: null })
                setModelOpen(false)
              }}
            />
          </EvaPopover.Dropdown>
        </EvaPopover>
        {clip.options.length > 1 ? (
          <EvaMenu opened={secondsOpen} onChange={setSecondsOpen} position="top-start" width={120}>
            <EvaMenu.Target>
              <button
                type="button"
                className="sl-chip-btn"
                aria-label="Clip length"
                data-testid="studio-seconds"
                onClick={() => setSecondsOpen((o) => !o)}
              >
                {clip.seconds} s
                <IconChevronDown size={13} />
              </button>
            </EvaMenu.Target>
            <EvaMenu.Dropdown>
              {clip.options.map((s) => (
                <EvaMenu.Item
                  key={s}
                  onClick={() => setComposer({ seconds: s })}
                  rightSection={s === clip.seconds ? <IconCheck size={14} /> : null}
                >
                  {s} s
                </EvaMenu.Item>
              ))}
            </EvaMenu.Dropdown>
          </EvaMenu>
        ) : null}
        <EvaMenu opened={aspectOpen} onChange={setAspectOpen} position="top-start" width={150}>
          <EvaMenu.Target>
            <button
              type="button"
              className="sl-chip-btn"
              aria-label="Aspect ratio"
              onClick={() => setAspectOpen((o) => !o)}
            >
              {c.aspect}
              <IconChevronDown size={13} />
            </button>
          </EvaMenu.Target>
          <EvaMenu.Dropdown>
            {STUDIO_ASPECTS.map((a) => (
              <EvaMenu.Item
                key={a}
                onClick={() => setComposer({ aspect: a })}
                rightSection={a === c.aspect ? <IconCheck size={14} /> : null}
              >
                {a}
              </EvaMenu.Item>
            ))}
          </EvaMenu.Dropdown>
        </EvaMenu>
        <div className="sl-count" role="group" aria-label="Image count">
          {Array.from({ length: MAX_STUDIO_COUNT }, (_, i) => i + 1).map((n) => (
            <button
              type="button"
              key={n}
              className={c.count === n ? 'on' : ''}
              aria-pressed={c.count === n}
              onClick={() => setComposer({ count: n })}
            >
              {n}
            </button>
          ))}
        </div>
        <EvaPopover
          opened={settingsOpen}
          onChange={setSettingsOpen}
          position="top-start"
          width={260}
        >
          <EvaPopover.Target>
            <button
              type="button"
              className="sl-chip-btn sl-icon"
              aria-label="Settings"
              onClick={() => setSettingsOpen((o) => !o)}
            >
              <IconAdjustmentsHorizontal size={17} />
            </button>
          </EvaPopover.Target>
          <EvaPopover.Dropdown className="sl-pop sl-pad">
            <div className="sl-field">
              <span className="sl-flabel">Seed</span>
              <SegmentedControl
                size="xs"
                value={c.seedMode}
                onChange={(v) => setComposer({ seedMode: v === 'fixed' ? 'fixed' : 'random' })}
                data={[
                  { value: 'random', label: 'Random' },
                  { value: 'fixed', label: 'Fixed' },
                ]}
              />
              {c.seedMode === 'fixed' ? (
                <NumberInput
                  size="xs"
                  min={0}
                  aria-label="Seed"
                  value={c.seed}
                  onChange={(v) => setComposer({ seed: Number(v) || 0 })}
                />
              ) : null}
            </div>
            {stepsInput && stepsInput.kind === 'number' ? (
              <div className="sl-field">
                <span className="sl-flabel">{stepsInput.label}</span>
                <NumberInput
                  size="xs"
                  min={stepsInput.min}
                  max={stepsInput.max}
                  step={stepsInput.step}
                  aria-label={stepsInput.label}
                  value={c.steps ?? stepsInput.default}
                  onChange={(v) => setComposer({ steps: Number(v) || stepsInput.default })}
                />
              </div>
            ) : null}
          </EvaPopover.Dropdown>
        </EvaPopover>
        {refsUseKlein(choice, c.refs) ? (
          <span className="sl-dim sl-small" data-testid="studio-klein-hint">
            References use FLUX.2 klein
          </span>
        ) : null}
        {/* Project, price and Generate stay together on the right, wrapping as one. */}
        <div className="sl-composer-end">
          <EvaMenu opened={destOpen} onChange={setDestOpen} position="top-end" width={240}>
            <EvaMenu.Target>
              <button
                type="button"
                className="sl-dest"
                aria-label="Project"
                data-testid="studio-dest"
                onClick={() => setDestOpen((o) => !o)}
              >
                {dest === STUDIO_UNSORTED ? <IconInbox size={14} /> : <IconFolder size={14} />}
                <span className="sl-dest-name">{projectName(dest, projects)}</span>
                <IconChevronDown size={12} />
              </button>
            </EvaMenu.Target>
            <EvaMenu.Dropdown>
              <EvaMenu.Label>Save to</EvaMenu.Label>
              <EvaMenu.Item
                leftSection={<IconInbox size={15} />}
                onClick={() => setComposer({ dest: STUDIO_UNSORTED })}
                rightSection={dest === STUDIO_UNSORTED ? <IconCheck size={14} /> : null}
              >
                Unsorted
              </EvaMenu.Item>
              {projects.map((p) => (
                <EvaMenu.Item
                  key={p.id}
                  leftSection={<IconFolder size={15} />}
                  onClick={() => setComposer({ dest: p.id })}
                  rightSection={dest === p.id ? <IconCheck size={14} /> : null}
                >
                  {p.name}
                </EvaMenu.Item>
              ))}
              <EvaMenu.Divider />
              <EvaMenu.Item
                leftSection={<IconPlus size={15} />}
                onClick={() => newProjectModal((id) => setComposer({ dest: id }))}
              >
                New project
              </EvaMenu.Item>
              <EvaMenu.Item
                rightSection={c.dest === 'auto' ? <IconCheck size={14} /> : null}
                onClick={() => setComposer({ dest: 'auto' })}
              >
                Follow the open project
              </EvaMenu.Item>
            </EvaMenu.Dropdown>
          </EvaMenu>
          {price !== null ? (
            <Tooltip label={`Estimated price for ${plural(c.count, noun)}`} openDelay={300}>
              <span className="sl-price" data-testid="studio-price">
                ~{studioPriceLabel(price * c.count, backend?.unit)}
              </span>
            </Tooltip>
          ) : null}
          <Tooltip label={blocked ?? ''} disabled={blocked === null} position="top">
            <button
              type="button"
              className="sl-go"
              aria-disabled={blocked !== null || busy}
              data-testid="studio-generate"
              onClick={() => void run()}
            >
              <IconSparkles size={16} /> Generate {c.count}
            </button>
          </Tooltip>
        </div>
      </div>
    </div>
  )
}
