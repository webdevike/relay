import { describe, expect, it, vi, type Mock } from 'vitest'
import { setLiveVoice, type VoiceLink } from './assistants-ipc'

function link(origin: string | null, token: string | null) {
  return {
    canvasOrigin: () => origin,
    hostToken: () => token,
    command: vi.fn(() => Promise.resolve()),
  } as unknown as VoiceLink & { command: Mock }
}

describe('setLiveVoice', () => {
  it("writes the local host's registry like `assistant set --live-voice`, null clearing it", async () => {
    const relay = link('http://127.0.0.1:7817', 'tok')
    const patch = vi.fn((_url: RequestInfo | URL, _init?: RequestInit) =>
      Promise.resolve(new Response('{"changes":[]}')),
    )
    await setLiveVoice(relay, 'mint', 'cedar', patch)
    await setLiveVoice(relay, 'mint', null, patch)
    expect(patch.mock.calls.map(([url, init]) => [url, init?.method, init?.body])).toEqual([
      ['http://127.0.0.1:7817/assistant/registry/mint', 'PATCH', '{"liveVoice":"cedar"}'],
      ['http://127.0.0.1:7817/assistant/registry/mint', 'PATCH', '{"liveVoice":null}'],
    ])
    expect(new Headers(patch.mock.calls[0]?.[1]?.headers).get('authorization')).toBe('Bearer tok')
    expect(relay.command).not.toHaveBeenCalled()
  })

  it("throws the host's refusal", async () => {
    const patch = vi.fn(() =>
      Promise.resolve(new Response('liveVoice must be one of marin, cedar', { status: 400 })),
    )
    await expect(
      setLiveVoice(link('http://127.0.0.1:7817', 'tok'), 'mint', 'nope', patch),
    ).rejects.toThrow('liveVoice must be one of marin, cedar')
  })

  it('a thin client, with no loopback token, sends assistant.configure', async () => {
    const relay = link('http://100.64.0.1:7817', null)
    const patch = vi.fn()
    await setLiveVoice(relay, 'mint', 'ash', patch)
    expect(patch).not.toHaveBeenCalled()
    expect(relay.command).toHaveBeenCalledWith(
      { kind: 'assistant.configure', agent: 'mint', liveVoice: 'ash' },
      expect.any(Number),
    )
  })
})
