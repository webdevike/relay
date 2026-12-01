import { z } from 'zod'

const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/)

/** One of Isaac's open Linear issues, as the Board's Timeline plans it. */
export const TimelineTicketSchema = z.object({
  key: z.string(),
  title: z.string(),
  state: z.object({ name: z.string(), type: z.string(), color: z.string() }),
  /** 1 Urgent ... 4 Low, 0 None. */
  priority: z.number().int(),
  prioritySortOrder: z.number(),
  estimate: z.number().nullable(),
  milestone: z.object({ name: z.string(), targetDate: Day.nullable() }).nullable(),
})
export type TimelineTicket = z.infer<typeof TimelineTicketSchema>

/** What the Timeline reads on this Mac (the live app in local mode); null parts say why in `notes`. */
export const TimelineFactsSchema = z.object({
  /** eCard platform prod deploy days (GitHub `Production Deployment` runs), newest first. */
  releases: z.array(Day).nullable(),
  /** Every open issue assigned to Isaac in Linear. */
  tickets: z.array(TimelineTicketSchema).nullable(),
  notes: z.array(z.string()),
})
export type TimelineFacts = z.infer<typeof TimelineFactsSchema>

export const timelineInvoke = {
  'timeline.facts': {
    input: z.object({}).strict(),
    output: TimelineFactsSchema,
  },
} as const
