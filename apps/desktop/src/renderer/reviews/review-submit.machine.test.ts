import { describe, expect, it, vi } from 'vitest'
import { createActor, fromPromise, waitFor } from 'xstate'
import { reviewSubmitMachine, type ReviewSubmission } from './review-submit.machine'

const OPEN = { type: 'review.open', headSha: 'a'.repeat(40), login: 'reviewer' } as const

describe('review draft', () => {
  it('retains a canceled draft and clears it only after the gate confirms it was submitted', () => {
    const posted = vi.fn()
    const actor = createActor(reviewSubmitMachine.provide({ actions: { posted } })).start()
    try {
      actor.send(OPEN)
      expect(actor.getSnapshot().context).toMatchObject({
        headSha: OPEN.headSha,
        login: OPEN.login,
      })
      expect(actor.getSnapshot().can({ type: 'review.submit' })).toBe(false)
      actor.send({ type: 'review.choose', event: 'request-changes' })
      actor.send({ type: 'review.edit', body: 'Add a test.' })
      actor.send({ type: 'review.close' })
      expect(posted).not.toHaveBeenCalled()
      actor.send({ ...OPEN, headSha: 'b'.repeat(40) })
      expect(actor.getSnapshot().context).toMatchObject({
        event: 'request-changes',
        body: 'Add a test.',
        headSha: 'b'.repeat(40),
      })
      actor.send({ type: 'review.posted' })
      expect(posted).toHaveBeenCalledOnce()
      expect(actor.getSnapshot().context).toMatchObject({
        event: 'comment',
        body: '',
        headSha: null,
      })
    } finally {
      actor.stop()
    }
  })

  it('cannot edit, cancel or send again in flight; a refusal retains the exact draft', async () => {
    // The desktop renderer targets ES2023, before Promise.withResolvers.
    let reject = (error: Error): void => {
      throw error
    }
    const promise = new Promise<void>((_, fail) => {
      reject = fail
    })
    const submit = vi.fn((_input: ReviewSubmission) => promise)
    const actor = createActor(
      reviewSubmitMachine.provide({
        actors: { submit: fromPromise<void, ReviewSubmission>(({ input }) => submit(input)) },
      }),
    ).start()
    try {
      actor.send(OPEN)
      actor.send({ type: 'review.choose', event: 'approve' })
      expect(actor.getSnapshot().can({ type: 'review.submit' })).toBe(true)
      actor.send({ type: 'review.edit', body: '  Ready.  ' })
      actor.send({ type: 'review.submit' })
      expect(actor.getSnapshot().value).toBe('submitting')
      expect(actor.getSnapshot().can({ type: 'review.submit' })).toBe(false)
      expect(actor.getSnapshot().can({ type: 'review.close' })).toBe(false)
      expect(actor.getSnapshot().can({ type: 'review.edit', body: 'changed' })).toBe(false)
      expect(submit).toHaveBeenCalledExactlyOnceWith({ event: 'approve', body: 'Ready.' })
      reject(new Error('Not submitted.'))
      await waitFor(actor, (snapshot) => snapshot.matches('editing'))
      expect(actor.getSnapshot().context).toMatchObject({
        body: '  Ready.  ',
        error: 'Not submitted.',
      })
    } finally {
      actor.stop()
    }
  })
})
