import { z } from 'zod'

/**
 * Floating assistants (apps/desktop/src/main/float): an assistant's thread popped out of the main
 * window into its own small panel over every app and Space. `floating` sits at its own place.
 * `docked` tucks it into the nearest side edge of its display and leaves a tab with the assistant's
 * head there; resting the cursor on the tab slides it out of that edge, attached to it (`peek`),
 * until the cursor leaves it.
 */
export const FloatModeSchema = z.enum(['floating', 'peek', 'docked'])
export type FloatMode = z.infer<typeof FloatModeSchema>

export const FloatStateSchema = z.object({
  agent: z.string(),
  mode: FloatModeSchema,
  /** The display edge it docks into. */
  side: z.enum(['left', 'right']),
  /** The show/hide shortcut as Electron names it (`Control+Alt+E`); null when none registered. */
  shortcut: z.string().nullable(),
})
export type FloatState = z.infer<typeof FloatStateSchema>

const FloatAgent = z.string().regex(/^[A-Za-z0-9_.-]{1,64}$/)

export const floatInvoke = {
  /** Pops `agent` out, or brings its floating panel back out when it has one. */
  'float.open': { input: z.object({ agent: FloatAgent }).strict(), output: z.object({}) },
  'float.close': { input: z.object({ agent: FloatAgent }).strict(), output: z.object({}) },
  /** `floating` pops it out to its own place, `docked` tucks it into the edge. */
  'float.mode': {
    input: z.object({ agent: FloatAgent, mode: z.enum(['floating', 'docked']) }).strict(),
    output: FloatStateSchema,
  },
  /** The panel's page knows its assistant: its head (an image data URI) for the edge tab, its title. */
  'float.ready': {
    input: z
      .object({
        agent: FloatAgent,
        head: z
          .string()
          .max(200_000)
          .regex(/^data:image\/[a-z+]+[;,][^"<>\s]*$/),
        title: z.string().max(200),
      })
      .strict(),
    output: FloatStateSchema,
  },
  /** A link clicked in a floating panel opens in the main window, which comes forward. */
  'float.openLink': {
    input: z
      .object({
        url: z
          .string()
          .max(8192)
          .regex(/^(?:relay|https?):\/\//i),
      })
      .strict(),
    output: z.object({}),
  },
} as const

export const floatEvents = {
  'float.state': FloatStateSchema,
} as const
