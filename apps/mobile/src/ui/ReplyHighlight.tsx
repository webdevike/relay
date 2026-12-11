/**
 * Marks a chat row as the reply target, and flashes a row the screen just scrolled to. The target
 * gets a quiet accent tint across the whole row and a 2pt accent edge at its left (the edge an open
 * ask's row wears on Relay desktop); a flash is a stronger tint that fades out once (`flash` counts
 * up, so each new value plays it again). Drawn behind the row without taking layout room; never
 * takes touches.
 */
import type { ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import Animated, { FadeOut, Keyframe, ReduceMotion } from "react-native-reanimated";
import { spacing, useColors, withAlpha } from "@/theme";

const TARGET_ALPHA = 0.08;
const FLASH_ALPHA = 0.24;
/** The tint reaches this far above and below the row, into the gap around it. */
const BLEED = 6;
const EDGE = 2;

const FADE = new Keyframe({ 0: { opacity: 1 }, 100: { opacity: 0 } })
  .duration(450)
  .reduceMotion(ReduceMotion.Never);

export interface ReplyHighlightProps {
  /** The row is the reply target. */
  active: boolean;
  /** Bumped each time the row should flash; 0 for never. */
  flash: number;
  children: ReactNode;
}

export function ReplyHighlight({ active, flash, children }: ReplyHighlightProps) {
  const colors = useColors();
  return (
    <View>
      {active && (
        <Animated.View exiting={FadeOut.duration(160).reduceMotion(ReduceMotion.System)} pointerEvents="none" style={[styles.tint, { backgroundColor: withAlpha(colors.accent, TARGET_ALPHA) }]}>
          <View style={[styles.edge, { backgroundColor: colors.accent }]} />
        </Animated.View>
      )}
      {flash > 0 && (
        <Animated.View key={flash} entering={FADE} pointerEvents="none" style={[styles.tint, styles.flash, { backgroundColor: withAlpha(colors.accent, FLASH_ALPHA) }]} />
      )}
      {children}
    </View>
  );
}

const styles = StyleSheet.create({
  tint: { position: "absolute", left: 0, right: 0, top: -BLEED, bottom: -BLEED },
  /** Ends invisible once it has played (the keyframe's last frame). */
  flash: { opacity: 0 },
  edge: { position: "absolute", left: spacing.sm, top: BLEED, bottom: BLEED, width: EDGE, borderRadius: EDGE / 2 },
});
