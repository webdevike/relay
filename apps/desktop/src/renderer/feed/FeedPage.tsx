import { useEffect, useRef, useState } from 'react'
import { ActionIcon, Avatar, Button, Tooltip } from '@mantine/core'
import {
  IconBookmark,
  IconBookmarkFilled,
  IconExternalLink,
  IconHeart,
  IconHeartFilled,
  IconRefresh,
  IconX,
} from '@tabler/icons-react'
import type { FeedItemDto } from '@evaos/contract'
import { feedVideoAspect } from '@relay/protocol'
import type { Place } from '@evaos/shell-core'
import { openLink } from '../navigation/open-link'
import { registerReloader } from '../reload/reload'
import { loadFeed, refreshFeed, signalItem, useFeed } from './feed-store'
import './feed.css'

function ago(ts: number): string {
  const m = Math.max(0, Math.round((Date.now() - ts) / 60000))
  if (m < 60) return `${Math.max(m, 1)}m`
  if (m < 60 * 24) return `${Math.round(m / 60)}h`
  return `${Math.round(m / 1440)}d`
}

/** A post's author: the X handle (`@a` or `@a reposted @b`), else the source. */
function authorOf(item: FeedItemDto): string {
  return item.source === 'X' ? item.title : item.source
}

/**
 * An inline video, X style: poster first, plays muted once half of it is on screen and pauses when
 * it scrolls away; a click unmutes a muted video, else plays or pauses it. X videos come through
 * main's `relay-media://feed-video/` stream (never video.twimg.com).
 */
function FeedVideo({ item, src }: { item: FeedItemDto; src: string }) {
  const ref = useRef<HTMLVideoElement>(null)
  useEffect(() => {
    const el = ref.current
    if (!el) return
    const seen = new IntersectionObserver(
      ([entry]) => {
        if (entry && entry.intersectionRatio >= 0.5) void el.play().catch(() => {})
        else el.pause()
      },
      { threshold: [0, 0.5] },
    )
    seen.observe(el)
    return () => seen.disconnect()
  }, [])
  return (
    <video
      ref={ref}
      className="eva-feed-video"
      style={{ aspectRatio: feedVideoAspect(src) ?? 16 / 9 }}
      data-testid="feed-video"
      src={src}
      poster={item.image}
      aria-label={`Video: ${authorOf(item)}`}
      controls
      muted
      loop
      playsInline
      preload="none"
      onClick={(e) => {
        const el = e.currentTarget
        e.preventDefault()
        if (el.muted && !el.paused) el.muted = false
        else if (el.paused) void el.play().catch(() => {})
        else el.pause()
      }}
    />
  )
}

function Media({ item }: { item: FeedItemDto }) {
  if (item.video) {
    return (
      <div className="eva-feed-media">
        <FeedVideo item={item} src={item.video} />
      </div>
    )
  }
  if (!item.image) return null
  return (
    <button
      type="button"
      className="eva-feed-media"
      aria-label={`Open ${item.title}`}
      onClick={() => openLink(item.url, { reviews: false })}
    >
      <img src={item.image} alt="" loading="lazy" referrerPolicy="no-referrer" />
    </button>
  )
}

function FeedPost({ item }: { item: FeedItemDto }) {
  const action = useFeed((s) => s.acted[item.id])
  const author = authorOf(item)
  const isX = item.source === 'X'
  return (
    <article className="eva-feed-post" data-testid="feed-card">
      <Avatar className="eva-feed-avatar" name={author} color="initials" radius="xl" size={40}>
        {author.replace(/^@/, '').charAt(0).toUpperCase()}
      </Avatar>
      <div className="eva-feed-body">
        <header className="eva-feed-line">
          <button
            type="button"
            className="eva-feed-author"
            onClick={() => openLink(item.url, { reviews: false })}
          >
            {author}
          </button>
          {isX && <span>X</span>}
          <span aria-hidden>·</span>
          <span>{ago(item.ts)}</span>
          {item.meta && (
            <>
              <span aria-hidden>·</span>
              <span className="eva-feed-popularity">{item.meta}</span>
            </>
          )}
          {item.tag && <span className="eva-feed-tag">{item.tag}</span>}
          {item.process && <span className="eva-feed-tag eva-feed-process">process</span>}
        </header>
        {!isX && <p className="eva-feed-title">{item.title}</p>}
        {item.why && <p className={isX ? 'eva-feed-text' : 'eva-feed-why'}>{item.why}</p>}
        <Media item={item} />
        <footer className="eva-feed-actions">
          <Tooltip label="Like">
            <ActionIcon
              variant="subtle"
              color={action === 'like' ? 'red' : 'gray'}
              aria-label="Like"
              aria-pressed={action === 'like'}
              onClick={() => signalItem(item, 'like')}
            >
              {action === 'like' ? <IconHeartFilled size={18} /> : <IconHeart size={18} />}
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Save">
            <ActionIcon
              variant="subtle"
              color={action === 'save' ? 'blue' : 'gray'}
              aria-label="Save"
              aria-pressed={action === 'save'}
              onClick={() => signalItem(item, 'save')}
            >
              {action === 'save' ? <IconBookmarkFilled size={18} /> : <IconBookmark size={18} />}
            </ActionIcon>
          </Tooltip>
          <Tooltip label="Skip">
            <ActionIcon
              variant="subtle"
              color="gray"
              aria-label="Skip"
              onClick={() => signalItem(item, 'skip')}
            >
              <IconX size={18} />
            </ActionIcon>
          </Tooltip>
          <span className="eva-feed-spacer" />
          <Tooltip label="Open">
            <ActionIcon
              variant="subtle"
              color="gray"
              aria-label="Open"
              onClick={() => openLink(item.url, { reviews: false })}
            >
              <IconExternalLink size={18} />
            </ActionIcon>
          </Tooltip>
        </footer>
      </div>
    </article>
  )
}

export function FeedPage(_props: { place: Place }) {
  const items = useFeed((s) => s.items)
  const acted = useFeed((s) => s.acted)
  const sources = useFeed((s) => s.sources)
  const error = useFeed((s) => s.error)
  const refreshing = useFeed((s) => s.refreshing)

  useEffect(() => {
    void loadFeed()
    return registerReloader('feed', loadFeed, [])
  }, [])

  const [tag, setTag] = useState<string | null>(null)
  const [source, setSource] = useState<string | null>(null)
  const live = (items ?? []).filter((i) => acted[i.id] !== 'skip')
  const tags = [...new Set(live.flatMap((i) => (i.tag ? [i.tag] : [])))].sort()
  const platforms = [...new Set(live.map((i) => i.source))].sort()
  const visible = live.filter(
    (i) => (tag === null || i.tag === tag) && (source === null || i.source === source),
  )
  const names = Object.keys(sources).sort()

  return (
    <div className="eva-feed-col">
      <div className="eva-feed-top">
        <div className="eva-feed-head">
          <h1 className="eva-feed-heading">Feed</h1>
          <span className="eva-feed-spacer" />
          <Button
            size="xs"
            variant="default"
            leftSection={<IconRefresh size={14} />}
            loading={refreshing}
            onClick={() => void refreshFeed()}
          >
            Refresh
          </Button>
        </div>
        {platforms.length > 1 && (
          <div className="eva-feed-chips" role="toolbar" aria-label="Filter by platform">
            {[null, ...platforms].map((p) => (
              <Button
                key={p ?? 'all'}
                size="compact-xs"
                radius="xl"
                variant={source === p ? 'filled' : 'default'}
                onClick={() => setSource(p)}
              >
                {p ?? 'all platforms'}
              </Button>
            ))}
          </div>
        )}
        {tags.length > 0 && (
          <div className="eva-feed-chips" role="toolbar" aria-label="Filter by interest">
            {[null, ...tags].map((t) => (
              <Button
                key={t ?? 'all'}
                size="compact-xs"
                radius="xl"
                variant={tag === t ? 'filled' : 'default'}
                onClick={() => setTag(t)}
              >
                {t ?? 'all'}
              </Button>
            ))}
          </div>
        )}
      </div>
      {error && <p className="eva-feed-note">Could not read work/discovery-feed/feed.json.</p>}
      {items && visible.length === 0 && !error && (
        <p className="eva-feed-note">
          Nothing here yet. Press Refresh, or run bun work/discovery-feed/fetch.ts.
        </p>
      )}
      <div className="eva-feed-timeline">
        {visible.map((item) => (
          <FeedPost key={item.id} item={item} />
        ))}
      </div>
      {names.length > 0 && (
        <details className="eva-feed-sources">
          <summary>Sources</summary>
          <ul>
            {names.map((n) => (
              <li key={n}>
                <span>{n}</span>
                <span className="eva-feed-source-state">
                  {sources[n].ok
                    ? `${sources[n].count ?? 0} items`
                    : (sources[n].error ?? 'failed')}
                </span>
              </li>
            ))}
          </ul>
        </details>
      )}
    </div>
  )
}
