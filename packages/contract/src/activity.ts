import { z } from 'zod'
import { ActivityItem } from '@evaos/chat-core/activity'
import { keyedPatchSchema } from './keyed'

/** Everything agents are running, as the host's latest snapshot has it. */
export const ActivityViewSchema = z.object({
  /** Relay is connected, so the list is current. */
  up: z.boolean(),
  items: z.array(ActivityItem),
})
export type ActivityView = z.infer<typeof ActivityViewSchema>

/** The list in full, and the version `activity.changed` patches build on. */
export const ActivityWatchSchema = ActivityViewSchema.extend({
  version: z.number().int().nonnegative(),
})

/** What changed since the last push or watch answer; main sends none when nothing did. */
export const ActivityPatchSchema = keyedPatchSchema(ActivityItem).extend({ up: z.boolean() })
export type ActivityPatch = z.infer<typeof ActivityPatchSchema>

export const activityInvoke = {
  /** Follows the host's activity list: answers with it now, then pushes `activity.changed` after each change. */
  'activity.watch': {
    input: z.object({}).strict(),
    output: ActivityWatchSchema,
  },
} as const

export const activityEvents = {
  'activity.changed': ActivityPatchSchema,
} as const
