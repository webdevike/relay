import { useEffect } from 'react'

/** Syncs with something outside React once, on mount (cleanup on unmount); a `key` remounts it. */
export function useMountEffect(effect: () => void | (() => void)): void {
  useEffect(effect, [])
}
