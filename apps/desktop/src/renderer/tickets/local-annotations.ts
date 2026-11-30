import { useState } from 'react'
import { z } from 'zod'
import type { InlineDraft } from './InlineThreads'

const Comment = z.object({
  id: z.string().min(1),
  body: z.string(),
  author: z.string().min(1).catch('You').default('You'),
  at: z.number().finite().nullable().catch(null).default(null),
  editedAt: z.number().finite().nullable().catch(null).default(null),
  reactions: z
    .array(z.string().min(1))
    .refine((emojis) => emojis.every((emoji, i) => emojis.indexOf(emoji) === i))
    .catch([])
    .default([]),
})
const StoredThread = z.object({
  local: z.literal(true),
  root: Comment.extend({
    quotedText: z.string(),
    anchor: z.object({ prefix: z.string(), suffix: z.string() }),
    resolvedAt: z.number().finite().nullable().catch(null).default(null),
  }),
  replies: z.array(z.unknown()).catch([]).default([]),
})

export type LocalAnnotationComment = z.output<typeof Comment>
export type LocalAnnotation = Omit<z.output<typeof StoredThread>, 'replies'> & {
  replies: LocalAnnotationComment[]
}

export interface LocalAnnotationWrites {
  notes: LocalAnnotation[]
  add(selection: InlineDraft, body: string): void
  reply(rootId: string, body: string): void
  edit(rootId: string, id: string, body: string): void
  react(rootId: string, id: string, emoji: string, on: boolean): void
  resolve(rootId: string, on: boolean): void
  remove(rootId: string): void
  removeReply(rootId: string, id: string): void
}

/** Old notes are already roots. Missing metadata is unknown, not outsourced to a provider. */
export function parseLocalAnnotations(raw: string | null): LocalAnnotation[] {
  let parsed: unknown
  try {
    parsed = raw === null ? [] : JSON.parse(raw)
  } catch {
    return []
  }
  if (!Array.isArray(parsed)) return []
  const notes: LocalAnnotation[] = []
  const seen = new Set<string>()
  for (const candidate of parsed) {
    const thread = StoredThread.safeParse(candidate)
    if (!thread.success || seen.has(thread.data.root.id)) continue
    const { root } = thread.data
    seen.add(root.id)
    const replies: LocalAnnotationComment[] = []
    for (const candidateReply of thread.data.replies) {
      const reply = Comment.safeParse(candidateReply)
      if (!reply.success || seen.has(reply.data.id)) continue
      seen.add(reply.data.id)
      replies.push(reply.data)
    }
    notes.push({ local: true, root, replies })
  }
  return notes
}

/** Device-only discussion. Storage is the source of truth and is never written through IPC. */
export function useLocalAnnotations(scope: string, author: string): LocalAnnotationWrites {
  const key = `eva-inline-notes:v1:${scope}`
  const [notes, setNotes] = useState(() => {
    try {
      return parseLocalAnnotations(localStorage.getItem(key))
    } catch {
      return []
    }
  })
  const save = (change: (previous: LocalAnnotation[]) => LocalAnnotation[]): void => {
    const next = change(parseLocalAnnotations(localStorage.getItem(key)))
    localStorage.setItem(key, JSON.stringify(next))
    setNotes(next)
  }
  const newComment = (body: string): LocalAnnotationComment => ({
    id: `local-${crypto.randomUUID()}`,
    body,
    author,
    at: Date.now(),
    editedAt: null,
    reactions: [],
  })
  const update = (rootId: string, change: (thread: LocalAnnotation) => LocalAnnotation): void => {
    save((previous) => {
      const i = previous.findIndex((thread) => thread.root.id === rootId)
      const thread = previous[i]
      if (!thread) throw new Error('This local thread no longer exists.')
      previous[i] = change(thread)
      return previous
    })
  }
  const updateComment = (
    rootId: string,
    id: string,
    change: (comment: LocalAnnotationComment) => LocalAnnotationComment,
  ): void =>
    update(rootId, (thread) => {
      if (thread.root.id === id)
        return { ...thread, root: { ...thread.root, ...change(thread.root) } }
      const i = thread.replies.findIndex((reply) => reply.id === id)
      const reply = thread.replies[i]
      if (!reply) throw new Error('This local reply no longer exists.')
      thread.replies[i] = change(reply)
      return thread
    })
  return {
    notes,
    add: (selection: InlineDraft, body: string) =>
      save((previous) => [
        ...previous,
        {
          local: true,
          root: {
            ...newComment(body),
            quotedText: selection.quote,
            anchor: selection.anchor,
            resolvedAt: null,
          },
          replies: [],
        },
      ]),
    reply: (rootId: string, body: string) =>
      update(rootId, (thread) => {
        if (thread.root.resolvedAt !== null) throw new Error('Reopen this local thread to reply.')
        return { ...thread, replies: [...thread.replies, newComment(body)] }
      }),
    edit: (rootId: string, id: string, body: string) =>
      updateComment(rootId, id, (comment) => ({
        ...comment,
        body,
        editedAt: Date.now(),
      })),
    react: (rootId: string, id: string, emoji: string, on: boolean) =>
      updateComment(rootId, id, (comment) => ({
        ...comment,
        reactions: on
          ? comment.reactions.includes(emoji)
            ? comment.reactions
            : [...comment.reactions, emoji]
          : comment.reactions.filter((reaction) => reaction !== emoji),
      })),
    resolve: (rootId: string, on: boolean) =>
      update(rootId, (thread) => ({
        ...thread,
        root: { ...thread.root, resolvedAt: on ? Date.now() : null },
      })),
    remove: (rootId: string) =>
      save((previous) => previous.filter((thread) => thread.root.id !== rootId)),
    removeReply: (rootId: string, id: string) =>
      update(rootId, (thread) => ({
        ...thread,
        replies: thread.replies.filter((reply) => reply.id !== id),
      })),
  }
}
