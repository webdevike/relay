// Images in Reviews markdown, served from the host (port of evaos-electron's
// main/reviews/review-media.ts and slack-media.ts). GitHub's uploads (`github.com/user-attachments`,
// `private-user-images`) open only with gh's login, Linear's with the key, and GitHub writes most of
// them as HTML `<img>` tags: each is downloaded once into `ReviewMedia.dir` and the markdown points at
// the host path `/reviews/media/<file>/<token>`, which the phone prefixes with the host URL. Slack's
// files come through the Slack desktop app on this Mac (its debugging port, 127.0.0.1:9333): one
// read-only script in its app.slack.com page asks `files.info` and fetches the file with the page's
// session. Nothing is typed, clicked, navigated or written there.

import { createHash } from "node:crypto";
import {
  existsSync,
  mkdirSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { imageSources, recordMarkdown, rewriteImages } from "@relay/protocol/markdown-images";
import { isPrivateRecordUrl, isRecordGithubUpload, isRecordLinearUpload, RECORD_MEDIA_EXT, RECORD_MEDIA_PREFIX, RECORD_MEDIA_UNAVAILABLE } from "@relay/protocol/record-media";
import { z } from "zod";
import type { Fetch, ReviewMedia } from "./linear";

const EXT = new Map<string, string>(Object.entries(RECORD_MEDIA_EXT));

export interface MediaSource {
  /** Whether an image at this URL is downloaded (else it stays as it is). */
  match: (url: string) => boolean;
  /** Request headers for one download (auth), sent only to this URL's own origin. */
  headers: (url: string) => Promise<Record<string, string>>;
}

export const isGithubUpload = isRecordGithubUpload;
export const isLinearUpload = isRecordLinearUpload;

/** A URL as origin + path: a signed URL's query (GitHub's JWT) never goes into an error or a log. */
export function redactUrl(url: string): string {
  return URL.canParse(url) ? ((u) => `${u.origin}${u.pathname}`)(new URL(url)) : "(a bad URL)";
}

const MAX_BYTES = 10 * 1024 * 1024;
const MAX_REDIRECTS = 3;
const REDIRECT = new Set([301, 302, 303, 307, 308]);

async function request(
  url: string,
  headers: Record<string, string>,
  signal: AbortSignal,
  fetchFn: Fetch,
): Promise<Response> {
  try {
    return await fetchFn(url, { headers, redirect: "manual", signal });
  } catch {
    throw new Error(`Couldn't fetch ${redactUrl(url)}`);
  }
}

/** Where a redirect from `url` leads; only another private upload over HTTPS, at most `MAX_REDIRECTS` times. */
function nextHop(res: Response, url: string, hop: number): string {
  if (hop >= MAX_REDIRECTS) throw new Error(`Too many redirects at ${redactUrl(url)}`);
  const location = res.headers.get("location") ?? "";
  const next = URL.canParse(location, url) ? new URL(location, url).href : "";
  if (!isGithubUpload(next) && !isLinearUpload(next))
    throw new Error(`${redactUrl(url)} redirected to a host that is not allowed`);
  return next;
}

/** The body, refused past `MAX_BYTES` (announced or streamed). */
async function capped(res: Response, url: string): Promise<Buffer> {
  const tooBig = (): Error => new Error(`${redactUrl(url)} is over 10 MB`);
  if (Number(res.headers.get("content-length") ?? 0) > MAX_BYTES) throw tooBig();
  const reader = res.body?.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (let r = await reader?.read(); r !== undefined && !r.done; r = await reader?.read()) {
    size += r.value.byteLength;
    if (size > MAX_BYTES) {
      await reader?.cancel();
      throw tooBig();
    }
    chunks.push(r.value);
  }
  return Buffer.concat(chunks, size);
}

/**
 * One image: redirects followed by hand, auth only to `url`'s own origin (a GitHub token never goes
 * to another host, a Linear key never to GitHub), at most 10 MB in 20 s. Errors name the URL
 * without its query.
 */
export async function fetchMedia(
  url: string,
  headers: Record<string, string>,
  fetchFn: Fetch,
  signal = AbortSignal.timeout(20_000),
): Promise<{ ext: string; bytes: Buffer }> {
  const origin = new URL(url).origin;
  let at = url;
  for (let hop = 0; ; hop += 1) {
    const res = await request(at, new URL(at).origin === origin ? headers : {}, signal, fetchFn);
    if (REDIRECT.has(res.status)) {
      await res.body?.cancel();
      at = nextHop(res, at, hop);
      continue;
    }
    if (!res.ok) throw new Error(`${redactUrl(at)} answered ${String(res.status)}`);
    const ext = EXT.get((res.headers.get("content-type") ?? "").split(";")[0]?.trim().toLowerCase() ?? "");
    if (ext === undefined) {
      await res.body?.cancel();
      throw new Error(`${redactUrl(at)} is not supported media`);
    }
    return { ext, bytes: await capped(res, at) };
  }
}

/** A file of `media` named `<sha1 of key><ext>`, when it is there. */
function kept(media: ReviewMedia, key: string): string | undefined {
  const sha = createHash("sha1").update(key).digest("hex");
  return existsSync(media.dir)
    ? readdirSync(media.dir).find((f) => f.startsWith(`${sha}.`) && !f.endsWith(".part"))
    : undefined;
}

export interface MediaLimits {
  files: number;
  bytes: number;
}

/** The media dir's bound: past either, the oldest files go (an evicted one downloads again on its next render). */
export const MEDIA_LIMITS: MediaLimits = { files: 2000, bytes: 500 * 1024 * 1024 };
const RESCAN_MS = 5 * 60_000;

/** Per dir: files and bytes at the last full scan plus what was written since. */
const tallies = new Map<string, { files: number; bytes: number; scannedAt: number }>();

/** Deletes the oldest files of `dir` (never `newest`) until it fits `limits`; answers what is left. */
function evictOldest(
  dir: string,
  newest: string,
  limits: MediaLimits,
): { files: number; bytes: number } {
  const files = readdirSync(dir)
    .filter((f) => !f.startsWith("."))
    .flatMap((name) => {
      const s = statSync(join(dir, name), { throwIfNoEntry: false });
      return s?.isFile() === true ? [{ name, size: s.size, mtime: s.mtimeMs }] : [];
    })
    .sort((a, b) => a.mtime - b.mtime);
  const left = { files: files.length, bytes: files.reduce((n, f) => n + f.size, 0) };
  for (const f of files) {
    if (left.files <= limits.files && left.bytes <= limits.bytes) break;
    if (f.name === newest) continue;
    rmSync(join(dir, f.name), { force: true });
    left.files -= 1;
    left.bytes -= f.size;
  }
  return left;
}

/** After `name` (`size` bytes) is written: counts are estimates between full scans (the first write, then at most every 5 minutes or when over `limits`). */
function bound(dir: string, name: string, size: number, limits: MediaLimits): void {
  const now = Date.now();
  const t = tallies.get(dir);
  if (t !== undefined && now - t.scannedAt < RESCAN_MS) {
    t.files += 1;
    t.bytes += size;
    if (t.files <= limits.files && t.bytes <= limits.bytes) return;
  }
  tallies.set(dir, { ...evictOldest(dir, name, limits), scannedAt: now });
}

/** Writes `bytes` as `<sha1 of key><ext>` (0600), keeping the dir in `media.limits`; answers the file name. */
function keep(media: ReviewMedia, key: string, ext: string, bytes: Buffer): string {
  const name = `${createHash("sha1").update(key).digest("hex")}${ext}`;
  mkdirSync(media.dir, { recursive: true, mode: 0o700 });
  const part = join(media.dir, `.${name}.${String(process.pid)}.part`);
  writeFileSync(part, bytes, { mode: 0o600 });
  renameSync(part, join(media.dir, name));
  bound(media.dir, name, bytes.length, media.limits);
  return name;
}

/** Where a source's image that could not be downloaded points: never its (often signed) URL. */
export const UNAVAILABLE_MEDIA = RECORD_MEDIA_UNAVAILABLE;

const inflight = new Map<string, Promise<string>>();

/** `url` as a host media path, downloaded once with `source`'s headers; `UNAVAILABLE_MEDIA` on failure. */
function download(
  url: string,
  media: ReviewMedia,
  source: MediaSource,
  fetchFn: Fetch,
  scope?: string,
  signal?: AbortSignal,
): Promise<string> {
  const key = scope === undefined ? url : `${scope}\0${url}`;
  const inflightKey = `${media.dir}\0${key}`;
  const have = kept(media, key);
  if (have !== undefined) return Promise.resolve(media.path(have));
  const running = inflight.get(inflightKey);
  if (running !== undefined) return running;
  const job = (async (): Promise<string> => {
    try {
      if (signal?.aborted) return UNAVAILABLE_MEDIA;
      const headers = await source.headers(url);
      if (signal?.aborted) return UNAVAILABLE_MEDIA;
      const { ext, bytes } = await fetchMedia(url, headers, fetchFn, signal);
      return media.path(keep(media, key, ext, bytes));
    } catch {
      return UNAVAILABLE_MEDIA;
    }
  })().finally(() => inflight.delete(inflightKey));
  inflight.set(inflightKey, job);
  return job;
}

/**
 * Every image in `md` as markdown (`@relay/protocol/markdown-images`: `<img>` tags become
 * `![alt](src "w=N")`, titles stay), images a source matches pointing at the host's copy. A source's
 * image that fails to download points at `UNAVAILABLE_MEDIA` (its URL may be signed); other images
 * keep their URL. A link around an image whose destination a source matches is dropped (the image
 * stays), so a signed URL never survives as a link either.
 */
export async function localizeImages(
  md: string,
  media: ReviewMedia,
  sources: readonly MediaSource[],
  fetchFn: Fetch,
): Promise<string> {
  const local = new Map(
    await Promise.all(
      imageSources(md).flatMap((url) => {
        const source = sources.find((s) => s.match(url));
        return source === undefined
          ? []
          : [download(url, media, source, fetchFn).then((to) => [url, to] as const)];
      }),
    ),
  );
  return rewriteImages(
    md,
    (url) =>
      local.get(url) ?? (sources.some((s) => s.match(url)) ? UNAVAILABLE_MEDIA : undefined),
  );
}

/**
 * Only provider uploads actually referenced by this fetched parent are eligible. File names and
 * capabilities are scoped by parent, so the same provider URL cannot borrow another record's cache.
 * No client supplies a URL to the HTTP media endpoint; it only reads a previously minted file.
 */
export async function localizeRecordMedia(
  scope: string,
  bodies: readonly string[],
  attachments: readonly string[],
  media: ReviewMedia,
  fetchFn: Fetch,
  auth: { linear: () => string | null; github: () => Promise<Record<string, string>> },
): Promise<{ bodies: string[]; attachments: Map<string, string> }> {
  const normalized = bodies.map((md) => recordMarkdown(md, true));
  const linear: MediaSource = {
    match: isLinearUpload,
    headers: () => {
      const key = auth.linear();
      return Promise.resolve(key === null ? {} : { authorization: key });
    },
  };
  const github: MediaSource = {
    match: isGithubUpload,
    // The browser-facing GitHub endpoint can redeem the login. Signed CDN URLs need no gh token.
    headers: (url) => new URL(url).hostname === "github.com" ? auth.github() : Promise.resolve({}),
  };
  const urls = new Set(attachments);
  for (const md of normalized) for (const url of imageSources(md)) urls.add(url);
  const eligible: { url: string; source: MediaSource }[] = [];
  for (const url of urls) {
    const source = linear.match(url) ? linear : github.match(url) ? github : null;
    if (source !== null) eligible.push({ url, source });
    if (eligible.length === 64) break;
  }
  const signal = AbortSignal.timeout(12_000);
  const found = new Map<string, string>();
  let cursor = 0;
  await Promise.all(Array.from({ length: Math.min(8, eligible.length) }, async () => {
    for (let item = eligible[cursor++]; item !== undefined && !signal.aborted; item = eligible[cursor++]) {
      found.set(item.url, await download(item.url, media, item.source, fetchFn, scope, signal));
    }
  }));
  return {
    bodies: normalized.map((md) => rewriteImages(md, (url) =>
      found.get(url) ?? (isPrivateRecordUrl(url) || url.startsWith(RECORD_MEDIA_PREFIX) ? UNAVAILABLE_MEDIA : undefined),
    isPrivateRecordUrl)),
    attachments: found,
  };
}

export const SLACK_CDP = "http://127.0.0.1:9333";
const MAX_FULL_BYTES = 12 * 1024 * 1024;

/** The script run in Slack's page: `files.info` with Slack's own session, then the image as base64. */
export function slackFetchScript(fileId: string, maxBytes = MAX_FULL_BYTES): string {
  return `(async () => {
  try {
    const cfg = JSON.parse(localStorage.getItem('localConfig_v2') || '{}');
    const team = Object.values(cfg.teams || {})[0];
    if (!team) return { error: 'Slack is not signed in' };
    const body = new FormData();
    body.append('token', team.token);
    body.append('file', ${JSON.stringify(fileId)});
    const info = await (await fetch('/api/files.info', { method: 'POST', body, credentials: 'include' })).json();
    if (!info.ok) return { error: 'files.info: ' + info.error };
    const f = info.file;
    if (!/^image\\//.test(f.mimetype || '')) return { error: 'not an image' };
    const url = (f.size || 0) <= ${String(maxBytes)} ? (f.url_private || f.thumb_1024) : (f.thumb_1024 || f.thumb_720 || f.url_private);
    const res = await fetch(url, { credentials: 'include' });
    if (!res.ok) return { error: 'download ' + res.status };
    const type = (res.headers.get('content-type') || f.mimetype || '').split(';')[0];
    const bytes = new Uint8Array(await res.arrayBuffer());
    let bin = '';
    for (let i = 0; i < bytes.length; i += 0x8000) bin += String.fromCharCode.apply(null, bytes.subarray(i, i + 0x8000));
    return { type, data: btoa(bin) };
  } catch (e) {
    return { error: String((e && e.message) || e) };
  }
})()`;
}

const Targets = z.array(
  z.object({ type: z.string(), url: z.string(), webSocketDebuggerUrl: z.string().optional() }),
);
const Answer = z.union([
  z.object({ type: z.string(), data: z.string() }),
  z.object({ error: z.string() }).passthrough(),
]);

/** Evaluates `expression` in Slack's client page; null when Slack is not listening on `cdp`. */
async function evaluate(expression: string, cdp: string): Promise<unknown> {
  let targets: z.infer<typeof Targets>;
  try {
    targets = Targets.parse(
      await (await fetch(`${cdp}/json/list`, { signal: AbortSignal.timeout(2_000) })).json(),
    );
  } catch {
    return null;
  }
  const page = targets.find((t) => t.type === "page" && t.url.includes("app.slack.com/client"));
  if (page?.webSocketDebuggerUrl === undefined) return null;
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  const timer = setTimeout(() => {
    reject(new Error("Slack did not answer"));
  }, 60_000);
  ws.onerror = () => {
    reject(new Error("Could not reach Slack"));
  };
  ws.onopen = () => {
    ws.send(
      JSON.stringify({
        id: 1,
        method: "Runtime.evaluate",
        params: { expression, awaitPromise: true, returnByValue: true },
      }),
    );
  };
  ws.onmessage = (e) => {
    const m = JSON.parse(String(e.data)) as {
      id?: number;
      result?: { result?: { value?: unknown } };
    };
    if (m.id === 1) resolve(m.result?.result?.value ?? { error: "no answer" });
  };
  try {
    return await promise;
  } finally {
    clearTimeout(timer);
    ws.close();
  }
}

const slackInflight = new Map<string, Promise<string | null>>();

/** Slack file `fileId` as a host media path, fetched once through Slack's page; null when it can't be. */
export function slackImage(
  fileId: string,
  media: ReviewMedia,
  cdp = SLACK_CDP,
): Promise<string | null> {
  const key = `slack:${fileId}`;
  const have = kept(media, key);
  if (have !== undefined) return Promise.resolve(media.path(have));
  const running = slackInflight.get(key);
  if (running !== undefined) return running;
  const job = (async (): Promise<string | null> => {
    try {
      const a = Answer.safeParse(await evaluate(slackFetchScript(fileId), cdp));
      if (!a.success || "error" in a.data) return null;
      const ext = EXT.get(a.data.type.toLowerCase());
      if (ext === undefined) return null;
      return media.path(keep(media, key, ext, Buffer.from(a.data.data, "base64")));
    } catch {
      return null;
    }
  })().finally(() => slackInflight.delete(key));
  slackInflight.set(key, job);
  return job;
}
