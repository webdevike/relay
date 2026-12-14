/**
 * Base element for agent-made UI: a page in a sandboxed web view that reads as part of the chat.
 * It is transparent, sized to its content (no inner scroll until `maxHeight`), unzoomable and
 * without link previews or callouts; drags on it scroll the chat around it. The page gets the app's
 * palette as CSS variables plus `window.relay` (`@relay/widget-runtime/frame`, shared with the
 * desktop). `runtime` "html" shows the code as an HTML fragment; "mantine" runs it as JSX in the
 * bundled Mantine runtime with the shared theme. Nothing loads from the network, and the page cannot
 * navigate: a tapped web link opens through `onOpenLink` instead. `code` null (still streaming)
 * shows the same spinner frame as a page that hasn't laid out yet. A Mantine page with `height` (a
 * dashboard tile's) is exactly that tall and fills it, scrolling inside when its content is taller.
 * `runtime` "mermaid" draws `code` as a Mermaid diagram (`@relay/widget-runtime/mermaid-frame`,
 * loaded with the first diagram so other widgets never carry Mermaid) and reports the SVG through
 * `onDiagram`; with `drawn` it shows that SVG again without Mermaid; `zoom` makes it the
 * full-screen page that fills its box and pinch-zooms.
 */
import { useMemo, useRef, useState } from "react";
import { ActivityIndicator, StyleSheet, View } from "react-native";
import { WebView, type WebViewMessageEvent } from "react-native-webview";
import type { ShouldStartLoadRequest } from "react-native-webview/lib/WebViewTypes";
import {
  htmlFrameDocument,
  mantineFrameDocument,
  parseFrameMessage,
  type FrameTheme,
} from "@relay/widget-runtime/frame";
import type * as MermaidFrameModule from "@relay/widget-runtime/mermaid-frame";
import { radii, useColors, useScheme } from "@/theme";

type MermaidFrame = typeof MermaidFrameModule;
let mermaidFrame: MermaidFrame | null = null;

/** The Mermaid page builder, required on first use: its module carries Mermaid itself (5 MB). */
function loadMermaidFrame(): MermaidFrame {
  // eslint-disable-next-line @typescript-eslint/no-require-imports -- lazy: Mermaid loads with the first diagram
  mermaidFrame ??= require("@relay/widget-runtime/mermaid-frame") as MermaidFrame;
  return mermaidFrame;
}

/** What a Mermaid page made of its source: the SVG, or why it did not draw. */
export type DiagramResult = { ok: true; svg: string } | { ok: false; error: string };

export interface HtmlFrameProps {
  /** The agent's HTML fragment, Mantine JSX or Mermaid source; null while it is still being written. */
  code: string | null;
  /** How the page runs `code`. */
  runtime?: "html" | "mantine" | "mermaid";
  /** Mermaid: the SVG an earlier page drew from `code`, shown without running Mermaid again. */
  drawn?: string | undefined;
  /** Mermaid: the page drew `code` (its SVG) or could not (why). */
  onDiagram?: (result: DiagramResult) => void;
  /** Mermaid full screen: the page fills the frame's box, fits the diagram and pinch-zooms. */
  zoom?: boolean;
  /** Body text size of the surrounding transcript, so the page matches it. */
  fontSize: number;
  lineHeight: number;
  /** `relay.reply(text)` from a tap in the page, with `agent` when it names an assistant (`relay.reply(text, {agent})`). */
  onReply?: (text: string, agent: string | undefined) => void;
  /** A link clicked in the page, `window.open` or `relay.open(url)`: an http(s) or relay:// URL;
   * `gesture` is true only when a user gesture in the page opened it. */
  onOpenLink: (url: string, gesture: boolean) => void;
  /** Taller content scrolls inside the frame from here. */
  maxHeight?: number;
  /** A fixed box height for a Mantine page that fills it (`mantineFrameDocument` `fill`). */
  height?: number | undefined;
}

/** Height of the loading frame before the page reports its own. */
const PLACEHOLDER_HEIGHT = 120;
/** A diagram inline scales down to at most this tall; a tap shows it full screen. */
const DIAGRAM_MAX_HEIGHT = 420;
const MAX_HEIGHT = 1200;
/**
 * Every URL reaches `onShouldStartLoadWithRequest`: with a narrower whitelist, react-native-webview
 * hands any other URL straight to `Linking.openURL`, even one the page's script navigates to on load.
 */
const ORIGINS = ["*"];
const SYSTEM_FONT = "-apple-system, system-ui, sans-serif";
const MONO_FONT = "ui-monospace, Menlo, monospace";

export function HtmlFrame({
  code,
  runtime = "html",
  drawn,
  onDiagram,
  zoom = false,
  fontSize,
  lineHeight,
  onReply,
  onOpenLink,
  maxHeight = MAX_HEIGHT,
  height: box,
}: HtmlFrameProps) {
  const colors = useColors();
  const scheme = useScheme();
  const web = useRef<WebView>(null);
  const [measured, setMeasured] = useState<{ code: string; height: number } | null>(null);
  const height = measured !== null && measured.code === code ? measured.height : null;
  const fill = runtime === "mantine" && box !== undefined;
  const limit = fill ? box : maxHeight;

  const source = useMemo(() => {
    if (code === null) return null;
    const theme: FrameTheme = {
      dark: scheme === "dark",
      colors: {
        fg: colors.text,
        muted: colors.textMuted,
        faint: colors.textFaint,
        border: colors.hairline,
        surface: colors.surface,
        raised: colors.surfaceRaised,
        accent: colors.accent,
        ok: colors.ok,
        warn: colors.warn,
        danger: colors.danger,
        bg: "transparent",
      },
      font: { family: SYSTEM_FONT, mono: MONO_FONT, size: fontSize, lineHeight },
      radius: { sm: radii.sm, md: radii.md, lg: radii.lg },
    };
    if (runtime === "mermaid") {
      const frame = loadMermaidFrame();
      const options = { zoom, maxHeight: DIAGRAM_MAX_HEIGHT };
      return {
        html:
          drawn !== undefined
            ? frame.diagramFrameDocument(drawn, theme, options)
            : frame.mermaidFrameDocument(code, theme, options),
      };
    }
    return {
      html:
        runtime === "mantine"
          ? mantineFrameDocument(code, theme, undefined, { fill })
          : htmlFrameDocument(code, theme),
    };
  }, [code, runtime, drawn, zoom, colors, scheme, fontSize, lineHeight, fill]);

  const onMessage = (event: WebViewMessageEvent): void => {
    const message = parseFrameMessage(event.nativeEvent.data);
    if (message === null || code === null) return;
    if (message.type === "height") setMeasured({ code, height: message.height });
    else if (message.type === "open") onOpenLink(message.url, message.gesture);
    else if (message.type === "reply") onReply?.(message.text, message.agent);
    else if (message.type === "diagram")
      onDiagram?.(
        message.ok ? { ok: true, svg: message.svg } : { ok: false, error: message.error },
      );
  };

  // The page's own script sends links through `relay.open`; this only stops anything else (a
  // navigation the script could not intercept) from replacing the page, opening a tapped web link
  // (only http(s), so no gesture is claimed for it).
  const onShouldStartLoad = (request: ShouldStartLoadRequest): boolean => {
    if (request.url.startsWith("about:")) return true;
    if (request.navigationType === "click" && /^https?:\/\//i.test(request.url))
      onOpenLink(request.url, false);
    return false;
  };

  const shown = fill
    ? box
    : height === null
      ? PLACEHOLDER_HEIGHT
      : Math.min(Math.max(height, 1), maxHeight);
  return (
    <View style={zoom ? styles.web : { height: shown }}>
      {source !== null ? (
        <WebView
          ref={web}
          source={source}
          originWhitelist={ORIGINS}
          onShouldStartLoadWithRequest={onShouldStartLoad}
          onMessage={onMessage}
          style={[styles.web, { opacity: height === null ? 0 : 1 }]}
          containerStyle={styles.web}
          javaScriptEnabled
          javaScriptCanOpenWindowsAutomatically={false}
          scrollEnabled={zoom || (height !== null && height > limit)}
          bounces={false}
          overScrollMode="never"
          showsVerticalScrollIndicator={false}
          showsHorizontalScrollIndicator={false}
          allowsLinkPreview={false}
          allowsBackForwardNavigationGestures={false}
          allowsInlineMediaPlayback
          allowFileAccess={false}
          allowFileAccessFromFileURLs={false}
          allowUniversalAccessFromFileURLs={false}
          dataDetectorTypes="none"
          incognito
          automaticallyAdjustContentInsets={false}
          contentInsetAdjustmentBehavior="never"
          onContentProcessDidTerminate={() => {
            // WebKit dropped the page (memory pressure): load it again.
            web.current?.reload();
          }}
        />
      ) : null}
      {height === null ? (
        <View
          pointerEvents="none"
          style={[
            StyleSheet.absoluteFill,
            styles.loading,
            { borderRadius: radii.md, backgroundColor: colors.surface },
          ]}
        >
          <ActivityIndicator color={colors.textMuted} />
        </View>
      ) : null}
    </View>
  );
}

const styles = StyleSheet.create({
  web: { flex: 1, backgroundColor: "transparent" },
  loading: { alignItems: "center", justifyContent: "center" },
});
