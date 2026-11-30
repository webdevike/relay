import { assign, fromPromise, setup } from 'xstate'

export type ReviewEvent = 'comment' | 'approve' | 'request-changes'

export interface ReviewSubmission {
  event: ReviewEvent
  body: string
}

export type ReviewFormEvent =
  | { type: 'review.open'; headSha: string | null; login: string | null }
  | { type: 'review.close' }
  | { type: 'review.submit' }
  | { type: 'review.choose'; event: ReviewEvent }
  | { type: 'review.edit'; body: string }
  | { type: 'review.posted' }

interface Context extends ReviewSubmission {
  headSha: string | null
  login: string | null
  error: string | null
}

const EMPTY: Context = { event: 'comment', body: '', error: null, headSha: null, login: null }

export function canSubmitReview({ event, body }: ReviewSubmission): boolean {
  return event === 'approve' || body.trim().length > 0
}

export const reviewSubmitMachine = setup({
  types: { context: {} as Context, events: {} as ReviewFormEvent },
  actors: {
    submit: fromPromise<void, ReviewSubmission>(() =>
      Promise.reject(new Error('Review submission is not configured.')),
    ),
  },
  guards: { hasSummary: ({ context }) => canSubmitReview(context) },
  actions: {
    posted: () => {},
    pin: assign(({ event }) =>
      event.type === 'review.open' ? { headSha: event.headSha, login: event.login } : {},
    ),
    clear: assign(() => EMPTY),
    clearError: assign({ error: null }),
    choose: assign(({ event }) =>
      event.type === 'review.choose' ? { event: event.event, error: null } : {},
    ),
    edit: assign(({ event }) =>
      event.type === 'review.edit' ? { body: event.body, error: null } : {},
    ),
  },
}).createMachine({
  id: 'reviewSubmit',
  initial: 'idle',
  context: EMPTY,
  states: {
    idle: { on: { 'review.open': { target: 'editing', actions: 'pin' } } },
    editing: {
      on: {
        'review.close': { target: 'idle', actions: 'clearError' },
        'review.choose': { actions: 'choose' },
        'review.posted': { target: 'idle', actions: ['clear', 'posted'] },
        'review.edit': { actions: 'edit' },
        'review.submit': { target: 'submitting', guard: 'hasSummary', actions: 'clearError' },
      },
    },
    submitting: {
      invoke: {
        id: 'submit',
        src: 'submit',
        input: ({ context }) => ({ event: context.event, body: context.body.trim() }),
        onDone: { target: 'idle', actions: ['clear', 'posted'] },
        onError: {
          target: 'editing',
          actions: assign({
            error: ({ event }) =>
              event.error instanceof Error ? event.error.message : String(event.error),
          }),
        },
      },
    },
  },
})
