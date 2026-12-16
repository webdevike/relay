import { systemPreferences } from 'electron'
import { LiveCallFrameSchema, type LiveCallFrame } from '@evaos/contract'
import type { MainContext } from '../context'
import { emit, handle } from '../ipc/handle'
import type { RelayFrames, RelaySource } from './client'

/**
 * Live (GPT-Live) calls from this app through the host's `live.*` lane, the one the phone's calls
 * use: `liveCall.start` / `liveCall.end` go out as `live.start` / `live.end`, and the host's
 * `live.answer` and `live.state` for the running call come back as `liveCall.frame`. The call is
 * remembered here: when the connection drops the renderer hears `link` down, and on the next
 * `welcome` the call is claimed again with `live.resume` (the host keeps it 20 s for that). Audio
 * never comes through here; it runs renderer <-> OpenAI over WebRTC.
 */
export function registerLiveCallIpc(
  ctx: MainContext,
  relay: RelaySource & RelayFrames,
): () => void {
  let call: { callId: string; agent: string } | null = null
  let up = relay.sessions() !== null
  const send = (frame: LiveCallFrame): void => {
    const parsed = LiveCallFrameSchema.safeParse(frame)
    if (parsed.success) emit(ctx, 'liveCall.frame', parsed.data)
  }
  handle(ctx, 'liveCall.start', ({ callId, agent, sdp }) => {
    const sent = relay.sendFrame({ t: 'live.start', callId, agent, sdp })
    if (sent) call = { callId, agent }
    return { sent }
  })
  handle(ctx, 'liveCall.end', ({ callId, reason }) => {
    relay.sendFrame({ t: 'live.end', callId, ...(reason === undefined ? {} : { reason }) })
    if (call?.callId === callId) call = null
    return {}
  })
  handle(ctx, 'liveCall.microphone', async () => {
    if (process.platform !== 'darwin') return { granted: true }
    const status = systemPreferences.getMediaAccessStatus('microphone')
    if (status === 'granted') return { granted: true }
    if (status !== 'not-determined') return { granted: false }
    return { granted: await systemPreferences.askForMediaAccess('microphone') }
  })
  const offFrame = relay.onFrame((f) => {
    if (call === null) return
    if (f.t === 'welcome') {
      relay.sendFrame({ t: 'live.resume', callId: call.callId, agent: call.agent })
      send({ kind: 'link', callId: call.callId, up: true })
      return
    }
    if (f.callId !== call.callId) return
    if (f.t === 'live.answer' && typeof f.sdp === 'string') {
      send({ kind: 'answer', callId: call.callId, sdp: f.sdp })
      return
    }
    if (f.t !== 'live.state') return
    const state = LiveCallFrameSchema.safeParse({
      kind: 'state',
      callId: call.callId,
      state: f.state,
      text: typeof f.text === 'string' ? f.text : undefined,
      error: typeof f.error === 'string' && f.error !== '' ? f.error : undefined,
    })
    if (!state.success) return
    if (state.data.kind === 'state' && state.data.state === 'ended') call = null
    emit(ctx, 'liveCall.frame', state.data)
  })
  const offChange = relay.onChange(() => {
    const now = relay.sessions() !== null
    if (now === up) return
    up = now
    if (!now && call !== null) send({ kind: 'link', callId: call.callId, up: false })
  })
  return () => {
    offFrame()
    offChange()
  }
}
