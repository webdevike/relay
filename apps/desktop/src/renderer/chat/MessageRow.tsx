import './asks/asks.css'
import { memo, useContext, useMemo, useState } from 'react'
import { ActionIcon } from '@mantine/core'
import { IconCornerUpLeft, IconX } from '@tabler/icons-react'
import type { ChatMessage } from '@evaos/chat-core/message'
import { splitReplies } from '@evaos/chat-core/replies'
import { splitPins } from '@evaos/chat-core/pins'
import { stripComputerPlan } from '@evaos/chat-core/computer-plan'
import { withoutDetailsMarker } from '@evaos/chat-core/voice'
import { ChatImage } from './ChatImage'
import { ImageViewer } from './ImageViewer'
import { Markdown } from './markdown/Markdown'
import { MarkdownMedia } from './markdown/MarkdownMedia'
import { userImageUrls } from '@evaos/chat-core/image-urls'
import { WidgetScope } from './widgets/actions'
import { RenderMessage, type RenderMessageValue } from './widgets/render-report'
import { MediaRank } from './widgets/media-slot'
import { ReactionScope } from './reactions/reactions-store'
import { reactionKeyOf } from '@evaos/chat-core/reactions'
import { ToolBlock, ToolGroup } from './ToolRows'
import { ActivityTree } from './ActivityTree'
import { BubbleActions } from './reactions/BubbleActions'
import { CanvasRow } from './CanvasRow'
import { GuestRow } from './GuestRow'
import { BackgroundRow } from './BackgroundRow'
import { parseBackground } from '@evaos/chat-core/background'
import { bubbleGist, messageGist, replyOf, splitRoomCards, splitSignin } from '@relay/protocol'
import { RoomCards } from '../rooms/RoomCard'
import { ReplyChips } from './ReplyChips'
import { SignInCard } from './SignInCard'
import { resolveAsk } from './asks/asks-store'
import { useAssistants } from '../assistants/assistants-store'
import { MentionText } from '../rooms/MentionText'
import type { OpenAsk } from '@evaos/contract'

/** Thumbnails for a message's images; Enter or click opens the viewer on that image. */
function Images({ images }: { images: ChatMessage['images'] }) {
  const [open, setOpen] = useState<number | null>(null)
  const [last, setLast] = useState(0)
  if (images.length === 0) return null
  return (
    <>
      <div className="eva-chat-images" data-testid="chat-images">
        {images.map((image, i) => (
          <ChatImage
            key={i}
            image={image}
            index={i}
            total={images.length}
            onOpen={() => {
              setLast(i)
              setOpen(i)
            }}
          />
        ))}
      </div>
      <ImageViewer
        images={images}
        start={last}
        opened={open !== null}
        onClose={() => setOpen(null)}
      />
    </>
  )
}

const imagesOf = (m: ChatMessage) => <Images images={m.images} />

function Row({
  id,
  role,
  reply,
  waiting = false,
  target = false,
  fresh = false,
  children,
}: {
  id: string
  role: string
  /** A bubble of a reply in several bubbles: the reply's id (its images open as one set). */
  reply?: string | undefined
  /** The bubble carries an open ask: a thin accent edge until it is answered. */
  waiting?: boolean
  /** Isaac is replying to it (or its question card is open): tinted, with the accent edge. */
  target?: boolean
  /** New while the chat is open (not a row scrolled back into view): it enters under a motion level. */
  fresh?: boolean
  children: React.ReactNode
}) {
  return (
    <div
      className="eva-row"
      data-testid={`msg-${id}`}
      data-role={role}
      data-reply={reply}
      data-waiting={waiting || undefined}
      data-target={target || undefined}
      data-fresh={fresh || undefined}
    >
      <div className="eva-row-inner">{children}</div>
    </div>
  )
}

/** How recent a stamped row must be, as it mounts, to count as new rather than history. */
const FRESH_MS = 5000

/**
 * A reply without its `[[replies: ...]]` line (cut while it streams in, too), so it never shows,
 * copies or quotes; the newest reply (`live`) shows the answers as buttons under it. A
 * `[[signin:<url>]]` line before it becomes the sign-in card above the bubble, as on the phone; a
 * `[[room:<id>]]` line (an assistant set up a room) becomes that room's live card under it.
 */
function AssistantBody({
  m,
  live,
  waiting,
  agent,
}: {
  m: ChatMessage
  live: boolean
  waiting: OpenAsk | undefined
  agent: string | undefined
}) {
  // `[[pin: label | value]]` lines are pins (the host makes them), never shown; an `@computer`
  // plan block is the run's, never shown either; a call reply's `[[details]]` line is a paragraph
  // break; then the replies token, the sign-in token and room tokens.
  const split = useMemo(() => {
    const pinned = splitPins(withoutDetailsMarker(stripComputerPlan(m.text)), m.streaming)
    const answered = splitReplies(pinned.text, m.streaming)
    const signed = splitSignin(answered.text, m.streaming)
    const { text, rooms } = splitRoomCards(signed.text, m.streaming)
    return { ...answered, text, signin: signed.signin, rooms }
  }, [m.text, m.streaming])
  const shown = useMemo(
    () => (split.text === m.text ? m : { ...m, text: split.text }),
    [m, split.text],
  )
  // Media failures in this bubble go to its agent; keyed like reactions so every device agrees.
  const thread = useContext(ReactionScope)?.thread ?? null
  const key = reactionKeyOf(m)
  const renderAt = useMemo<RenderMessageValue | null>(
    () => (thread === null || key === null ? null : { thread, message: key }),
    [thread, key],
  )
  return (
    <>
      {split.signin !== undefined ? (
        <SignInCard signin={split.signin} agent={agent} messageId={m.id} />
      ) : null}
      {(split.signin === undefined && split.rooms.length === 0) || split.text.trim() !== '' ? (
        <BubbleActions m={shown} corner="end">
          <WidgetScope.Provider value={m.id}>
            <RenderMessage.Provider value={renderAt}>
              <Markdown text={split.text} />
            </RenderMessage.Provider>
          </WidgetScope.Provider>
        </BubbleActions>
      ) : null}
      <RoomCards rooms={split.rooms} />
      {waiting !== undefined ? (
        <div className="eva-waiting-tag">
          <span data-testid="waiting-tag">Waiting on you</span>
          {agent !== undefined ? (
            <ActionIcon
              variant="subtle"
              color="gray"
              size="var(--eva-kit-control-xs)"
              className="eva-waiting-dismiss"
              data-testid="waiting-dismiss"
              aria-label="Dismiss this question"
              onClick={() => void resolveAsk(agent, waiting, 'dismissed')}
            >
              <IconX size={12} stroke={1.5} />
            </ActionIcon>
          ) : null}
        </div>
      ) : null}
      {(live || waiting !== undefined) && !m.streaming && split.replies ? (
        <ReplyChips
          replies={split.replies}
          question={
            waiting?.question ??
            (m.bubble === undefined ? messageGist(split.text) : bubbleGist(split.text))
          }
          {...(waiting !== undefined && agent !== undefined ? { ask: waiting, agent } : {})}
        />
      ) : null}
    </>
  )
}

/** A user bubble's text, the registry assistants' `@Name`s as the room's chips (@computer and unknown words stay plain). */
function AssistantMentions({ text }: { text: string }) {
  const agents = useAssistants((s) => s.data?.agents)
  const people = useMemo(() => (agents ?? []).map((a) => ({ id: a.id, name: a.title })), [agents])
  return <MentionText text={text} people={people} />
}

/**
 * `live`: the newest row of an idle chat, the one tap-to-answer replies show under. `waiting`: the
 * open ask (of assistant `agent`'s thread) this row carries; it keeps its replies, an accent edge
 * and a tag until the ask closes. `target`: the row Isaac is replying to.
 */
function MessageRowImpl({
  m,
  live = false,
  waiting,
  target = false,
  agent,
}: {
  m: ChatMessage
  live?: boolean
  waiting?: OpenAsk | undefined
  target?: boolean
  agent?: string | undefined
}) {
  const scope = useContext(ReactionScope)
  // New, not history: streaming, a running tool, a prompt omp has not echoed yet, or a row
  // stamped in the last few seconds.
  const [fresh] = useState(
    () =>
      m.streaming ||
      m.tool?.status === 'running' ||
      (m.role === 'user' && m.at === undefined) ||
      (m.at !== undefined && Date.now() - m.at < FRESH_MS),
  )
  let body
  const background = m.role === 'user' ? parseBackground(m.text) : null
  if (background) {
    body = (
      <BackgroundRow
        m={background}
        at={m.at}
        thumbs={
          background.kind === 'event' && background.comment && m.images.length > 0 ? (
            <div className="eva-bg-thumbs">
              <Images images={m.images} />
            </div>
          ) : undefined
        }
      />
    )
  } else if (m.role === 'user') {
    // A reply shows his words under a one-line quote of the message it answers (the tag the
    // agent reads never shows). A direct image link he typed shows as a picture, not a link.
    const reply = replyOf(m.text)
    const linked = userImageUrls(reply?.words ?? m.text)
    const text = linked.rest.trim() !== ''
    const pictures = linked.urls.map((src) => <MarkdownMedia key={src} src={src} alt="" />)
    // Tapbacks go on the text bubble, or on the images of an image-only prompt.
    body = (
      <div className="eva-turn-user">
        {reply !== null ? (
          <button
            type="button"
            className="eva-reply-quote"
            data-testid="reply-quote"
            title="Show message"
            onClick={() => scope?.openQuote(reply.quote, m.id)}
          >
            <IconCornerUpLeft size={12} stroke={2} aria-hidden />
            <span>{reply.quote}</span>
          </button>
        ) : null}
        {text ? <Images images={m.images} /> : null}
        {text ? pictures : null}
        <BubbleActions m={reply === null ? m : { ...m, text: reply.words }} corner="start">
          {text ? (
            <div className="eva-bubble">
              <AssistantMentions text={linked.rest} />
            </div>
          ) : (
            <>
              <Images images={m.images} />
              {pictures}
            </>
          )}
        </BubbleActions>
      </div>
    )
  } else if (m.role === 'assistant') {
    body = <AssistantBody m={m} live={live} waiting={waiting} agent={agent} />
  } else if (m.role === 'thinking') {
    body = <div className="eva-thinking">{m.text}</div>
  } else if (m.role === 'tool') {
    body = <ToolBlock m={m} images={imagesOf(m)} />
  } else if (m.role === 'canvas' && m.canvas) {
    body = <CanvasRow entry={m.canvas} messageId={m.id} />
  } else if (m.role === 'guest' && m.guest) {
    body = <GuestRow entry={m.guest} />
  } else {
    body = <div className="eva-notice">{m.text}</div>
  }
  // The row's media load newest message first; a row omp has not stamped yet is the newest.
  return (
    <Row
      id={m.id}
      role={m.role}
      reply={m.bubble?.of}
      waiting={waiting !== undefined}
      target={target}
      fresh={fresh}
    >
      <MediaRank.Provider value={m.at ?? Number.MAX_SAFE_INTEGER}>{body}</MediaRank.Provider>
    </Row>
  )
}

export const MessageRow = memo(MessageRowImpl)

/** A run of tool calls folded to one line (Settings > Chat > Show tool details off). */
function ToolRunRowImpl({ tools }: { tools: ChatMessage[] }) {
  return (
    <Row id={`${tools[0]!.id}-tools`} role="tools">
      <ToolGroup tools={tools} images={imagesOf} />
    </Row>
  )
}

const sameRun = (a: { tools: ChatMessage[] }, b: { tools: ChatMessage[] }): boolean =>
  a.tools.length === b.tools.length && a.tools.every((t, i) => t === b.tools[i])

export const ToolRunRow = memo(ToolRunRowImpl, sameRun)

/** A run of thinking and tool calls as one activity tree (the look's tree activity style). */
function ActivityRunRowImpl({ steps, live }: { steps: ChatMessage[]; live: boolean }) {
  return (
    <Row id={`${steps[0]!.id}-activity`} role="activity">
      <ActivityTree steps={steps} live={live} images={imagesOf} />
    </Row>
  )
}

export const ActivityRunRow = memo(
  ActivityRunRowImpl,
  (a, b) =>
    a.live === b.live &&
    a.steps.length === b.steps.length &&
    a.steps.every((t, i) => t === b.steps[i]),
)
