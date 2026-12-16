import { assign, fromCallback, fromPromise, sendTo, setup, type EventObject } from 'xstate'

/**
 * A live (GPT-Live) call with an assistant from Relay desktop (docs/state-machines/desktop-live-call.md),
 * the desktop twin of the phone's native engine (apps/mobile/modules/live-call): the microphone
 * goes to OpenAI over WebRTC, the host creates the session and is the brain behind it, so the
 * assistant's replies (and their widgets) land in its thread while the voice says the short
 * version. One call at a time in this app.
 *
 *   idle -> calling (permitting -> session: offering -> asking -> joining -> live -> ending) -> idle
 *
 * A call that ends on an error goes to `failed` and stays to say why until it is closed; one that
 * ends cleanly goes straight back to `idle`. The runtime (live-call.ts) provides the actors:
 * `microphone` (the Mac's permission), `peer` (the RTCPeerConnection, its mic track and the
 * `oai-events` data channel), `askHost` (`live.start`) and `hostLink` (the host's frames).
 */

export type HostState = 'connecting' | 'listening' | 'thinking' | 'ended'

/** What the peer actor is told. */
export type PeerCommand =
  | { type: 'peer.answer'; sdp: string }
  | { type: 'peer.mute'; muted: boolean }
  | { type: 'peer.close' }

export type LiveCallEvent =
  | { type: 'call.start'; agent: string; callId: string; at: number }
  /** Isaac hung up. */
  | { type: 'call.end' }
  | { type: 'call.mute'; muted: boolean }
  /** Closes a call that ended on an error. */
  | { type: 'call.close' }
  /** The WebRTC offer, every ICE candidate gathered. */
  | { type: 'peer.offer'; sdp: string }
  /** GPT-Live's `session.started`: the call is live. */
  | { type: 'peer.started' }
  | { type: 'peer.lost' }
  | { type: 'peer.back' }
  | { type: 'peer.failed'; error: string }
  /** GPT-Live's `session.closed`. */
  | { type: 'peer.closed' }
  /** Isaac's words as GPT-Live transcribes them (session ms). */
  | { type: 'voice.heard'; delta: string; startMs: number | null; endMs: number | null }
  /** The voice's words as it speaks them. */
  | { type: 'voice.said'; delta: string }
  | { type: 'host.answer'; sdp: string }
  | { type: 'host.state'; state: HostState; error?: string }
  | { type: 'host.link'; up: boolean }

export interface LiveCallContext {
  agent: string
  callId: string
  /** Epoch ms. */
  startedAt: number
  muted: boolean
  /** The offer `live.start` carries. */
  offer: string
  /** Isaac's latest words. */
  you: string
  /** The assistant's latest spoken words. */
  assistant: string
  /** The newest of the two, Isaac's as "You: ...": the bar's caption. */
  line: string
  error: string | null
  lastSpeaker: 'you' | 'assistant' | null
  youEndMs: number | null
}

/** The bar's line, not a transcript: the last 240 characters. */
export function clip(text: string): string {
  const chars = Array.from(text)
  return chars.length > 240 ? '…' + chars.slice(-239).join('') : text
}

/** A pause this long (session ms) in Isaac's words starts a new caption. */
export const UTTERANCE_GAP_MS = 1500

const EMPTY: LiveCallContext = {
  agent: '',
  callId: '',
  startedAt: 0,
  muted: false,
  offer: '',
  you: '',
  assistant: '',
  line: '',
  error: null,
  lastSpeaker: null,
  youEndMs: null,
}

export const MICROPHONE_DENIED =
  'Relay needs the microphone for calls: allow it in System Settings > Privacy & Security > Microphone.'
export const NOT_CONNECTED = "Relay isn't connected to your Mac's host."

export const liveCallMachine = setup({
  types: {
    context: {} as LiveCallContext,
    events: {} as LiveCallEvent,
  },
  actors: {
    microphone: fromPromise<{ granted: boolean }>(async () => {
      throw new Error('microphone not provided')
    }),
    askHost: fromPromise<{ sent: boolean }, { callId: string; agent: string; sdp: string }>(
      async () => {
        throw new Error('askHost not provided')
      },
    ),
    hostLink: fromCallback<EventObject, { callId: string }>(() => {
      throw new Error('hostLink not provided')
    }),
    peer: fromCallback<PeerCommand, { muted: boolean }>(() => {
      throw new Error('peer not provided')
    }),
  },
  actions: {
    /** Tells the host the call is over (harmless when the host ended it). */
    endOnHost: (_, _params: { callId: string }) => {},
    begin: assign(({ event }) =>
      event.type === 'call.start'
        ? { ...EMPTY, agent: event.agent, callId: event.callId, startedAt: event.at }
        : {},
    ),
    fail: assign({ error: (_, params: { error: string }) => params.error }),
    recordHostError: assign({
      error: ({ event }) => (event.type === 'host.state' ? (event.error ?? null) : null),
    }),
    /** The voice's words: a new caption when Isaac spoke last, else the current one grows. */
    recordSaid: assign(({ context, event }) => {
      if (event.type !== 'voice.said') return {}
      const fresh = context.lastSpeaker !== 'assistant'
      const assistant = clip((fresh ? '' : context.assistant) + event.delta)
      return { assistant, line: assistant.trim(), lastSpeaker: 'assistant' as const }
    }),
  },
  guards: {
    granted: (_, params: { granted: boolean }) => params.granted,
    notSent: (_, params: { sent: boolean }) => !params.sent,
    hostThinking: ({ event }) => event.type === 'host.state' && event.state === 'thinking',
    hostListening: ({ event }) => event.type === 'host.state' && event.state === 'listening',
    endedWithError: ({ event }) =>
      event.type === 'host.state' && event.state === 'ended' && event.error !== undefined,
    endedCleanly: ({ event }) =>
      event.type === 'host.state' && event.state === 'ended' && event.error === undefined,
    linkDown: ({ event }) => event.type === 'host.link' && !event.up,
    linkUp: ({ event }) => event.type === 'host.link' && event.up,
  },
  delays: {
    /** The host's answer: GPT-Live creates the session in a few seconds. */
    answerTimeout: 12_000,
    /** GPT-Live's `session.started` once the answer is applied. */
    startTimeout: 10_000,
    /** No words for this long ends `speaking` (the voice has no "done" event). */
    speakingGap: 1_500,
    /** Reconnecting this long ends the call (the host keeps it 20 s for a lost link). */
    reconnectGrace: 20_000,
    /** `session.close` waits this long for `session.closed`. */
    closeWait: 3_000,
  },
}).createMachine({
  id: 'liveCall',
  initial: 'idle',
  context: EMPTY,
  states: {
    idle: {
      on: { 'call.start': { target: 'calling', actions: 'begin' } },
    },
    calling: {
      invoke: { src: 'hostLink', input: ({ context }) => ({ callId: context.callId }) },
      exit: { type: 'endOnHost', params: ({ context }) => ({ callId: context.callId }) },
      on: {
        'call.end': '#liveCall.idle',
        'host.state': [
          { guard: 'endedWithError', target: '#liveCall.failed', actions: 'recordHostError' },
          { guard: 'endedCleanly', target: '#liveCall.idle' },
        ],
      },
      initial: 'permitting',
      states: {
        permitting: {
          invoke: {
            src: 'microphone',
            onDone: [
              {
                guard: { type: 'granted', params: ({ event }) => event.output },
                target: 'session',
              },
              {
                target: '#liveCall.failed',
                actions: { type: 'fail', params: { error: MICROPHONE_DENIED } },
              },
            ],
            onError: {
              target: '#liveCall.failed',
              actions: { type: 'fail', params: { error: MICROPHONE_DENIED } },
            },
          },
        },
        session: {
          invoke: { id: 'peer', src: 'peer', input: ({ context }) => ({ muted: context.muted }) },
          on: {
            'call.end': '.ending',
            'call.mute': {
              actions: [
                assign({ muted: ({ event }) => event.muted }),
                sendTo('peer', ({ event }) => ({ type: 'peer.mute', muted: event.muted })),
              ],
            },
            'peer.failed': {
              target: '#liveCall.failed',
              actions: { type: 'fail', params: ({ event }) => ({ error: event.error }) },
            },
            'voice.heard': {
              actions: assign(({ context, event }) => {
                const fresh =
                  context.lastSpeaker !== 'you' ||
                  (event.startMs !== null &&
                    context.youEndMs !== null &&
                    event.startMs - context.youEndMs > UTTERANCE_GAP_MS)
                const you = clip((fresh ? '' : context.you) + event.delta)
                return {
                  you,
                  line: `You: ${you.trim()}`,
                  lastSpeaker: 'you' as const,
                  youEndMs: event.endMs ?? context.youEndMs,
                }
              }),
            },
          },
          initial: 'offering',
          states: {
            offering: {
              on: {
                'peer.offer': {
                  target: 'asking',
                  actions: assign({ offer: ({ event }) => event.sdp }),
                },
              },
            },
            asking: {
              invoke: {
                src: 'askHost',
                input: ({ context }) => ({
                  callId: context.callId,
                  agent: context.agent,
                  sdp: context.offer,
                }),
                onDone: {
                  guard: { type: 'notSent', params: ({ event }) => event.output },
                  target: '#liveCall.failed',
                  actions: { type: 'fail', params: { error: NOT_CONNECTED } },
                },
                onError: {
                  target: '#liveCall.failed',
                  actions: { type: 'fail', params: { error: NOT_CONNECTED } },
                },
              },
              on: {
                'host.answer': {
                  target: 'joining',
                  actions: sendTo('peer', ({ event }) => ({ type: 'peer.answer', sdp: event.sdp })),
                },
                'host.link': {
                  guard: 'linkDown',
                  target: '#liveCall.failed',
                  actions: { type: 'fail', params: { error: NOT_CONNECTED } },
                },
              },
              after: {
                answerTimeout: {
                  target: '#liveCall.failed',
                  actions: {
                    type: 'fail',
                    params: { error: 'Your Mac did not answer the live call.' },
                  },
                },
              },
            },
            joining: {
              on: {
                'peer.started': 'live',
                'peer.closed': {
                  target: '#liveCall.failed',
                  actions: { type: 'fail', params: { error: 'GPT-Live closed the session.' } },
                },
                'host.link': {
                  guard: 'linkDown',
                  target: '#liveCall.failed',
                  actions: { type: 'fail', params: { error: NOT_CONNECTED } },
                },
              },
              after: {
                startTimeout: {
                  target: '#liveCall.failed',
                  actions: {
                    type: 'fail',
                    params: { error: 'GPT-Live did not start the session.' },
                  },
                },
              },
            },
            live: {
              type: 'parallel',
              on: {
                // GPT-Live hung up (its 30 minutes, or it closed the session).
                'peer.closed': '#liveCall.idle',
              },
              states: {
                voice: {
                  initial: 'quiet',
                  states: {
                    quiet: { on: { 'voice.said': { target: 'speaking', actions: 'recordSaid' } } },
                    speaking: {
                      on: {
                        'voice.said': { target: 'speaking', reenter: true, actions: 'recordSaid' },
                      },
                      after: { speakingGap: 'quiet' },
                    },
                  },
                },
                assistant: {
                  initial: 'listening',
                  states: {
                    listening: {
                      on: {
                        'host.state': { guard: 'hostThinking', target: 'thinking' },
                      },
                    },
                    thinking: {
                      on: {
                        'host.state': { guard: 'hostListening', target: 'listening' },
                      },
                    },
                  },
                },
                link: {
                  initial: 'up',
                  states: {
                    up: {
                      on: {
                        'peer.lost': 'reconnecting',
                        'host.link': { guard: 'linkDown', target: 'reconnecting' },
                      },
                    },
                    reconnecting: {
                      on: {
                        'peer.back': 'up',
                        'host.link': { guard: 'linkUp', target: 'up' },
                      },
                      after: {
                        reconnectGrace: {
                          target: '#liveCall.failed',
                          actions: {
                            type: 'fail',
                            params: { error: 'Lost the connection to the call.' },
                          },
                        },
                      },
                    },
                  },
                },
              },
            },
            ending: {
              entry: sendTo('peer', { type: 'peer.close' }),
              on: {
                'call.end': {},
                'peer.closed': '#liveCall.idle',
                'peer.failed': '#liveCall.idle',
              },
              after: { closeWait: '#liveCall.idle' },
            },
          },
        },
      },
    },
    failed: {
      on: {
        'call.close': 'idle',
        'call.start': { target: 'calling', actions: 'begin' },
      },
    },
  },
})
