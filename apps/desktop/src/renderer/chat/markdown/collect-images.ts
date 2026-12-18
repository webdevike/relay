import type { ChatImage } from '@evaos/chat-core/message'

/** Marks a viewer-openable markdown image button; the message's images are the ones in its `.eva-md`. */
export const IMAGE_SELECTOR = 'button.eva-md-image'

/**
 * The images of the message `clicked` sits in, in reading order, and the clicked one's position.
 * A message is one `.eva-md`; a reply in several bubbles (`[[bubble]]`) is a row per bubble, each
 * marked `data-reply` with the reply's id, and its images are every mounted bubble's. Videos are
 * not buttons and linked images are bare `<img>`s, so neither is included. Outside a `.eva-md` (a
 * Slack file row) the clicked image stands alone.
 */
export function collectMessageImages(clicked: Element): { images: ChatImage[]; start: number } {
  const root = clicked.closest('.eva-md')
  const bubble = root?.closest<HTMLElement>('.eva-row[data-reply]')
  const reply = bubble?.dataset['reply']
  const buttons = bubble
    ? [
        ...(bubble.closest('.eva-log') ?? bubble.ownerDocument).querySelectorAll<HTMLElement>(
          '.eva-row[data-reply]',
        ),
      ]
        .filter((row) => row.dataset['reply'] === reply)
        .flatMap((row) => [...row.querySelectorAll(`.eva-md ${IMAGE_SELECTOR}`)])
    : root
      ? [...root.querySelectorAll(IMAGE_SELECTOR)]
      : [clicked]
  const at = buttons.indexOf(clicked)
  const images: ChatImage[] = buttons.map((b) => {
    const img = b.querySelector('img')
    return { label: img?.getAttribute('alt') ?? '', src: img?.getAttribute('src') ?? '' }
  })
  return { images, start: Math.max(0, at) }
}
