import type { KeyedPatch } from '@evaos/contract'

/**
 * `items` with main's keyed patch applied: unchanged items keep their identity (memoized rows do
 * not re-render), changed ones are replaced, gone ones dropped, and the order follows the patch's
 * when it names one.
 */
export function applyKeyed<T extends { id: string }>(
  items: readonly T[],
  patch: KeyedPatch<T>,
): T[] {
  const byId = new Map(items.map((i) => [i.id, i]))
  for (const id of patch.removed) byId.delete(id)
  for (const item of patch.upserts) byId.set(item.id, item)
  if (patch.order === null) return items.map((i) => byId.get(i.id) ?? i)
  const out: T[] = []
  for (const id of patch.order) {
    const item = byId.get(id)
    if (item) out.push(item)
  }
  return out
}
