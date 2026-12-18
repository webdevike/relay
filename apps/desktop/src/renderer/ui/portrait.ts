import { assistantAvatarSvg } from '@relay/portrait-motion'
import type { AssistantPortrait } from '@evaos/contract'
import { mediaUrl } from '../chat/widgets/media-url'

/**
 * A deterministic illustrated portrait as an SVG data URI; no network involved. The drawing is the
 * shared `assistantAvatarSvg` (also behind the canvas host's `/canvas/avatar/<key>`): a string is a
 * notionists seed on a transparent background; a designed portrait draws its style and part
 * options on its paper color, when it has one, which the round frame it sits in makes its disc.
 * A portrait with a photo (`image`) is that photo through `relay-media:`; every frame crops it
 * round with `object-fit: cover`.
 */
export function portrait(of: string | AssistantPortrait): string {
  if (typeof of !== 'string' && of.image) return mediaUrl(of.image)
  return drawnPortrait(of)
}

/** The DiceBear drawing of `of` as an SVG data URI, whatever `image` says. */
export function drawnPortrait(of: string | AssistantPortrait): string {
  return `data:image/svg+xml;charset=utf-8,${encodeURIComponent(assistantAvatarSvg(of))}`
}
