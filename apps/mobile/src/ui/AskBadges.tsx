/**
 * The open questions above a thread's composer: one sideways-scrolling row of small `Chip`s, each
 * an accent dot and the question's label (with `· N` for a form of several questions). The one
 * whose question card is open has the accent outline. A tap opens that question.
 */
import { ScrollView, StyleSheet, View } from "react-native";
import Animated, { FadeIn, FadeOut, ReduceMotion } from "react-native-reanimated";
import { Chip } from "./Chip";
import { spacing, useColors } from "@/theme";

export interface AskBadge {
  id: string;
  label: string;
  /** Questions in it: more than one shows the count. */
  pages: number;
}

export interface AskBadgesProps {
  badges: readonly AskBadge[];
  /** The badge whose question card is open. */
  active: string | null;
  onPress: (id: string) => void;
}

export function AskBadges({ badges, active, onPress }: AskBadgesProps) {
  const colors = useColors();
  if (badges.length === 0) return null;
  const dot = <View style={[styles.dot, { backgroundColor: colors.accent }]} />;
  return (
    <Animated.View
      entering={FadeIn.duration(180).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(140).reduceMotion(ReduceMotion.System)}
      style={styles.host}
    >
      <ScrollView
        horizontal
        showsHorizontalScrollIndicator={false}
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={styles.row}
        accessibilityRole="toolbar"
        accessibilityLabel="Open questions"
      >
        {badges.map((badge) => (
          <Chip
            key={badge.id}
            label={badge.label}
            detail={badge.pages > 1 ? `· ${String(badge.pages)}` : undefined}
            leading={dot}
            selected={badge.id === active}
            accessibilityHint="Opens the question"
            onPress={() => {
              onPress(badge.id);
            }}
          />
        ))}
      </ScrollView>
    </Animated.View>
  );
}

const styles = StyleSheet.create({
  host: { paddingBottom: spacing.sm },
  row: { gap: spacing.sm, paddingHorizontal: spacing.lg },
  dot: { width: 6, height: 6, borderRadius: 3 },
});
