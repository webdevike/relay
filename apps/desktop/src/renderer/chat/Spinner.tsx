import { Loader } from '@mantine/core'
import { useLookPart } from '../theme/theme-config'

/**
 * The working spinner on tool calls and activity rows: Mantine's ring (as always), or the look's
 * dot grid (Settings > Theme > Look > Motion > Spinner), which turns at `--relay-motion-spin`.
 */
export function Spinner({ label }: { label: string }) {
  const style = useLookPart((l) => l.motion.spinner)
  if (style === 'relay')
    return (
      <Loader className="relay-ring" size={10} color="var(--eva-text-dim)" aria-label={label} />
    )
  return (
    <span className="relay-dots" role="img" aria-label={label}>
      {Array.from({ length: 9 }, (_, i) => (
        // The diagonal (column + row) sets each dot's place in the wave, a sixth of a turn apart.
        <span key={i} style={{ '--d': ((i % 3) + Math.floor(i / 3)) / 6 } as React.CSSProperties} />
      ))}
    </span>
  )
}
