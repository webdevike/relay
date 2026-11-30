import { useMemo, useState } from 'react'
import { SegmentedControl } from '@mantine/core'
import {
  IconGitCommit,
  IconGitPullRequest,
  IconMessageCircle,
  IconEdit,
  IconGitMerge,
} from '@tabler/icons-react'
import type { ReviewPr } from '@evaos/contract'
import { openLink } from '../navigation/open-link'
import { RecordMarkdown } from '../tickets/RecordMarkdown'
import { agoPhrase } from './review-model'
import { reviewStateOf } from './PrSidebar'
import { Avatar } from './review-ui'

type Filter = 'all' | 'commits' | 'discussion'

type Entry =
  | { kind: 'opened' | 'updated' | 'merged' | 'closed'; at: number }
  | ({ kind: 'commit' } & ReviewPr['commits'][number])
  | ReviewPr['timeline'][number]

function eventsOf(pr: ReviewPr): Entry[] {
  const events: Entry[] = [
    { kind: 'opened', at: pr.createdAt },
    ...pr.commits.map((commit) => ({ ...commit, kind: 'commit' as const })),
    ...pr.timeline,
  ]
  const knownReviews = new Set(
    pr.timeline
      .filter((event) => event.kind === 'review')
      .map((event) => `${event.author}:${event.state}:${event.at}`),
  )
  for (const review of pr.actions?.reviews ?? []) {
    if (!knownReviews.has(`${review.login}:${review.state}:${review.at}`))
      events.push({
        kind: 'review',
        at: review.at,
        author: review.login,
        body: '',
        state: review.state,
      })
  }
  const latest = events.reduce((at, e) => Math.max(at, e.at), pr.createdAt)
  // updatedAt is not a merge/close timestamp. Keep the terminal state separate from dated history.
  if (pr.updatedAt > latest) events.push({ kind: 'updated', at: pr.updatedAt })
  events.sort((a, b) => a.at - b.at)
  if (pr.state === 'MERGED' || pr.state === 'CLOSED')
    events.push({ kind: pr.state === 'MERGED' ? 'merged' : 'closed', at: 0 })
  return events
}

function describeReview(state: string | null): string {
  if (state === 'APPROVED') return 'approved the changes'
  if (state === 'CHANGES_REQUESTED') return 'requested changes'
  return 'submitted a review'
}

export function PrTimeline({ pr, now }: { pr: ReviewPr; now: number }) {
  const [filter, setFilter] = useState<Filter>('all')
  const events = useMemo(() => eventsOf(pr), [pr])
  const visible = events.filter(
    (e) =>
      filter === 'all' ||
      (filter === 'commits' ? e.kind === 'commit' : e.kind === 'comment' || e.kind === 'review'),
  )
  return (
    <div className="eva-rv-scroll" data-testid="review-timeline">
      <div className="eva-rv-timeline">
        <header>
          <h2 className="eva-rv-title">Timeline</h2>
          <SegmentedControl
            aria-label="Filter timeline"
            size="xs"
            value={filter}
            onChange={(value) => setFilter(value as Filter)}
            data={[
              { value: 'all', label: 'All activity' },
              { value: 'commits', label: 'Commits' },
              { value: 'discussion', label: 'Discussion' },
            ]}
          />
        </header>
        {visible.length === 0 ? <p className="eva-rv-dim">No {filter} to show.</p> : null}
        <ol>
          {visible.map((e, i) => {
            const Glyph =
              e.kind === 'commit'
                ? IconGitCommit
                : e.kind === 'comment' || e.kind === 'review'
                  ? IconMessageCircle
                  : e.kind === 'updated'
                    ? IconEdit
                    : e.kind === 'merged'
                      ? IconGitMerge
                      : IconGitPullRequest
            return (
              <li
                key={e.kind === 'commit' ? e.oid : `${e.kind}:${e.at}:${i}`}
                data-testid="review-timeline-event"
                data-kind={e.kind}
              >
                <Glyph size={15} className="eva-rv-timeline-icon" aria-hidden />
                <div>
                  <div className="eva-rv-prow eva-rv-timeline-meta">
                    {'author' in e ? (
                      <>
                        <Avatar login={e.author} />
                        <b>{e.author}</b>
                      </>
                    ) : null}
                    {e.kind === 'opened' ? (
                      <>
                        <Avatar login={pr.author.login} />
                        <b>{pr.author.login}</b> opened this pull request
                      </>
                    ) : null}
                    {e.kind === 'updated' ? 'Pull request updated' : null}
                    {e.kind === 'merged' ? (
                      <>
                        Merged into <code>{pr.base}</code>
                      </>
                    ) : null}
                    {e.kind === 'closed' ? 'Closed without merging' : null}
                    {e.kind === 'commit' ? (
                      <>
                        committed{' '}
                        <button
                          type="button"
                          className="eva-rv-timeline-link"
                          onClick={() =>
                            openLink(`${pr.url}/commits/${encodeURIComponent(e.oid)}`, {
                              reviews: false,
                            })
                          }
                        >
                          {e.oid.slice(0, 7)}
                        </button>
                      </>
                    ) : null}
                    {e.kind === 'comment' ? 'commented' : null}
                    {e.kind === 'review' ? describeReview(e.state) : null}
                    {e.kind === 'review' && e.state ? (
                      <span className="eva-rv-pill" data-tone={reviewStateOf(e.state).tone}>
                        {reviewStateOf(e.state).label}
                      </span>
                    ) : null}
                    {e.at > 0 ? (
                      <time
                        className="eva-rv-dim"
                        dateTime={new Date(e.at).toISOString()}
                        title={new Date(e.at).toLocaleString()}
                      >
                        {agoPhrase(e.at, now)}
                      </time>
                    ) : null}
                  </div>
                  {e.kind === 'commit' ? (
                    <div className="eva-rv-timeline-text">{e.headline}</div>
                  ) : null}
                  {'body' in e && e.body.trim() ? (
                    <div className="eva-rv-timeline-text">
                      <RecordMarkdown text={e.body} />
                    </div>
                  ) : null}
                </div>
              </li>
            )
          })}
        </ol>
      </div>
    </div>
  )
}
