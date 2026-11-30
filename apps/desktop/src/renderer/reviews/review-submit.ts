import { useMachine } from '@xstate/react'
import { fromPromise } from 'xstate'
import { notifications } from '@mantine/notifications'
import type { ReviewPr } from '@evaos/contract'
import { invoke } from '../ipc'
import { reviewSubmitMachine, type ReviewSubmission } from './review-submit.machine'

export function useReviewSubmission(pr: Pick<ReviewPr, 'repo' | 'number'>, onPosted: () => void) {
  return useMachine(
    reviewSubmitMachine.provide({
      actors: {
        submit: fromPromise<void, ReviewSubmission>(async ({ input }) => {
          const result = await invoke('reviews.review', {
            repo: pr.repo,
            number: pr.number,
            ...input,
          })
          if (!result.ok) throw new Error(result.error.message)
          if (!result.value.ok) throw new Error('GitHub did not confirm the review.')
        }),
      },
      actions: {
        posted: () => {
          notifications.show({ message: 'Review submitted on GitHub.', color: 'green' })
          onPosted()
        },
      },
    }),
  )
}
