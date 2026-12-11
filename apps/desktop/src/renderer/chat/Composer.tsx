import { IS_MAC, chordOf, keyLabel } from '@evaos/shell-core'
import {
  useCallback,
  useEffect,
  useImperativeHandle,
  useLayoutEffect,
  useMemo,
  useRef,
  useState,
  type CSSProperties,
  type Ref,
} from 'react'
import { slashMatches, type SlashCommand } from '@evaos/chat-core/launch'
import type { Modes } from '@evaos/chat-core/modes'
import { ActionIcon, Textarea } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import {
  IconArrowBackUp,
  IconArrowUp,
  IconChevronLeft,
  IconDeviceDesktop,
  IconPlayerStopFilled,
  IconPlus,
  IconX,
} from '@tabler/icons-react'
import { invoke } from '../ipc'
import { answerText, MAX_ASK_ANSWER } from '@relay/protocol'
import { chatStore, useChatStore } from './chat-store'
import { resolveAsk } from './asks/asks-store'
import { jumpToMessage } from './log-jump'
import { cardAnswerOf, setReplyTarget, useReplyTarget } from './reply/reply-store'
import { draftText, saveDraft, useDraftsLoaded } from './drafts'
import { composerFillStore, takeComposerFill, takeComposerImages } from './composer-fill'
import { WriterPrompt } from './WriterPrompt'
import { ImageChips } from './composer/ImageChips'
import { DesignChips } from './composer/DesignChips'
import { composeChips, useDesignChips } from '../browser/design/design-chips'
import { designActorOf } from '../browser/design/design-runtime'
import { Toolbar } from './composer/Toolbar'
import { useLaunchState } from './composer/useLaunchState'
import { SlashMenu, type MenuRow } from './composer/SlashMenu'
import { ComputerChip } from './composer/ComputerChip'
import { MentionBackdrop } from './composer/MentionBackdrop'
import { ComposerRow } from './composer/ComposerRow'
import { setChatModes, useChatModes } from './composer/modes-store'
import {
  atQueryAt,
  atRows,
  chatAgentsAt,
  insertAgent,
  splitChip,
  withChip,
  type AtLevel,
  type AtRow,
  type ComputerMode,
} from './composer/at-menu'
import { useAssistants } from '../assistants/assistants-store'
import { AgentFace } from '../comments/ThreadParts'
import {
  ACCEPTED_IMAGE_TYPES,
  MAX_PROMPT_IMAGES,
  readImageFiles,
  type ReadImage,
} from './composer/image-input'
import './composer/composer.css'
import '../theme/input-styles.css'
import { DISMISS_PRIORITY, useDismissable } from '../hotkeys/dismiss'
import { notifications } from '@mantine/notifications'
import type { InputStyle } from '../theme/look'
import { useLookPart } from '../theme/theme-config'

const ABORT_WINDOW_MS = 500
const STOP_TOAST_ID = 'composer-stop-hint'
const STOP_TOOLTIP = keyLabel('Stop (press Esc twice, or ⌘.)')
/**
 * The lines the empty box shows in each input style (theme/input-styles.css draws the rest): one
 * in the pill's and the minimal style's single bar, three in the taller card.
 */
const INPUT_ROWS: Record<InputStyle, number> = {
  relay: 2,
  pill: 1,
  minimal: 1,
  card: 3,
  bracketed: 2,
}

type Attached = ReadImage & { id: string }

const NOTICE = {
  'not-image': 'Only images can be attached.',
  'too-large': 'Images must be 20 MB or smaller.',
  'too-many': `You can attach up to ${MAX_PROMPT_IMAGES} images.`,
  'no-images': 'This model does not accept images.',
} as const

const hasFiles = (e: React.DragEvent): boolean =>
  Array.from(e.dataTransfer?.types ?? []).includes('Files')

/** What the chat pane can ask of its composer: send a widget's reply as the next turn. */
export interface ComposerHandle {
  sendReply(text: string): void
}

/** The text box's content and the draft key it belongs to (undefined until drafts load). */
interface Box {
  key: string | null | undefined
  text: string
  /** The Computer chip's mode, when the draft has the chip. */
  computer: ComputerMode | null
  /** A new chat's draft key the text moved from when omp named its session file. */
  movedFrom?: string
}

/** The box a chat's saved draft opens as (a saved `@computer <mode> ` head becomes the chip). */
const boxFor = (key: string | null | undefined): Box => {
  const { mode, text } = splitChip(key ? draftText(key) : '')
  return { key, text, computer: mode }
}

/**
 * Composer: Enter sends (a send while a reply runs is a steer), Shift+Enter inserts a newline.
 * The Stop button, double Escape (inside 500 ms) and Cmd+. abort the running turn; a single
 * Escape only closes what is open, else blurs. Images arrive by paste, drop or the attach button.
 * Widget replies go through the same send (`ref.sendReply`) without touching the draft.
 * The unsent text is saved per `draftKey` (drafts.ts) and comes back when that chat shows again,
 * after a restart too, without moving focus. Attached images are not saved.
 */
export function Composer({
  paneId,
  disabled,
  draftKey = null,
  agent = null,
  ref,
}: {
  paneId: string
  disabled: boolean
  /** Where the unsent text is saved (draftKeyFor); null keeps it unsaved. */
  draftKey?: string | null
  /** The assistant whose thread this is: first in the @ menu's Agents, "in this chat". */
  agent?: string | null
  ref?: Ref<ComposerHandle>
}) {
  const loaded = useDraftsLoaded()
  const key = loaded ? draftKey : undefined
  const boundTo = useChatStore((s) => s.panes[paneId]?.boundTo ?? null)
  // Modes are kept per chat like its draft; a chat without its own takes the last set.
  const modes = useChatModes(draftKey)
  const [box, setBox] = useState<Box>(() => boxFor(key))
  if (box.key !== key) {
    // Another chat shows: its saved draft replaces the text. Text typed before drafts loaded
    // stays, and so does a new chat's text when omp gives it a session file.
    const keep =
      (box.key === undefined && (box.text !== '' || box.computer !== null)) ||
      (typeof box.key === 'string' && box.key.startsWith('draft:') && key === boundTo)
    setBox(
      keep
        ? {
            key,
            text: box.text,
            computer: box.computer,
            ...(box.key ? { movedFrom: box.key } : {}),
          }
        : boxFor(key),
    )
  }
  useEffect(() => {
    if (box.movedFrom) saveDraft(box.movedFrom, '')
    if (box.key) saveDraft(box.key, withChip(box.computer, box.text))
  }, [box])
  const boxRef = useRef(box)
  boxRef.current = box
  const text = box.text
  const computer = box.computer
  const setText = (next: string | ((cur: string) => string)): void =>
    setBox((b) => ({
      key: b.key,
      computer: b.computer,
      text: typeof next === 'function' ? next(b.text) : next,
    }))
  const setComputer = (mode: ComputerMode | null): void =>
    setBox((b) => ({ key: b.key, text: b.text, computer: mode }))
  const [images, setImages] = useState<Attached[]>([])
  const [notice, setNotice] = useState<string | null>(null)
  const [dragging, setDragging] = useState(false)
  const [focused, setFocused] = useState(false)
  const inputStyle = useLookPart((l) => l.input.style)
  const minRows = INPUT_ROWS[inputStyle]
  /** Set while the shared writer prompt is open: main's message for why it asked. */
  const [writerPrompt, setWriterPrompt] = useState<string | null>(null)
  const dragDepth = useRef(0)
  const nextId = useRef(0)
  const picker = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  // What Isaac replies to: a message (its preview over the field; the send names it) or an open
  // question card (the send answers its shown question as "Other"). Picking a message focuses here.
  const target = useReplyTarget(paneId)
  const targetId = target?.kind === 'message' ? target.id : null
  useEffect(() => {
    if (targetId !== null) input.current?.focus()
  }, [targetId])
  const root = useRef<HTMLDivElement>(null)
  /** A widget reply main asked to confirm (owned elsewhere): resent as-is on confirm. */
  const pendingReply = useRef<string | null>(null)
  const imagesRef = useRef(images)
  imagesRef.current = images
  const running = useChatStore((s) => s.panes[paneId]?.running ?? false)
  const stopped = useChatStore((s) => s.panes[paneId]?.stopped ?? false)
  const launch = useLaunchState(paneId, !disabled)
  const imagesBlocked = launch.state !== null && !launch.state.imagesAllowed
  const hasError = useChatStore((s) => (s.panes[paneId]?.error ?? null) !== null)
  /** omp's `/` commands, fetched the first time a draft starts with `/`. Claude chats get none. */
  const [commands, setCommands] = useState<SlashCommand[] | null>(null)
  const [slashIx, setSlashIx] = useState(0)
  /** Esc closes the menu until the text changes again. */
  const [slashHidden, setSlashHidden] = useState(false)
  const ompChat = launch.state?.harness !== 'claude'
  const [caret, setCaret] = useState(0)
  // The browser's `select` follows every input with the caret the change already set: only a real
  // move sets state, so a keystroke is one React commit.
  const caretRef = useRef(0)
  const moveCaret = (at: number): void => {
    if (at === caretRef.current) return
    caretRef.current = at
    setCaret(at)
  }
  const atQuery = !disabled && !text.startsWith('/') ? atQueryAt(text, caret) : null
  const wantsCommands = ompChat && commands === null && (text.startsWith('/') || atQuery !== null)
  useEffect(() => {
    if (!wantsCommands) return
    let stale = false
    void invoke('chat.commands', {}).then((r) => {
      if (!stale && r.ok) setCommands(r.value.commands)
    })
    return () => {
      stale = true
    }
  }, [wantsCommands])
  const slash =
    ompChat && !slashHidden && commands && !disabled
      ? slashMatches(commands, text)
      : { prefix: '', hits: [] }
  const slashSelected = Math.min(slashIx, Math.max(slash.hits.length - 1, 0))

  // The `@` menu: the agents, then Computer (opens its modes) and skills. Esc closes it until the
  // text changes.
  const registry = useAssistants((s) => s.data?.agents)
  const agents = useMemo(() => chatAgentsAt(registry ?? [], agent), [registry, agent])
  const [atLevel, setAtLevel] = useState<AtLevel>('top')
  const [atIx, setAtIx] = useState(0)
  const [atHidden, setAtHidden] = useState(false)
  const atOpen = atQuery !== null
  useEffect(() => {
    if (!atOpen) setAtLevel('top')
  }, [atOpen])
  // Computer drives Mac apps (cua-driver, Relay Assist): there is none to offer off macOS.
  const at: AtRow[] =
    atQuery && !atHidden ? atRows(commands, atQuery.query, atLevel, agents, true, IS_MAC) : []
  const atSelected = Math.min(atIx, Math.max(at.length - 1, 0))
  const pendingCaret = useRef<number | null>(null)
  useLayoutEffect(() => {
    if (pendingCaret.current === null) return
    input.current?.setSelectionRange(pendingCaret.current, pendingCaret.current)
    moveCaret(pendingCaret.current)
    pendingCaret.current = null
  })
  const enter = (to: AtLevel): void => {
    if (!atQuery) return
    // The typed word goes; what follows filters the new level.
    const next = `${text.slice(0, atQuery.start)}@${text.slice(caret)}`
    setText(next)
    pendingCaret.current = atQuery.start + 1
    setAtLevel(to)
    setAtIx(to === 'top' ? 0 : 1)
  }
  /** Picks a row of the `@` menu: opens a sub-list, sets the chip, starts the skill or names the agent. */
  const pickAt = (index = atSelected): void => {
    const row = at[index]
    if (!row || !atQuery) return
    const item = row.item
    if (item.kind === 'computer-menu') return enter('computer')
    if (item.kind === 'back') return enter('top')
    const before = text.slice(0, atQuery.start)
    const after = text.slice(caret)
    if (item.kind === 'agent') {
      const next = insertAgent(text, caret, atQuery, item.name)
      setText(next.text)
      pendingCaret.current = next.caret
    } else if (item.kind === 'computer') {
      const joined =
        before.endsWith(' ') && after.startsWith(' ') ? before + after.slice(1) : before + after
      setBox((b) => ({ key: b.key, text: joined, computer: item.mode }))
      pendingCaret.current = before.length
    } else {
      const rest = (before + after).trim()
      setText(`/${item.command} ${rest}`.trimEnd() + ' ')
      pendingCaret.current = `/${item.command} ${rest}`.trimEnd().length + 1
    }
    setAtIx(0)
    input.current?.focus()
  }
  const atRowsView: MenuRow[] = at.map((r) => ({
    key: r.key,
    title: r.title,
    description: r.description,
    ...(r.section ? { section: r.section } : {}),
    ...(r.children ? { chevron: true } : {}),
    ...(r.item.kind === 'agent'
      ? { icon: <AgentFace id={r.item.id} name={r.title} /> }
      : r.item.kind === 'computer-menu' || r.item.kind === 'computer'
        ? { icon: <IconDeviceDesktop size={16} /> }
        : r.item.kind === 'back'
          ? { icon: <IconChevronLeft size={16} /> }
          : {}),
  }))
  const slashRowsView: MenuRow[] = slash.hits.map((c) => ({
    key: c.name,
    title: `${slash.prefix}${c.name}`,
    description: c.description,
    hint: c.hint,
    ...(c.subcommands.length > 0 ? { chevron: true } : {}),
  }))

  /**
   * Fills the draft with the highlighted command and a space for what follows. False when the
   * menu is closed or (`enter`) the choice is already typed out in full, so Enter sends it.
   */
  const completeSlash = (enter: boolean, index = slashSelected): boolean => {
    const name = slash.hits[index]?.name
    if (name === undefined) return false
    if (enter && text.trim() === `${slash.prefix}${name}`) return false
    setText(`${slash.prefix}${name} `)
    setSlashIx(0)
    return true
  }

  // Object URLs still held on unmount are released (T-04-30).
  useEffect(
    () => () => {
      for (const img of imagesRef.current) URL.revokeObjectURL(img.previewUrl)
    },
    [],
  )

  // Text another surface queued for this pane (Commit & push), or for the assistant thread it shows
  // (a relay://assistant/<id>?draft= link): appended for Isaac to send.
  useEffect(() => {
    const take = (): void => {
      const fill =
        takeComposerFill(paneId) ?? (agent === null ? null : takeComposerFill(`assistant:${agent}`))
      if (fill === null) return
      setText((cur) => (cur.trim() === '' ? fill : `${cur.trimEnd()}\n\n${fill}`))
      input.current?.focus()
    }
    take()
    return composerFillStore.subscribe(take)
  }, [paneId, agent])

  // Images another surface queued for the chat this pane shows (Studio's Send to chat).
  const paneFile = useChatStore((s) => s.panes[paneId]?.file ?? null)
  // Design Mode's selection in a page tab of this chat, as chips above the text.
  const design = useDesignChips(
    paneFile !== null && paneFile !== ''
      ? `file:${paneFile}`
      : agent !== null
        ? `assistant:${agent}`
        : null,
  )
  useEffect(() => {
    if (paneFile === null) return
    const take = (): void => {
      const fill = takeComposerImages(paneFile)
      if (fill === null) return
      const room = Math.max(MAX_PROMPT_IMAGES - imagesRef.current.length, 0)
      const kept = fill.slice(0, room)
      for (const extra of fill.slice(kept.length)) URL.revokeObjectURL(extra.previewUrl)
      setNotice(fill.length > kept.length ? NOTICE['too-many'] : null)
      if (kept.length === 0) return
      setImages((cur) => [...cur, ...kept.map((k) => ({ ...k, id: `img-${nextId.current++}` }))])
      input.current?.focus()
    }
    take()
    return composerFillStore.subscribe(take)
  }, [paneFile])

  const abort = async (): Promise<void> => {
    await invoke('chat.abort', { paneId })
  }

  // Escape never aborts on its own. The first press (after anything open has closed) blurs the
  // composer and arms a stop for ABORT_WINDOW_MS; a second press inside it aborts. Cmd+. aborts
  // at once. The router handles Escape in capture phase; claim it ahead of sidebar Back only
  // while this composer has focus or a stop is armed. Modal/popover dismissers keep priority.
  const [armed, setArmed] = useState(false)
  const armedRef = useRef(false)
  const armTimer = useRef<number | null>(null)
  const disarm = (): void => {
    if (armTimer.current) clearTimeout(armTimer.current)
    armTimer.current = null
    armedRef.current = false
    setArmed(false)
  }
  useEffect(
    () => () => {
      if (armTimer.current) clearTimeout(armTimer.current)
    },
    [],
  )
  useEffect(() => {
    if (!running && armedRef.current) disarm()
  }, [running])
  useDismissable(
    DISMISS_PRIORITY.subPageBack + 1,
    () => {
      if (running && armedRef.current) {
        disarm()
        void abort()
        return
      }
      input.current?.blur()
      if (!running) return
      armedRef.current = true
      setArmed(true)
      armTimer.current = window.setTimeout(disarm, ABORT_WINDOW_MS)
      notifications.hide(STOP_TOAST_ID)
      notifications.show({
        id: STOP_TOAST_ID,
        message: 'Press Esc again to stop',
        autoClose: ABORT_WINDOW_MS + 500,
      })
    },
    focused || (running && armed),
  )
  // Cmd+. stops the reply from this pane, or from nowhere in particular (focus on the page body).
  useEffect(() => {
    if (!running) return
    const onKey = (e: KeyboardEvent): void => {
      if (chordOf(e) !== 'cmd+.') return
      const at = document.activeElement
      if (at && at !== document.body && !root.current?.contains(at)) return
      e.preventDefault()
      e.stopPropagation()
      disarm()
      void abort()
    }
    window.addEventListener('keydown', onKey, true)
    return () => window.removeEventListener('keydown', onKey, true)
  }, [running, paneId])
  // Esc in the field drops the reply (or closes the open card) before it blurs.
  useDismissable(
    DISMISS_PRIORITY.subPageBack + 1.5,
    () => setReplyTarget(paneId, null),
    focused && target !== null,
  )
  // An open `/` menu takes Escape ahead of the stop above.
  useDismissable(
    DISMISS_PRIORITY.subPageBack + 2,
    () => {
      setSlashHidden(true)
      setAtHidden(true)
    },
    focused && (slash.hits.length > 0 || at.length > 0),
  )

  const attach = async (files: File[]): Promise<void> => {
    if (disabled || files.length === 0) return
    if (imagesBlocked) {
      setNotice(NOTICE['no-images'])
      return
    }
    const read = await readImageFiles(
      files,
      Math.max(MAX_PROMPT_IMAGES - imagesRef.current.length, 0),
    )
    // Capacity is read again after the await: an overlapping paste or drop may have filled it.
    const room = Math.max(MAX_PROMPT_IMAGES - imagesRef.current.length, 0)
    const kept = read.images.slice(0, room)
    for (const extra of read.images.slice(kept.length)) URL.revokeObjectURL(extra.previewUrl)
    setNotice(
      read.rejected
        ? NOTICE[read.rejected]
        : read.truncated || read.images.length > kept.length
          ? NOTICE['too-many']
          : null,
    )
    if (kept.length > 0) {
      setImages((cur) => [...cur, ...kept.map((k) => ({ ...k, id: `img-${nextId.current++}` }))])
    }
  }

  const remove = useCallback((id: string): void => {
    setImages((cur) => {
      const gone = cur.find((i) => i.id === id)
      if (gone) URL.revokeObjectURL(gone.previewUrl)
      return cur.filter((i) => i.id !== id)
    })
  }, [])

  const canSend = !disabled && (text.trim() !== '' || images.length > 0 || design !== null)

  /** Sends the draft, or with `reply` a widget's text, leaving the draft as it is. */
  const send = async (force = false, reply?: string): Promise<void> => {
    const draft = reply === undefined
    const typed = draft ? text.trim() : ''
    const sentChip = draft ? computer : null
    // The open question card takes the typed words as its answer; nothing goes to the chat here.
    const answering = draft && target?.kind === 'card' ? cardAnswerOf(paneId) : null
    if (answering !== null) {
      if (typed === '') return
      setBox((b) => ({ key: b.key, text: '', computer: null }))
      answering(typed)
      return
    }
    const replying = draft && target?.kind === 'message' ? target : null
    if (draft && sentChip !== null && typed === '' && !design) return
    // Design Mode's selection: his words go in the note's text, its screenshots ride along.
    let message = draft ? withChip(sentChip, typed) : reply.trim()
    let shots: Array<{ mimeType: 'image/png'; data: string }> = []
    if (draft && design && !disabled) {
      try {
        const composed = await composeChips(designActorOf(design.tabId), design.tabId, typed)
        message = withChip(sentChip, composed.text)
        shots = composed.images
      } catch (e) {
        chatStore.getState().setError(paneId, e instanceof Error ? e.message : String(e))
        return
      }
    }
    // A reply names the message it answers for the agent; the bubble shows only his words.
    const value = replying === null ? message : answerText(message, replying.question, true)
    const sending = draft ? images : []
    if ((value === '' && sending.length === 0) || disabled) return
    const sentKey = box.key
    if (draft) {
      // Clears the saved draft too (the save effect sees the empty text).
      setBox((b) => ({ key: b.key, text: '', computer: null }))
      setImages([])
    }
    setNotice(null)
    const payload = {
      paneId,
      text: value,
      ...(force ? { force: true } : {}),
      modes,
      ...(sending.length + shots.length > 0
        ? {
            images: [
              ...shots,
              ...sending.map((i) => ({ mimeType: i.mimeType, data: i.data })),
            ].slice(0, MAX_PROMPT_IMAGES),
          }
        : {}),
    }
    const r = await invoke('chat.send', payload as Parameters<typeof invoke<'chat.send'>>[1])
    if (r.ok) {
      // A prompt that went through supersedes any earlier failure or unexpected exit.
      chatStore.getState().setError(paneId, null)
      if (replying !== null) {
        setReplyTarget(paneId, null)
        const words = message.trim().slice(0, MAX_ASK_ANSWER)
        if (replying.ask !== null && agent !== null)
          void resolveAsk(agent, replying.ask, 'answered', words === '' ? undefined : words)
      }
      for (const img of sending) URL.revokeObjectURL(img.previewUrl)
      // The selection went with the message: the page tab's chips are spent.
      if (draft && design) designActorOf(design.tabId).send({ type: 'request.consumed' })
    } else {
      if (draft) {
        // Give the prompt back unless something new was typed meanwhile. Another chat showing
        // by now gets nothing: the prompt goes back to its own chat's saved draft.
        if (boxRef.current.key === sentKey) {
          setBox((b) =>
            b.text === '' && b.computer === null
              ? { key: b.key, text: typed, computer: sentChip }
              : b,
          )
        } else if (sentKey && draftText(sentKey) === '') saveDraft(sentKey, value)
        setImages((current) => [...sending, ...current])
      }
      if (r.error.code === 'owned-elsewhere') {
        pendingReply.current = draft ? null : value
        setWriterPrompt(r.error.message)
      } else chatStore.getState().setError(paneId, r.error.message)
    }
  }

  // A keystroke re-renders this component. The toolbar, its buttons and the writer prompt get
  // stable props (handlers read the newest state through `latest`), so they skip that render.
  const latest = useRef({ attach, send, abort })
  latest.current = { attach, send, abort }
  const onModes = useCallback((next: Modes) => setChatModes(draftKey, next), [draftKey])
  const tools = useMemo(
    () => (
      <>
        <input
          ref={picker}
          type="file"
          hidden
          multiple
          accept={ACCEPTED_IMAGE_TYPES.join(',')}
          data-testid="composer-file-input"
          onChange={(e) => {
            const files = Array.from(e.currentTarget.files ?? [])
            e.currentTarget.value = ''
            void latest.current.attach(files)
          }}
        />
        <ActionIcon
          className="eva-composer-attach"
          size="var(--eva-kit-control-sm)"
          variant="subtle"
          aria-label="Attach image"
          aria-disabled={disabled || imagesBlocked}
          disabled={disabled || imagesBlocked}
          onClick={() => picker.current?.click()}
        >
          <IconPlus size="calc(var(--eva-font-size) * .875)" />
        </ActionIcon>
      </>
    ),
    [disabled, imagesBlocked],
  )
  const actions = useMemo(
    () => (
      <>
        {running ? (
          <Tooltip label={STOP_TOOLTIP} openDelay={400}>
            <ActionIcon
              className="eva-composer-round"
              size="var(--eva-tile-md)"
              variant="default"
              data-testid="composer-stop"
              aria-label="Stop response"
              onClick={() => void latest.current.abort()}
            >
              <IconPlayerStopFilled size="calc(var(--eva-font-size) * .75)" />
            </ActionIcon>
          </Tooltip>
        ) : null}
        <ActionIcon
          className="eva-composer-round"
          size="var(--eva-tile-md)"
          variant="filled"
          data-testid="composer-send"
          aria-label="Send message"
          disabled={!canSend}
          onClick={() => void latest.current.send()}
        >
          <IconArrowUp size="calc(var(--eva-font-size) * .875)" />
        </ActionIcon>
      </>
    ),
    [running, canSend],
  )
  const writer = useMemo(
    () => (
      <WriterPrompt
        opened={writerPrompt !== null}
        message={writerPrompt ?? ''}
        onCancel={() => {
          pendingReply.current = null
          setWriterPrompt(null)
        }}
        onConfirm={() => {
          setWriterPrompt(null)
          void latest.current.send(true, pendingReply.current ?? undefined)
        }}
      />
    ),
    [writerPrompt],
  )

  useImperativeHandle(ref, () => ({ sendReply: (reply) => void send(false, reply) }))

  const edit = (value: string, caretAt: number): void => {
    setText(value)
    moveCaret(caretAt)
    setSlashIx(0)
    setAtIx(atLevel === 'computer' ? 1 : 0)
    setSlashHidden(false)
    setAtHidden(false)
    // Dismissed, not cleared: main keeps its error until the next prompt, and a resync in
    // between must not bring the banner back.
    if (hasError) chatStore.getState().dismissError(paneId)
  }

  // The message Isaac replies to: one quiet line at the frame's top (a reply arrow and the message
  // cut to fit), a click shows it, X (or Esc) drops it.
  const replyPreview =
    target?.kind === 'message' ? (
      <div className="eva-reply-preview" data-testid="reply-preview">
        <button
          type="button"
          className="eva-reply-preview-text"
          title="Show message"
          onClick={() => void jumpToMessage(paneId, target.id)}
        >
          <IconArrowBackUp size={13} aria-hidden />
          <span>{target.preview}</span>
        </button>
        <Tooltip label="Cancel reply (Esc)" position="top">
          <ActionIcon
            variant="subtle"
            color="gray"
            size="xs"
            radius="xl"
            aria-label="Cancel reply"
            data-testid="reply-cancel"
            onClick={() => {
              setReplyTarget(paneId, null)
              input.current?.focus()
            }}
          >
            <IconX size={10} />
          </ActionIcon>
        </Tooltip>
      </div>
    ) : null

  return (
    <div
      ref={root}
      className="eva-composer"
      data-testid="composer"
      data-dragging={dragging ? 'true' : undefined}
      onPaste={(e) => {
        const files = Array.from(e.clipboardData?.files ?? []).filter((f) =>
          f.type.startsWith('image/'),
        )
        if (files.length === 0) return
        e.preventDefault()
        void attach(files)
      }}
      onDragEnter={(e) => {
        if (!hasFiles(e) || disabled) return
        e.preventDefault()
        dragDepth.current += 1
        setDragging(true)
      }}
      onDragOver={(e) => {
        if (hasFiles(e) && !disabled) e.preventDefault()
      }}
      onDragLeave={(e) => {
        if (!hasFiles(e)) return
        dragDepth.current = Math.max(0, dragDepth.current - 1)
        if (dragDepth.current === 0) setDragging(false)
      }}
      onDrop={(e) => {
        if (!hasFiles(e)) return
        e.preventDefault()
        dragDepth.current = 0
        setDragging(false)
        void attach(Array.from(e.dataTransfer.files))
      }}
    >
      {/* The Pill floats: the reply preview is a tab over it, tucked behind the bar. */}
      {inputStyle === 'pill' ? replyPreview : null}
      <div className="eva-composer-frame">
        {dragging ? <div className="eva-composer-drop">Drop images to attach</div> : null}
        {slash.hits.length > 0 ? (
          <SlashMenu
            rows={slashRowsView}
            selected={slashSelected}
            onPick={(i) => completeSlash(false, i)}
          />
        ) : at.length > 0 ? (
          <SlashMenu
            rows={atRowsView}
            selected={atSelected}
            onPick={(i) => pickAt(i)}
            label="Mentions"
            testid="at-menu"
          />
        ) : null}
        {design ? <DesignChips tabId={design.tabId} chips={design.chips} /> : null}
        <ImageChips chips={images} onRemove={remove} />
        {inputStyle === 'pill' ? null : replyPreview}
        <div className="eva-composer-line">
          {computer ? (
            <ComputerChip
              mode={computer}
              onMode={(m) => {
                setComputer(m)
                input.current?.focus()
              }}
              onRemove={() => {
                setComputer(null)
                input.current?.focus()
              }}
            />
          ) : null}
          <Textarea
            // Grows with its text by CSS (field-sizing), not a measuring pass every keystroke.
            ref={input}
            rows={minRows}
            style={{ '--eva-composer-rows': minRows } as CSSProperties}
            className="eva-composer-field"
            classNames={{ input: 'eva-composer-input' }}
            variant="unstyled"
            data-testid="composer-input"
            aria-label="Message"
            placeholder={
              disabled || stopped
                ? 'Session is not running. Resume it to send a message.'
                : computer
                  ? 'What should Computer do?'
                  : target?.kind === 'card'
                    ? 'Or type your own answer'
                    : 'Ask anything, / for commands, @ for agents, Computer and skills'
            }
            disabled={disabled}
            value={text}
            onChange={(e) => edit(e.currentTarget.value, e.currentTarget.selectionStart)}
            onSelect={(e) => moveCaret(e.currentTarget.selectionStart)}
            onFocus={() => setFocused(true)}
            onBlur={() => setFocused(false)}
            onKeyDown={(e) => {
              const sel = e.currentTarget
              if (
                e.key === 'Backspace' &&
                computer &&
                sel.selectionStart === 0 &&
                sel.selectionEnd === 0
              ) {
                e.preventDefault()
                setComputer(null)
                return
              }
              if (at.length > 0) {
                const n = at.length
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  setAtIx((atSelected + (e.key === 'ArrowDown' ? 1 : -1) + n) % n)
                  return
                }
                if (e.key === 'ArrowRight' && at[atSelected]?.children) {
                  e.preventDefault()
                  pickAt()
                  return
                }
                if (e.key === 'ArrowLeft' && atLevel !== 'top') {
                  e.preventDefault()
                  enter('top')
                  return
                }
                // A bare `@computer` is already typed out in full: Enter sends it (the help text).
                const typedOut = atLevel === 'top' && atQuery?.query.toLowerCase() === 'computer'
                if (
                  (e.key === 'Tab' && !e.shiftKey) ||
                  (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing && !typedOut)
                ) {
                  e.preventDefault()
                  pickAt()
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setAtHidden(true)
                  return
                }
              }
              if (slash.hits.length > 0) {
                const n = slash.hits.length
                if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                  e.preventDefault()
                  setSlashIx((slashSelected + (e.key === 'ArrowDown' ? 1 : -1) + n) % n)
                  return
                }
                if (
                  (e.key === 'Tab' && !e.shiftKey) ||
                  (e.key === 'ArrowRight' &&
                    (slash.hits[slashSelected]?.subcommands.length ?? 0) > 0)
                ) {
                  e.preventDefault()
                  completeSlash(false)
                  return
                }
                if (e.key === 'Escape') {
                  e.preventDefault()
                  e.stopPropagation()
                  setSlashHidden(true)
                  return
                }
                if (
                  e.key === 'Enter' &&
                  !e.shiftKey &&
                  !e.nativeEvent.isComposing &&
                  completeSlash(true)
                ) {
                  e.preventDefault()
                  return
                }
              }
              if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
                e.preventDefault()
                void send()
              }
            }}
          />
          <MentionBackdrop text={text} field={input} people={agents} />
        </div>
        <Toolbar
          paneId={paneId}
          disabled={disabled}
          launch={launch}
          assistant={agent !== null}
          attach={tools}
        >
          {actions}
        </Toolbar>
      </div>
      <ComposerRow
        paneId={paneId}
        disabled={disabled}
        launch={launch}
        modes={modes}
        onModes={onModes}
      />
      {writer}
      {notice ? (
        <div className="eva-composer-notice" role="status">
          {notice}
        </div>
      ) : null}
    </div>
  )
}
