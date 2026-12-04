import { StyleSheet, View } from "react-native";
import { MODES, modeValue, withMode, type Modes } from "@evaos/chat-core/modes";
import { OverlaySheet } from "@/ui/OverlaySheet";
import { IconButton } from "@/ui/IconButton";
import { SegmentedTabs } from "@/ui/SegmentedTabs";
import { Text } from "@/ui/Text";
import { spacing, useColors } from "@/theme";
import { selectHaptic } from "@/lib/haptics";

export interface ModesSheetProps {
  open: boolean;
  onClose: () => void;
  modes: Modes;
  onChange: (modes: Modes) => void;
}

/** The composer's Modes, a bottom sheet over the thread: one row per mode (`MODES`), each a segmented choice. */
export function ModesSheet({ open, onClose, modes, onChange }: ModesSheetProps) {
  const colors = useColors();
  return (
    <OverlaySheet
      open={open}
      onClose={onClose}
      header={
        <View style={[styles.head, { borderBottomColor: colors.hairline }]}>
          <Text variant="title" style={styles.title}>
            Modes
          </Text>
          <IconButton symbol="xmark" size={34} accessibilityLabel="Close modes" onPress={onClose} />
        </View>
      }
    >
      {MODES.map((mode) => (
        <View key={mode.id} style={styles.row} testID={`modes-${mode.id}`}>
          <Text variant="body">{mode.label}</Text>
          <SegmentedTabs
            tabs={mode.options.map((o) => ({ key: o.value, label: o.label }))}
            value={modeValue(modes, mode.id)}
            onChange={(value) => {
              selectHaptic();
              onChange(withMode(modes, mode.id, value));
            }}
          />
        </View>
      ))}
    </OverlaySheet>
  );
}

const styles = StyleSheet.create({
  head: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    paddingHorizontal: spacing.xl,
    paddingBottom: spacing.sm,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  title: { flex: 1 },
  row: { gap: spacing.sm, paddingHorizontal: spacing.xl, paddingTop: spacing.lg },
});
