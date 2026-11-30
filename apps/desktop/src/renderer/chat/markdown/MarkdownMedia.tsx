import { createContext, useContext, useEffect, useRef, useState, type CSSProperties } from 'react'
import type { ChatImage } from '@evaos/chat-core/message'
import { isLocalRecordMedia } from '@relay/protocol/record-media'
import { IMAGE_DRAG_TYPE } from '../../canvas/image-drop'
import { ImageViewer } from '../ImageViewer'
import { collectMessageImages } from './collect-images'
import { mediaUrl } from '../widgets/media-url'
import { mediaErrorText, useRenderFailure } from '../widgets/render-report'
import { useMediaSlot } from '../widgets/media-slot'
import { mediaTarget } from '../media-actions/media-actions'
import { useMediaMenu } from '../media-actions/MediaMenu'
import { useVideoViewer } from '../media-actions/VideoViewer'

/**
 * `![caption](src)` in a reply: an image, an inline video or an audio player when `src` is one.
 * Agents embed all of them the same way, so the client decides (the Relay drop contract):
 * - a Relay drop (`/drops/<id>/<token>`) is a video (audio) when its served Content-Type is
 *   `video/*` (`audio/*`); main answers a HEAD on the relay-media: URL with the drop's type, and
 *   the poster frame is the drop's `/poster` path when the host made one;
 * - a drop served as anything else (a GLB, a PDF) is a file card: markdown can't show it inline,
 *   so the agent is told to repost it (a GLB only renders in an openui Model block);
 * - an http(s) URL is a video when its path ends .mp4, .webm, .mov or .m4v, audio on .mp3, .m4a,
 *   .aac, .wav, .flac, .ogg or .opus;
 * - everything else stays an image.
 * Videos stream at their turn (media-slot.ts: near the viewport, newest message first); images are
 * the browser's lazy ones, since an image of unknown size has no frame to wait in.
 */
export type MediaKind =
  | { kind: 'image'; probeError?: string }
  | { kind: 'video'; poster: string | null }
  | { kind: 'audio' }
  | { kind: 'file'; type: string }

const DROP = /^\/drops\/[^/]+\/[^/]+$/
const VIDEO_PATH = /\.(mp4|webm|mov|m4v)$/i
const AUDIO_PATH = /\.(mp3|m4a|aac|wav|flac|ogg|opus)$/i
const IMAGE: MediaKind = { kind: 'image' }
const URL_VIDEO: MediaKind = { kind: 'video', poster: null }
const AUDIO: MediaKind = { kind: 'audio' }

/** Whether an http(s) src is a video by its URL path. */
export function urlIsVideo(src: string): boolean {
  if (!/^https?:\/\//i.test(src)) return false
  try {
    return VIDEO_PATH.test(new URL(src).pathname)
  } catch {
    return false
  }
}

/** Whether an http(s) src is audio by its URL path. */
function urlIsAudio(src: string): boolean {
  if (!/^https?:\/\//i.test(src)) return false
  try {
    return AUDIO_PATH.test(new URL(src).pathname)
  } catch {
    return false
  }
}

/** What a src is without asking main: known for URLs and files, null for a drop not probed yet. */
function knownKind(src: string): MediaKind | null {
  if (DROP.test(src)) return probed.get(src) ?? null
  if (isLocalRecordMedia(src)) {
    if (AUDIO_PATH.test(src)) return AUDIO
    if (VIDEO_PATH.test(src)) return URL_VIDEO
  }
  if (urlIsAudio(src)) return AUDIO
  return urlIsVideo(src) ? URL_VIDEO : IMAGE
}

/** Settled drop probes, so a row the virtual list remounts draws at once. */
const probed = new Map<string, MediaKind>()
const probing = new Map<string, Promise<MediaKind>>()

/** A HEAD answered with an error status: the probe reports it rather than guess quietly. */
class HeadStatus extends Error {
  constructor(readonly status: number) {
    super(`HTTP ${status}`)
  }
}

async function head(src: string): Promise<Response> {
  const res = await fetch(mediaUrl(src), { method: 'HEAD' })
  if (!res.ok) throw new HeadStatus(res.status)
  return res
}

/**
 * A drop's kind from its served Content-Type, and for a video whether its poster exists. Settled
 * answers are kept; a failure (Relay not running, drop gone) is not, so a later mount asks again,
 * and meanwhile the src draws as an image like before (an error status rides along as
 * `probeError`, so the agent hears it).
 */
export function probeDrop(src: string): Promise<MediaKind> {
  const running = probing.get(src)
  if (running) return running
  const job = (async (): Promise<MediaKind> => {
    const type = ((await head(src)).headers.get('content-type') ?? '').toLowerCase()
    if (type.startsWith('audio/')) return AUDIO
    if (type === '' || type.startsWith('image/')) return IMAGE
    if (!type.startsWith('video/')) return { kind: 'file', type: type.split(';')[0]!.trim() }
    const posterSrc = `${src}/poster`
    const poster = await head(posterSrc).then(
      () => mediaUrl(posterSrc),
      () => null,
    )
    return { kind: 'video', poster }
  })().then(
    (kind) => {
      probed.set(src, kind)
      return kind
    },
    (err: unknown): MediaKind =>
      err instanceof HeadStatus ? { kind: 'image', probeError: err.message } : IMAGE,
  )
  probing.set(src, job)
  void job.finally(() => probing.delete(src))
  return job
}

/** Test hook: forget every drop probe. */
export function clearMediaProbes(): void {
  probed.clear()
  probing.clear()
}

function useMediaKind(src: string): MediaKind | null {
  const [kind, setKind] = useState(() => knownKind(src))
  useEffect(() => {
    const known = knownKind(src)
    setKind(known)
    if (known) return
    let live = true
    void probeDrop(src).then((k) => {
      if (live) setKind(k)
    })
    return () => {
      live = false
    }
  }, [src])
  return kind
}

function MarkdownVideo({
  src,
  poster,
  caption,
}: {
  src: string
  poster: string | null
  caption: string
}) {
  const [failed, setFailed] = useState(false)
  const report = useRenderFailure()
  const { ref, live, settled } = useMediaSlot()
  const media = useMediaMenu()
  const video = useRef<HTMLVideoElement>(null)
  const url = mediaUrl(src)
  const viewer = useVideoViewer({
    video,
    url,
    caption: caption || undefined,
    poster: poster ?? undefined,
  })
  // Spans, not a figure: markdown puts the image inside a paragraph.
  return (
    <span ref={ref} className="eva-md-video" data-testid="md-video">
      {failed ? (
        <span className="eva-md-video-error">Couldn&apos;t load video</span>
      ) : (
        <span className="eva-md-video-box">
          <video
            ref={video}
            src={live ? url : undefined}
            poster={poster ?? undefined}
            controls
            // Full screen is the app's viewer (Download, Cmd+S), not Chromium's.
            controlsList="nofullscreen"
            preload="metadata"
            playsInline
            aria-label={caption || 'Video'}
            onLoadedMetadata={settled}
            onError={(e) => {
              setFailed(true)
              settled()
              report('video', src, mediaErrorText('video', e.currentTarget))
            }}
            onDoubleClick={viewer.open}
            onContextMenu={media.onContextMenu(mediaTarget('video', url, caption))}
          />
          {viewer.button}
        </span>
      )}
      {caption ? <span className="eva-md-video-caption">{caption}</span> : null}
      {media.menu}
      {viewer.viewer}
    </span>
  )
}

/** A native audio player (play, scrub, duration) on the same relay-media URL a video or widget uses. */
function MarkdownAudio({ src, caption }: { src: string; caption: string }) {
  const [failed, setFailed] = useState(false)
  const report = useRenderFailure()
  return (
    <span className="eva-md-audio" data-testid="md-audio">
      {caption ? <span className="eva-md-video-caption">{caption}</span> : null}
      {failed ? (
        <span className="eva-md-video-error">Couldn&apos;t load audio</span>
      ) : (
        <audio
          src={mediaUrl(src)}
          controls
          preload="metadata"
          aria-label={caption || 'Audio'}
          onError={(e) => {
            setFailed(true)
            report('audio', src, mediaErrorText('audio', e.currentTarget))
          }}
        />
      )}
    </span>
  )
}

/** True inside a markdown link: a linked image follows its link instead of opening the viewer. */
export const InLink = createContext(false)

/**
 * A markdown image title: `w=N` or `w=N <title>` (N in 1..2000, from an `<img width>` the Reviews
 * media pipeline rewrote) caps the image at N px within its column, never upscaling, and the rest
 * is the tooltip; any other title stays the image's tooltip.
 */
function imageTitle(title: string | undefined): {
  style: CSSProperties | undefined
  title: string | undefined
} {
  const m = /^w=(\d{1,4})(?:\s+(.*))?$/.exec(title ?? '')
  const w = Number(m?.[1] ?? 0)
  if (w >= 1 && w <= 2000)
    return { style: { maxWidth: `min(${w}px, 100%)` }, title: m?.[2] || undefined }
  return { style: undefined, title: title || undefined }
}

/** The Reviews media pipeline's stand-in for a private image it could not download. */
const UNAVAILABLE_MEDIA = '/reviews/media/unavailable'

/**
 * An image in a reply: a click (or Enter) opens it full size in the image viewer, like a widget's.
 * One that fails, or that the Reviews pipeline could not download, says so in a short line instead
 * of a broken icon.
 */
function MarkdownImage({ src, alt, title }: { src: string; alt: string; title?: string }) {
  const [viewing, setViewing] = useState<{ images: ChatImage[]; start: number } | null>(null)
  const [failed, setFailed] = useState(false)
  const report = useRenderFailure()
  const linked = useContext(InLink)
  const media = useMediaMenu()
  useEffect(() => setFailed(false), [src])
  const url = mediaUrl(src)
  const sized = imageTitle(title)
  const onMenu = media.onContextMenu(mediaTarget('image', url, alt))
  const onError = (): void => {
    setFailed(true)
    report('image', src, 'image failed to load')
  }
  if (src === UNAVAILABLE_MEDIA)
    return (
      <span className="eva-md-video-error" data-testid="md-image-error">
        Image unavailable
      </span>
    )
  if (failed)
    return (
      <span className="eva-md-video-error" data-testid="md-image-error">
        Image failed to load
      </span>
    )
  if (linked)
    return (
      <>
        <img
          src={url}
          alt={alt}
          title={sized.title}
          style={sized.style}
          loading="lazy"
          draggable={false}
          onError={onError}
          onContextMenu={onMenu}
        />
        {media.menu}
      </>
    )
  return (
    <>
      <button
        type="button"
        className="eva-md-image"
        style={sized.style}
        aria-label={`Open ${alt || 'image'}`}
        data-testid="md-image"
        onContextMenu={onMenu}
        onClick={(e) => setViewing(collectMessageImages(e.currentTarget))}
      >
        <img
          src={url}
          alt={alt}
          title={sized.title}
          style={sized.style}
          loading="lazy"
          draggable
          onDragStart={(e) => e.dataTransfer.setData(IMAGE_DRAG_TYPE, url)}
          onError={onError}
        />
      </button>
      {media.menu}
      {viewing ? (
        <ImageViewer
          images={viewing.images}
          start={viewing.start}
          opened
          onClose={() => setViewing(null)}
        />
      ) : null}
    </>
  )
}

/** What the agent hears about a drop markdown can't draw, by its served type. */
export function fileError(type: string): string {
  return type.startsWith('model/')
    ? `served ${type}: 3D models only render in an openui Model block`
    : `served ${type}: markdown can't show it`
}

/** A drop markdown can't draw inline (a GLB, a PDF): its caption and a plain note, never a broken image. */
function MarkdownFile({ caption, type }: { caption: string; type: string }) {
  return (
    <span className="eva-md-audio" data-testid="md-file" data-type={type}>
      <span className="eva-md-video-caption">{caption || 'File'}</span>
      <span className="eva-md-video-error">Can&apos;t show this inline ({type})</span>
    </span>
  )
}

/** Drops, http(s) URLs and local files all load through main's relay-media protocol, like widgets. */
export function MarkdownMedia({ src, alt, title }: { src: string; alt: string; title?: string }) {
  const kind = useMediaKind(src)
  const report = useRenderFailure()
  useEffect(() => {
    if (kind?.kind === 'file')
      report(kind.type.startsWith('model/') ? 'model' : 'image', src, fileError(kind.type))
    else if (kind?.kind === 'image' && kind.probeError !== undefined)
      report('image', src, kind.probeError)
  }, [kind, src, report])
  if (kind === null) return <span className="eva-md-media-pending" data-testid="md-media-pending" />
  if (kind.kind === 'video') return <MarkdownVideo src={src} poster={kind.poster} caption={alt} />
  if (kind.kind === 'audio') return <MarkdownAudio src={src} caption={alt} />
  if (kind.kind === 'file') return <MarkdownFile caption={alt} type={kind.type} />
  return <MarkdownImage src={src} alt={alt} title={title} />
}
