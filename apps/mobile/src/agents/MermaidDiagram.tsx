/**
 * A closed ```mermaid fence: the diagram in an `HtmlFrame` (the bundled Mermaid, themed like the
 * desktop by `@relay/widget-runtime/mermaid`), fit to the width and at most 420pt tall; a tap opens
 * it full screen (`DiagramViewer`). Drawings are kept by source and scheme, so a row the list
 * remounts shows its SVG again without running Mermaid. Source Mermaid cannot parse stays a code
 * block with a quiet line saying the diagram could not render.
 */
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { openChatLink } from "@/lib/links";
import { spacing, useScheme } from "@/theme";
import { HtmlFrame } from "@/ui/HtmlFrame";
import { Text } from "@/ui/Text";
import { CodeBlock } from "./CodeBlock";
import { DiagramViewer } from "./DiagramViewer";

const MAX_KEPT = 50;
const drawings = new Map<string, string>();

function remember(key: string, svg: string): void {
  drawings.delete(key);
  drawings.set(key, svg);
  const oldest = drawings.keys().next().value;
  if (drawings.size > MAX_KEPT && oldest !== undefined) drawings.delete(oldest);
}

export interface MermaidDiagramProps {
  code: string;
  fontSize: number;
  lineHeight: number;
}

export function MermaidDiagram(props: MermaidDiagramProps) {
  const scheme = useScheme();
  const key = `${scheme}\n${props.fontSize}\n${props.code}`;
  // Keyed: a new source or scheme starts over from its own kept drawing.
  return <Diagram key={key} drawingKey={key} {...props} />;
}

function Diagram({
  code,
  fontSize,
  lineHeight,
  drawingKey,
}: MermaidDiagramProps & { drawingKey: string }) {
  // Read once: swapping the page for the kept SVG after it draws would reload the web view.
  const [kept] = useState(() => drawings.get(drawingKey));
  const [svg, setSvg] = useState<string | null>(kept ?? null);
  const [failed, setFailed] = useState(false);
  const [open, setOpen] = useState(false);
  if (failed)
    return (
      <View style={styles.failed}>
        <CodeBlock code={code} lang="mermaid" />
        <Text variant="caption" color="textMuted">
          Diagram couldn&apos;t render
        </Text>
      </View>
    );
  return (
    <View>
      <HtmlFrame
        code={code}
        runtime="mermaid"
        drawn={kept}
        fontSize={fontSize}
        lineHeight={lineHeight}
        onOpenLink={openChatLink}
        onDiagram={(result) => {
          if (!result.ok) {
            setFailed(true);
            return;
          }
          remember(drawingKey, result.svg);
          setSvg(result.svg);
        }}
      />
      {svg !== null && (
        <Pressable
          style={StyleSheet.absoluteFill}
          accessibilityRole="button"
          accessibilityLabel="Diagram. Opens full screen"
          testID="mermaid-diagram"
          onPress={() => {
            setOpen(true);
          }}
        />
      )}
      {open && svg !== null && (
        <DiagramViewer
          code={code}
          svg={svg}
          fontSize={fontSize}
          lineHeight={lineHeight}
          onClose={() => {
            setOpen(false);
          }}
        />
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  failed: { gap: spacing.xs },
});
