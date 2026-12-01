import { z } from 'zod'

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
/** 0 Sunday ... 6 Saturday. */
const Weekday = z.number().int().min(0).max(6)

/** eCard's cadence when the host has no setting (or can't be asked): release Wednesday, regression Tuesday. */
export const DEFAULT_RELEASE_CADENCE = { releaseDay: 3, regressionDay: 2 } as const

/**
 * The Board Timeline's release facts, from the Relay Host on every Mac (`tickets.req {kind:"releases"}`);
 * its tickets are the host's synced board. Null `releases` says why in `notes`.
 */
export const TimelineFactsSchema = z.object({
  /** eCard platform prod deploy days (GitHub `Production Deployment` runs), newest first. */
  releases: z.array(Day).nullable(),
  /** The host's release cadence (`DEFAULT_RELEASE_CADENCE` without one). */
  releaseDay: Weekday,
  regressionDay: Weekday,
  notes: z.array(z.string()),
})
export type TimelineFacts = z.infer<typeof TimelineFactsSchema>

export const timelineInvoke = {
  'timeline.facts': {
    input: z.object({}).strict(),
    output: TimelineFactsSchema,
  },
} as const
