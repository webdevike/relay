/** A ticket title's leading `[...]` tags: `[FE] [card-lookup] Find a card`. */
const TAGS = /^\s*(?:\[[^\]]*\]\s*)+/

/** The title without its leading tags (`Find a card`); the whole title when that is all tags. */
export function shortTitle(title: string): string {
  return title.replace(TAGS, '').trim() || title.trim()
}
