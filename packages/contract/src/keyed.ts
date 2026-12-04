import { z } from 'zod'

/**
 * The change to a list of `{ id }` items since version `base`: items added or changed, ids gone,
 * and the full id order when it moved (null: same order). A patch on another base than the one
 * the renderer holds means it missed one; it asks for the whole list again.
 */
export function keyedPatchSchema<T extends z.ZodTypeAny>(item: T) {
  return z.object({
    base: z.number().int().nonnegative(),
    version: z.number().int().positive(),
    upserts: z.array(item),
    removed: z.array(z.string()),
    order: z.array(z.string()).nullable(),
  })
}

export interface KeyedPatch<T> {
  base: number
  version: number
  upserts: T[]
  removed: string[]
  order: string[] | null
}
