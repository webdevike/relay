import { z } from 'zod'

/**
 * Live (GPT-Live) calls from Relay desktop, through the host's `live.*` lane: the renderer makes
 * the WebRTC offer, main carries `live.start` / `live.end` to the host and hands back the host's
 * `live.answer` and `live.state` frames for the call. Audio never crosses this IPC: it flows
 * renderer <-> OpenAI over WebRTC (see `live.start` in @relay/protocol).
 */
const CallIdSchema = z.string().min(1).max(64)
const AgentSchema = z.string().regex(/^[a-z][a-z0-9-]*$/)
/** The host's MAX_LIVE_SDP. */
const SdpSchema = z
  .string()
  .min(1)
  .max(64 * 1024)

/** What the host said about the running call, or whether the connection to it is up. */
export const LiveCallFrameSchema = z.discriminatedUnion('kind', [
  /** OpenAI's SDP answer to the call's offer. */
  z.object({ kind: z.literal('answer'), callId: CallIdSchema, sdp: SdpSchema }),
  /** Where the call stands on the host; `text`: the words the assistant works on (`thinking`). */
  z.object({
    kind: z.literal('state'),
    callId: CallIdSchema,
    state: z.enum(['connecting', 'listening', 'thinking', 'ended']),
    text: z.string().optional(),
    error: z.string().optional(),
  }),
  /** The connection to the host dropped (`up` false) or is back and the call was claimed again. */
  z.object({ kind: z.literal('link'), callId: CallIdSchema, up: z.boolean() }),
])
export type LiveCallFrame = z.infer<typeof LiveCallFrameSchema>

export const liveCallInvoke = {
  /**
   * Asks the host for a live call with assistant `agent` from this WebRTC offer; `sent` is false
   * while the host is not connected. The answer comes as a `liveCall.frame`. Main remembers the
   * call and claims it again (`live.resume`) when the connection comes back.
   */
  'liveCall.start': {
    input: z.object({ callId: CallIdSchema, agent: AgentSchema, sdp: SdpSchema }).strict(),
    output: z.object({ sent: z.boolean() }),
  },
  /** Hangs up call `callId` on the host (`reason` only when it failed). */
  'liveCall.end': {
    input: z.object({ callId: CallIdSchema, reason: z.string().max(2000).optional() }).strict(),
    output: z.object({}),
  },
  /** Whether this Mac lets Relay use the microphone, asking once when it has not been asked yet. */
  'liveCall.microphone': {
    input: z.object({}).strict(),
    output: z.object({ granted: z.boolean() }),
  },
} as const

export const liveCallEvents = {
  'liveCall.frame': LiveCallFrameSchema,
} as const
