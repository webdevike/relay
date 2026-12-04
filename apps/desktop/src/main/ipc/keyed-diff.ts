import type { KeyedPatch } from '@evaos/contract'

/**
 * The change between what main last sent of a list of `{ id }` items and the list now: the items
 * added or changed, the ids gone, and the id order when it moved. Big lists the host pushes whole
 * (artifacts, activity) reach the renderer as these, and not at all when nothing changed.
 */
export class KeyedDiff<T extends { id: string }> {
  private sent = new Map<string, string>()
  private order = ''
  private version = 0

  /** Takes `items` as sent in full (a watch answer); returns the version patches build on. */
  reset(items: readonly T[]): number {
    this.sent = new Map(items.map((i) => [i.id, JSON.stringify(i)]))
    this.order = items.map((i) => i.id).join('\n')
    return ++this.version
  }

  /** The patch from the last sent list to `items`, or null when they are the same. */
  diff(items: readonly T[], force = false): KeyedPatch<T> | null {
    const next = new Map<string, string>()
    const upserts: T[] = []
    for (const item of items) {
      const json = JSON.stringify(item)
      next.set(item.id, json)
      if (this.sent.get(item.id) !== json) upserts.push(item)
    }
    const removed: string[] = []
    for (const id of this.sent.keys()) if (!next.has(id)) removed.push(id)
    const order = items.map((i) => i.id).join('\n')
    const moved = order !== this.order
    if (!force && upserts.length === 0 && removed.length === 0 && !moved) return null
    const base = this.version
    this.sent = next
    this.order = order
    return {
      base,
      version: ++this.version,
      upserts,
      removed,
      order: moved ? items.map((i) => i.id) : null,
    }
  }
}
