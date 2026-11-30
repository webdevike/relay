import { useEffect, useState } from 'react'
import { Button } from '@mantine/core'
import { notifications } from '@mantine/notifications'
import type { SlackRow } from '@evaos/contract'
import type { Place } from '@evaos/shell-core'
import { invoke } from '../ipc'
import { useReplacePlace } from '../pages/place-host'
import { ticketPlace } from '../tickets/ticket-place'
import { SlackDetail } from './SlackDetail'
import { ReviewsList } from './ReviewsList'
import { PrView } from './PrView'
import { nextAfter, queueGroups } from './review-model'
import { fail } from './review-ui'
import { loadQueue, reviewsStore, useReviews, useReviewsSurface } from './reviews-store'
import { useReviewPr } from './use-review-pr'
import './reviews.css'

/**
 * Marks an item Done on the host and in the store; null (after a toast) when it fails. Shared by
 * the page and the places that show one item.
 */
export async function markDone(
  url: string,
  updatedAt: number,
): Promise<Record<string, number> | null> {
  const r = await invoke('reviews.done', { url, updatedAt, done: true })
  if (!r.ok) {
    fail("Couldn't mark it done", r.error.message)
    return null
  }
  reviewsStore.setState((s) => ({
    doneLocal: r.value,
    queue: s.queue ? { ...s.queue, done: r.value } : s.queue,
  }))
  return r.value
}

/**
 * A Linear issue a link asked Reviews to open goes on to its ticket page, in this page's own tab
 * (the Board's ticket page is the one Linear ticket view).
 */
function useTicketAsk(): void {
  const ask = useReviews((s) => s.ticketAsk)
  const replace = useReplacePlace()
  useEffect(() => {
    if (!ask || reviewsStore.getState().ticketAsk !== ask) return
    reviewsStore.setState({ ticketAsk: null })
    replace(ticketPlace(ask.key))
  }, [ask, replace])
}

/** Reviews: the pull request or Slack thread picked in the queue. */
export function ReviewsPage(_: { place: Place }) {
  useReviewsSurface()
  useTicketAsk()
  const queue = useReviews((s) => s.queue)
  const error = useReviews((s) => s.error)
  const view = useReviews((s) => s.view)
  const selected = useReviews((s) => s.selected)
  const thread = useReviews((s) => s.thread)
  const slack = useReviews((s) => s.slack)
  const { data: pr, error: prError, load: loadPr } = useReviewPr(selected)
  const [now, setNow] = useState(Date.now())

  useEffect(() => {
    const t = setInterval(() => setNow(Date.now()), 15_000)
    return () => clearInterval(t)
  }, [])

  const done = async (): Promise<void> => {
    if (!queue || !pr || !selected) return
    if (!(await markDone(pr.pr.url, Math.max(selected.updatedAt, pr.pr.updatedAt)))) return
    const next = nextAfter(queueGroups(reviewsStore.getState().queue ?? queue, view), pr.key)
    reviewsStore.setState({ selected: next })
    notifications.show({ message: `Done: ${pr.pr.title}`, color: 'green' })
  }

  // Done holds a thread back until someone writes in it again.
  const doneThread = async (row: SlackRow): Promise<void> => {
    const marks = await markDone(row.url, row.updatedAt)
    if (!marks) return
    const rows = slack.queue?.rows ?? []
    const at = rows.findIndex((x) => x.url === row.url)
    const rest = rows.filter((x) => x.url !== row.url && !(marks[x.url]! >= x.updatedAt))
    reviewsStore.setState({ thread: rest[Math.min(Math.max(at, 0), rest.length - 1)] ?? null })
    notifications.show({ message: `Done: ${row.channelName}`, color: 'green' })
  }

  return (
    <div className="eva-rv" data-testid="reviews-page">
      {thread ? (
        <SlackDetail
          key={thread.url}
          row={thread}
          now={now}
          onBack={() => reviewsStore.setState({ thread: null })}
          onDone={() => void doneThread(thread)}
        />
      ) : error ? (
        <div className="eva-rv-placeholder eva-rv-error">Couldn't read GitHub: {error}</div>
      ) : pr ? (
        <PrView
          key={pr.key}
          pr={pr.pr}
          fetchedAt={pr.at}
          now={now}
          onBack={() => {
            reviewsStore.setState({ selected: null })
          }}
          onRefresh={() => {
            void loadPr()
            void loadQueue(true)
          }}
          onReload={loadPr}
          refreshError={prError}
          onDone={() => void done()}
        />
      ) : selected ? (
        <div className="eva-rv-placeholder eva-rv-dim eva-rv-pr-loading" role="status">
          {prError ? (
            <>
              <span>Couldn't load the pull request: {prError}</span>
              <Button size="xs" variant="default" onClick={() => void loadPr()}>
                Retry
              </Button>
            </>
          ) : (
            'Loading the pull request...'
          )}
        </div>
      ) : (
        <ReviewsList variant="page" />
      )}
    </div>
  )
}
