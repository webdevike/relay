import { z } from 'zod'

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)
/** 0 Sunday ... 6 Saturday. */
const Weekday = z.number().int().min(0).max(6)

/** eCard's cadence when the host has no setting (or can't be asked): release Wednesday, regression Tuesday. */
export const DEFAULT_RELEASE_CADENCE = { releaseDay: 3, regressionDay: 2 } as const

/** One of Isaac's merged eCardSystems pull requests: the Timeline maps it to the release it shipped in. */
export const ShippedPrSchema = z.object({
  repo: z.string(),
  number: z.number().int(),
  url: z.string(),
  title: z.string(),
  /** ISO time. */
  mergedAt: z.string(),
  /** Its base and head branches: a PR into a feature trunk ships when the trunk lands. */
  base: z.string(),
  head: z.string(),
})
export type ShippedPr = z.infer<typeof ShippedPrSchema>

/** Isaac's shipped work: his merged PRs and the storefront's own deploys they ship with. */
export const ShippedFactsSchema = z.object({
  /** The first day the shipped history covers. */
  since: Day,
  /** node-storefront-service prod deploy times (ISO), oldest first: storefront PRs ship with these. */
  storefrontDeploys: z.array(z.string()).nullable(),
  /** Isaac's merged eCardSystems PRs since `since`. */
  prs: z.array(ShippedPrSchema).nullable(),
})
export type ShippedFacts = z.infer<typeof ShippedFactsSchema>

/**
 * The Board Timeline's release facts, from the Relay Host on every Mac (`tickets.req {kind:"releases"}`),
 * and Isaac's shipped work, read with this Mac's gh; its tickets are the host's synced board. Null
 * parts say why in `notes`.
 */
export const TimelineFactsSchema = ShippedFactsSchema.extend({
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
