/**
 * A chat diagram full screen on the page color: the kept SVG in a zooming `HtmlFrame` (fit to the
 * screen, pinch to zoom, drag to pan), with a close button top right.
 */
import { Modal, StyleSheet, View } from "react-native";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { openChatLink } from "@/lib/links";
import { spacing, useColors } from "@/theme";
import { HtmlFrame } from "@/ui/HtmlFrame";
import { IconButton } from "@/ui/IconButton";

export interface DiagramViewerProps {
  /** The fence's source, for the frame's identity. */
  code: string;
  /** The SVG the inline diagram drew. */
  svg: string;
  fontSize: number;
  lineHeight: number;
  onClose: () => void;
}

export function DiagramViewer({ code, svg, fontSize, lineHeight, onClose }: DiagramViewerProps) {
  const colors = useColors();
  const insets = useSafeAreaInsets();
  return (
    <Modal visible animationType="fade" onRequestClose={onClose} statusBarTranslucent>
      <View
        style={[
          styles.page,
          { backgroundColor: colors.bg, paddingTop: insets.top + 56, paddingBottom: insets.bottom },
        ]}
        testID="mermaid-diagram-viewer"
      >
        <HtmlFrame
          code={code}
          runtime="mermaid"
          drawn={svg}
          zoom
          fontSize={fontSize}
          lineHeight={lineHeight}
          onOpenLink={openChatLink}
        />
        <View style={[styles.top, { top: insets.top + spacing.sm }]} pointerEvents="box-none">
          <IconButton symbol="xmark" onPress={onClose} accessibilityLabel="Close diagram" />
        </View>
      </View>
    </Modal>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  top: { position: "absolute", right: spacing.lg, flexDirection: "row" },
});
