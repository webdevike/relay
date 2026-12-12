import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, ScrollView, StyleSheet, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { chipCardId } from "@evaos/chat-core/activity";
import { runClock } from "@evaos/chat-core/card-stack";
import { setCardDismissed } from "@/connection";
import { Chip } from "@/ui/Chip";
import { Text } from "@/ui/Text";
import { runChips, type RunChip } from "@/lib/activity";
import { useActivityStore } from "@/state/activity";
import { useDismissedCardsStore } from "@/state/dismissedCards";
import { ownedBy, useAgentsStore } from "@/state/agents";
import { spacing, useColors } from "@/theme";

const SAID = { running: "running", waiting: "waiting on you", done: "done", failed: "failed" } as const;

/**
 * Everything an assistant thread runs (worker sessions, helpers and theirs, canvas rooms;
 * `lib/activity.ts` `runChips`) as one sideways row of chips in the thread's header, under the
 * header row (Isaac, 2026-12-03 and 2026-12-04: chips, not cards above the composer): a spinner
 * and a ticking clock while it runs, a hand while it waits on Isaac, a check and how long it took
 * once done, red when it failed. The ones in progress come first, then the finished ones (Isaac,
 * 2026-12-09). A finished one stays a while (chat-core `WORKER_LINGER_MS`), its result already in
 * the chat, or until Clear done at the end of the row clears them all through the host's dismissed
 * set (chat-core `chipCardId`), so desktop's row clears too. A tap opens its transcript (`onOpenSession`: a session's own, a
 * helper's mirrored one, else the session it runs under), else the Artifacts sheet's Working group
 * (`onOpenWorking`). Reads the host's activity and sessions itself, so their frames and its clock
 * redraw only the chips. Nothing renders when there are none.
 */
export function RunningChips({ agent, thread, sessionId, onOpenSession, onOpenWorking }: { agent: string; thread: string; sessionId: string | null; onOpenSession: (sessionId: string) => void; onOpenWorking: () => void }) {
  const items = useActivityStore((state) => state.items);
  const sessions = useAgentsStore((state) => state.sessions);
  const owned = useMemo(() => ownedBy(sessions, agent), [sessions, agent]);
  const cleared = useDismissedCardsStore((state) => state.ids);
  const [now, setNow] = useState(Date.now);
  const chips = useMemo(() => runChips(items, thread, { threadSession: sessionId, sessions }, owned, now, cleared), [items, thread, sessionId, sessions, owned, now, cleared]);
  const ended = chips.filter((chip) => chip.endedAt !== undefined);
  // Each second while one runs (its clock), else each minute while a finished one lingers.
  const tick = chips.some((chip) => chip.endedAt === undefined) ? 1000 : chips.length > 0 ? 60_000 : null;
  useEffect(() => {
    setNow(Date.now());
    if (tick === null) return;
    const timer = setInterval(() => {
      setNow(Date.now());
    }, tick);
    return () => {
      clearInterval(timer);
    };
  }, [tick, items]);
  if (chips.length === 0) return null;
  return (
    <ScrollView
      horizontal
      showsHorizontalScrollIndicator={false}
      keyboardShouldPersistTaps="handled"
      style={styles.scroll}
      contentContainerStyle={styles.row}
      accessibilityRole="toolbar"
      accessibilityLabel="Running"
    >
      {chips.map((chip) => (
        <RunChipView
          key={chip.id}
          chip={chip}
          now={now}
          onPress={() => {
            if (chip.sessionId !== undefined && sessions[chip.sessionId] !== undefined) onOpenSession(chip.sessionId);
            else onOpenWorking();
          }}
        />
      ))}
      {ended.length > 0 && (
        <Pressable
          testID="run-chips-clear-done"
          accessibilityRole="button"
          accessibilityLabel="Clear done"
          accessibilityHint="Clears the finished chips"
          hitSlop={{ top: 8, bottom: 8, left: 4, right: 8 }}
          onPress={() => {
            for (const chip of ended) setCardDismissed(chipCardId(chip.id), true);
          }}
          style={({ pressed }) => [styles.clear, { opacity: pressed ? 0.5 : 1 }]}
        >
          <Text variant="caption" color="textMuted">
            Clear done
          </Text>
        </Pressable>
      )}
    </ScrollView>
  );
}

function RunChipView({ chip, now, onPress }: { chip: RunChip; now: number; onPress: () => void }) {
  const colors = useColors();
  const { state } = chip;
  const title = chip.harness === undefined ? chip.title : `${chip.title} · ${chip.harness}`;
  const clock = chip.startedAt === undefined ? null : runClock((chip.endedAt ?? now) - chip.startedAt);
  return (
    <View testID={`run-chip-${chip.id}`}>
      <Chip
        label={title}
        tone={state === "failed" ? "danger" : state === "done" ? "muted" : undefined}
        accessibilityLabel={`${title}, ${SAID[state]}${clock === null ? "" : `, ${clock}`}`}
        accessibilityHint="Opens its session"
        leading={
          state === "running" ? (
            <ActivityIndicator size="small" color={colors.accent} style={styles.spinner} />
          ) : (
            <SymbolView
              name={state === "waiting" ? "hand.raised" : state === "failed" ? "exclamationmark.triangle.fill" : "checkmark"}
              size={12}
              tintColor={state === "waiting" ? colors.warn : state === "failed" ? colors.danger : colors.textMuted}
            />
          )
        }
        trailing={
          clock === null ? undefined : (
            <Text variant="caption" color={state === "failed" ? "danger" : "textMuted"} tabular>
              {clock}
            </Text>
          )
        }
        onPress={onPress}
      />
    </View>
  );
}

const styles = StyleSheet.create({
  scroll: { flexGrow: 0 },
  row: { flexDirection: "row", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.lg, paddingBottom: spacing.xs + 2 },
  clear: { justifyContent: "center", paddingHorizontal: spacing.xs },
  spinner: { transform: [{ scale: 0.6 }], width: 12, height: 12 },
});
