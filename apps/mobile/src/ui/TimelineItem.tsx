import { View } from "react-native";
import { mixHex, palettes, spacing, useColors, type ColorToken } from "@/theme";
import { Text } from "./Text";

/** Mantine Timeline's defaults, so the phone draws what the desktop does. */
const BULLET = 20;
const LINE = 2;

export interface TimelineItemProps {
  title: string;
  time?: string | undefined;
  text?: string | undefined;
  /** A toned bullet fills in its tone. */
  color?: ColorToken | undefined;
  /** At or before the timeline's active item: the bullet rings in the accent. */
  active?: boolean;
  /** The line below runs to an active item: it takes the accent too. */
  lineActive?: boolean;
  /** The last item ends the line at its bullet. */
  last?: boolean;
}

/** One moment as Mantine's Timeline draws it: a ringed bullet on a line, title, dimmed text, time. */
export function TimelineItem({
  title,
  time,
  text,
  color,
  active = false,
  lineActive = false,
  last = false,
}: TimelineItemProps) {
  const colors = useColors();
  const rest = mixHex(colors.textFaint, colors.bg, 0.5);
  // Mantine: a toned bullet is filled in its tone; an active one is an accent ring on white.
  const ring = color !== undefined ? colors[color] : active ? colors.accent : rest;
  const fill =
    color !== undefined ? colors[color] : active ? palettes.light.surface : colors.bg;
  return (
    <View style={{ flexDirection: "row", gap: spacing.md }}>
      <View style={{ width: BULLET, alignItems: "center" }}>
        <View
          style={{
            width: BULLET,
            height: BULLET,
            borderRadius: BULLET / 2,
            borderWidth: LINE,
            borderColor: ring,
            backgroundColor: fill,
          }}
        />
        {!last && (
          <View
            style={{ flex: 1, width: LINE, backgroundColor: lineActive ? colors.accent : rest }}
          />
        )}
      </View>
      <View style={{ flex: 1, paddingBottom: last ? 0 : spacing.xl }}>
        <Text variant="body" style={{ fontWeight: "500" }}>
          {title}
        </Text>
        {text !== undefined && text !== "" && (
          <Text variant="label" color="textMuted" style={{ fontWeight: "400", marginTop: 2 }}>
            {text}
          </Text>
        )}
        {time !== undefined && time !== "" && (
          <Text variant="caption" color="textMuted" tabular style={{ marginTop: spacing.xs }}>
            {time}
          </Text>
        )}
      </View>
    </View>
  );
}
