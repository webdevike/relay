/**
 * The one-line quote above a sent reply's bubble: a small reply arrow and the words of the message
 * it answers (`replyOf` `quote`), dim and cut to one line. A tap shows that message (`onPress`);
 * without one it is plain text.
 */
import { Pressable, StyleSheet } from "react-native";
import { SymbolView } from "expo-symbols";
import { Text } from "./Text";
import { spacing, useColors } from "@/theme";

export interface ReplyQuoteProps {
  quote: string;
  onPress?: (() => void) | undefined;
}

export function ReplyQuote({ quote, onPress }: ReplyQuoteProps) {
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole={onPress === undefined ? "text" : "button"}
      accessibilityLabel={`In reply to: ${quote}`}
      accessibilityHint={onPress === undefined ? undefined : "Shows the message"}
      disabled={onPress === undefined}
      hitSlop={{ top: 8, bottom: 4 }}
      onPress={onPress}
      style={({ pressed }) => [styles.row, pressed && styles.pressed]}
    >
      <SymbolView name="arrowshape.turn.up.left" size={11} tintColor={colors.textMuted} />
      <Text variant="caption" color="textMuted" numberOfLines={1} style={styles.text}>
        {quote}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", alignItems: "center", gap: 5, maxWidth: "80%", marginBottom: spacing.xs },
  text: { flexShrink: 1 },
  pressed: { opacity: 0.6 },
});
