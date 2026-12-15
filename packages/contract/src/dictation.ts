import { z } from 'zod'

/**
 * fn-key dictation on this Mac (apps/desktop/src/main/dictation, helper apps/dictation). Hold fn to
 * talk, double-tap fn for hands-free and tap it again to finish; the words go into the field that
 * has focus, in Relay or any other app.
 */
export const DictationSettingsSchema = z.object({
  /** The fn key starts dictation. Off, the helper stops watching the key. */
  fn: z.boolean(),
  /** Punctuation, filler words out, lists as lists, before the words are typed. */
  cleanup: z.boolean(),
  /** Press Return after typing the words. */
  autoSubmit: z.boolean(),
})
export type DictationSettings = z.infer<typeof DictationSettingsSchema>

export const DEFAULT_DICTATION_SETTINGS: DictationSettings = {
  fn: true,
  cleanup: true,
  autoSubmit: false,
}

export const DictationStatusSchema = z.object({
  /** No helper in this build (dev runs, Linux): nothing below is known. */
  helper: z.boolean(),
  accessibility: z.boolean(),
  microphone: z.enum(['granted', 'denied', 'undetermined']),
  /** The on-device speech model (Voz): fetched and loaded once per Mac. */
  model: z.enum(['loading', 'ready', 'failed']),
})
export type DictationStatus = z.infer<typeof DictationStatusSchema>

/**
 * What the floating indicator shows. `hidden` covers idle and the first instant of an fn press.
 * `text` is the live transcript while listening (it settles as more is heard), and what was heard
 * while the final words are written; '' until the first words.
 */
export const DictationViewSchema = z.discriminatedUnion('phase', [
  z.object({ phase: z.literal('hidden') }),
  z.object({ phase: z.literal('listening'), handsFree: z.boolean(), text: z.string() }),
  z.object({ phase: z.literal('working'), text: z.string() }),
  z.object({ phase: z.literal('error'), message: z.string() }),
])
export type DictationView = z.infer<typeof DictationViewSchema>

export const dictationInvoke = {
  'dictation.settings': { input: z.object({}).strict(), output: DictationSettingsSchema },
  'dictation.save': {
    input: DictationSettingsSchema.partial().strict(),
    output: DictationSettingsSchema,
  },
  'dictation.status': { input: z.object({}).strict(), output: DictationStatusSchema },
  /** Shows the system prompts for Accessibility and the microphone where they are not granted yet. */
  'dictation.requestPermissions': { input: z.object({}).strict(), output: DictationStatusSchema },
  /** The indicator window's current view, read once when it loads. */
  'dictation.view': { input: z.object({}).strict(), output: DictationViewSchema },
} as const

export const dictationEvents = {
  'dictation.statusChanged': DictationStatusSchema,
  /** To the indicator window only. */
  'dictation.viewChanged': DictationViewSchema,
  /** Microphone level 0..1 while listening, about 15 a second; to the indicator window only. */
  'dictation.level': z.object({ value: z.number().min(0).max(1) }),
} as const
