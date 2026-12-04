// The PR page's Comments tab (PLAN T5.5), grown from Reviews' Conversation: the PR body, the
// conversation comments, reviews, review (line) comments and pushes in time order, with Isaac's
// private assistant threads at their place. Images come through the shared markdown media path
// (widths kept). Reactions show who on hover; a click sets Isaac's own as desired state through the
// host gate (`react`). The box posts a comment only after the gate's confirm; the old confirmed
// `reviews.comment` only without a capable host (`prWritePath`). A message to any configured
// assistant goes to her own private session on the PR (the ticket page's routing), never to GitHub.
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react'
import { ActionIcon, Badge, UnstyledButton } from '@mantine/core'
import { Tooltip } from '../ui/Tooltip'
import { notifications } from '@mantine/notifications'
import { IconGitCommit, IconMoodPlus, IconQuote } from '@tabler/icons-react'
import type { ReviewComment, ReviewPr } from '@evaos/contract'
import { prIssueReplyParent, type PrReactionTarget } from '@relay/protocol'
import { invoke } from '../ipc'
import { RecordMarkdown } from '../tickets/RecordMarkdown'
import { LocalAnnotationSurface } from '../tickets/InlineThreads'
import { EvaPopover } from '../overlay'
import { Composer, ConfirmPost, MutationNotice, quoteOf, selectionIn } from '../tickets/Composer'
import { agentOf, assistantsIn, type Person } from '../tickets/activity-model'
import {
  AskNotices,
  AssistantReply,
  askAssistants,
  useAssistantSessions,
} from '../tickets/AssistantReply'
import { useMentionAssistants } from '../tickets/mention-assistants'
import type { MutationView } from '../tickets/use-mutation'
import { mergeTimeline } from './astra-timeline'
import { prContext } from './astra-context'
import { ago, agoPhrase } from './review-model'
import { Avatar } from './review-ui'
import { reviewStateOf } from './PrSidebar'
import { ApprovalNote } from '../tickets/ApprovalNote'
import {
  GITHUB_REACTION,
  PR_ACTIONS_STALE,
  prLoginOf,
  prWritePath,
  prDiscussionWritesOn,
  usePrWrite,
  type PrWrite,
} from './pr-write'

type Reactions = Array<{ emoji: string; users: string[] }>

export interface ReactCtx {
  me: string | null
  canReact: boolean
  write: PrWrite
  onSet: (target: PrReactionTarget, emoji: string, on: boolean) => void
}

type ReplyTarget = {
  kind: 'issueReply' | 'reviewReply'
  id: number
  author: string
  body: string
}

interface DiscussionCtx extends ReactCtx {
  replyTo: (target: ReplyTarget, quote?: string) => void
  replyBox: (target: ReplyTarget) => ReactNode
  canReply: (kind: ReplyTarget['kind']) => boolean
  focusId: string | null
}

export function ReactionChips({
  reactions,
  target,
  ctx,
}: {
  reactions: Reactions | undefined
  target: PrReactionTarget
  ctx: ReactCtx
}) {
  const [picking, setPicking] = useState(false)
  const shown = reactions ?? []
  if (shown.length === 0 && !ctx.canReact) return null
  const waiting = ctx.write.view.kind === 'committing' || ctx.write.view.kind === 'unknown'
  const mine = (emoji: string): boolean =>
    ctx.me !== null &&
    (shown
      .find((r) => r.emoji === emoji)
      ?.users.some((user) => user.toLowerCase() === ctx.me?.toLowerCase()) ??
      false)
  return (
    <div className="eva-rv-reactions" data-testid="pr-reactions">
      {shown.map((r) => (
        <Tooltip key={r.emoji} label={r.users.join(', ')} openDelay={300}>
          <UnstyledButton
            className="eva-rv-reaction"
            data-mine={mine(r.emoji) || undefined}
            aria-pressed={mine(r.emoji)}
            aria-label={`${r.emoji} ${r.users.length}`}
            disabled={waiting || !ctx.canReact || !GITHUB_REACTION[r.emoji]}
            onClick={() => ctx.onSet(target, r.emoji, !mine(r.emoji))}
            data-testid="pr-reaction"
          >
            <span>{r.emoji}</span>
            <span>{r.users.length}</span>
          </UnstyledButton>
        </Tooltip>
      ))}
      {ctx.canReact ? (
        <EvaPopover opened={picking} onChange={setPicking} position="bottom-start">
          <EvaPopover.Target>
            <ActionIcon
              variant="subtle"
              color="gray"
              size={22}
              disabled={waiting}
              aria-label="Add reaction"
              onClick={() => setPicking((p) => !p)}
              data-testid="pr-react-add"
            >
              <IconMoodPlus size={14} stroke={1.5} />
            </ActionIcon>
          </EvaPopover.Target>
          <EvaPopover.Dropdown>
            <div className="eva-rv-picker-row">
              {Object.keys(GITHUB_REACTION).map((e) => (
                <UnstyledButton
                  key={e}
                  className="eva-rv-reaction-pick"
                  aria-label={`React ${e}`}
                  onClick={() => {
                    setPicking(false)
                    ctx.onSet(target, e, !mine(e))
                  }}
                >
                  {e}
                </UnstyledButton>
              ))}
            </div>
          </EvaPopover.Dropdown>
        </EvaPopover>
      ) : null}
    </div>
  )
}

function CommentCard({
  author,
  verb,
  at,
  now,
  body,
  extra,
  onQuote,
  discussionId,
  focused,
  children,
}: {
  author: string
  verb: string
  at: number
  now: number
  body: string
  extra?: ReactNode
  onQuote?: (text: string) => void
  discussionId?: string | undefined
  focused?: boolean
  children?: ReactNode
}) {
  const content = useRef<HTMLDivElement>(null)
  return (
    <div
      className="eva-rv-comment eva-tk-comment"
      data-testid="pr-comment"
      data-discussion-id={discussionId}
      data-flash={focused || undefined}
      tabIndex={discussionId ? -1 : undefined}
    >
      <div className="eva-rv-comment-head">
        <Avatar login={author} />
        <b>{author}</b>
        <span className="eva-rv-dim">
          {verb} {agoPhrase(at, now)}
        </span>
        {extra}
        {onQuote ? (
          <ActionIcon
            variant="subtle"
            color="gray"
            aria-label="Quote comment"
            onMouseDown={(event) => event.preventDefault()}
            onClick={() => onQuote(selectionIn(content.current) ?? body)}
          >
            <IconQuote size={14} />
          </ActionIcon>
        ) : null}
      </div>
      {body.trim() ? (
        <div ref={content}>
          <RecordMarkdown text={body} />
        </div>
      ) : null}
      {children}
    </div>
  )
}

/** A review thread on a line of the diff: where, its first comment and its replies. */
function ReviewThread({
  thread,
  now,
  ctx,
}: {
  thread: ReviewComment[]
  now: number
  ctx: DiscussionCtx
}) {
  const root = thread[0]!
  const target: ReplyTarget = {
    kind: 'reviewReply',
    id: root.id,
    author: root.author,
    body: root.body,
  }
  const canReply = root.inReplyTo === null && ctx.canReply(target.kind)
  const line = root.line ?? root.originalLine
  return (
    <div className="eva-rv-rthread" data-testid="pr-review-thread">
      <div className="eva-rv-rthread-where eva-rv-mono">
        {root.path}
        {line === null ? '' : `:${line}`}
        {root.outdated ? (
          <Badge size="xs" variant="light" color="gray" ml="xs">
            Outdated
          </Badge>
        ) : null}
      </div>
      {thread.map((c) => (
        <CommentCard
          key={c.id}
          author={c.author}
          verb="commented"
          at={c.at}
          now={now}
          body={c.body}
          discussionId={`line-${c.id}`}
          focused={ctx.focusId === `line-${c.id}`}
          {...(canReply && { onQuote: (text: string) => ctx.replyTo(target, text) })}
        >
          <ReactionChips
            reactions={c.reactions}
            target={{ kind: 'reviewComment', id: c.id }}
            ctx={ctx}
          />
        </CommentCard>
      ))}
      {canReply ? ctx.replyBox(target) : null}
    </div>
  )
}

/** Review comments as threads (a reply joins its root), each at its first comment's time. */
function reviewThreadsOf(comments: readonly ReviewComment[]): ReviewComment[][] {
  const byRoot = new Map<number, ReviewComment[]>()
  for (const c of comments) {
    const id = c.inReplyTo ?? c.id
    const thread = byRoot.get(id)
    if (!thread) byRoot.set(id, [c])
    else if (c.inReplyTo === null) thread.unshift(c)
    else thread.push(c)
  }
  return [...byRoot.values()]
}

interface Item {
  at: number
  key: string
  node: ReactNode
}

function itemsOf(pr: ReviewPr, now: number, ctx: DiscussionCtx): Item[] {
  const pushes = pr.commits.map((c) => ({
    at: c.at,
    key: `c${c.oid}`,
    node: (
      <div className="eva-rv-push">
        <IconGitCommit size={13} className="eva-rv-dim" />
        <b>{c.author}</b> <span className="eva-rv-dim">pushed</span>
        <code className="eva-rv-sha">{c.oid.slice(0, 7)}</code>
        <span className="eva-rv-ellipsis">{c.headline}</span>
        <span className="eva-rv-spacer" />
        <span className="eva-rv-dim">{ago(c.at, now)}</span>
      </div>
    ),
  }))
  const childReplies = new Map<number, ReviewPr['timeline']>()
  const prior = new Set<number>()
  const roots = pr.timeline.filter((row) => {
    if (row.kind !== 'comment' || row.id === undefined) return true
    const parent = prIssueReplyParent(pr.repo, pr.number, row.body)
    const attached = parent !== null && prior.has(parent)
    prior.add(row.id)
    if (!attached) return true
    const replies = childReplies.get(parent)
    if (replies) replies.push(row)
    else childReplies.set(parent, [row])
    return false
  })
  function card(row: ReviewPr['timeline'][number]): ReactNode {
    const target: ReplyTarget | null =
      row.kind === 'comment' && row.id !== undefined
        ? { kind: 'issueReply', id: row.id, author: row.author, body: row.body }
        : null
    const canReply = target !== null && ctx.canReply(target.kind)
    const replies = target && childReplies.get(target.id)
    const id = target
      ? `issue-${target.id}`
      : row.kind === 'review' && row.nodeId
        ? `review-${row.nodeId}`
        : undefined
    return (
      <CommentCard
        author={row.author}
        verb={
          row.kind === 'review' ? reviewStateOf(row.state ?? '').label.toLowerCase() : 'commented'
        }
        at={row.at}
        now={now}
        body={row.body}
        discussionId={id}
        focused={ctx.focusId === id}
        {...(canReply && { onQuote: (text: string) => ctx.replyTo(target, text) })}
      >
        {target ? (
          <ReactionChips
            reactions={row.reactions}
            target={{ kind: 'issueComment', id: target.id }}
            ctx={ctx}
          />
        ) : null}
        {canReply ? ctx.replyBox(target) : null}
        {replies?.length ? (
          <div className="eva-rv-lreplies">
            {replies.map((reply) => (
              <div key={reply.id}>{card(reply)}</div>
            ))}
          </div>
        ) : null}
      </CommentCard>
    )
  }
  const said = roots.map((row, i) => ({
    at: row.at,
    key: `${row.kind}-${row.id ?? row.nodeId ?? i}`,
    node: card(row),
  }))
  return [...pushes, ...said].sort((a, b) => a.at - b.at)
}

/** The review (line) threads, oldest first, under their own heading after the conversation. */
function ReviewThreads({ pr, now, ctx }: { pr: ReviewPr; now: number; ctx: DiscussionCtx }) {
  const threads = reviewThreadsOf(pr.reviewComments ?? [])
  if (threads.length === 0) return null
  return (
    <section className="eva-rv-convsec" data-testid="pr-review-threads">
      <h3 className="eva-rv-sech">Review threads</h3>
      {threads.map((thread) => (
        <ReviewThread key={`r${thread[0]!.id}`} thread={thread} now={now} ctx={ctx} />
      ))}
    </section>
  )
}

/** The PR's people as the composer's @ list (GitHub logins: a mention is `@login`). */
const peopleOf = (pr: ReviewPr): Person[] =>
  pr.participants.map((l) => ({ name: l, handle: l, url: '' }))

/** Reactions come only from GitHub's authoritative read, including after a lost reply. */
export function useReactions(pr: ReviewPr, onChanged?: () => void): ReactCtx {
  const me = prLoginOf(pr)
  const write = usePrWrite(me, onChanged)
  return {
    me,
    canReact: me !== null && prDiscussionWritesOn(pr),
    write,
    onSet: (target, emoji, on) => {
      const content = GITHUB_REACTION[emoji]
      if (!content || write.view.kind === 'committing' || write.view.kind === 'unknown') return
      write.run({ kind: 'react', repo: pr.repo, number: pr.number, target, emoji: content, on })
    },
  }
}

const IDLE: MutationView = { kind: 'idle' }
const STALE: MutationView = { kind: 'refused', message: PR_ACTIONS_STALE }

/**
 * The comment box's writes, by the host's capability (`prWritePath`): the gate's post (confirmed);
 * the old confirmed path only without a capable host; refused (`stale`, Retry re-reads) when a
 * capable host's read came without its facts.
 */
function usePost(pr: ReviewPr, onPosted: (target: ReplyTarget | null) => void) {
  const [pending, setPending] = useState<{ body: string; target: ReplyTarget | null } | null>(null)
  const [readback, setReadback] = useState<{ id: number; review: boolean } | null>(null)
  const gate = usePrWrite(prLoginOf(pr), (outcome, mutation) => {
    const id = Number(
      outcome.result?.id ??
        /#(?:issuecomment-|discussion_r)(\d+)$/.exec(outcome.result?.url ?? '')?.[1],
    )
    setReadback(
      Number.isSafeInteger(id) && id > 0 ? { id, review: mutation.kind === 'reviewReply' } : null,
    )
    notifications.show({ message: 'GitHub confirmed the post.', color: 'green' })
    onPosted(pending?.target ?? null)
    setPending(null)
  })
  const [legacy, setLegacy] = useState<{ body: string; busy: boolean } | null>(null)
  const [legacyError, setLegacyError] = useState<string | null>(null)
  const [stale, setStale] = useState(false)
  const post = (body: string, target: ReplyTarget | null): void => {
    const path = prWritePath(pr)
    if (path === 'gate') {
      if (target?.kind === 'issueReply' && !pr.discussionGate) return
      setPending({ body, target })
      const ref = { repo: pr.repo, number: pr.number, body }
      gate.run(
        target ? { ...ref, kind: target.kind, commentId: target.id } : { ...ref, kind: 'comment' },
      )
    } else if (path === 'legacy' && target === null) {
      setLegacyError(null)
      setLegacy({ body, busy: false })
    } else setStale(true)
  }
  const postLegacy = async (): Promise<void> => {
    if (!legacy || legacy.busy) return
    setLegacy({ ...legacy, busy: true })
    const r = await invoke('reviews.comment', {
      repo: pr.repo,
      number: pr.number,
      body: legacy.body,
    })
    setLegacy(null)
    if (!r.ok) {
      setLegacyError(r.error.message)
      return
    }
    notifications.show({ message: 'GitHub confirmed the post.', color: 'green' })
    onPosted(null)
  }
  return {
    gate,
    legacy,
    legacyError,
    setLegacyError,
    setLegacy,
    post,
    postLegacy,
    stale,
    setStale,
    pending,
    readback,
  }
}

type Posting = ReturnType<typeof usePost>

/** The confirm before a comment posts: the gate's approval in full, or the legacy path's own words. */
function CommentConfirm({ pr, posting }: { pr: ReviewPr; posting: Posting }) {
  const v = posting.gate.view
  const legacy = posting.legacy
  const reply = posting.pending?.target != null
  return (
    <ConfirmPost
      opened={v.kind === 'confirming' || legacy !== null}
      title={reply ? 'Post this reply on GitHub?' : 'Post this comment on GitHub?'}
      text={
        v.kind === 'confirming'
          ? (v.approval.text ?? posting.pending?.body ?? '')
          : (legacy?.body ?? '')
      }
      note={
        v.kind === 'confirming' ? (
          <ApprovalNote approval={v.approval} />
        ) : (
          `Posts as you on ${pr.repo}#${pr.number}. Everyone on the PR sees it.`
        )
      }
      confirmLabel={reply ? 'Post reply' : 'Post comment'}
      busy={legacy?.busy === true}
      onConfirm={() => (legacy ? void posting.postLegacy() : posting.gate.confirm())}
      onCancel={() => (legacy ? posting.setLegacy(null) : posting.gate.cancel())}
    />
  )
}

export function PrComments({
  pr,
  now,
  onChanged,
  focusCommentId = null,
}: {
  pr: ReviewPr
  now: number
  onChanged: () => void
  focusCommentId?: string | null
}) {
  const [draft, setDraft] = useState('')
  const [reply, setReply] = useState<{ target: ReplyTarget; text: string } | null>(null)
  const composer = useRef<HTMLDivElement>(null)
  const conversation = useRef<HTMLDivElement>(null)
  const lastFocus = useRef<HTMLElement | null>(null)
  useLayoutEffect(() => {
    if (!focusCommentId) {
      lastFocus.current = null
      return
    }
    const row = [
      ...(conversation.current?.querySelectorAll<HTMLElement>('[data-discussion-id]') ?? []),
    ].find((element) => element.dataset.discussionId === focusCommentId)
    if (!row || row === lastFocus.current) return
    lastFocus.current = row
    row.scrollIntoView({ block: 'center' })
    row.focus({ preventScroll: true })
  }, [focusCommentId, pr.timeline, pr.reviewComments])
  const label = `${pr.repo.split('/')[1]}#${pr.number}`
  const assistants = useMentionAssistants()
  const { sessions, slots } = useAssistantSessions({
    url: pr.url,
    label,
    context: () => prContext(pr),
  })
  const reactions = useReactions(pr, onChanged)
  const posting = usePost(pr, (target) => {
    if (target) setReply(null)
    else setDraft('')
    onChanged()
  })
  const people = peopleOf(pr)
  const sessionOf = new Map(sessions.flatMap((s) => s.threads.map((t) => [t, s] as const)))
  const v = posting.gate.view

  const writeBusy =
    v.kind === 'preparing' ||
    v.kind === 'confirming' ||
    v.kind === 'committing' ||
    v.kind === 'unknown' ||
    posting.legacy !== null
  const busy = writeBusy || sessions.some((session) => session.sending)
  const send = (draftText: string, target: ReplyTarget | null): void => {
    const text = draftText.trim()
    if (!text || busy) return
    const named = [...new Set(assistantsIn(text, assistants).map(agentOf))]
    if (named.length === 0) return posting.post(text, target)
    // Assistant replies stay private, including the parent conversation.
    const ask = target ? `${quoteOf(`${target.author}: ${target.body}`)}${text}` : text
    void askAssistants(sessions, named, ask).then((ok) => {
      if (!ok) return
      if (target) setReply(null)
      else setDraft('')
    })
  }
  const sameTarget = (a: ReplyTarget, b: ReplyTarget): boolean => a.kind === b.kind && a.id === b.id
  const replyTo = (target: ReplyTarget, quote?: string): void => {
    if (busy) return
    setReply((prev) => ({
      target,
      text: `${prev && sameTarget(prev.target, target) ? prev.text : ''}${quote ? quoteOf(quote) : ''}`,
    }))
  }
  const ctx: DiscussionCtx = {
    ...reactions,
    focusId: focusCommentId,
    canReply: (kind) =>
      prDiscussionWritesOn(pr) && (kind === 'reviewReply' || pr.discussionGate === true),
    replyTo,
    replyBox: (target) => {
      if (!reply || !sameTarget(reply.target, target))
        return (
          <UnstyledButton
            className="eva-tk-replyopen"
            onClick={() => replyTo(target)}
            disabled={busy}
            data-testid="pr-reply"
          >
            Leave a reply...
          </UnstyledButton>
        )
      return (
        <div className="eva-rv-lreplies">
          <Composer
            value={reply.text}
            onChange={(text) => setReply({ target, text })}
            people={people}
            placeholder={`Reply to ${target.author}. Type @Astra to ask privately.`}
            target={
              target.kind === 'issueReply'
                ? `posts on ${label} with a link to this comment`
                : `replies to this GitHub review thread on ${label}`
            }
            busy={busy}
            autoFocus
            onSend={() => send(reply.text, target)}
            onCancel={() => {
              if (!writeBusy) setReply(null)
            }}
            testid="pr-reply-box"
          />
          {posting.pending?.target && sameTarget(posting.pending.target, target) ? (
            <MutationNotice view={v} onRetry={posting.gate.retry} onDismiss={posting.gate.cancel} />
          ) : null}
        </div>
      )
    },
  }
  const pendingTarget = posting.pending?.target
  const replyHasNotice =
    pendingTarget &&
    reply &&
    sameTarget(reply.target, pendingTarget) &&
    ctx.canReply(pendingTarget.kind) &&
    (pendingTarget.kind === 'issueReply'
      ? pr.timeline.some((comment) => comment.kind === 'comment' && comment.id === pendingTarget.id)
      : pr.reviewComments?.some(
          (comment) => comment.inReplyTo === null && comment.id === pendingTarget.id,
        ))
  const readback = posting.readback
  const awaitingReadback =
    readback &&
    !(readback.review ? pr.reviewComments : pr.timeline)?.some((c) => c.id === readback.id)

  return (
    <>
      {slots}
      <div className="eva-rv-scroll">
        <div ref={conversation} className="eva-rv-conv" data-testid="review-conversation">
          <h3 className="eva-rv-sech">Conversation</h3>
          <CommentCard
            author={pr.author.login}
            verb="opened this"
            at={pr.createdAt}
            now={now}
            body=""
          >
            <LocalAnnotationSurface
              scope={`${pr.url}:${prLoginOf(pr) ?? 'local'}#description`}
              localAuthor={prLoginOf(pr) ?? 'You'}
              text={pr.body}
              testid="pr-body"
              onQuote={(text) => {
                if (busy) return
                setDraft((draft) => `${draft}${quoteOf(text)}`)
                composer.current?.querySelector('textarea')?.focus()
              }}
            >
              <div className="eva-rv-body">
                {pr.body.trim() ? (
                  <RecordMarkdown text={pr.body} />
                ) : (
                  <span className="eva-rv-dim">No description.</span>
                )}
              </div>
            </LocalAnnotationSurface>
            <ReactionChips reactions={pr.bodyReactions} target={{ kind: 'prBody' }} ctx={ctx} />
          </CommentCard>
          <div className="eva-rv-timeline">
            {mergeTimeline(itemsOf(pr, now, ctx), (i) => i.at, [...sessionOf.keys()]).map((e) => {
              if (e.kind === 'comment') return <div key={e.item.key}>{e.item.node}</div>
              const session = sessionOf.get(e.thread)!
              return (
                <AssistantReply
                  key={`${session.agent}-${e.thread.id}`}
                  session={session}
                  thread={e.thread}
                  now={now}
                  me="Isaac"
                  look="pr"
                />
              )
            })}
          </div>
          <ReviewThreads pr={pr} now={now} ctx={ctx} />
        </div>
      </div>
      <div className="eva-rv-composer" ref={composer}>
        <Composer
          value={draft}
          onChange={setDraft}
          people={people}
          placeholder="Leave a comment. Type @Astra to ask Astra privately."
          target={
            prWritePath(pr) === 'unavailable'
              ? 'posting needs a fresh read from Relay Host'
              : `posts on ${label} as you`
          }
          busy={busy}
          onSend={() => send(draft, null)}
          testid="review-composer"
          author={{ name: pr.actions?.viewerLogin ?? 'You', avatarUrl: null }}
        />
        {prWritePath(pr) === 'unavailable' ? (
          <p className="eva-rv-dim">
            Posting to GitHub needs a fresh pull request read from Relay Host.
          </p>
        ) : null}
        {!replyHasNotice ? (
          <MutationNotice view={v} onRetry={posting.gate.retry} onDismiss={posting.gate.cancel} />
        ) : null}
        <MutationNotice
          view={reactions.write.view}
          onRetry={reactions.write.retry}
          onDismiss={reactions.write.cancel}
        />
        {posting.legacyError ? (
          <MutationNotice
            view={{ kind: 'failed', message: posting.legacyError }}
            onRetry={() => posting.post(draft.trim(), null)}
            onDismiss={() => posting.setLegacyError(null)}
          />
        ) : null}
        {awaitingReadback ? (
          <div role="status" className="eva-tk-notice">
            GitHub confirmed the post. Waiting for it to appear in this discussion.
            <UnstyledButton onClick={onChanged}>Refresh discussion</UnstyledButton>
          </div>
        ) : null}
        <MutationNotice
          view={posting.stale ? STALE : IDLE}
          onRetry={() => {
            posting.setStale(false)
            onChanged()
          }}
          onDismiss={() => posting.setStale(false)}
        />
        <AskNotices sessions={sessions} />
      </div>
      <CommentConfirm pr={pr} posting={posting} />
    </>
  )
}
