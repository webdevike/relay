import type { CSSProperties } from 'react'
import type { AssistantPortrait } from '@evaos/contract'
import { portrait } from '../ui/portrait'
import './portrait-motion.css'

/**
 * A portrait with a photo (`image`) at the size of the animated start card (`.eva-pmc`): the still
 * photo, circle-cropped on the portrait's paper. A photo has no rig, so it never animates.
 */
export function PhotoCard({
  portrait: of,
  size,
  testId,
}: {
  portrait: AssistantPortrait
  size: number
  testId?: string | undefined
}) {
  const style = {
    width: size,
    height: size,
    ...(of.colors?.paper === undefined ? {} : { '--eva-pm-paper': of.colors.paper }),
  } as CSSProperties
  return (
    <div className="eva-pmc" data-state="idle" style={style} data-testid={testId}>
      <div className="eva-pmc-art" aria-hidden>
        <div className="eva-pmc-disc">
          <img className="eva-pmc-photo" src={portrait(of)} alt="" draggable={false} />
        </div>
      </div>
    </div>
  )
}
