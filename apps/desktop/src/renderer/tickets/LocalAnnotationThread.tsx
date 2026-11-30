import { useState } from 'react'
import { ActionIcon, Badge, Button, Textarea } from '@mantine/core'
import { IconPencil, IconTrash } from '@tabler/icons-react'
import { agoPhrase } from '../reviews/review-model'
import { Reactions } from './Reactions'
import type {
  LocalAnnotation,
  LocalAnnotationComment,
  LocalAnnotationWrites,
} from './local-annotations'

const DEVICE_ACTOR = { id: 'this-device', name: 'You on this device', avatarUrl: null }
const DEVICE_ONLY = 'Only on this device. Nothing is posted.'

export function LocalTextEditor({
  label,
  initial = '',
  textareaId,
  saveLabel,
  saveId,
  onSave,
  onCancel,
  autoFocus,
}: {
  label: string
  initial?: string
  textareaId: string
  saveLabel: string
  saveId: string
  onSave: (text: string) => boolean
  onCancel?: () => void
  autoFocus?: boolean
}) {
  const [body, setBody] = useState(initial)
  const text = body.trim()
  return (
    <form
      className="eva-tk-inline-draft"
      onSubmit={(event) => {
        event.preventDefault()
        if (text && text !== initial && onSave(text)) setBody(initial)
      }}
    >
      <Textarea
        value={body}
        onChange={(event) => setBody(event.currentTarget.value)}
        label={label}
        description={DEVICE_ONLY}
        data-testid={textareaId}
        autoFocus={autoFocus}
        autosize
      />
      <div className="eva-tk-local-actions">
        <Button
          type="submit"
          size="compact-sm"
          disabled={!text || text === initial}
          data-testid={saveId}
        >
          {saveLabel}
        </Button>
        {onCancel ? (
          <Button type="button" variant="subtle" size="compact-sm" onClick={onCancel}>
            Cancel
          </Button>
        ) : null}
      </div>
    </form>
  )
}

function LocalComment({
  comment,
  isRoot,
  now,
  onReact,
  onEdit,
  onDelete,
}: {
  comment: LocalAnnotationComment
  isRoot: boolean
  now: number
  onReact: (emoji: string, on: boolean) => void
  onEdit: (body: string) => boolean
  onDelete: () => void
}) {
  const [editing, setEditing] = useState(false)
  return (
    <article className="eva-tk-local-comment" data-testid="local-annotation-comment">
      <div className="eva-tk-local-actions">
        <strong>{comment.author}</strong>
        {comment.at !== null ? (
          <span className="eva-rv-dim">{agoPhrase(comment.at, now)}</span>
        ) : null}
        {comment.editedAt !== null ? <span className="eva-rv-dim">(edited)</span> : null}
        <span className="eva-rv-spacer" />
        <ActionIcon
          type="button"
          size="sm"
          variant="subtle"
          aria-label={isRoot ? 'Edit local annotation' : 'Edit local reply'}
          onClick={() => setEditing(true)}
        >
          <IconPencil size={14} />
        </ActionIcon>
        {!isRoot ? (
          <ActionIcon
            type="button"
            size="sm"
            variant="subtle"
            aria-label="Delete local reply"
            onClick={onDelete}
          >
            <IconTrash size={14} />
          </ActionIcon>
        ) : null}
      </div>
      {editing ? (
        <LocalTextEditor
          label={isRoot ? 'Edit annotation' : 'Edit reply'}
          initial={comment.body}
          textareaId="inline-local-edit"
          saveLabel="Save edit"
          saveId="inline-local-save-edit"
          onCancel={() => setEditing(false)}
          onSave={(body) => {
            const saved = onEdit(body)
            if (saved) setEditing(false)
            return saved
          }}
          autoFocus
        />
      ) : (
        <div className="eva-tk-inline-preview">{comment.body}</div>
      )}
      <Reactions
        reactions={comment.reactions.map((emoji) => ({ emoji, users: [DEVICE_ACTOR] }))}
        meId={DEVICE_ACTOR.id}
        canReact
        onSet={onReact}
      />
    </article>
  )
}

export function LocalAnnotationThread({
  thread,
  writes,
}: {
  thread: LocalAnnotation
  writes: LocalAnnotationWrites
}) {
  const [error, setError] = useState<string | null>(null)
  const { root } = thread
  const resolved = root.resolvedAt !== null
  const now = Date.now()
  const save = (write: () => void): boolean => {
    try {
      write()
      setError(null)
      return true
    } catch {
      setError('Could not save this change on this device.')
      return false
    }
  }
  return (
    <section
      className="eva-tk-inline-draft"
      data-testid="local-annotation-thread"
      aria-label="Local annotation thread"
    >
      <div className="eva-tk-local-actions">
        <strong>Local annotation</strong>
        {resolved ? (
          <Badge size="xs" color="gray" variant="light">
            Resolved
          </Badge>
        ) : null}
        <span className="eva-rv-spacer" />
        <Button
          type="button"
          size="compact-xs"
          variant="subtle"
          onClick={() => save(() => writes.resolve(root.id, !resolved))}
        >
          {resolved ? 'Reopen local thread' : 'Resolve local thread'}
        </Button>
      </div>
      <div className="eva-rv-dim eva-rv-small">{DEVICE_ONLY}</div>
      <blockquote className="eva-tk-quoted">{root.quotedText}</blockquote>
      {[root, ...thread.replies].map((comment) => (
        <LocalComment
          key={comment.id}
          comment={comment}
          isRoot={comment.id === root.id}
          now={now}
          onReact={(emoji, on) => {
            save(() => writes.react(root.id, comment.id, emoji, on))
          }}
          onEdit={(body) => save(() => writes.edit(root.id, comment.id, body))}
          onDelete={() => {
            save(() => writes.removeReply(root.id, comment.id))
          }}
        />
      ))}
      {!resolved ? (
        <LocalTextEditor
          label="Local reply"
          textareaId="inline-local-reply"
          saveLabel="Save local reply"
          saveId="inline-local-save-reply"
          onSave={(body) => save(() => writes.reply(root.id, body))}
        />
      ) : null}
      {error ? <div role="alert">{error}</div> : null}
    </section>
  )
}
