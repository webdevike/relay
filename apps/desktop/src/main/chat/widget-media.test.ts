import * as fs from 'node:fs'
import * as http from 'node:http'
import type { AddressInfo } from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest'
import {
  handleMediaRequest,
  hostMediaUrl,
  MediaError,
  parseRange,
  resolveMedia,
  type MediaDeps,
} from './widget-media'

const PNG = Buffer.from('89504e470d0a1a0a0000000d49484452', 'hex')
const CLIP = Buffer.from('....ftypisom0123456789abcdef')
const POSTER = Buffer.from('ffd8ffe000104a464946', 'hex')
const hits: string[] = []
let server: http.Server
let port = 0
let root = ''
let deps: MediaDeps

beforeAll(async () => {
  server = http.createServer((req, res) => {
    hits.push(req.url ?? '')
    if (req.url === '/a.png') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(PNG)
    } else if (req.url === '/drops/d1/t1') {
      res.writeHead(200, { 'Content-Type': 'audio/wav' })
      res.end(Buffer.from('RIFFxxxxWAVE'))
    } else if (req.url === '/drops/vid1/tok1') {
      res.writeHead(200, { 'Content-Type': 'video/mp4' })
      res.end(CLIP)
    } else if (req.url === '/drops/vid1/tok1/poster') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' })
      res.end(POSTER)
    } else if (req.url === '/assistant/avatar/mint/h1') {
      res.writeHead(200, { 'Content-Type': 'image/png' })
      res.end(PNG)
    } else if (req.url === '/meetings/shots/m1/tok/3') {
      res.writeHead(200, { 'Content-Type': 'image/jpeg' })
      res.end(POSTER)
    } else if (req.url === '/drops/scan/tok') {
      res.writeHead(200, {
        'Content-Type': 'model/gltf-binary',
        'Content-Length': '2048',
        'Content-Disposition': `attachment; filename="${encodeURIComponent('scan one.glb')}"`,
      })
      res.end(req.method === 'HEAD' ? undefined : Buffer.alloc(2048))
    } else if (req.url === '/big.bin') {
      res.writeHead(200)
      res.end(Buffer.alloc(64))
    } else {
      res.writeHead(404)
      res.end()
    }
  })
  await new Promise<void>((r) => server.listen(0, '127.0.0.1', r))
  port = (server.address() as AddressInfo).port
})

afterAll(() => {
  server.close()
})

beforeEach(() => {
  hits.length = 0
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-widget-media-'))
  deps = { cacheDir: path.join(root, 'cache'), servePort: () => port, home: root }
})

const request = (src: string, headers: Record<string, string> = {}) =>
  handleMediaRequest(
    new Request(`relay-media://media/?src=${encodeURIComponent(src)}`, { headers }),
    deps,
  )

describe('resolveMedia', () => {
  it('downloads an http(s) URL once into the cache', async () => {
    const url = `http://127.0.0.1:${port}/a.png`
    const first = await resolveMedia(url, deps)
    const second = await resolveMedia(url, deps)
    expect(first).toBe(second)
    expect(path.dirname(first)).toBe(deps.cacheDir)
    expect(path.basename(first)).toMatch(/^[a-f0-9]{64}\.png$/)
    expect(fs.readFileSync(first)).toEqual(PNG)
    expect(hits).toEqual(['/a.png'])
  })

  it('shares one fetch between concurrent requests', async () => {
    const url = `http://127.0.0.1:${port}/a.png`
    const [a, b] = await Promise.all([resolveMedia(url, deps), resolveMedia(url, deps)])
    expect(a).toBe(b)
    expect(hits).toEqual(['/a.png'])
  })

  it('fetches a drop from the local Relay host and names it by its content type', async () => {
    const file = await resolveMedia('/drops/d1/t1', deps)
    expect(hits).toEqual(['/drops/d1/t1'])
    expect(file.endsWith('.wav')).toBe(true)
  })

  it("fetches an assistant's photo from the Relay host like a drop", async () => {
    const file = await resolveMedia('/assistant/avatar/mint/h1', deps)
    expect(hits).toEqual(['/assistant/avatar/mint/h1'])
    expect(file.endsWith('.png')).toBe(true)
    await expect(
      resolveMedia('/assistant/avatar/mint/h1', { ...deps, servePort: () => null }),
    ).rejects.toMatchObject({ status: 503 })
    expect(hostMediaUrl('/assistant/avatar/mint', deps)).toBeNull()
  })

  it("fails a drop when Relay isn't running", async () => {
    await expect(
      resolveMedia('/drops/d1/t1', { ...deps, servePort: () => null }),
    ).rejects.toMatchObject({
      status: 503,
    })
  })

  it("fetches a meeting's screen snapshot from the Relay host", async () => {
    const file = await resolveMedia('/meetings/shots/m1/tok/3', deps)
    expect(hits).toEqual(['/meetings/shots/m1/tok/3'])
    expect(file.endsWith('.jpg')).toBe(true)
    // Only a numbered shot goes to the host; anything else is treated as a local path.
    await expect(resolveMedia('/meetings/shots/m1/tok/x', deps)).rejects.toMatchObject({
      status: 403,
    })
  })

  it('fails and keeps nothing for a missing or oversized download', async () => {
    await expect(resolveMedia(`http://127.0.0.1:${port}/nope.png`, deps)).rejects.toMatchObject({
      status: 404,
    })
    await expect(
      resolveMedia(`http://127.0.0.1:${port}/big.bin`, { ...deps, maxBytes: 16 }),
    ).rejects.toMatchObject({ status: 413 })
    expect(fs.readdirSync(deps.cacheDir)).toEqual([])
  })

  it('serves local media files by extension only', async () => {
    fs.writeFileSync(path.join(root, 'me.png'), PNG)
    fs.writeFileSync(path.join(root, 'cup.glb'), 'glTF')
    fs.writeFileSync(path.join(root, 'notes.txt'), 'secret')
    expect(await resolveMedia('~/me.png', deps)).toBe(path.join(root, 'me.png'))
    expect(await resolveMedia(path.join(root, 'cup.glb'), deps)).toBe(path.join(root, 'cup.glb'))
    await expect(resolveMedia(path.join(root, 'notes.txt'), deps)).rejects.toMatchObject({
      status: 403,
    })
    await expect(resolveMedia('~/gone.png', deps)).rejects.toMatchObject({ status: 404 })
    await expect(resolveMedia('me.png', deps)).rejects.toBeInstanceOf(MediaError)
    expect(hits).toEqual([])
  })
})

describe('parseRange', () => {
  it('reads open, closed and suffix ranges and rejects unsatisfiable ones', () => {
    expect(parseRange('bytes=0-', 10)).toEqual({ start: 0, end: 9 })
    expect(parseRange('bytes=2-4', 10)).toEqual({ start: 2, end: 4 })
    expect(parseRange('bytes=5-99', 10)).toEqual({ start: 5, end: 9 })
    expect(parseRange('bytes=-3', 10)).toEqual({ start: 7, end: 9 })
    expect(parseRange('bytes=10-', 10)).toBeNull()
    expect(parseRange('bytes=4-2', 10)).toBeNull()
    expect(parseRange('bytes=-', 10)).toBeNull()
    expect(parseRange('items=0-1', 10)).toBeNull()
  })
})

describe('handleMediaRequest', () => {
  it('answers with the content type and the whole file', async () => {
    fs.writeFileSync(path.join(root, 'clip.mp4'), Buffer.from('0123456789'))
    const res = await request('~/clip.mp4')
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('video/mp4')
    expect(res.headers.get('accept-ranges')).toBe('bytes')
    expect(res.headers.get('content-length')).toBe('10')
    expect(await res.text()).toBe('0123456789')
  })

  it('answers a Range request with 206 and the slice', async () => {
    fs.writeFileSync(path.join(root, 'clip.mp4'), Buffer.from('0123456789'))
    const res = await request('~/clip.mp4', { Range: 'bytes=2-5' })
    expect(res.status).toBe(206)
    expect(res.headers.get('content-range')).toBe('bytes 2-5/10')
    expect(res.headers.get('content-length')).toBe('4')
    expect(await res.text()).toBe('2345')
    const bad = await request('~/clip.mp4', { Range: 'bytes=20-' })
    expect(bad.status).toBe(416)
    expect(bad.headers.get('content-range')).toBe('bytes */10')
  })

  it('reports a failed source with its status', async () => {
    expect((await request('~/missing.png')).status).toBe(404)
    expect((await request('~/notes.txt')).status).toBe(403)
    expect((await handleMediaRequest(new Request('relay-media://media/'), deps)).status).toBe(400)
  })
})

describe('media info', () => {
  it("answers a drop's size and name from a HEAD and downloads nothing", async () => {
    const res = await handleMediaRequest(
      new Request(`relay-media://info/?src=${encodeURIComponent('/drops/scan/tok')}`),
      deps,
    )
    expect(await res.json()).toEqual({ size: 2048, name: 'scan one.glb' })
    expect(fs.existsSync(deps.cacheDir)).toBe(false)
  })

  it('stats a local file', async () => {
    fs.writeFileSync(path.join(root, 'cube.glb'), Buffer.alloc(10))
    const res = await handleMediaRequest(
      new Request(`relay-media://info/?src=${encodeURIComponent('~/cube.glb')}`),
      deps,
    )
    expect(await res.json()).toEqual({ size: 10, name: 'cube.glb' })
  })
})

describe('video drops', () => {
  it('serves a cached video drop as video/mp4 and seeks with Range → 206', async () => {
    const whole = await request('/drops/vid1/tok1')
    expect(whole.status).toBe(200)
    expect(whole.headers.get('content-type')).toBe('video/mp4')
    expect(whole.headers.get('accept-ranges')).toBe('bytes')
    expect(Buffer.from(await whole.arrayBuffer())).toEqual(CLIP)
    const slice = await request('/drops/vid1/tok1', { Range: 'bytes=12-' })
    expect(slice.status).toBe(206)
    expect(slice.headers.get('content-type')).toBe('video/mp4')
    expect(slice.headers.get('content-range')).toBe(`bytes 12-${CLIP.length - 1}/${CLIP.length}`)
    expect(await slice.text()).toBe(CLIP.subarray(12).toString())
    // Downloaded once; every range after comes from the cache.
    expect(hits).toEqual(['/drops/vid1/tok1'])
  })

  it('answers HEAD with the type and length only, so chat can tell a video drop', async () => {
    const res = await handleMediaRequest(
      new Request(`relay-media://media/?src=${encodeURIComponent('/drops/vid1/tok1')}`, {
        method: 'HEAD',
      }),
      deps,
    )
    expect(res.status).toBe(200)
    expect(res.headers.get('content-type')).toBe('video/mp4')
    expect(res.headers.get('content-length')).toBe(String(CLIP.length))
    expect(res.body).toBeNull()
  })

  it("serves a video drop's poster frame, and 404s when the host made none", async () => {
    const poster = await request('/drops/vid1/tok1/poster')
    expect(poster.status).toBe(200)
    expect(poster.headers.get('content-type')).toBe('image/jpeg')
    expect(Buffer.from(await poster.arrayBuffer())).toEqual(POSTER)
    expect((await request('/drops/d1/t1/poster')).status).toBe(404)
    expect((await request('/drops/d1/t1/other')).status).toBe(403)
  })
})
