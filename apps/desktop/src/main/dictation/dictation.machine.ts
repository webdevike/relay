/**
 * fn-key dictation on this Mac, Wispr-style: hold fn to talk and let go to type it; double-tap fn
 * for hands-free and tap it once more to finish. The words are transcribed (Voz, on device),
 * cleaned up and typed into the field that has focus. Pure: the runtime (index.ts) provides the
 * microphone, transcription, cleanup and typing.
 *
 * The mic opens on the first fn press, before it is known whether the press is a hold, the first
 * of a double tap or fn used as a modifier (fn+arrow: `fn.chord`), so no words are lost; every way
 * out of `recording` other than `transcribing` discards what it heard.
 */
import { assign, fromPromise, setup } from 'xstate'

export type DictationEvent =
  | { type: 'fn.down' }
  | { type: 'fn.up' }
  /** Another key or modifier while fn is held: fn is a modifier here, not dictation. */
  | { type: 'fn.chord' }
  | { type: 'mic.failed'; message: string }

export const dictationMachine = setup({
  types: {
    context: {} as {
      /** The words on their way: the transcript, then the cleaned-up text. */
      text: string
      /** What the indicator says in `error`. */
      message: string
    },
    events: {} as DictationEvent,
  },
  actions: {
    openMic: () => undefined,
    discardMic: () => undefined,
    recordFailure: assign({
      message: (_, params: { error: unknown }) =>
        params.error instanceof Error ? params.error.message : String(params.error),
    }),
  },
  actors: {
    /** Closes the mic and resolves with the transcript ('' for silence). */
    transcribe: fromPromise<string>(async () => {
      throw new Error('transcribe not provided')
    }),
    cleanUp: fromPromise<string, { text: string }>(async () => {
      throw new Error('cleanUp not provided')
    }),
    /** Types the words into the focused field, and presses Return when auto-submit is on. */
    insert: fromPromise<void, { text: string }>(async () => {
      throw new Error('insert not provided')
    }),
  },
  guards: {
    heardNothing: (_, params: { text: string }) => params.text.trim() === '',
  },
  delays: {
    /** A press longer than this is push-to-talk; shorter is a tap. */
    holdThreshold: 250,
    /** A second press this soon after a tap is a double tap (hands-free). */
    doubleTapWindow: 350,
    /** Hands-free finishes by itself after this long. */
    handsFreeLimit: 10 * 60_000,
    transcribeTimeout: 30_000,
    insertTimeout: 5_000,
    errorShown: 3_000,
  },
}).createMachine({
  id: 'dictation',
  initial: 'idle',
  context: { text: '', message: '' },
  states: {
    idle: {
      on: { 'fn.down': 'recording' },
    },
    recording: {
      entry: 'openMic',
      initial: 'pressed',
      on: {
        'mic.failed': {
          target: 'error',
          actions: [
            'discardMic',
            { type: 'recordFailure', params: ({ event }) => ({ error: event.message }) },
          ],
        },
      },
      states: {
        /** fn just went down: a hold, a tap or a chord, not known yet. Nothing shows. */
        pressed: {
          after: { holdThreshold: 'held' },
          on: {
            'fn.up': 'tapped',
            'fn.chord': { target: '#dictation.idle', actions: 'discardMic' },
            'mic.failed': {
              target: 'micless',
              actions: { type: 'recordFailure', params: ({ event }) => ({ error: event.message }) },
            },
          },
        },
        /** The mic failed during a press that may still be a chord: say so only if it becomes a hold. */
        micless: {
          after: { holdThreshold: '#dictation.error' },
          on: {
            'fn.up': '#dictation.idle',
            'fn.chord': '#dictation.idle',
          },
        },
        /** One short tap: a second press soon makes it hands-free, else it was nothing. */
        tapped: {
          after: { doubleTapWindow: { target: '#dictation.idle', actions: 'discardMic' } },
          on: {
            'fn.down': 'handsFree',
            'mic.failed': { target: '#dictation.idle', actions: 'discardMic' },
          },
        },
        /** Push-to-talk: letting go of fn finishes. */
        held: {
          tags: ['listening'],
          on: {
            'fn.up': '#dictation.transcribing',
            'fn.chord': { target: '#dictation.idle', actions: 'discardMic' },
          },
        },
        handsFree: {
          tags: ['listening', 'handsFree'],
          initial: 'arming',
          after: { handsFreeLimit: '#dictation.transcribing' },
          states: {
            /** The double tap's second press is still down. */
            arming: { on: { 'fn.up': 'live' } },
            live: { on: { 'fn.down': 'closing' } },
            /** The finishing tap: done when fn comes back up, so no key is held while typing. */
            closing: { on: { 'fn.up': '#dictation.transcribing' } },
          },
        },
      },
    },
    transcribing: {
      tags: ['working'],
      invoke: {
        src: 'transcribe',
        onDone: [
          {
            guard: { type: 'heardNothing', params: ({ event }) => ({ text: event.output }) },
            target: 'idle',
          },
          { target: 'cleaning', actions: assign({ text: ({ event }) => event.output }) },
        ],
        onError: {
          target: 'error',
          actions: { type: 'recordFailure', params: ({ event }) => ({ error: event.error }) },
        },
      },
      after: {
        transcribeTimeout: {
          target: 'error',
          actions: { type: 'recordFailure', params: { error: 'Speech to text timed out (30 s)' } },
        },
      },
    },
    cleaning: {
      tags: ['working'],
      invoke: {
        src: 'cleanUp',
        input: ({ context }) => ({ text: context.text }),
        onDone: { target: 'inserting', actions: assign({ text: ({ event }) => event.output }) },
        // A failed cleanup types the words as heard.
        onError: 'inserting',
      },
    },
    inserting: {
      tags: ['working'],
      invoke: {
        src: 'insert',
        input: ({ context }) => ({ text: context.text }),
        onDone: { target: 'idle', actions: assign({ text: '' }) },
        onError: {
          target: 'error',
          actions: { type: 'recordFailure', params: ({ event }) => ({ error: event.error }) },
        },
      },
      after: {
        insertTimeout: {
          target: 'error',
          actions: { type: 'recordFailure', params: { error: 'Could not type the words.' } },
        },
      },
    },
    error: {
      tags: ['error'],
      after: { errorShown: 'idle' },
      on: { 'fn.down': 'recording' },
    },
  },
})
