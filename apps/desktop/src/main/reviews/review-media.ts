// Images in Reviews markdown (PR descriptions and comments, Linear descriptions and comments).
// GitHub's uploads (`github.com/user-attachments/assets/...`, `private-user-images...`) and
// Linear's (`uploads.linear.app`) only open with Isaac's credentials, and GitHub writes most of
// them as HTML `<img>` tags, which the app's markdown never renders. So main downloads each one
// once, with the right auth, into `<configDir>/reviews-media/<sha1 of the url><ext>`, and the
// markdown points at the served path `/reviews/media/<file>` (the same shape as Relay Host's), which
// the `relay-media:` scheme resolves (chat/widget-media.ts). Never a filesystem path: a config dir
// like "Application Support/Relay Dev" has spaces, which break a markdown link, and a raw path must
// not travel into a comment or an Astra prompt.
import { createHash } from 'node:crypto'
import * as fs from 'node:fs'
import * as path from 'node:path'
import { imageSources, recordMarkdown, rewriteImages } from '@relay/protocol/markdown-images'
import {
  hostRecordMediaUrl,
  isHostRecordMedia,
  isPrivateRecordUrl,
  isRecordGithubUpload,
  isRecordLinearUpload,
  RECORD_MEDIA_EXT,
  RECORD_MEDIA_NAME,
  RECORD_MEDIA_PREFIX,
  RECORD_MEDIA_UNAVAILABLE,
} from '@relay/protocol/record-media'

export const REVIEWS_MEDIA_DIR = 'reviews-media'
export const REVIEWS_MEDIA_PREFIX = RECORD_MEDIA_PREFIX
const EXT = new Map<string, string>(Object.entries(RECORD_MEDIA_EXT))
const NAME = RECORD_MEDIA_NAME

/** The file a served `/reviews/media/<name>` path names inside `dir`; null for anything else. */
export function reviewsMediaFile(dir: string, src: string): string | null {
  if (!src.startsWith(REVIEWS_MEDIA_PREFIX)) return null
  const name = src.slice(REVIEWS_MEDIA_PREFIX.length)
  return NAME.test(name) ? path.join(dir, name) : null
}

export interface MediaSource {
  /** Whether this host's images are downloaded (else the URL stays as it is). */
  match: (url: string) => boolean
  /** Request headers for one download (auth), sent only to this URL's own origin. */
  headers: (url: string) => Promise<Record<string, string>>
  /** A Relay Host capability can return bytes, never redirect to a new fetch target. */
  sameRequestOnly?: boolean
}

/**
 * Rewrites every image in `md` (`@relay/protocol/markdown-images`: HTML `<img>` tags become
 * markdown images, their width kept as the title `w=N`, titles stay), and images a source matches
 * are downloaded once and point at `/reviews/media/<file>`. A matched image that fails to download
 * points at `UNAVAILABLE_MEDIA` (its URL may be signed); other images keep their URL. A link around
 * an image whose destination a source matches is dropped (the image stays), so a signed URL never
 * survives as a link either. Downloads run in parallel; a file already in `dir` is reused.
 */
export async function localizeImages(
  md: string,
  dir: string,
  sources: readonly MediaSource[],
  limits: MediaLimits = MEDIA_LIMITS,
  scope?: string,
): Promise<string> {
  const local = new Map(
    await Promise.all(
      imageSources(md).flatMap((url) => {
        const source = sources.find((s) => s.match(url))
        return source
          ? [download(url, dir, source, limits, scope).then((to) => [url, to] as const)]
          : []
      }),
    ),
  )
  return rewriteImages(
    md,
    (url) => local.get(url) ?? (sources.some((s) => s.match(url)) ? UNAVAILABLE_MEDIA : undefined),
  )
}

/** Legacy local GitHub read: normalize rich proof and scope cache files to the verified PR. */
export async function localizeProviderRecord(
  md: string,
  dir: string,
  scope: string,
  sources: readonly MediaSource[],
): Promise<string> {
  const clean = rewriteImages(recordMarkdown(md, true), (url) =>
    url.startsWith(RECORD_MEDIA_PREFIX) ? UNAVAILABLE_MEDIA : undefined,
  )
  const localized = await localizeImages(clean, dir, sources, MEDIA_LIMITS, scope)
  return rewriteImages(
    localized,
    (url) => (isPrivateRecordUrl(url) ? UNAVAILABLE_MEDIA : undefined),
    isPrivateRecordUrl,
  )
}

const HOST_SOURCE = {
  headers: () => Promise.resolve({}),
  sameRequestOnly: true,
}

/** Copy only a capability minted by our connected host. Never send provider credentials. */
export function copyHostMedia(src: string, dir: string, origin: string | null): Promise<string> {
  const url = hostRecordMediaUrl(src, origin)
  return url === null
    ? Promise.resolve(UNAVAILABLE_MEDIA)
    : download(url, dir, HOST_SOURCE, MEDIA_LIMITS)
}

/** Copy only the current host's signed asset paths in a read snapshot, never a URL in its prose. */
export function hostMedia(mediaDir: string, origin: () => string | null) {
  return async (md: string): Promise<string> => {
    if (!md.includes(RECORD_MEDIA_PREFIX)) return md
    const at = origin()
    const assets = new Map(
      await Promise.all(
        imageSources(md)
          .filter(isHostRecordMedia)
          .map(async (src) => [src, await copyHostMedia(src, mediaDir, at)] as const),
      ),
    )
    return rewriteImages(md, (src) =>
      src.startsWith(RECORD_MEDIA_PREFIX) ? (assets.get(src) ?? UNAVAILABLE_MEDIA) : undefined,
    )
  }
}

/** A URL as origin + path: a signed URL's query (GitHub's JWT) never goes into an error or a log. */
export function redactUrl(url: string): string {
  if (!URL.canParse(url)) return '(a bad URL)'
  const u = new URL(url)
  return `${u.origin}${u.pathname}`
}

const MAX_BYTES = 10 * 1024 * 1024
const MAX_REDIRECTS = 3
const REDIRECT = new Set([301, 302, 303, 307, 308])

async function request(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
): Promise<Response> {
  try {
    return await fetch(url, { headers, redirect: 'manual', signal })
  } catch {
    throw new Error(`Couldn't fetch ${redactUrl(url)}`)
  }
}

/** Where a redirect from `url` leads; only another private upload over HTTPS, at most `MAX_REDIRECTS` times. */
function nextHop(res: Response, url: string, hop: number): string {
  if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects at ${redactUrl(url)}`)
  const location = res.headers.get('location') ?? ''
  const next = URL.canParse(location, url) ? new URL(location, url).href : ''
  if (!isGithubUpload(next) && !isLinearUpload(next))
    throw new Error(`${redactUrl(url)} redirected to a host that is not allowed`)
  return next
}

/** The body, refused past `MAX_BYTES` (announced or streamed). */
async function capped(res: Response, url: string): Promise<Buffer> {
  const tooBig = (): Error => new Error(`${redactUrl(url)} is over 10 MB`)
  if (Number(res.headers.get('content-length') ?? 0) > MAX_BYTES) throw tooBig()
  const reader = res.body?.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  for (let r = await reader?.read(); r && !r.done; r = await reader?.read()) {
    size += r.value.byteLength
    if (size > MAX_BYTES) {
      await reader?.cancel()
      throw tooBig()
    }
    chunks.push(r.value)
  }
  return Buffer.concat(chunks, size)
}

/**
 * One image: redirects followed by hand, auth only to `url`'s own origin (a GitHub token never goes
 * to another host, a Linear key never to GitHub), at most 10 MB in 20 s. Errors name the URL
 * without its query.
 */
export async function fetchMedia(
  url: string,
  headers: Record<string, string>,
  sameRequestOnly = false,
): Promise<{ ext: string; bytes: Buffer }> {
  const signal = AbortSignal.timeout(20_000)
  const origin = new URL(url).origin
  let at = url
  for (let hop = 0; ; hop += 1) {
    const res = await request(at, new URL(at).origin === origin ? headers : {}, signal)
    if (REDIRECT.has(res.status)) {
      await res.body?.cancel()
      if (sameRequestOnly) throw new Error('Relay media cannot redirect')
      at = nextHop(res, at, hop)
      continue
    }
    if (!res.ok) throw new Error(`${redactUrl(at)} answered ${res.status}`)
    const ext = EXT.get((res.headers.get('content-type') ?? '').split(';')[0]!.trim().toLowerCase())
    if (!ext) {
      await res.body?.cancel()
      throw new Error(`${redactUrl(at)} is not supported media`)
    }
    return { ext, bytes: await capped(res, at) }
  }
}

export interface MediaLimits {
  files: number
  bytes: number
}

/** The media dir's bound: past either, the oldest files go (an evicted one downloads again on its next render). */
export const MEDIA_LIMITS: MediaLimits = { files: 2000, bytes: 500 * 1024 * 1024 }
const RESCAN_MS = 5 * 60_000

/** Per dir: files and bytes at the last full scan plus what was written since. */
const tallies = new Map<string, { files: number; bytes: number; scannedAt: number }>()

/** Deletes the oldest media files of `dir` (never `newest`) until it fits `limits`; answers what is left. */
function evictOldest(
  dir: string,
  newest: string,
  limits: MediaLimits,
): { files: number; bytes: number } {
  const files = fs
    .readdirSync(dir)
    .filter((f) => NAME.test(f))
    .flatMap((name) => {
      const s = fs.statSync(path.join(dir, name), { throwIfNoEntry: false })
      return s?.isFile() ? [{ name, size: s.size, mtime: s.mtimeMs }] : []
    })
    .sort((a, b) => a.mtime - b.mtime)
  const left = { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) }
  for (const f of files) {
    if (left.files <= limits.files && left.bytes <= limits.bytes) break
    if (f.name === newest) continue
    fs.rmSync(path.join(dir, f.name), { force: true })
    left.files -= 1
    left.bytes -= f.size
  }
  return left
}

/** After `name` (`size` bytes) is written: counts are estimates between full scans (the first write, then at most every 5 minutes or when over `limits`). */
function bound(dir: string, name: string, size: number, limits: MediaLimits): void {
  const now = Date.now()
  const t = tallies.get(dir)
  if (t && now - t.scannedAt < RESCAN_MS) {
    t.files += 1
    t.bytes += size
    if (t.files <= limits.files && t.bytes <= limits.bytes) return
  }
  tallies.set(dir, { ...evictOldest(dir, name, limits), scannedAt: now })
}

/** Where a source's image that could not be downloaded points: never its (often signed) URL. */
export const UNAVAILABLE_MEDIA = RECORD_MEDIA_UNAVAILABLE

const inflight = new Map<string, Promise<string>>()

/** `url` as `/reviews/media/<file>`, downloaded once; `UNAVAILABLE_MEDIA` when it can't be fetched. */
function download(
  url: string,
  dir: string,
  source: Pick<MediaSource, 'headers' | 'sameRequestOnly'>,
  limits: MediaLimits,
  scope?: string,
): Promise<string> {
  const hash = createHash('sha1')
    .update(scope === undefined ? url : `${scope}\0${url}`)
    .digest('hex')
  const inflightKey = `${dir}\0${hash}`
  const have = fs.existsSync(dir)
    ? fs.readdirSync(dir).find((f) => f.startsWith(`${hash}.`) && NAME.test(f))
    : undefined
  if (have) return Promise.resolve(REVIEWS_MEDIA_PREFIX + have)
  const running = inflight.get(inflightKey)
  if (running) return running
  const job = (async (): Promise<string> => {
    try {
      const { ext, bytes } = await fetchMedia(
        url,
        await source.headers(url),
        source.sameRequestOnly,
      )
      fs.mkdirSync(dir, { recursive: true })
      const name = `${hash}${ext}`
      const part = path.join(dir, `.${name}.${process.pid}.part`)
      fs.writeFileSync(part, bytes, { mode: 0o600 })
      fs.renameSync(part, path.join(dir, name))
      bound(dir, name, bytes.length, limits)
      return REVIEWS_MEDIA_PREFIX + name
    } catch {
      return UNAVAILABLE_MEDIA
    }
  })().finally(() => inflight.delete(inflightKey))
  inflight.set(inflightKey, job)
  return job
}

export const isGithubUpload = isRecordGithubUpload
export const isLinearUpload = isRecordLinearUpload
