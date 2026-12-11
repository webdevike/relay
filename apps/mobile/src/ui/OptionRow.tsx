import type { ReactNode } from "react";
import { Pressable, View } from "react-native";
import { Text } from "./Text";
import { radii, spacing, useColors } from "@/theme";
import { tapHaptic } from "@/lib/haptics";

export interface OptionRowProps {
  label: string;
  description?: string | undefined;
  selected: boolean;
  /** Short accent note on the right ("Recommended", "Photo"). */
  badge?: string | undefined;
  /** Shown left of the label and description, e.g. an assistant's portrait. */
  leading?: ReactNode;
  /** Right of the label instead of `badge`, e.g. a quiet `Pill`. */
  trailing?: ReactNode;
  /** Dimmed and not selectable (the description says why). */
  disabled?: boolean;
  /** A taller row where it must be a 44 pt touch target (the question card's answers). */
  minHeight?: number;
  /** Fill while not selected, when it sits on another surface than the default (a question card on the composer). */
  fill?: string;
  onPress: () => void;
}

/** One selectable choice in a list: bordered row, accent-tinted while selected. */
export function OptionRow({ label, description, selected, badge, leading, trailing, disabled = false, minHeight, fill, onPress }: OptionRowProps) {
  const colors = useColors();
  const content = (
    <>
      <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm }}>
        <Text variant="body" color={selected ? "accent" : "text"} style={{ flex: 1 }}>
          {label}
        </Text>
        {badge !== undefined && (
          <Text variant="caption" color="accent">
            {badge}
          </Text>
        )}
        {trailing}
      </View>
      {description !== undefined && description.length > 0 && (
        <Text variant="caption" color="textMuted" style={{ marginTop: spacing.xs }}>
          {description}
        </Text>
      )}
    </>
  );
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected, disabled }}
      disabled={disabled}
      onPress={() => {
        tapHaptic();
        onPress();
      }}
      style={({ pressed }) => ({
        borderRadius: radii.md,
        borderWidth: 1,
        borderColor: selected ? colors.accent : colors.hairline,
        // Selected: the accent at 0.12 opacity.
        backgroundColor: selected ? `${colors.accent}1F` : (fill ?? colors.surface),
        paddingVertical: spacing.sm,
        paddingHorizontal: spacing.md,
        minHeight,
        justifyContent: "center",
        opacity: disabled ? 0.5 : pressed ? 0.85 : 1,
      })}
    >
      {leading === undefined ? (
        content
      ) : (
        <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.md }}>
          {leading}
          <View style={{ flex: 1 }}>{content}</View>
        </View>
      )}
    </Pressable>
  );
}
