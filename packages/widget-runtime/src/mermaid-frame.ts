/**
 * The phone's page for a ```mermaid fence, in the same locked-down web view as html and Mantine
 * widgets (no network, no navigation). `mermaidFrameDocument` runs the bundled Mermaid
 * (generated/mermaid.ts, a module of its own so html and Mantine pages never carry it) with the
 * shared config (`mermaid.ts`) and posts the SVG back as a `diagram` message; the host keeps it and
 * shows it again with `diagramFrameDocument`, which needs no Mermaid. Inline, the diagram fits the
 * width and is at most `maxHeight` tall; `zoom` makes the full-screen page: fit to the screen,
 * pinch to zoom.
 */
import { MERMAID_JS } from "../generated/mermaid";
import {
  CHROME_STYLE,
  HTML_FRAME_CSP,
  bridgeScript,
  head,
  paletteStyle,
  scriptJson,
  type FrameTheme,
} from "./frame";
import { mermaidConfig } from "./mermaid";

export interface DiagramFrameOptions {
  /** Full screen: the diagram fits the screen and the page pinch-zooms. */
  zoom?: boolean;
  /** Inline, the diagram scales down to at most this tall (CSS px). */
  maxHeight?: number;
}

const ZOOM_VIEWPORT =
  '<meta name="viewport" content="width=device-width, initial-scale=1, minimum-scale=1, maximum-scale=6, user-scalable=yes, viewport-fit=cover">';

function page(
  body: string,
  theme: FrameTheme,
  { zoom = false, maxHeight = 420 }: DiagramFrameOptions,
  script = "",
): string {
  const top = zoom
    ? head(HTML_FRAME_CSP).replace(/<meta name="viewport"[^>]*>/, ZOOM_VIEWPORT)
    : head(HTML_FRAME_CSP);
  const fit = zoom
    ? `#diagram { min-height: 100vh; padding: 16px; box-sizing: border-box; align-items: center; }
#diagram svg { width: 100% !important; max-width: none !important; max-height: calc(100vh - 32px); }`
    : `#diagram svg { max-height: ${maxHeight}px; }`;
  return `<!doctype html>
<html><head>
${top}
<style>${paletteStyle(theme)}
${CHROME_STYLE}
body { color: var(--fg); font-family: var(--font); }
#diagram { display: flex; justify-content: center; }
#diagram svg { display: block; height: auto; max-width: 100%; }
${fit}</style>
<script>${bridgeScript(theme, theme.dark)}</script>${script}
</head><body>
<div id="diagram">${body}</div>
</body></html>`;
}

/** The page that draws `source` with Mermaid and posts the result (`diagram`). */
export function mermaidFrameDocument(
  source: string,
  theme: FrameTheme,
  options: DiagramFrameOptions = {},
): string {
  const mount = { source, config: mermaidConfig(theme) };
  return page(
    "",
    theme,
    options,
    `\n<script>${MERMAID_JS}</script>\n<script>document.addEventListener("DOMContentLoaded", function () { RelayMermaid.draw(document.getElementById("diagram"), ${scriptJson(mount)}); });</script>`,
  );
}

/** The page for an SVG a Mermaid page already drew: no Mermaid, shows at once. */
export function diagramFrameDocument(
  svg: string,
  theme: FrameTheme,
  options: DiagramFrameOptions = {},
): string {
  return page(svg, theme, options);
}
