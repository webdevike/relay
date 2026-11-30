import { Button, Loader } from '@mantine/core'
import { useReviewPr } from '../reviews/use-review-pr'
import { PrView } from '../reviews/PrView'
import type { LinkedPr, LinkedTicket } from '../reviews/PrSidebar'
import type { TicketPrRef } from './ticket-place'
import '../reviews/reviews.css'

export function TicketPrPage({
  pr,
  ticket,
  relatedPrs,
  onTicket,
  now,
  focusCommentId,
}: {
  pr: TicketPrRef
  /** The Linear ticket the page is for; null on a work item's page. */
  ticket: LinkedTicket | null
  relatedPrs?: readonly LinkedPr[]
  onTicket?: () => void
  focusCommentId?: string | null
  now: number
}) {
  const { data: current, error: problem, load } = useReviewPr(pr)
  const { repo, number } = pr
  if (!current)
    return (
      <div
        className="eva-tk-dim eva-tk-loading eva-rv-pr-loading"
        data-testid="ticket-pr-loading"
        role="status"
      >
        {problem ? (
          <>
            <span>
              Couldn't load {repo}#{number}: {problem}
            </span>
            <Button size="xs" variant="default" onClick={() => void load()}>
              Retry
            </Button>
          </>
        ) : (
          <>
            <Loader size={14} /> Loading the pull request...
          </>
        )}
      </div>
    )
  return (
    <div className="eva-tk-pr eva-rv" data-testid="ticket-pr-page">
      <PrView
        key={current.key}
        pr={current.pr}
        fetchedAt={current.at}
        now={now}
        onRefresh={() => void load()}
        onReload={load}
        refreshError={problem}
        ticket={ticket}
        relatedPrs={relatedPrs}
        onTicket={onTicket}
        focusCommentId={focusCommentId ?? null}
      />
    </div>
  )
}
