// The phone's Mermaid page script (mermaid-frame.ts), bundled with Mermaid into
// generated/mermaid.ts by build.ts: `RelayMermaid.draw(root, {source, config})` draws the fence
// into `root` and posts the SVG to the host as a `diagram` message, or why it did not draw.
import mermaid from "mermaid";
import type { MermaidSetup } from "../mermaid";

declare global {
  interface Window {
    ReactNativeWebView?: { postMessage(data: string): void };
    RelayMermaid?: {
      draw(root: HTMLElement, mount: { source: string; config: MermaidSetup }): void;
    };
  }
}

function post(message: object): void {
  const data = JSON.stringify(message);
  if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(data);
  else if (window.parent !== window) window.parent.postMessage(data, "*");
}

async function draw(
  root: HTMLElement,
  { source, config }: { source: string; config: MermaidSetup },
) {
  try {
    mermaid.initialize(config);
    const { svg } = await mermaid.render("relay-mermaid", source);
    root.innerHTML = svg;
    post({ type: "diagram", ok: true, svg });
  } catch (error) {
    post({
      type: "diagram",
      ok: false,
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

window.RelayMermaid = {
  draw(root, mount) {
    void draw(root, mount);
  },
};
