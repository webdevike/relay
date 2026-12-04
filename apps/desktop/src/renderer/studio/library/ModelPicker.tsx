// The create bar's model picker: a rail of what to make (image, video, edit), the labs behind the
// models as a grid of logos, a lab's models, and a search over every model of the open tab.
import { useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react'
import { TextInput } from '@mantine/core'
import { Tooltip } from '../../ui/Tooltip'
import {
  IconArrowLeft,
  IconCheck,
  IconMovie,
  IconPhoto,
  IconPhotoEdit,
  IconSearch,
  type Icon,
} from '@tabler/icons-react'
import { DISMISS_PRIORITY, useDismissable } from '../../hotkeys/dismiss'
import {
  CREATE_MODALITIES,
  labsOf,
  searchChoices,
  type CreateChoice,
  type CreateModality,
  type Lab,
} from './create-models'

/** Lab logos: LobeHub's mono icons (MIT, @lobehub/icons-static-svg 1.107.0; labs/LICENSE), bundled. */
const LOGOS = import.meta.glob<string>('./labs/*.svg', {
  query: '?raw',
  import: 'default',
  eager: true,
})

const TABS: Record<CreateModality, { label: string; icon: Icon; noun: string }> = {
  image: { label: 'Image', icon: IconPhoto, noun: 'image' },
  video: { label: 'Video', icon: IconMovie, noun: 'video' },
  edit: { label: 'Edit', icon: IconPhotoEdit, noun: 'edit' },
}

/** Grid columns of the lab page (arrow keys move by this much up and down). */
const COLS = 4

/** A lab's logo, or its initial on a tile when Relay has none. */
export function LabMark({ lab, size }: { lab: Lab; size: 'sm' | 'lg' }) {
  const svg = LOGOS[`./labs/${lab.id}.svg`]
  return svg ? (
    <span className={`sl-mp-mark ${size}`} dangerouslySetInnerHTML={{ __html: svg }} />
  ) : (
    <span className={`sl-mp-mark ${size} sl-mp-mono`} aria-hidden>
      {lab.name.charAt(0).toUpperCase()}
    </span>
  )
}

function ModelRow({
  choice,
  current,
  withLab,
  onPick,
}: {
  choice: CreateChoice
  current: boolean
  withLab: boolean
  onPick: (c: CreateChoice) => void
}) {
  const sub = withLab
    ? [choice.lab.name, choice.off ?? choice.can].filter(Boolean).join(', ')
    : (choice.off ?? choice.can)
  return (
    <button
      type="button"
      className={`sl-mp-row${current ? ' on' : ''}`}
      data-nav
      disabled={choice.off !== undefined}
      aria-current={current || undefined}
      title={choice.off}
      data-testid={`studio-model-${choice.key}`}
      onClick={() => onPick(choice)}
    >
      {withLab ? <LabMark lab={choice.lab} size="sm" /> : null}
      <span className="sl-mp-row-main">
        <span className="sl-mp-row-name">{choice.name}</span>
        {sub ? <span className="sl-mp-sub">{sub}</span> : null}
      </span>
      <span className="sl-mp-where">{choice.where}</span>
      <span className="sl-mp-check">{current ? <IconCheck size={15} /> : null}</span>
    </button>
  )
}

/**
 * Opens on the lab grid of the current model's tab. Keys: arrows move through the grid or list (up
 * from the top row goes to search), Enter picks, Left or Esc goes back, typing searches.
 */
export function ModelPicker({
  choices,
  current,
  onPick,
}: {
  choices: readonly CreateChoice[]
  current: CreateChoice | undefined
  onPick: (c: CreateChoice) => void
}) {
  const tabs = CREATE_MODALITIES.filter((m) => choices.some((c) => c.modalities.includes(m)))
  const [modality, setModality] = useState<CreateModality>(
    current?.modalities[0] ?? tabs[0] ?? 'image',
  )
  const [labId, setLabId] = useState<string | null>(null)
  const [query, setQuery] = useState('')
  const search = useRef<HTMLInputElement>(null)
  const body = useRef<HTMLDivElement>(null)
  /** The lab tile to focus when its page closes. */
  const backTo = useRef<string | null>(null)

  const labs = useMemo(() => labsOf(choices, modality), [choices, modality])
  const open = labs.find((l) => l.lab.id === labId)
  const results = useMemo(
    () => (query.trim() ? searchChoices(choices, modality, query) : []),
    [choices, modality, query],
  )

  const back = (): void => {
    if (query) setQuery('')
    else {
      backTo.current = labId
      setLabId(null)
    }
  }
  useDismissable(DISMISS_PRIORITY.overlay + 1, back, open !== undefined || query !== '')

  // A lab page focuses its current model (else its first); back on the grid, the lab it left.
  useEffect(() => {
    const root = body.current
    if (!root || query) return
    if (labId !== null) {
      const row =
        root.querySelector<HTMLElement>('[aria-current="true"]:not(:disabled)') ??
        root.querySelector<HTMLElement>('[data-nav]:not(:disabled)')
      row?.focus()
    } else if (backTo.current) {
      root.querySelector<HTMLElement>(`[data-lab="${CSS.escape(backTo.current)}"]`)?.focus()
      backTo.current = null
    }
  }, [labId, query])

  const nav = (e: KeyboardEvent<HTMLDivElement>): void => {
    if (e.metaKey || e.ctrlKey || e.altKey) return
    const items = [
      ...(body.current?.querySelectorAll<HTMLElement>('[data-nav]:not(:disabled)') ?? []),
    ]
    const inSearch = e.target === search.current
    const at = items.indexOf(e.target as HTMLElement)
    const grid = !query && !open
    const step: Record<string, number> = grid
      ? { ArrowRight: 1, ArrowLeft: -1, ArrowDown: COLS, ArrowUp: -COLS }
      : { ArrowDown: 1, ArrowUp: -1 }
    if (inSearch) {
      if (e.key === 'ArrowDown' && items[0]) {
        e.preventDefault()
        items[0].focus()
      } else if (e.key === 'Enter' && query) {
        e.preventDefault()
        const first = results.find((c) => c.off === undefined)
        if (first) onPick(first)
      }
      return
    }
    if (at < 0) return
    if (e.key === 'ArrowLeft' && open && !query) {
      e.preventDefault()
      back()
    } else if (step[e.key] !== undefined) {
      e.preventDefault()
      const next = at + step[e.key]!
      if (next < 0) search.current?.focus()
      else items[Math.min(next, items.length - 1)]?.focus()
    } else if (e.key.length === 1 && e.key !== ' ') {
      // Typing on a tile or row searches.
      search.current?.focus()
    }
  }

  const noun = TABS[modality].noun
  return (
    <div className="sl-mp" onKeyDown={nav} data-testid="studio-model-picker">
      <div className="sl-mp-rail" role="tablist" aria-orientation="vertical" aria-label="Make">
        {tabs.map((m) => {
          const { label, icon: TabIcon } = TABS[m]
          return (
            <Tooltip key={m} label={label} position="left" openDelay={300}>
              <button
                type="button"
                role="tab"
                aria-selected={m === modality}
                aria-label={label}
                className={`sl-mp-tab${m === modality ? ' on' : ''}`}
                data-testid={`studio-model-tab-${m}`}
                onClick={() => {
                  setModality(m)
                  setLabId(null)
                  search.current?.focus()
                }}
              >
                <TabIcon size={18} stroke={1.7} />
              </button>
            </Tooltip>
          )
        })}
      </div>
      <div className="sl-mp-main">
        <TextInput
          ref={search}
          size="xs"
          autoFocus
          className="sl-mp-search"
          placeholder={`Search ${noun} models`}
          aria-label={`Search ${noun} models`}
          leftSection={<IconSearch size={14} />}
          value={query}
          onChange={(e) => setQuery(e.currentTarget.value)}
          data-testid="studio-model-search"
        />
        <div className="sl-mp-body" ref={body}>
          {query.trim() ? (
            results.length > 0 ? (
              <div className="sl-mp-list">
                {results.map((c) => (
                  <ModelRow
                    key={c.key}
                    choice={c}
                    current={c.key === current?.key}
                    withLab
                    onPick={onPick}
                  />
                ))}
              </div>
            ) : (
              <p className="sl-mp-empty">
                No {noun} models match “{query.trim()}”
              </p>
            )
          ) : open ? (
            <>
              <div className="sl-mp-head">
                <Tooltip label="All labs" openDelay={300}>
                  <button
                    type="button"
                    className="sl-mp-back"
                    aria-label="All labs"
                    data-testid="studio-model-back"
                    onClick={back}
                  >
                    <IconArrowLeft size={16} />
                  </button>
                </Tooltip>
                <LabMark lab={open.lab} size="sm" />
                <span className="sl-mp-title">{open.lab.name}</span>
              </div>
              <div className="sl-mp-list">
                {open.choices.map((c) => (
                  <ModelRow
                    key={c.key}
                    choice={c}
                    current={c.key === current?.key}
                    withLab={false}
                    onPick={onPick}
                  />
                ))}
              </div>
            </>
          ) : (
            <div className="sl-mp-grid">
              {labs.map(({ lab, choices: models }) => {
                const here = models.some((c) => c.key === current?.key)
                const idle = models.every((c) => c.off !== undefined)
                return (
                  <button
                    type="button"
                    key={lab.id}
                    className={`sl-mp-lab${here ? ' on' : ''}${idle ? ' idle' : ''}`}
                    data-nav
                    data-lab={lab.id}
                    aria-current={here || undefined}
                    data-testid={`studio-lab-${lab.id}`}
                    onClick={() => setLabId(lab.id)}
                  >
                    <LabMark lab={lab} size="lg" />
                    <span className="sl-mp-lab-name">{lab.name}</span>
                  </button>
                )
              })}
            </div>
          )}
        </div>
      </div>
    </div>
  )
}
