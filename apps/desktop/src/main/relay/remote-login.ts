// Signing in to a managed Relay server: the account login (`POST <server>/auth/login`) that issues
// this Mac a device id and secret, after which the client connects with the unchanged hello and
// HMAC challenge. The password goes only into the request body; nothing here logs it or the secret.
import { z } from 'zod'
import { parseRelayRemote } from '../env'
import { remoteUrl, type RelayRemote } from './device'

/** How long the server may take to answer a sign-in. */
const LOGIN_TIMEOUT_MS = 20_000

export type LoginOutcome =
  { ok: true; deviceId: string; secretHex: string; hostName: string } | { ok: false; error: string }

const LoginOkSchema = z.object({
  deviceId: z.string().min(1).max(128),
  secretHex: z.string().regex(/^[0-9a-fA-F]{64}$/),
  hostName: z.string().max(200).catch(''),
})
const RateLimitedSchema = z.object({ retryAfterSec: z.number().nonnegative() })

/**
 * The server address typed in Settings as the `https://host[:port]` that `relay-remote.json`
 * keeps. A bare `relay.example.com` means https; a path after it is dropped; plain http is refused
 * because the password would travel unencrypted.
 */
export function serverAddress(
  raw: string,
): { url: string; remote: RelayRemote } | { error: string } {
  const text = raw.trim()
  if (text === '') return { error: 'Enter the address of your Relay server.' }
  if (/^http:\/\//i.test(text)) {
    return { error: 'Use the https:// address of your Relay server.' }
  }
  const withScheme = /^[a-z][a-z0-9+.-]*:\/\//i.test(text) ? text : `https://${text}`
  let remote: RelayRemote | null = null
  try {
    const u = new URL(withScheme)
    if (u.protocol === 'https:' && u.username === '' && u.password === '') {
      remote = parseRelayRemote(`https://${u.host}`)
    }
  } catch {
    remote = null
  }
  if (remote === null) {
    return { error: "That doesn't look like a server address. It looks like relay.example.com." }
  }
  return { url: remoteUrl(remote), remote }
}

/** What to tell the customer when the server answered `status` instead of signing in. */
export function loginErrorMessage(status: number, body: unknown): string {
  if (status === 401) return "That username and password don't match. Check them and try again."
  if (status === 429) {
    const wait = RateLimitedSchema.safeParse(body)
    const minutes = wait.success ? Math.max(1, Math.ceil(wait.data.retryAfterSec / 60)) : 15
    return `Too many tries. Wait ${minutes} ${minutes === 1 ? 'minute' : 'minutes'} and try again.`
  }
  if (status === 400) return 'The server could not read that sign-in. Check the username.'
  if (status === 404) {
    return "That server doesn't take account sign-ins. Check the address."
  }
  if (status >= 500) return 'The server had a problem. Try again in a minute.'
  return `The server answered with an error (${status}). Try again in a minute.`
}

/** Error codes Node's TLS gives when it does not trust the server's certificate. */
const TLS_CODES: Record<string, true> = {
  CERT_HAS_EXPIRED: true,
  CERT_NOT_YET_VALID: true,
  DEPTH_ZERO_SELF_SIGNED_CERT: true,
  SELF_SIGNED_CERT_IN_CHAIN: true,
  UNABLE_TO_GET_ISSUER_CERT: true,
  UNABLE_TO_GET_ISSUER_CERT_LOCALLY: true,
  UNABLE_TO_VERIFY_LEAF_SIGNATURE: true,
  ERR_TLS_CERT_ALTNAME_INVALID: true,
  ERR_SSL_WRONG_VERSION_NUMBER: true,
}

/** A fetch failure as undici throws it: `TypeError('fetch failed')` with the socket error as cause. */
const FetchErrorSchema = z.object({
  name: z.string().catch(''),
  message: z.string().catch(''),
  cause: z
    .object({ code: z.string().catch(''), message: z.string().catch('') })
    .catch({ code: '', message: '' }),
})

/** What to tell the customer when the sign-in request never got an answer. */
export function networkErrorMessage(e: unknown): string {
  const parsed = FetchErrorSchema.safeParse(e)
  const err = parsed.success
    ? parsed.data
    : { name: '', message: '', cause: { code: '', message: '' } }
  if (err.name === 'TimeoutError' || err.name === 'AbortError') {
    return "The server didn't answer in time. Check the address and your internet connection."
  }
  const code = err.cause.code
  const text = `${err.message} ${err.cause.message}`
  if (TLS_CODES[code] === true || /certificate|ssl|tls/i.test(text)) {
    return "The server's security certificate isn't valid, so Relay didn't send your password. Check the address."
  }
  if (code === 'ENOTFOUND' || code === 'EAI_AGAIN') {
    return "Couldn't find that server. Check the address."
  }
  if (code === 'ECONNREFUSED') {
    return "The server isn't answering at that address. Check the address and port."
  }
  return "Couldn't reach the server. Check the address and your internet connection."
}

export interface LoginInput {
  /** `https://host[:port]` as `serverAddress` gave it. */
  url: string
  username: string
  password: string
  deviceName: string
  appVersion: string
  fetch?: (url: string, init: RequestInit) => Promise<Response>
  timeoutMs?: number
}

/** `POST <url>/auth/login` (CONTRACT.md): the device the server issued, or a sentence for the form. */
export async function login(o: LoginInput): Promise<LoginOutcome> {
  const post = o.fetch ?? fetch
  let res: Response
  try {
    res = await post(`${o.url}/auth/login`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        // The server keeps usernames lowercase; people type them as they like.
        username: o.username.trim().toLowerCase(),
        password: o.password,
        deviceName: o.deviceName,
        platform: 'desktop',
        appVersion: o.appVersion.slice(0, 64),
      }),
      signal: AbortSignal.timeout(o.timeoutMs ?? LOGIN_TIMEOUT_MS),
    })
  } catch (e) {
    return { ok: false, error: networkErrorMessage(e) }
  }
  const body: unknown = await res.json().catch(() => null)
  if (!res.ok) return { ok: false, error: loginErrorMessage(res.status, body) }
  const issued = LoginOkSchema.safeParse(body)
  if (!issued.success) {
    return {
      ok: false,
      error: 'That address answered, but not like a Relay server. Check the address.',
    }
  }
  return { ok: true, ...issued.data }
}
