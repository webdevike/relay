/**
 * Swipe a chat row left to reply to it (as Messages and WhatsApp do): the row follows the finger
 * up to `MAX_PULL`, a reply glyph fades and grows in at its right edge, and a release past
 * `REPLY_PULL` calls `onReply` (with a selection haptic as it crosses) before the row springs back.
 *
 * The pan wakes only for a leftward move and fails on any vertical one first, so the list's scroll
 * always wins; a bubble's hold (`ui/ReactableBubble`, which fails on movement) and the taps on
 * links inside stay as they were. Rows whose content scrolls sideways itself (widgets, code, tables)
 * pass `enabled={false}` and keep the bubble menu's Reply.
 */
import { useCallback, useMemo, useRef, type ReactNode } from "react";
import { StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import Animated, { interpolate, useAnimatedStyle, useSharedValue, withSpring } from "react-native-reanimated";
import { scheduleOnRN } from "react-native-worklets";
import { SymbolView } from "expo-symbols";
import { selectHaptic } from "@/lib/haptics";
import { spacing, useColors } from "@/theme";

/** How far the row follows the finger. */
const MAX_PULL = 80;
/** A release past this sets the reply. */
const REPLY_PULL = 50;
/** The glyph is fully shown here. */
const GLYPH_FULL = 60;
const SPRING = { damping: 20, stiffness: 260 };

export interface SwipeToReplyProps {
  /** False: the row takes no swipe (offline, or content that scrolls sideways). */
  enabled: boolean;
  onReply: () => void;
  children: ReactNode;
}

export function SwipeToReply({ enabled, onReply, children }: SwipeToReplyProps) {
  const colors = useColors();
  const x = useSharedValue(0);
  const armed = useSharedValue(false);
  // One gesture for the row's life: the caller's callback is read when it fires.
  const onReplyRef = useRef(onReply);
  onReplyRef.current = onReply;
  const reply = useCallback(() => {
    onReplyRef.current();
  }, []);
  const gesture = useMemo(
    () =>
      Gesture.Pan()
        .enabled(enabled)
        .maxPointers(1)
        // Leftward only: a move right never wakes it.
        .activeOffsetX([-14, Number.MAX_SAFE_INTEGER])
        .failOffsetY([-10, 10])
        .onUpdate((event) => {
          x.value = Math.max(-MAX_PULL, Math.min(0, event.translationX));
          const past = x.value <= -REPLY_PULL;
          if (past !== armed.value) {
            armed.value = past;
            if (past) scheduleOnRN(selectHaptic);
          }
        })
        .onFinalize(() => {
          if (armed.value) scheduleOnRN(reply);
          armed.value = false;
          x.value = withSpring(0, SPRING);
        }),
    [enabled, reply, x, armed],
  );
  const slide = useAnimatedStyle(() => ({ transform: [{ translateX: x.value }] }));
  const glyph = useAnimatedStyle(() => {
    const p = Math.min(1, -x.value / GLYPH_FULL);
    return { opacity: p, transform: [{ scale: interpolate(p, [0, 1], [0.6, 1]) }] };
  });
  return (
    <GestureDetector gesture={gesture}>
      <View>
        <Animated.View pointerEvents="none" style={[styles.glyph, glyph]}>
          <SymbolView name="arrowshape.turn.up.left" size={18} tintColor={colors.accent} />
        </Animated.View>
        <Animated.View style={slide}>{children}</Animated.View>
      </View>
    </GestureDetector>
  );
}

const styles = StyleSheet.create({
  glyph: { position: "absolute", top: 0, bottom: 0, right: spacing.lg, justifyContent: "center" },
});
