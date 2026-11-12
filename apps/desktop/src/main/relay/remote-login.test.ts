import { describe, expect, it, vi } from 'vitest'
import {
  login,
  loginErrorMessage,
  networkErrorMessage,
  serverAddress,
  type LoginInput,
} from './remote-login'

const SECRET = 'ab'.repeat(32)

function input(fetch: LoginInput['fetch']): LoginInput {
  return {
    url: 'https://relay.example.com',
    username: ' Bob ',
    password: 'correct horse battery',
    deviceName: 'laptop',
    appVersion: '1.2.3',
    fetch,
  }
}

const reply = (status: number, body: unknown): Promise<Response> =>
  Promise.resolve(new Response(JSON.stringify(body), { status }))

/** A fetch failure as undici throws it: TypeError('fetch failed') with the socket error as cause. */
function fetchFailed(code: string, message = code): Error {
  return Object.assign(new TypeError('fetch failed'), {
    cause: Object.assign(new Error(message), { code }),
  })
}

describe('serverAddress', () => {
  it('takes what people type and keeps https://host[:port]', () => {
    expect(serverAddress('relay.example.com')).toMatchObject({
      url: 'https://relay.example.com',
      remote: { host: 'relay.example.com', port: 443, secure: true },
    })
    expect(serverAddress(' https://Relay.Example.com/login ')).toMatchObject({
      url: 'https://relay.example.com',
    })
    expect(serverAddress('relay.example.com:8443')).toMatchObject({
      url: 'https://relay.example.com:8443',
      remote: { port: 8443 },
    })
    expect(serverAddress('https://relay.example.com:443/')).toMatchObject({
      url: 'https://relay.example.com',
    })
  })

  it('refuses plain http, an empty box and things that are not addresses', () => {
    expect(serverAddress('http://relay.example.com')).toEqual({
      error: 'Use the https:// address of your Relay server.',
    })
    expect(serverAddress('  ')).toHaveProperty('error')
    for (const bad of ['ftp://relay.example.com', 'https://bob@relay.example.com', 'not a host']) {
      expect(serverAddress(bad), bad).toHaveProperty('error')
    }
  })
})

describe('login', () => {
  it('posts the sign-in and answers the issued device', async () => {
    const fetch = vi.fn((_url: string, _init: RequestInit) =>
      reply(200, { deviceId: 'acct-bob-0123456789abcdef', secretHex: SECRET, hostName: 'Family' }),
    )
    expect(await login(input(fetch))).toEqual({
      ok: true,
      deviceId: 'acct-bob-0123456789abcdef',
      secretHex: SECRET,
      hostName: 'Family',
    })
    const [url, init] = fetch.mock.calls[0]!
    expect(url).toBe('https://relay.example.com/auth/login')
    expect(init.method).toBe('POST')
    expect(JSON.parse(String(init.body))).toEqual({
      username: 'bob',
      password: 'correct horse battery',
      deviceName: 'laptop',
      platform: 'desktop',
      appVersion: '1.2.3',
    })
  })

  it('maps the server answers to plain sentences', async () => {
    expect(await login(input(() => reply(401, { error: 'invalid_credentials' })))).toEqual({
      ok: false,
      error: "That username and password don't match. Check them and try again.",
    })
    expect(
      await login(input(() => reply(429, { error: 'rate_limited', retryAfterSec: 840 }))),
    ).toEqual({ ok: false, error: 'Too many tries. Wait 14 minutes and try again.' })
    expect(await login(input(() => reply(200, { hello: 'world' })))).toMatchObject({
      ok: false,
      error: expect.stringContaining('not like a Relay server'),
    })
    expect(await login(input(() => Promise.reject(fetchFailed('ENOTFOUND'))))).toEqual({
      ok: false,
      error: "Couldn't find that server. Check the address.",
    })
  })

  it('never puts the password in what it answers', async () => {
    for (const status of [400, 401, 404, 429, 500, 503]) {
      const r = await login(input(() => reply(status, { error: 'x' })))
      expect(JSON.stringify(r)).not.toContain('correct horse')
    }
  })
})

describe('login error messages', () => {
  it('covers every status the contract names', () => {
    expect(loginErrorMessage(429, { retryAfterSec: 30 })).toBe(
      'Too many tries. Wait 1 minute and try again.',
    )
    expect(loginErrorMessage(429, null)).toBe('Too many tries. Wait 15 minutes and try again.')
    expect(loginErrorMessage(400, { error: 'bad_request' })).toContain('Check the username')
    expect(loginErrorMessage(404, null)).toContain("doesn't take account sign-ins")
    expect(loginErrorMessage(502, null)).toBe('The server had a problem. Try again in a minute.')
    expect(loginErrorMessage(418, null)).toContain('(418)')
  })

  it('tells TLS, DNS, refused and timeout failures apart', () => {
    expect(networkErrorMessage(fetchFailed('DEPTH_ZERO_SELF_SIGNED_CERT'))).toContain(
      'security certificate',
    )
    expect(
      networkErrorMessage(fetchFailed('ERR_X', 'unable to verify the first certificate')),
    ).toContain('security certificate')
    expect(networkErrorMessage(fetchFailed('ECONNREFUSED'))).toContain("isn't answering")
    expect(networkErrorMessage(Object.assign(new Error('t'), { name: 'TimeoutError' }))).toContain(
      "didn't answer in time",
    )
    expect(networkErrorMessage(fetchFailed('ECONNRESET'))).toBe(
      "Couldn't reach the server. Check the address and your internet connection.",
    )
  })

  it('has no em dashes', () => {
    const all = [
      loginErrorMessage(401, null),
      loginErrorMessage(429, null),
      loginErrorMessage(400, null),
      loginErrorMessage(404, null),
      loginErrorMessage(500, null),
      networkErrorMessage(fetchFailed('CERT_HAS_EXPIRED')),
      networkErrorMessage(fetchFailed('ENOTFOUND')),
    ]
    for (const m of all) expect(m).not.toContain('\u2014')
  })
})
