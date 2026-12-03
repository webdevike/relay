// Paid jobs without a confirm step: the host prices a spec (`quote`), the create bar and the editor
// show that estimate quietly beside their send button, and a send carries the quoted price as
// `confirmCredits`, the cap the host checks its own re-quote against.
import { useEffect, useRef, useState } from 'react'
import type { StudioAnswer, StudioJob, StudioPageOp, StudioSpec } from '@evaos/contract'
import { studioRequest } from './studio-store'

/** How long a price is reused before the host is asked again. */
const FRESH_MS = 60_000
/** Quiet time after the last change before an estimate is asked for. */
const ASK_DELAY_MS = 250

const prices = new Map<string, { credits: number; at: number }>()

/** What a price depends on: the spec without its prompt, seed or a confirmed price. */
function priceKey(spec: StudioSpec): string {
  const { prompt: _prompt, seed: _seed, confirmCredits: _confirmed, ...rest } = spec
  return JSON.stringify(rest)
}

/** One job's price for `spec`, from the host (or its answer of the last minute). */
async function priceOf(
  spec: StudioSpec,
  fresh: boolean,
): Promise<{ credits: number } | { error: string }> {
  const key = priceKey(spec)
  const known = prices.get(key)
  if (!fresh && known && Date.now() - known.at < FRESH_MS) return { credits: known.credits }
  const a = await studioRequest({ kind: 'quote', spec })
  if (!a.ok || a.credits === undefined) return { error: a.error ?? 'No price for this job' }
  prices.set(key, { credits: a.credits, at: Date.now() })
  return { credits: a.credits }
}

/** One job's estimated price for `spec` (null: none asked, none yet, or no answer). */
export function usePrice(spec: StudioSpec | null): number | null {
  const key = spec === null ? null : priceKey(spec)
  const [price, setPrice] = useState<{ key: string; credits: number } | null>(null)
  const specRef = useRef(spec)
  specRef.current = spec
  useEffect(() => {
    const current = specRef.current
    if (key === null || current === null) return
    let live = true
    const timer = setTimeout(() => {
      void priceOf(current, false).then((p) => {
        if (live && 'credits' in p) setPrice({ key, credits: p.credits })
      })
    }, ASK_DELAY_MS)
    return () => {
      live = false
      clearTimeout(timer)
    }
  }, [key])
  return price !== null && price.key === key ? price.credits : null
}

type CreateOp = Extract<StudioPageOp, { kind: 'create' }>

/**
 * Queues `count` paid jobs at the host's price, one create each (the host runs paid jobs one per
 * create). When the price rose since it was quoted, it is asked again once and sent at the new one.
 */
export async function createPaid(
  op: Omit<CreateOp, 'kind' | 'count'>,
  count: number,
): Promise<StudioAnswer> {
  const jobs: StudioJob[] = []
  for (let i = 0; i < count; i++) {
    let a: StudioAnswer = { ok: false }
    for (const fresh of [false, true]) {
      const price = await priceOf(op.spec, fresh)
      if ('error' in price) return { ok: false, error: price.error, jobs }
      a = await studioRequest({
        kind: 'create',
        ...op,
        spec: { ...op.spec, confirmCredits: price.credits },
      })
      if (a.ok || !a.error?.includes('price changed')) break
    }
    if (!a.ok) return { ...a, jobs }
    jobs.push(...(a.jobs ?? (a.job ? [a.job] : [])))
  }
  return { ok: true, jobs, ...(jobs[0] ? { job: jobs[0] } : {}) }
}
