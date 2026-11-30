import { useEffect, useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { SymbolView, type SFSymbol } from "expo-symbols";
import { ASSISTANT_PRIMARY, ASSISTANT_FALLBACK, type AgentModel, type AssistantPortrait } from "@relay/protocol";
import { OverlaySheet } from "@/ui/OverlaySheet";
import { Portrait } from "@/ui/Portrait";
import { IconButton } from "@/ui/IconButton";
import { DotSlider } from "@/ui/DotSlider";
import { Text } from "@/ui/Text";
import { spacing, useColors } from "@/theme";
import { tapHaptic } from "@/lib/haptics";
import {
  joinModel,
  levelFor,
  resolveCurrent,
  shortModelName,
  levelLabel,
  splitModel,
} from "@/agents/assistantModel";

export interface AssistantMenuItem {
  key: string;
  symbol: SFSymbol;
  label: string;
  /** A quiet line under the label. */
  hint?: string;
  onPress: () => void;
}

export interface AssistantMenuSheetProps {
  open: boolean;
  onClose: () => void;
  title: string;
  portrait: AssistantPortrait;
  /** The models the assistant's session offers, with their levels; empty while it has no session or the host is older. */
  models: readonly AgentModel[];
  /** The registry's model for the assistant (`assistant.agents`), with its thinking suffix. */
  registryModel: string | undefined;
  routed?: boolean;
  fallback?: string | null | undefined;
  external?: boolean;
  /** What the running session reports, for an assistant whose registry names no model. */
  sessionModel: string | undefined;
  sessionThinking: string | undefined;
  /** False while offline: a registry write could not reach the host. */
  connected: boolean;
  /** Saves desired primary and fallback together, without applying either one. */
  onSetModel: (model: string, fallback?: string | null) => void;
  items: readonly AssistantMenuItem[];
}

/**
 * The assistant's menu, a bottom sheet over its thread (tap its avatar): the model and thinking
 * level on top, both written to the host's registry, then what it can do. Quiet by design: hairline
 * dividers, one label scale, the accent only on what is chosen.
 */
export function AssistantMenuSheet({
  open,
  onClose,
  title,
  portrait,
  models,
  registryModel,
  routed = false,
  fallback = ASSISTANT_FALLBACK,
  external,
  sessionModel,
  sessionThinking,
  connected,
  onSetModel,
  items,
}: AssistantMenuSheetProps) {
  const colors = useColors();
  const primary = registryModel ?? (routed ? ASSISTANT_PRIMARY : "");
  const { model, level } = resolveCurrent(models, primary || undefined, routed ? undefined : sessionModel, routed ? undefined : sessionThinking);
  const base = model ? `${model.provider}/${model.id}` : splitModel(primary).base;
  // Desired thinking is editable even when no bound session can advertise its capabilities.
  const levels = routed ? ["", "off", "minimal", "low", "medium", "high", "xhigh", "max"] : model?.thinkingLevels ?? [];
  const known = level === undefined ? -1 : levels.indexOf(level);
  const [index, setIndex] = useState(Math.max(0, known));
  const [picking, setPicking] = useState<"Primary" | "Fallback" | null>(null);
  // The registry (or a change from elsewhere) names a different level than the slider shows: follow it.
  useEffect(() => {
    setIndex(Math.max(0, known));
  }, [known, model?.id]);
  useEffect(() => {
    if (!open) setPicking(null);
  }, [open]);

  const shown = levels[index];
  const canWrite = connected && !external;
  const commit = (next: number): void => {
    const picked = levels[next];
    if (!canWrite || picked === undefined || picked === level) return;
    onSetModel(joinModel(base, picked), routed ? fallback : undefined);
  };
  const choices = routed ? [...new Set([ASSISTANT_PRIMARY, ASSISTANT_FALLBACK, base, ...(fallback ? [fallback] : [])])]
    : models.map((entry) => `${entry.provider}/${entry.id}`);

  return (
    <OverlaySheet
      open={open}
      onClose={onClose}
      header={
        <View style={[styles.head, { borderBottomColor: colors.hairline }]}>
          <Portrait name={title} portrait={portrait} size={36} />
          <Text variant="title" style={styles.title} numberOfLines={1}>
            {title}
          </Text>
          <IconButton
            symbol="xmark"
            size={34}
            accessibilityLabel={`Close ${title} menu`}
            onPress={onClose}
          />
        </View>
      }
    >
      {!external && <View testID="assistant-menu-model">
        {((routed ? ["Primary", "Fallback"] : ["Primary"]) as ("Primary" | "Fallback")[]).map((field) => (
          <View key={field}>
            <Pressable accessibilityRole="button" accessibilityState={{ expanded: picking === field }}
              style={styles.row} onPress={() => { tapHaptic(); setPicking(picking === field ? null : field); }}>
              <Text variant="body" style={styles.fill}>{!routed ? "Model" : field}</Text>
              <Text variant="body" color="textMuted" style={styles.value}>
                {field === "Fallback" ? fallback ?? "Disabled" : !routed && model ? shortModelName(model.name) : base || "Not reported"}
              </Text>
            </Pressable>
            {picking === field && (field === "Primary" ? choices : [...choices, null]).map((choice) => (
              <Pressable key={choice ?? "disabled"} accessibilityRole="button" disabled={!connected} style={styles.choice}
                onPress={() => {
                  tapHaptic();
                  if (field === "Fallback") onSetModel(primary, choice);
                  else if (choice !== null) {
                    const picked = models.find((entry) => `${entry.provider}/${entry.id}` === choice);
                    onSetModel(joinModel(choice, !routed && picked ? levelFor(picked.thinkingLevels, level) : level), routed ? fallback : undefined);
                  }
                  setPicking(null);
                }}>
                <Text variant="body">{choice ?? "Disabled"}</Text>
              </Pressable>
            ))}
          </View>
        ))}
      </View>}

      <View style={[styles.rule, { backgroundColor: colors.hairline }]} />

      {!external && <View style={styles.thinking} testID="assistant-menu-thinking">
        <View style={styles.thinkingHead}>
          <Text variant="body" style={styles.fill}>
            Thinking
          </Text>
          <Text variant="body" color="textMuted">
            {levelLabel((shown ?? level) || "not set")}
          </Text>
        </View>
        {levels.length > 0 && (
          <View
            style={canWrite ? undefined : styles.dim}
            pointerEvents={canWrite ? "auto" : "none"}
          >
            <DotSlider
              steps={levels.map(levelLabel)}
              index={index}
              onChange={setIndex}
              onCommit={commit}
              accessibilityLabel={`${title} thinking level`}
            />
          </View>
        )}
        <Text variant="caption" color="textMuted">
          {connected
            ? routed ? `Desired only. Profile binding unverified; not applied. Effective: ${sessionModel ?? "not reported"}${sessionThinking ? ` (${sessionThinking})` : ""}.` : `Applies the next time ${title} starts.`
            : "Connect to the host to change this."}
        </Text>
      </View>}

      <View style={[styles.rule, { backgroundColor: colors.hairline }]} />

      {items.map((item) => (
        <Pressable
          key={item.key}
          accessibilityRole="button"
          accessibilityLabel={item.label}
          onPress={() => {
            tapHaptic();
            item.onPress();
          }}
          style={({ pressed }) => [
            styles.row,
            pressed && { backgroundColor: colors.surfaceRaised },
          ]}
        >
          <SymbolView
            name={item.symbol}
            size={18}
            tintColor={colors.textMuted}
            style={styles.glyph}
          />
          <View style={styles.fill}>
            <Text variant="body">{item.label}</Text>
            {item.hint !== undefined && (
              <Text variant="caption" color="textMuted">
                {item.hint}
              </Text>
            )}
          </View>
        </Pressable>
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
  fill: { flex: 1 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
  },
  value: { flexShrink: 1, textAlign: "right" },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    minHeight: 44,
    paddingLeft: spacing.xl + spacing.lg,
    paddingRight: spacing.xl,
  },
  rule: {
    height: StyleSheet.hairlineWidth,
    marginHorizontal: spacing.xl,
    marginVertical: spacing.sm,
  },
  thinking: { paddingHorizontal: spacing.xl, paddingVertical: spacing.sm, gap: spacing.sm },
  thinkingHead: { flexDirection: "row", alignItems: "center" },
  dim: { opacity: 0.4 },
  glyph: { width: 18, height: 18 },
});
