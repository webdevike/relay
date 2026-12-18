/** A corner of the panes the floating call card docks to. */
export type Corner = 'top-left' | 'top-right' | 'bottom-left' | 'bottom-right'

export interface Box {
  x: number
  y: number
  w: number
  h: number
}

export interface Point {
  x: number
  y: number
}

export const CORNERS: readonly Corner[] = ['top-left', 'top-right', 'bottom-left', 'bottom-right']

/** Room between the card and the edges or anything it keeps clear of. */
export const FLOAT_GAP = 12

const hits = (a: Box, b: Box): boolean =>
  a.x < b.x + b.w && b.x < a.x + a.w && a.y < b.y + b.h && b.y < a.y + a.h

/**
 * Where a card of `size` sits inside `bounds` nearest `corner`, clear of every box in `avoid`
 * (composers, pane headers, live page views, which paint over the shell): the corner itself when
 * it is free, else the free spot closest to it, moving along an edge or past an obstacle. With no
 * free spot it stays in the corner.
 */
export function placeCard(
  corner: Corner,
  size: { w: number; h: number },
  bounds: Box,
  avoid: readonly Box[],
): Point {
  const minX = bounds.x + FLOAT_GAP
  const minY = bounds.y + FLOAT_GAP
  const maxX = Math.max(minX, bounds.x + bounds.w - size.w - FLOAT_GAP)
  const maxY = Math.max(minY, bounds.y + bounds.h - size.h - FLOAT_GAP)
  const home = {
    x: corner.endsWith('right') ? maxX : minX,
    y: corner.startsWith('bottom') ? maxY : minY,
  }
  const xs = [home.x, ...avoid.flatMap((a) => [a.x - size.w - FLOAT_GAP, a.x + a.w + FLOAT_GAP])]
  const ys = [home.y, ...avoid.flatMap((a) => [a.y - size.h - FLOAT_GAP, a.y + a.h + FLOAT_GAP])]
  let best = home
  let bestDistance = Infinity
  for (const x of xs) {
    if (x < minX || x > maxX) continue
    for (const y of ys) {
      if (y < minY || y > maxY) continue
      const distance = Math.abs(x - home.x) + Math.abs(y - home.y)
      if (distance >= bestDistance) continue
      if (avoid.some((a) => hits({ x, y, w: size.w, h: size.h }, a))) continue
      best = { x, y }
      bestDistance = distance
    }
  }
  return best
}

/** The corner a card dropped at `at` belongs to: the quarter of `bounds` its middle is in. */
export function nearestCorner(at: Point, size: { w: number; h: number }, bounds: Box): Corner {
  const right = at.x + size.w / 2 > bounds.x + bounds.w / 2
  const bottom = at.y + size.h / 2 > bounds.y + bounds.h / 2
  return `${bottom ? 'bottom' : 'top'}-${right ? 'right' : 'left'}`
}

/** `at` moved so a card of `size` stays inside `bounds`. */
export function clampTo(at: Point, size: { w: number; h: number }, bounds: Box): Point {
  return {
    x: Math.min(Math.max(at.x, bounds.x), Math.max(bounds.x, bounds.x + bounds.w - size.w)),
    y: Math.min(Math.max(at.y, bounds.y), Math.max(bounds.y, bounds.y + bounds.h - size.h)),
  }
}
