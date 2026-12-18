import { createActor, fromCallback, fromPromise, type EventObject, type SnapshotFrom } from 'xstate'
import { invoke, on } from '../ipc'
import { liveCallMachine, type LiveCallEvent, type PeerCommand } from './live-call.machine'

/**
 * The app's one live call (live-call.machine.ts) with its effects: the Mac's microphone
 * permission (main), the WebRTC peer (here, in the renderer: Chromium's echo cancellation keeps
 * the assistant's voice out of the microphone), and the host lane through main (`liveCall.*`).
 * It lives for the app, not for a chat: leaving the thread, switching pages or pressing Esc never
 * ends it; only End, the assistant, the host or a lost connection do.
 */

/** Non-trickle like the phone: the host sends OpenAI the offer whole, whatever gathered by then. */
const GATHER_MS = 3_000

/** Resolves once `pc` gathered its ICE candidates, or after GATHER_MS. */
function gathered(pc: RTCPeerConnection): Promise<void> {
  if (pc.iceGatheringState === 'complete') return Promise.resolve()
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, GATHER_MS)
    pc.addEventListener('icegatheringstatechange', () => {
      if (pc.iceGatheringState !== 'complete') return
      clearTimeout(timer)
      resolve()
    })
  })
}

const messageOf = (error: unknown): string =>
  error instanceof Error ? error.message : String(error)

/**
 * e2e runs (EVAOS_E2E=1, window.__evaosShell.liveCall) call on a staged lane: the microphone is
 * granted, no WebRTC peer and no host, the call goes live at once and its words are events the
 * test sends. Nothing reaches GPT-Live or the Relay Host.
 */
let staged = false
/** The staged host link of the running call. */
let stagedHost: ((event: LiveCallEvent) => void) | null = null

export function stageLiveCalls(): void {
  staged = true
}

/**
 * GPT-Live's data channel event as the machine hears it; null for the ones it ignores. The words
 * arrive as `input_transcript.added` (Isaac's) and `output_transcript.added` (the voice's), each
 * a piece in `item.text` with its place on the session clock (`start_ms`, `end_ms`); the host's
 * sideband names the same words `session.*_transcript.delta`, this channel does not.
 */
export function peerEvent(raw: unknown, started: boolean): LiveCallEvent | null {
  if (typeof raw !== 'string') return null
  let event: unknown
  try {
    event = JSON.parse(raw)
  } catch {
    return null
  }
  if (typeof event !== 'object' || event === null || !('type' in event)) return null
  const fields: ReadonlyMap<string, unknown> = new Map(Object.entries(event))
  const num = (key: string): number | null => {
    const value = fields.get(key)
    return typeof value === 'number' ? value : null
  }
  const item = fields.get('item')
  const delta =
    typeof item === 'object' && item !== null && 'text' in item && typeof item.text === 'string'
      ? item.text
      : ''
  switch (event.type) {
    case 'session.started':
      return { type: 'peer.started' }
    case 'session.closed':
      return { type: 'peer.closed' }
    case 'input_transcript.added':
      return { type: 'voice.heard', delta, startMs: num('start_ms'), endMs: num('end_ms') }
    case 'output_transcript.added':
      return { type: 'voice.said', delta }
    case 'error': {
      if (started) return null
      const error = fields.get('error')
      const message =
        typeof error === 'object' &&
        error !== null &&
        'message' in error &&
        typeof error.message === 'string'
          ? error.message
          : 'GPT-Live error'
      return { type: 'peer.failed', error: message }
    }
    default:
      return null
  }
}

/**
 * The call's WebRTC side: the microphone (echo cancellation on), a peer with the `oai-events`
 * data channel GPT-Live needs before the offer, the offer once ICE gathered, the answer applied
 * when the host relays it, the voice played back. Everything is closed when the call leaves the
 * state that runs it.
 */
const peer = fromCallback<PeerCommand, { muted: boolean }>(({ sendBack, receive, input }) => {
  if (staged) {
    queueMicrotask(() => sendBack({ type: 'peer.offer', sdp: 'staged' }))
    receive((command) => {
      if (command.type === 'peer.answer') sendBack({ type: 'peer.started' })
      else if (command.type === 'peer.close') sendBack({ type: 'peer.closed' })
    })
    return
  }
  let done = false
  let started = false
  let stream: MediaStream | null = null
  let pc: RTCPeerConnection | null = null
  let channel: RTCDataChannel | null = null
  const audio = new Audio()
  audio.autoplay = true
  const back = (event: LiveCallEvent): void => {
    if (!done) sendBack(event)
  }
  const send = (event: Record<string, unknown>): boolean => {
    if (channel?.readyState !== 'open') return false
    channel.send(JSON.stringify({ ...event, event_id: `relay_${crypto.randomUUID()}` }))
    return true
  }
  const close = (): void => {
    channel?.close()
    pc?.close()
    for (const track of stream?.getTracks() ?? []) track.stop()
    audio.srcObject = null
  }

  void (async () => {
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
      })
    } catch (error) {
      back({ type: 'peer.failed', error: `Couldn't open the microphone: ${messageOf(error)}` })
      return
    }
    if (done) return close()
    const track = stream.getAudioTracks()[0]
    if (track === undefined) {
      back({ type: 'peer.failed', error: 'No microphone found.' })
      return
    }
    track.enabled = !input.muted
    const connection = new RTCPeerConnection({
      bundlePolicy: 'max-bundle',
      rtcpMuxPolicy: 'require',
    })
    pc = connection
    channel = connection.createDataChannel('oai-events', { ordered: true })
    channel.addEventListener('message', (message) => {
      const event = peerEvent(message.data, started)
      if (event === null) return
      if (event.type === 'peer.started') started = true
      back(event)
    })
    connection.addEventListener('track', (event) => {
      audio.srcObject = event.streams[0] ?? new MediaStream([event.track])
      void audio.play().catch(() => {})
    })
    connection.addEventListener('connectionstatechange', () => {
      switch (connection.connectionState) {
        case 'connected':
          if (started) back({ type: 'peer.back' })
          return
        case 'disconnected':
          if (started) back({ type: 'peer.lost' })
          return
        case 'failed':
          back({
            type: 'peer.failed',
            error: started ? 'Lost the voice connection.' : "Couldn't connect to GPT-Live.",
          })
          return
        default:
          return
      }
    })
    connection.addTransceiver(track, { direction: 'sendrecv', streams: [stream] })
    try {
      await connection.setLocalDescription(await connection.createOffer())
      await gathered(connection)
    } catch (error) {
      back({ type: 'peer.failed', error: `No WebRTC offer: ${messageOf(error)}` })
      return
    }
    const sdp = connection.localDescription?.sdp
    if (sdp === undefined || sdp === '') back({ type: 'peer.failed', error: 'No WebRTC offer.' })
    else back({ type: 'peer.offer', sdp })
  })()

  receive((command) => {
    switch (command.type) {
      case 'peer.answer':
        pc?.setRemoteDescription({ type: 'answer', sdp: command.sdp }).catch((error: unknown) => {
          back({
            type: 'peer.failed',
            error: `GPT-Live's answer was unusable: ${messageOf(error)}`,
          })
        })
        return
      case 'peer.mute': {
        for (const track of stream?.getAudioTracks() ?? []) track.enabled = !command.muted
        // GPT-Live's client events; an unknown type would close the session.
        send({ type: command.muted ? 'input_audio.pause' : 'input_audio.resume' })
        return
      }
      case 'peer.close':
        // GPT-Live answers with `session.closed`; with no open channel there is nothing to wait for.
        if (!send({ type: 'session.close' })) back({ type: 'peer.closed' })
        return
    }
  })

  return () => {
    done = true
    close()
  }
})

/** The host's frames for call `callId`. */
const hostLink = fromCallback<EventObject, { callId: string }>(({ sendBack, input }) => {
  if (staged) {
    stagedHost = sendBack
    return () => {
      if (stagedHost === sendBack) stagedHost = null
    }
  }
  return on('liveCall.frame', (frame) => {
    if (frame.callId !== input.callId) return
    if (frame.kind === 'answer') sendBack({ type: 'host.answer', sdp: frame.sdp })
    else if (frame.kind === 'link') sendBack({ type: 'host.link', up: frame.up })
    else
      sendBack({
        type: 'host.state',
        state: frame.state,
        ...(frame.error === undefined ? {} : { error: frame.error }),
      })
  })
})

export const liveCall = createActor(
  liveCallMachine.provide({
    actors: {
      microphone: fromPromise(async () => {
        if (staged) return { granted: true }
        const result = await invoke('liveCall.microphone', {})
        return { granted: result.ok && result.value.granted }
      }),
      askHost: fromPromise<{ sent: boolean }, { callId: string; agent: string; sdp: string }>(
        async ({ input }) => {
          if (staged) {
            setTimeout(() => stagedHost?.({ type: 'host.answer', sdp: 'staged' }))
            return { sent: true }
          }
          const result = await invoke('liveCall.start', input)
          return { sent: result.ok && result.value.sent }
        },
      ),
      hostLink,
      peer,
    },
    actions: {
      endOnHost: (_, params) => {
        if (!staged) void invoke('liveCall.end', { callId: params.callId })
      },
    },
  }),
).start()

export type LiveCallSnapshot = SnapshotFrom<typeof liveCallMachine>

/** Calls assistant `agent`; nothing while another call is up. */
export function startLiveCall(agent: string): void {
  liveCall.send({ type: 'call.start', agent, callId: crypto.randomUUID(), at: Date.now() })
}

export function endLiveCall(): void {
  liveCall.send({ type: 'call.end' })
}

export function muteLiveCall(muted: boolean): void {
  liveCall.send({ type: 'call.mute', muted })
}

/** Closes a call that ended on an error. */
export function closeLiveCall(): void {
  liveCall.send({ type: 'call.close' })
}
