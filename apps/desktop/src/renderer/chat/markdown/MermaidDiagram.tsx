import { useState } from 'react'
import { IconArrowsMaximize } from '@tabler/icons-react'
import { useMermaid } from '../../lib/mermaid'
import { CodeBlock } from './CodeBlock'
import { DiagramViewer } from './DiagramViewer'

/**
 * A closed ```mermaid fence in a reply, drawn in the app's theme (lib/mermaid.ts) inside a quiet
 * hairline frame: it fits the chat column and scales a wide or tall diagram down; a click opens it
 * full window with zoom and pan. Source Mermaid cannot parse stays a code block with a quiet line
 * saying the diagram could not render.
 */
export function MermaidDiagram({ code }: { code: string }) {
  const drawn = useMermaid(code)
  const [open, setOpen] = useState(false)
  if (drawn.state === 'failed')
    return (
      <div className="eva-diagram-failed" data-testid="chat-diagram-failed">
        <CodeBlock lang="mermaid" code={code} />
        <div className="eva-diagram-note">Diagram couldn&apos;t render</div>
      </div>
    )
  if (drawn.state === 'loading')
    return (
      <div className="eva-diagram" data-state="loading" data-testid="chat-diagram">
        Drawing diagram
      </div>
    )
  return (
    <>
      <button
        type="button"
        className="eva-diagram"
        data-state="ready"
        data-testid="chat-diagram"
        aria-label="Open diagram full size"
        onClick={() => setOpen(true)}
      >
        {/* Mermaid's SVG is sanitized (securityLevel strict); only its own markup is HTML. */}
        <span className="eva-diagram-svg" dangerouslySetInnerHTML={{ __html: drawn.svg }} />
        <span className="eva-diagram-expand" aria-hidden>
          <IconArrowsMaximize size={14} stroke={1.75} />
        </span>
      </button>
      {open ? <DiagramViewer svg={drawn.svg} size={drawn} onClose={() => setOpen(false)} /> : null}
    </>
  )
}
