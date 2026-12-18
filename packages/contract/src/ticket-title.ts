/** A ticket title's leading `[...]` tags: `[FE] [card-lookup] Find a card`. */
const TAGS = /^\s*(?:\[[^\]]*\]\s*)+/
const FIRST_TAG = /^\s*\[\s*([^\]]*?)\s*\]/

/**
 * The layer tag a ticket title leads with, as written (`[FE] [card-lookup] Find...` is `FE`,
 * `[design-system] ...` is `design-system`), so FE and BE twins of one feature tell apart. A title
 * that leads with no tag, or an empty one, has none.
 */
export function layerTag(title: string): string | null {
  return FIRST_TAG.exec(title)?.[1] || null
}

/** The title without its leading tags (`Find a card`); the whole title when that is all tags. */
export function shortTitle(title: string): string {
  return title.replace(TAGS, '').trim() || title.trim()
}
