/** Pure rules of the Feed screen (`app/feed.tsx`): which cards show, the interest and platform chips, where an image loads from. */
import type { FeedAction, FeedItem } from "@relay/protocol";

/** Interest chips: every tag on a card that has not been skipped, sorted. */
export function feedTags(items: readonly FeedItem[], acted: Readonly<Record<string, FeedAction>>): string[] {
  const tags = new Set<string>();
  for (const item of items) if (item.tag !== undefined && acted[item.id] !== "skip") tags.add(item.tag);
  return [...tags].sort();
}

/** Platform chips: every source (X, YouTube, Instagram...) of a card that has not been skipped, sorted. */
export function feedSources(items: readonly FeedItem[], acted: Readonly<Record<string, FeedAction>>): string[] {
  const sources = new Set<string>();
  for (const item of items) if (acted[item.id] !== "skip") sources.add(item.source);
  return [...sources].sort();
}

/** The cards to scroll: file order, a skipped card gone, and with a `tag` or `source` only that interest or platform. */
export function visibleFeed(items: readonly FeedItem[], acted: Readonly<Record<string, FeedAction>>, tag: string | null, source: string | null = null): FeedItem[] {
  return items.filter((item) => acted[item.id] !== "skip" && (tag === null || item.tag === tag) && (source === null || item.source === source));
}

/**
 * Where a card's image or video loads from: an https URL as is, a host path from the host (a
 * `/feed/media/<file>` thumbnail the container cached, or a `/feed/video?u=` X video the host
 * streams through the container, because X, Behance and twimg are blocked on the phone), or
 * nothing while no host is connected.
 */
export function feedMediaUri(media: string | undefined, hostBase: string | null): string | null {
  if (media === undefined) return null;
  if (!media.startsWith("/")) return media;
  return hostBase === null ? null : `${hostBase}${media}`;
}

/** The post whose video plays (muted) while the timeline scrolls: the first viewable one with a video, X style. */
export function activeVideoId(viewable: readonly { item: FeedItem; isViewable: boolean }[]): string | null {
  return viewable.find((token) => token.isViewable && token.item.video !== undefined)?.item.id ?? null;
}
