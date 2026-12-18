import { Pressable, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { tapHaptic } from "@/lib/haptics";
import { spacing, useColors } from "@/theme";
import { Text } from "./Text";

/** Indent per tree level, in points. */
const INDENT = 16;

export interface TreeRowProps {
  name: string;
  /** 0 for the top level. */
  depth: number;
  kind: "folder" | "file" | "image";
  /** A folder's open state (its chevron turns down); ignored for files. */
  expanded?: boolean;
  onPress: () => void;
}

/** One row of a file tree: chevron (folders), folder or file glyph, a name that never wraps. */
export function TreeRow({ name, depth, kind, expanded = false, onPress }: TreeRowProps) {
  const colors = useColors();
  const folder = kind === "folder";
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={folder ? `${name}, folder` : name}
      accessibilityState={folder ? { expanded } : undefined}
      onPress={() => {
        tapHaptic();
        onPress();
      }}
      style={({ pressed }) => ({
        minHeight: 40,
        flexDirection: "row",
        alignItems: "center",
        gap: spacing.sm,
        paddingLeft: spacing.xs + depth * INDENT,
        paddingRight: spacing.xs,
        opacity: pressed ? 0.6 : 1,
      })}
    >
      <View style={{ width: 12, alignItems: "center" }}>
        {folder && <SymbolView name={expanded ? "chevron.down" : "chevron.right"} size={11} weight="semibold" tintColor={colors.textMuted} />}
      </View>
      <SymbolView
        name={folder ? (expanded ? "folder" : "folder.fill") : kind === "image" ? "photo" : "doc.text"}
        size={folder ? 18 : 16}
        tintColor={folder ? colors.accent : colors.textMuted}
      />
      <Text variant={folder ? "label" : "body"} numberOfLines={1} style={{ flex: 1, fontWeight: folder ? "600" : "400" }}>
        {name}
      </Text>
    </Pressable>
  );
}
