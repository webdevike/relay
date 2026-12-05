/**
 * The card stack on the composer (Relay desktop and the phone): which card is in front as cards come
 * and go, stepping through them, and a run chip's clock. Pure; each app's `card-stack.machine.ts`
 * keeps the stack's state with these.
 */

/**
 * The card in front after the stack changed from `before` to `after`: the same one while it is still
 * there, else the first card after it that stayed, else the last card; the first card when none was
 * in front, and null when the stack is empty.
 */
export function settleFront(
  before: readonly string[],
  after: readonly string[],
  front: string | null,
): string | null {
  if (front === null) return after[0] ?? null
  if (after.includes(front)) return front
  const kept = before.slice(before.indexOf(front) + 1).find((id) => after.includes(id))
  return kept ?? after[after.length - 1] ?? null
}

/** The card `by` steps away from `front`: past either end it wraps when `loop`, else it stops there. */
export function stepFront(
  ids: readonly string[],
  front: string | null,
  by: number,
  loop: boolean,
): string | null {
  if (ids.length === 0) return null
  const at = Math.max(0, ids.indexOf(front ?? ''))
  const next = loop
    ? (((at + by) % ids.length) + ids.length) % ids.length
    : Math.min(ids.length - 1, Math.max(0, at + by))
  return ids[next] ?? null
}

/** How long a run has gone: "35m 12s" under an hour, "1h 04m" from then on. */
export function runClock(ms: number): string {
  const minutes = Math.max(0, Math.floor(ms / 60_000))
  const seconds = Math.max(0, Math.floor(ms / 1000)) % 60
  return minutes >= 60
    ? `${Math.floor(minutes / 60)}h ${String(minutes % 60).padStart(2, '0')}m`
    : `${minutes}m ${String(seconds).padStart(2, '0')}s`
}
