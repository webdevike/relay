import type { AssistantPortrait } from '@evaos/contract'
import { mediaUrl } from '../chat/widgets/media-url'
import { drawnPortrait } from './portrait'

const thumbs = new Map<string, Promise<string>>()

/**
 * `of` as a self-contained `data:` image of `px` pixels (for surfaces that cannot load
 * `relay-media:`: the floating tab's window, the cursor drawn into a web page). A photo is fetched,
 * cropped square (cover) onto the portrait's paper and memoized; when it cannot load, the DiceBear
 * drawing stands in.
 */
export function portraitData(of: string | AssistantPortrait, px: number): Promise<string> {
  if (typeof of === 'string' || !of.image) return Promise.resolve(drawnPortrait(of))
  const key = `${px}:${of.image}:${of.colors?.paper ?? ''}`
  let thumb = thumbs.get(key)
  if (thumb === undefined) {
    thumb = photoThumb(of, px).catch(() => {
      thumbs.delete(key)
      return drawnPortrait(of)
    })
    thumbs.set(key, thumb)
  }
  return thumb
}

async function photoThumb(of: AssistantPortrait, px: number): Promise<string> {
  const res = await fetch(mediaUrl(of.image!))
  if (!res.ok) throw new Error(`photo ${res.status}`)
  const bitmap = await createImageBitmap(await res.blob())
  try {
    const canvas = document.createElement('canvas')
    canvas.width = px
    canvas.height = px
    const ctx = canvas.getContext('2d')!
    if (of.colors?.paper) {
      ctx.fillStyle = of.colors.paper
      ctx.fillRect(0, 0, px, px)
    }
    const side = Math.min(bitmap.width, bitmap.height)
    ctx.drawImage(
      bitmap,
      (bitmap.width - side) / 2,
      (bitmap.height - side) / 2,
      side,
      side,
      0,
      0,
      px,
      px,
    )
    return canvas.toDataURL('image/png')
  } finally {
    bitmap.close()
  }
}
