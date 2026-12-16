import { describe, expect, it, vi } from 'vitest'
import { SimulatedClock, createActor, fromCallback, fromPromise, waitFor } from 'xstate'
import {
  MICROPHONE_DENIED,
  NOT_CONNECTED,
  liveCallMachine,
  type LiveCallEvent,
  type PeerCommand,
} from './live-call.machine'

const START: LiveCallEvent = { type: 'call.start', agent: 'nova', callId: 'call-1', at: 1_000 }

/**
 * The machine with stub effects: the peer offers at once, goes live when the answer comes (unless
 * `silent`) and confirms a close; the host answers `live.start` with `sent`.
 */
function start(
  opts: { granted?: boolean; sent?: boolean; silent?: boolean; clock?: SimulatedClock } = {},
) {
  const commands: PeerCommand[] = []
  const ended = vi.fn()
  const actor = createActor(
    liveCallMachine.provide({
      actors: {
        microphone: fromPromise(async () => ({ granted: opts.granted ?? true })),
        askHost: fromPromise(async () => ({ sent: opts.sent ?? true })),
        hostLink: fromCallback(() => () => {}),
        peer: fromCallback<PeerCommand, { muted: boolean }>(({ sendBack, receive }) => {
          sendBack({ type: 'peer.offer', sdp: 'offer' })
          receive((command) => {
            commands.push(command)
            if (command.type === 'peer.answer' && opts.silent !== true)
              sendBack({ type: 'peer.started' })
            if (command.type === 'peer.close') sendBack({ type: 'peer.closed' })
          })
        }),
      },
      actions: { endOnHost: (_, params) => ended(params.callId) },
    }),
    opts.clock === undefined ? {} : { clock: opts.clock },
  ).start()
  return { actor, commands, ended }
}

const live = { calling: { session: 'live' } } as const

describe('liveCallMachine', () => {
  it('goes live on the host answer, shows captions, and End closes it cleanly', async () => {
    const { actor, commands, ended } = start()
    actor.send(START)
    await waitFor(actor, (s) => s.matches({ calling: { session: 'asking' } }))
    actor.send({ type: 'host.answer', sdp: 'answer' })
    await waitFor(actor, (s) => s.matches(live))
    expect(commands).toContainEqual({ type: 'peer.answer', sdp: 'answer' })

    actor.send({ type: 'voice.heard', delta: 'Show me', startMs: 0, endMs: 200 })
    actor.send({ type: 'voice.heard', delta: ' a chart', startMs: 200, endMs: 400 })
    expect(actor.getSnapshot().context.line).toBe('You: Show me a chart')
    actor.send({ type: 'voice.said', delta: 'On it.' })
    expect(
      actor.getSnapshot().matches({ calling: { session: { live: { voice: 'speaking' } } } }),
    ).toBe(true)
    expect(actor.getSnapshot().context.line).toBe('On it.')

    actor.send({ type: 'call.end' })
    await waitFor(actor, (s) => s.matches('idle'))
    expect(commands.at(-1)).toEqual({ type: 'peer.close' })
    expect(ended).toHaveBeenCalledExactlyOnceWith('call-1')
  })

  it('tells the peer about Mute and keeps the call', async () => {
    const { actor, commands } = start()
    actor.send(START)
    await waitFor(actor, (s) => s.matches({ calling: { session: 'asking' } }))
    actor.send({ type: 'host.answer', sdp: 'answer' })
    await waitFor(actor, (s) => s.matches(live))
    actor.send({ type: 'call.mute', muted: true })
    expect(commands).toContainEqual({ type: 'peer.mute', muted: true })
    expect(actor.getSnapshot().context.muted).toBe(true)
    expect(actor.getSnapshot().matches(live)).toBe(true)
  })

  it('a host error ends in failed with its reason until Close', async () => {
    const { actor } = start()
    actor.send(START)
    await waitFor(actor, (s) => s.matches({ calling: { session: 'asking' } }))
    actor.send({ type: 'host.state', state: 'ended', error: 'GPT-Live unavailable: plan limit' })
    expect(actor.getSnapshot().matches('failed')).toBe(true)
    expect(actor.getSnapshot().context.error).toBe('GPT-Live unavailable: plan limit')
    actor.send({ type: 'call.close' })
    expect(actor.getSnapshot().matches('idle')).toBe(true)
  })

  it('fails when the host never answers, and when GPT-Live never starts', async () => {
    const clock = new SimulatedClock()
    const { actor } = start({ clock, silent: true })
    actor.send(START)
    await waitFor(actor, (s) => s.matches({ calling: { session: 'asking' } }))
    clock.increment(12_000)
    expect(actor.getSnapshot().context.error).toBe('Your Mac did not answer the live call.')

    actor.send({ ...START, callId: 'call-2' })
    await waitFor(actor, (s) => s.matches({ calling: { session: 'asking' } }))
    actor.send({ type: 'host.answer', sdp: 'answer' })
    expect(actor.getSnapshot().matches({ calling: { session: 'joining' } })).toBe(true)
    clock.increment(10_000)
    expect(actor.getSnapshot().context.error).toBe('GPT-Live did not start the session.')
  })

  it('fails with a reason when the microphone is denied or the host is not connected', async () => {
    const denied = start({ granted: false }).actor
    denied.send(START)
    await waitFor(denied, (s) => s.matches('failed'))
    expect(denied.getSnapshot().context.error).toBe(MICROPHONE_DENIED)

    const offline = start({ sent: false }).actor
    offline.send(START)
    await waitFor(offline, (s) => s.matches('failed'))
    expect(offline.getSnapshot().context.error).toBe(NOT_CONNECTED)
  })

  it('takes one call at a time and survives a short reconnect', async () => {
    const clock = new SimulatedClock()
    const { actor } = start({ clock })
    actor.send(START)
    await waitFor(actor, (s) => s.matches({ calling: { session: 'asking' } }))
    actor.send({ type: 'host.answer', sdp: 'answer' })
    await waitFor(actor, (s) => s.matches(live))
    expect(actor.getSnapshot().can({ ...START, callId: 'call-2' })).toBe(false)

    actor.send({ type: 'host.link', up: false })
    expect(
      actor.getSnapshot().matches({ calling: { session: { live: { link: 'reconnecting' } } } }),
    ).toBe(true)
    clock.increment(5_000)
    actor.send({ type: 'host.link', up: true })
    expect(actor.getSnapshot().matches({ calling: { session: { live: { link: 'up' } } } })).toBe(
      true,
    )

    actor.send({ type: 'peer.lost' })
    clock.increment(20_000)
    expect(actor.getSnapshot().matches('failed')).toBe(true)
  })
})
