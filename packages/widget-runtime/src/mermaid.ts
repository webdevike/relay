/**
 * How a ```mermaid fence draws in Relay, on the desktop (Mermaid in the renderer: chat and canvas
 * explainers) and on the phone (Mermaid bundled into its widget web view, `mermaid-frame.ts`): one
 * config from the host palette (`FrameTheme`), so a diagram reads as part of the chat in light and
 * dark instead of Mermaid's pastel default. Mermaid's `base` theme takes only hex colors, so every
 * role is the palette's text or accent mixed over its surface, never an alpha color.
 */
import type { FrameTheme } from "./frame";

/** The Mermaid config both hosts initialize with (a subset of Mermaid's `MermaidConfig`). */
export interface MermaidSetup {
  startOnLoad: boolean;
  securityLevel: "strict";
  theme: "base";
  look: "classic";
  htmlLabels: boolean;
  suppressErrorRendering: boolean;
  fontFamily: string;
  fontSize: number;
  themeVariables: Record<string, string | boolean>;
  themeCSS: string;
  flowchart: { useMaxWidth: boolean; padding: number; nodeSpacing: number; rankSpacing: number };
  sequence: {
    useMaxWidth: boolean;
    mirrorActors: boolean;
    width: number;
    height: number;
    actorMargin: number;
    boxMargin: number;
    messageMargin: number;
    noteMargin: number;
  };
  state: { useMaxWidth: boolean };
  er: { useMaxWidth: boolean };
  class: { useMaxWidth: boolean };
}

type Rgb = [number, number, number];

/** `top` laid over `under` at `amount` (0 to 1). */
function blend([r, g, b]: Rgb, [ur, ug, ub]: Rgb, amount: number): Rgb {
  const at = (v: number, u: number): number => v * amount + u * (1 - amount);
  return [at(r, ur), at(g, ug), at(b, ub)];
}

/** `#rgb`, `#rrggbb(aa)` or `rgb(a)()` as RGB over `under` where it is translucent; null if neither. */
function parse(color: string, under: Rgb = [0, 0, 0]): Rgb | null {
  const c = color.trim();
  const hex = /^#([0-9a-f]{3}|[0-9a-f]{6}|[0-9a-f]{8})$/i.exec(c)?.[1];
  let parts: number[];
  if (hex !== undefined) {
    const full = hex.length === 3 ? hex.replace(/./g, "$&$&") : hex;
    parts = [0, 2, 4, 6].map((i) => Number.parseInt(full.slice(i, i + 2), 16));
    parts[3] = full.length === 8 ? (parts[3] ?? 255) / 255 : 1;
  } else {
    const fn = /^rgba?\(([^)]+)\)$/i.exec(c)?.[1];
    if (fn === undefined) return null;
    parts = fn
      .split(/[\s,/]+/)
      .filter((p) => p !== "")
      .map(Number);
  }
  const [r, g, b, alpha = 1] = parts;
  if (r === undefined || g === undefined || b === undefined) return null;
  if (![r, g, b, alpha].every(Number.isFinite)) return null;
  return alpha >= 1 ? [r, g, b] : blend([r, g, b], under, alpha);
}

const toHex = (rgb: Rgb): string =>
  `#${rgb
    .map((v) =>
      Math.round(Math.min(255, Math.max(0, v)))
        .toString(16)
        .padStart(2, "0"),
    )
    .join("")}`;

/**
 * The surface a diagram is mixed over, its text, and `mix(color, amount)`: `color` laid over the
 * surface at `amount` (0 to 1), as hex.
 */
function mixer(surface: string, dark: boolean) {
  const base = parse(surface) ?? (dark ? [20, 20, 22] : [255, 255, 255]);
  return (color: string, amount: number): string => {
    const top = parse(color, base) ?? base;
    return toHex(blend(top, base, amount));
  };
}

/**
 * Quiet lines (1px shapes, 1.25px edges), rounded boxes, edge labels as small tags that sit on
 * their line, muted secondary text. The last rule centers WebKit's (the phone's) actor and note
 * text, which drops `dominant-baseline` from the `<text>` to its `<tspan>`. Scoped by Mermaid.
 */
function themeCss(muted: string, page: string, fontSize: number): string {
  const small = Math.max(11, fontSize - 2);
  return `
.node rect, .node polygon, .node circle, .node ellipse, .node path, .cluster rect,
.actor, .note, .labelBox, .activation0, .activation1, .activation2,
.statediagram-state rect, .stateGroup rect, .er.entityBox, .er.attributeBoxOdd, .er.attributeBoxEven,
.classGroup rect, .relationshipLine { stroke-width: 1px; }
.node rect, rect.actor, .statediagram-state rect, .stateGroup rect, .classGroup rect { rx: 6px; ry: 6px; }
.cluster rect { rx: 8px; ry: 8px; }
rect.note, rect.labelBox { rx: 4px; ry: 4px; }
.flowchart-link, .edgePath .path, .transition, .messageLine0, .messageLine1 { stroke-width: 1.25px; }
.loopLine { stroke-width: 1px; stroke-dasharray: 3 3; }
.edgeLabel, .edgeLabel p, .edgeLabel span, .labelBkg { border-radius: 4px; }
.edgeLabel .label, .edgeLabel p { padding: 0 4px; font-size: ${small}px; color: ${muted}; }
.edgeLabel text, .loopText, .loopText > tspan { font-size: ${small}px; }
.cluster-label .nodeLabel, .cluster-label span { color: ${muted}; font-size: ${small}px; }
.messageText { font-size: ${fontSize - 1}px; }
marker[id*="er-"] circle { fill: ${page}; }
text[dominant-baseline="central"] > tspan { dominant-baseline: central; }`;
}

/** The Mermaid config for a diagram drawn in the host's palette and type. */
export function mermaidConfig(theme: FrameTheme): MermaidSetup {
  const { fg, muted, surface, accent } = theme.colors;
  const mix = mixer(surface, theme.dark);
  const fontSize = Math.max(12, Math.min(15, Math.round(theme.font.size)));
  const text = mix(fg, 1);
  const quiet = mix(muted, 1);
  const page = mix(fg, 0);
  const fill = mix(fg, theme.dark ? 0.07 : 0.04);
  const fillSoft = mix(fg, theme.dark ? 0.035 : 0.02);
  const stroke = mix(fg, theme.dark ? 0.26 : 0.2);
  const hairline = mix(fg, theme.dark ? 0.16 : 0.12);
  const line = mix(fg, theme.dark ? 0.5 : 0.45);
  const noteFill = mix(accent, theme.dark ? 0.14 : 0.08);
  const noteStroke = mix(accent, theme.dark ? 0.45 : 0.35);
  const family = theme.font.family;
  return {
    startOnLoad: false,
    securityLevel: "strict",
    theme: "base",
    look: "classic",
    htmlLabels: true,
    suppressErrorRendering: true,
    fontFamily: family,
    fontSize,
    // Compact: a diagram in a chat column should not need to scale its text down far.
    flowchart: { useMaxWidth: true, padding: 10, nodeSpacing: 32, rankSpacing: 32 },
    sequence: {
      useMaxWidth: true,
      mirrorActors: false,
      width: 110,
      height: 40,
      actorMargin: 40,
      boxMargin: 8,
      messageMargin: 32,
      noteMargin: 8,
    },
    state: { useMaxWidth: true },
    er: { useMaxWidth: true },
    class: { useMaxWidth: true },
    themeVariables: {
      darkMode: theme.dark,
      fontFamily: family,
      fontSize: `${fontSize}px`,
      background: page,
      textColor: text,
      titleColor: text,
      primaryColor: fill,
      primaryTextColor: text,
      primaryBorderColor: stroke,
      secondaryColor: fillSoft,
      secondaryTextColor: text,
      secondaryBorderColor: hairline,
      tertiaryColor: fillSoft,
      tertiaryTextColor: text,
      tertiaryBorderColor: hairline,
      mainBkg: fill,
      secondBkg: fillSoft,
      nodeBkg: fill,
      nodeBorder: stroke,
      nodeTextColor: text,
      border1: stroke,
      border2: hairline,
      lineColor: line,
      defaultLinkColor: line,
      arrowheadColor: line,
      edgeLabelBackground: fill,
      labelBackground: fill,
      clusterBkg: fillSoft,
      clusterBorder: hairline,
      // Sequence
      actorBkg: fill,
      actorBorder: stroke,
      actorTextColor: text,
      actorLineColor: hairline,
      signalColor: line,
      signalTextColor: text,
      labelBoxBkgColor: fill,
      labelBoxBorderColor: hairline,
      labelTextColor: text,
      loopTextColor: quiet,
      noteBkgColor: noteFill,
      noteBorderColor: noteStroke,
      noteTextColor: text,
      activationBkgColor: fill,
      activationBorderColor: stroke,
      sequenceNumberColor: page,
      // State
      labelColor: text,
      stateLabelColor: text,
      stateBkg: fill,
      altBackground: fillSoft,
      compositeBackground: fillSoft,
      compositeTitleBackground: fill,
      compositeBorder: hairline,
      transitionColor: line,
      transitionLabelColor: quiet,
      specialStateColor: line,
      innerEndBackground: page,
      // Class and ER
      classText: text,
      attributeBackgroundColorOdd: page,
      attributeBackgroundColorEven: fillSoft,
    },
    themeCSS: themeCss(quiet, page, fontSize),
  };
}
