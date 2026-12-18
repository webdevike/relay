/**
 * Where a chat screen jumps a row to (an asking bubble for its question card, a quoted message): the
 * middle of the band of the list nothing floats over, between the header at its top and the composer
 * with its badges and question card at its bottom, so neither covers the row's words. Pure, no
 * React Native imports.
 */

/**
 * The `scrollToIndex` `viewPosition` of an inverted list (0 = the visual bottom, 1 = the top) that
 * centers a row in the clear band of a list `viewport` tall whose top `top` and bottom `bottom` are
 * covered. A band with no room left centers it on what the bottom leaves.
 */
export function clearBandPosition(viewport: number, top: number, bottom: number): number {
  if (viewport <= 0) return 0.5;
  const band = Math.max(0, viewport - top - bottom);
  return Math.min(1, Math.max(0, (bottom + band / 2) / viewport));
}
