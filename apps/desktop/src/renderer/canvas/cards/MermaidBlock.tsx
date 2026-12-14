import { CodeBlock } from '../../chat/markdown/CodeBlock'
import { useMermaid } from '../../lib/mermaid'

/**
 * An explainer's diagram, drawn by Mermaid in the app's theme (lib/mermaid.ts, its own lazy chunk).
 * A fixed-height placeholder holds the space while it loads; a syntax error shows the source as a
 * code block. Its pointer stays off the board's drag and pan.
 */
export function MermaidBlock({ source }: { source: string }) {
  const drawn = useMermaid(source)
  return (
    <div
      className="eva-cv-mermaid nodrag nopan nowheel"
      data-state={drawn.state}
      data-testid="canvas-mermaid"
      onPointerDown={(e) => e.stopPropagation()}
    >
      {drawn.state === 'ready' ? (
        <div className="eva-cv-mermaid-svg" dangerouslySetInnerHTML={{ __html: drawn.svg }} />
      ) : drawn.state === 'failed' ? (
        <CodeBlock lang="mermaid" code={source} />
      ) : (
        <div className="eva-cv-mermaid-loading">Drawing diagram</div>
      )}
    </div>
  )
}
