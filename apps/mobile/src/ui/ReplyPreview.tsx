/**
 * The reply target's preview, Discord-like, as the composer's top row: one quiet caption line (a
 * reply arrow and the message being answered, its question when it asks one, cut to fit), a small X
 * that cancels the reply, a hairline under it. No accent edge or box of its own: the highlighted
 * row in the thread already marks the message. A tap on the text shows it (`onShow`).
 */
import { Pressable, StyleSheet, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { Text } from "./Text";
import { spacing, useColors } from "@/theme";

/** Room each way so the 20pt X makes a 44pt target. */
const SLOP = { top: 12, bottom: 12, left: 12, right: 12 };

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
    <View style={[styles.row, { borderBottomColor: colors.hairline }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Replying to: ${text}`}
        accessibilityHint={onShow === undefined ? undefined : "Shows the message"}
        disabled={onShow === undefined}
        onPress={onShow}
        style={({ pressed }) => [styles.quote, pressed && styles.pressed]}
      >
        <SymbolView name="arrowshape.turn.up.left" size={11} tintColor={colors.textMuted} />
        <Text variant="caption" color="textMuted" numberOfLines={1} style={styles.text}>
          {text}
        </Text>
      </Pressable>
      <Pressable accessibilityRole="button" accessibilityLabel="Cancel reply" hitSlop={SLOP} onPress={onCancel} style={({ pressed }) => [styles.x, pressed && styles.pressed]}>
        <SymbolView name="xmark" size={9} weight="semibold" tintColor={colors.textMuted} />
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingHorizontal: spacing.xs, paddingBottom: 6, borderBottomWidth: StyleSheet.hairlineWidth },
  quote: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  text: { flex: 1, minWidth: 0 },
  x: { width: 20, height: 20, alignItems: "center", justifyContent: "center" },
  pressed: { opacity: 0.6 },
});
