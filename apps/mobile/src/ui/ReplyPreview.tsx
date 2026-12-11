/**
 * The reply target's preview inside a composer, above its field: one or two lines of the message
 * being answered (its question when it asks one) behind a 2pt accent edge, and an X that cancels
 * the reply. A tap on the text shows the message (`onShow`). No "Replying to" label: the thread
 * already says who wrote it.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { Text } from "./Text";
import { radii, spacing, useColors, withAlpha } from "@/theme";

/** Room each way so the 24pt X makes a 44pt target. */
const SLOP = { top: 10, bottom: 10, left: 10, right: 10 };

export interface ReplyPreviewProps {
  /** What the reply quotes (`messageGist`, or the open ask's question). */
  text: string;
  /** Scrolls to the message and flashes it; omit where the screen cannot. */
  onShow?: (() => void) | undefined;
  onCancel: () => void;
}

export function ReplyPreview({ text, onShow, onCancel }: ReplyPreviewProps) {
  const colors = useColors();
  return (
    <View style={[styles.row, { backgroundColor: withAlpha(colors.text, 0.06) }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Replying to: ${text}`}
        accessibilityHint={onShow === undefined ? undefined : "Shows the message"}
        disabled={onShow === undefined}
        onPress={onShow}
        style={({ pressed }) => [styles.quote, { borderLeftColor: colors.accent }, pressed && styles.pressed]}
      >
        <Text variant="caption" color="textMuted" numberOfLines={2}>
          {text}
        </Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Cancel reply" hitSlop={SLOP} onPress={onCancel} style={({ pressed }) => [styles.x, pressed && styles.pressed]}>
        <SymbolView name="xmark" size={11} weight="semibold" tintColor={colors.textMuted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "flex-start", gap: spacing.sm, borderRadius: radii.md, paddingVertical: 6, paddingLeft: 10, paddingRight: 6 },
  quote: { flex: 1, minWidth: 0, borderLeftWidth: 2, paddingLeft: spacing.sm },
  x: { width: 24, height: 24, borderRadius: 12, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
