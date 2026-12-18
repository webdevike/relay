import { StyleSheet } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { Text } from "./Text";
import { spacing, useColors, withAlpha } from "@/theme";

const EDGE_ALPHA = 0.55;
const TAG_HEIGHT = 18;

export interface WaitingMarkProps {
  /** Corner radius of the bubble or card it marks. */
  radius: number;
}

/**
 * The thin accent edge on a chat bubble or card that holds an open ask, drawn over it without taking
 * any layout room (render it as a child of the bubble's view). Never receives touches. Its words sit
 * above the bubble as a `WaitingTag`.
 */
export function WaitingMark({ radius }: WaitingMarkProps) {
  const colors = useColors();
  return (
    <Animated.View
      pointerEvents="none"
      entering={FadeIn.duration(220).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(160).reduceMotion(ReduceMotion.System)}
      style={[styles.edge, { borderRadius: radius, borderColor: withAlpha(colors.accent, EDGE_ALPHA) }]}
    />
  );
}

/**
 * The small "Waiting on you" tag of a bubble or card with an open ask: a row of its own just above
 * it, hugging the left, so it shows in full however narrow the bubble is (a lone "Go?") and never
 * covers the bubble's words or edge. Render it right before the bubble, in the bubble's column.
 */
export function WaitingTag() {
  const colors = useColors();
  return (
    <Animated.View
      pointerEvents="none"
      entering={FadeIn.duration(220).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(160).reduceMotion(ReduceMotion.System)}
      style={[styles.tag, { borderColor: withAlpha(colors.accent, EDGE_ALPHA) }]}
      accessible
      accessibilityLabel="Waiting on you"
      testID="waiting-tag"
    >
      <Text variant="caption" color="accent" numberOfLines={1} style={styles.tagText}>
        Waiting on you
      </Text>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  edge: { ...StyleSheet.absoluteFillObject, borderWidth: 1 },
  tag: {
    alignSelf: "flex-start",
    flexShrink: 0,
    height: TAG_HEIGHT,
    marginBottom: spacing.xs,
    paddingHorizontal: 8,
    justifyContent: "center",
    borderRadius: TAG_HEIGHT / 2,
    borderWidth: 1,
  },
  tagText: { fontSize: 11, lineHeight: 14, fontWeight: "500" },
});
