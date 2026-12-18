import type { ReactNode } from "react";
import { Pressable, type AccessibilityActionEvent, type AccessibilityActionInfo, type Insets, type StyleProp, type ViewStyle } from "react-native";
import { Text } from "./Text";
import { mixHex, spacing, useColors, withAlpha } from "@/theme";
import { impactHaptic, tapHaptic } from "@/lib/haptics";

/** The capsule's fixed height, for a row of chips that must not change height. */
export const CHIP_HEIGHT = 28;
/** Height of a `large` chip, level with a composer's 40pt round buttons. */
const CHIP_HEIGHT_LARGE = 40;
/** Long labels (a shell command) stop here and end in an ellipsis. */
const MAX_WIDTH = 200;
/** How much of the tone a selected or danger chip's fill takes. */
const SELECTED_TINT = 0.12;
const DANGER_TINT = 0.08;

export interface ChipProps {
  label: string;
  /** Glyph or spinner before the label. */
  leading?: ReactNode;
  /** Accent outline and fill: the chip whose details are showing. */
  selected?: boolean;
  onPress: () => void;
  /** A held press: fires with a medium haptic instead of `onPress`. */
  onLongPress?: () => void;
  accessibilityLabel?: string | undefined;
  accessibilityHint?: string;
  /** Custom VoiceOver actions (e.g. dismiss), handled by `onAccessibilityAction`. */
  accessibilityActions?: readonly AccessibilityActionInfo[];
  onAccessibilityAction?: (event: AccessibilityActionEvent) => void;
  /** Extra touch area around the capsule, e.g. to reach a 44pt target in a chat. */
  hitSlop?: Insets;
  /** Layout in its row, e.g. `{ flexShrink: 1, minWidth: 0 }` so the label ellipsizes to fit. */
  style?: StyleProp<ViewStyle>;
  /** Light text on a dark capsule, for chrome over media (the Studio editor). */
  overlay?: boolean;
  /** Muted words after the label, e.g. a model's thinking level. */
  detail?: string | undefined;
  /** `large`: a 40pt borderless capsule with body text, for a composer's control row. */
  size?: "regular" | "large";
  /** `muted`: a finished thing, its label quiet. `danger`: a failed thing, red label on a faint red capsule. */
  tone?: "muted" | "danger" | undefined;
  /** After the label, kept whole while the label ellipsizes (a run's clock). */
  trailing?: ReactNode;
}

/**
 * A small tappable capsule in a row of chips: optional leading glyph, one-line label. Its fill is
 * always opaque (a tone is mixed into the raised surface, never laid over what is behind), so a chip
 * floating over a chat (the ask badges above the composer) never lets the words under it show through.
 */
export function Chip({ label, detail, leading, trailing, tone, selected = false, onPress, onLongPress, accessibilityLabel, accessibilityHint, accessibilityActions, onAccessibilityAction, hitSlop, style, overlay = false, size = "regular" }: ChipProps) {
  const large = size === "large";
  const height = large ? CHIP_HEIGHT_LARGE : CHIP_HEIGHT;
  const colors = useColors();
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ selected }}
      accessibilityLabel={accessibilityLabel ?? label}
      accessibilityHint={accessibilityHint}
      accessibilityActions={accessibilityActions}
      onAccessibilityAction={onAccessibilityAction}
      hitSlop={hitSlop}
      onPress={() => {
        tapHaptic();
        onPress();
      }}
      onLongPress={
        onLongPress === undefined
          ? undefined
          : () => {
              impactHaptic();
              onLongPress();
            }
      }
      style={({ pressed }) => [
        {
          height,
          maxWidth: large ? undefined : MAX_WIDTH,
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.xs,
          paddingHorizontal: large ? spacing.lg : spacing.md,
          borderRadius: height / 2,
          borderWidth: large ? 0 : 1,
          borderColor: selected ? colors.accent : overlay ? "#2C2E33" : tone === "danger" ? withAlpha(colors.danger, 0.35) : colors.hairline,
          backgroundColor: selected ? mixHex(colors.surfaceRaised, colors.accent, SELECTED_TINT) : overlay ? "#1A1B1E" : tone === "danger" ? mixHex(colors.surfaceRaised, colors.danger, DANGER_TINT) : colors.surfaceRaised,
          opacity: pressed ? 0.7 : 1,
        },
        style,
      ]}
    >
      {leading}
      <Text variant={large ? "body" : "caption"} color={selected ? "accent" : tone === "danger" ? "danger" : tone === "muted" ? "textMuted" : "text"} numberOfLines={1} style={[{ flexShrink: 1 }, overlay && !selected && { color: "#E9ECEF" }]}>
        {label}
        {detail !== undefined && <Text variant={large ? "body" : "caption"} color="textMuted">{` ${detail}`}</Text>}
      </Text>
      {trailing}
    </Pressable>
  );
}
