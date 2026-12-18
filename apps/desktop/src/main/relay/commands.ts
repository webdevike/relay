// The commands this app sends Relay for a session it reads through Relay, ported from relay.rs
// (`Feed::request`). Each goes out as `{ t: 'cmd', id, cmd }` and Relay answers it with exactly one
// `ack` or `nack` (relay/packages/protocol/src/index.ts, `Command` and `AckError`). Subscriptions
// and reactions are plain frames with no answer; `artifacts.act` is answered by `artifacts.acted`,
// `studio.req` by `studio.res` (both by rid).
import type { ArtifactAction } from '@evaos/chat-core/artifacts'
import type { Profile } from '@evaos/chat-core/launch'
import type { StudioOp } from '@evaos/contract'
import { randomUUID } from 'node:crypto'

/** Relay's image limits for one reply (protocol `AgentImage`, `MAX_REPLY_IMAGES`). */
export const RELAY_IMAGE_TYPES = ['image/png', 'image/jpeg', 'image/webp'] as const
export const MAX_RELAY_IMAGES = 4
export const MAX_RELAY_IMAGE_BASE64 = 6 * 1024 * 1024

export const NO_GIF = 'Relay takes PNG, JPEG and WebP images, not GIF.'
export const TOO_MANY_IMAGES = `Relay takes up to ${MAX_RELAY_IMAGES} images per message.`
export const IMAGE_TOO_LARGE = 'Relay takes images up to about 4.5 MB each.'

type RelayImageType = (typeof RELAY_IMAGE_TYPES)[number]
export interface RelayImage {
  mimeType: RelayImageType
  data: string
}

/** The answer to one question: the picked option labels, or text typed instead. */
export type RelayAnswer = { id: string; picked: string[] } | { id: string; typed: string }

/**
 * One `agent.reply` is both a prompt and a steer: omp's bridge hands it to `sendUserMessage`, the
 * TUI's Enter, which starts a turn when the session is idle and steers it while it replies (relay
 * apps/linux/omp-extension/relay-bridge.ts, `case "reply"`). So, like native, this app always
 * sends the same command and never picks.
 */
export type RelayCommand =
  | {
      kind: 'agent.reply'
      sessionId: string
      text: string
      submit: true
      images?: RelayImage[]
    }
  | { kind: 'agent.abort'; sessionId: string }
  | {
      kind: 'agent.configure'
      sessionId: string
      title?: string
      model?: { provider: string; id: string }
      thinkingLevel?: string
    }
  | {
      kind: 'agent.ask.answer'
      sessionId: string
      askId: string
      results: Array<{ id: string; selectedOptions: string[]; customInput?: string }>
    }
  | { kind: 'agent.ask.cancel'; sessionId: string; askId: string }
  /** `confirmed` is left out from a remote desktop, which may not approve a destructive call. */
  | { kind: 'agent.approve'; sessionId: string; approvalId: string; confirmed?: 'desktop' }
  | { kind: 'agent.deny'; sessionId: string; approvalId: string }
  /** Starts omp on the host, or with `resume` reopens that past session; see `agent.started`. */
  | { kind: 'agent.start'; resume?: string; profile?: Profile; thinkingLevel?: string }
  /**
   * Words to registry agent `agent`'s thread; the host starts the thread if needed. `clientId`: one of
   * Isaac's own turns (`turnCommand`), which a host running the agent as a managed lane receipts and,
   * while it works, queues durably like a phone's; without one (a background line, the start
   * greeting) it is refused while the lane works, as before.
   */
  | {
      kind: 'assistant.turn'
      agent: string
      text: string
      images?: RelayImage[]
      clientId?: string
    }
  /** Closes open ask `id` of agent `agent`'s thread: answered (with the answer's words) or dismissed. */
  | {
      kind: 'assistant.ask.resolve'
      agent: string
      id: string
      how: 'answered' | 'dismissed'
      answer?: string
    }
  /** Adds an assistant to the host's registry; with `start`, its thread opens with "Hi <title>". */
  | { kind: 'assistant.create'; id: string; title: string; scope?: string; start: boolean }
  /** Sets agent `agent`'s registry model (`provider/id`, optionally `:thinking`); it applies when its session next starts. */
  | { kind: 'assistant.configure'; agent: string; model?: string; liveVoice?: string | null }
  /**
   * Isaac's credentials for the login page (`url`) agent `agent`'s reply `messageId` asked him to
   * sign in to: the host types them into that page in Eva's contained browser. Never logged.
   */
  | {
      kind: 'assistant.signin'
      agent: string
      messageId: string
      url: string
      username: string
      password: string
    }

/**
 * Relay's images for a reply, or why Relay would refuse them (native reply_away's GIF check, plus
 * the protocol's count and size limits, so the refusal is said here rather than nacked).
 */
export function relayImages(
  images: ReadonlyArray<{ mimeType: string; data: string }>,
): RelayImage[] | string {
  if (images.length > MAX_RELAY_IMAGES) return TOO_MANY_IMAGES
  const out: RelayImage[] = []
  for (const image of images) {
    const type = RELAY_IMAGE_TYPES.find((t) => t === image.mimeType)
    if (type === undefined) return NO_GIF
    if (image.data.length > MAX_RELAY_IMAGE_BASE64) return IMAGE_TOO_LARGE
    out.push({ mimeType: type, data: image.data })
  }
  return out
}

/** `text` (already surface-tagged) and images as the session's next turn, or a steer. */
export function replyCommand(
  sessionId: string,
  text: string,
  images: readonly RelayImage[] = [],
): RelayCommand {
  return {
    kind: 'agent.reply',
    sessionId,
    text,
    submit: true,
    ...(images.length > 0 ? { images: [...images] } : {}),
  }
}

/** An assistant turn's wait: the host may have to start the thread, or a managed lane launch, first. */
export const ASSISTANT_TURN_TIMEOUT_MS = 45_000

/**
 * Isaac's own turn to assistant `agent` (`text` already surface-tagged where it was typed), with a
 * fresh `clientId`, as the phone sends one: a managed lane that is working queues it (receipt before
 * the ack) and sends it after the current turn instead of refusing it.
 */
export function turnCommand(
  agent: string,
  text: string,
  images: readonly RelayImage[] = [],
): RelayCommand {
  return {
    kind: 'assistant.turn',
    agent,
    text,
    clientId: randomUUID(),
    ...(images.length > 0 ? { images: [...images] } : {}),
  }
}

/** Renames the session and/or switches its model and thinking level; unset fields stay. */
export function configureCommand(
  sessionId: string,
  change: { title?: string; model?: readonly [string, string]; thinking?: string },
): RelayCommand {
  return {
    kind: 'agent.configure',
    sessionId,
    ...(change.title !== undefined ? { title: change.title } : {}),
    ...(change.model !== undefined
      ? { model: { provider: change.model[0], id: change.model[1] } }
      : {}),
    ...(change.thinking !== undefined ? { thinkingLevel: change.thinking } : {}),
  }
}

export function answerCommand(
  sessionId: string,
  askId: string,
  answers: readonly RelayAnswer[],
): RelayCommand {
  return {
    kind: 'agent.ask.answer',
    sessionId,
    askId,
    results: answers.map((a) =>
      'typed' in a
        ? { id: a.id, selectedOptions: [], customInput: a.typed }
        : { id: a.id, selectedOptions: [...a.picked] },
    ),
  }
}

/**
 * Approves (`allow`) or denies a tool call. Approving says Isaac is at this Mac, in front of the
 * command, which Relay needs for a destructive one (`confirmed: desktop`, native Request::Decide).
 */
export function decideCommand(sessionId: string, approvalId: string, allow: boolean): RelayCommand {
  return allow
    ? { kind: 'agent.approve', sessionId, approvalId, confirmed: 'desktop' }
    : { kind: 'agent.deny', sessionId, approvalId }
}

/** The frame that carries `cmd` under the client-made id Relay acks it by. */
export function cmdFrame(id: string, cmd: RelayCommand): Record<string, unknown> {
  return { t: 'cmd', id, cmd }
}

export function subscribeFrame(sessionId: string): Record<string, unknown> {
  return { t: 'agent.subscribe', sessionId }
}

export function unsubscribeFrame(sessionId: string): Record<string, unknown> {
  return { t: 'agent.unsubscribe', sessionId }
}

/** Asks for `thread`'s reactions; Relay answers with its `reactions.snapshot`. */
export function reactionsGetFrame(thread: string): Record<string, unknown> {
  return { t: 'reactions.get', thread }
}

/**
 * Reacts `emoji` to bubble `message` (its reaction key) of `thread`, or takes the reaction back
 * (null). Every device gets the thread's new snapshot, this one too.
 */
export function reactionFrame(
  thread: string,
  message: string,
  emoji: string | null,
  excerpt: string,
): Record<string, unknown> {
  return emoji === null
    ? { t: 'reaction.clear', thread, message }
    : { t: 'reaction.set', thread, message, emoji, excerpt }
}

/** Asks for `thread`'s bookmarked turns; Relay answers with its `bookmarks.snapshot`. Only for a host with the "bookmarks" feature. */
export function bookmarksGetFrame(thread: string): Record<string, unknown> {
  return { t: 'bookmarks.get', thread }
}

/** Bookmarks (`on`) or unbookmarks the turn that starts at bubble `message` (its reaction key) of `thread`. */
export function bookmarkFrame(
  thread: string,
  message: string,
  on: boolean,
): Record<string, unknown> {
  return { t: 'bookmark.set', thread, message, on }
}

/** Asks for the dismissed status cards; Relay answers with `cards.dismissed`. Only for a host with the "cards.dismissed" feature. */
export function cardsGetFrame(): Record<string, unknown> {
  return { t: 'cards.get' }
}

/** Dismisses (`on`) or brings back status card `id`. */
export function cardDismissFrame(id: string, on: boolean): Record<string, unknown> {
  return { t: 'card.dismiss', id, on }
}

/** A render failure as the renderer reports it (`render.failed` IPC input). */
export interface RenderFailureReport {
  thread: string
  message: string
  kind: string
  form: string
  src: string
  error: string
}

/**
 * Tells the host media in bubble `message` of `thread` failed to show here, so the owning agent
 * can repost it. Mirrors @relay/protocol's `render.failed`; src and error are cut to its limits
 * (2048 / 300) because the host drops the socket on an oversized frame. Only for a host with the
 * "render.report" feature.
 */
export function renderFailedFrame(f: RenderFailureReport): Record<string, unknown> {
  return {
    t: 'render.failed',
    thread: f.thread,
    message: f.message,
    kind: f.kind,
    form: f.form,
    src: f.src.slice(0, 2048),
    error: f.error.slice(0, 300),
    surface: 'desktop',
  }
}

/** Asks for `thread`'s artifacts; Relay answers with its `artifacts.snapshot` (to every device). */
export function artifactsGetFrame(thread: string): Record<string, unknown> {
  return { t: 'artifacts.get', thread }
}

/** Asks for the activity list; Relay answers with its `activity.snapshot` (to every device). */
export const ACTIVITY_GET_FRAME: Record<string, unknown> = { t: 'activity.get' }

/** Asks Relay to do `action` on `thread`'s artifacts as `by`; answered by `artifacts.acted {rid}`. */
export function artifactsActFrame(
  thread: string,
  rid: string,
  by: string,
  action: ArtifactAction,
): Record<string, unknown> {
  return { t: 'artifacts.act', thread, rid, by, action }
}

/** Asks to enter the live room on `slug`; answered by `canvas.access` or `canvas.unavailable`. */
export function canvasOpenFrame(slug: string): Record<string, unknown> {
  return { t: 'canvas.open', slug }
}

/** Asks for Studio's jobs, uploads and backends; answered by `studio.state`. */
export const STUDIO_LIST_FRAME: Readonly<Record<string, unknown>> = { t: 'studio.list' }

/** One Studio op (create, quote, cancel, delete, upload, frame, refresh); answered by `studio.res {rid}`. */
export function studioReqFrame(rid: string, op: StudioOp): Record<string, unknown> {
  return { t: 'studio.req', rid, op }
}
