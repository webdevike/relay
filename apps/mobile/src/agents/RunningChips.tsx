import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, ScrollView, StyleSheet, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { runClock } from "@evaos/chat-core/card-stack";
import { Chip } from "@/ui/Chip";
import { Text } from "@/ui/Text";
import { workerChips, type WorkerChip as Worker } from "@/lib/activity";
import { useActivityStore } from "@/state/activity";
import { ownedBy, useAgentsStore } from "@/state/agents";
import { spacing, useColors } from "@/theme";

const SAID = { running: "running", waiting: "waiting on you", done: "done", failed: "failed" } as const;

/**
 * An assistant thread's worker sessions (agent-session runs, auto-work; `lib/activity.ts`
 * `workerChips`) as one sideways row of chips in the thread's header, under the header row
 * (restored from 0eb2ccb7; Isaac, 2026-12-03: the old horizontal chips, not the squared badges):
 * a spinner and a ticking clock while it runs, a hand while it waits on Isaac, a check and how long
 * it took once done, red when it failed. A finished one stays a while (chat-core
 * `WORKER_LINGER_MS`), its result already in the chat. A tap opens the session's transcript
 * (`onOpenSession`), else the Artifacts sheet's Working group once the host no longer lists the
 * session (`onOpenWorking`). Reads the host's activity and sessions itself, so their frames and its
 * clock redraw only the chips. Nothing renders when there are none.
 */
export function RunningChips({ agent, thread, onOpenSession, onOpenWorking }: { agent: string; thread: string; onOpenSession: (sessionId: string) => void; onOpenWorking: () => void }) {
  const items = useActivityStore((state) => state.items);
  const sessions = useAgentsStore((state) => state.sessions);
  const owned = useMemo(() => ownedBy(sessions, agent), [sessions, agent]);
  const [now, setNow] = useState(Date.now);
  const chips = useMemo(() => workerChips(items, thread, owned, now), [items, thread, owned, now]);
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
      accessibilityLabel="Workers"
    >
      {chips.map((chip) => (
        <WorkerChip
          key={chip.id}
          chip={chip}
          now={now}
          onPress={() => {
            if (chip.sessionId !== undefined && sessions[chip.sessionId] !== undefined) onOpenSession(chip.sessionId);
            else onOpenWorking();
          }}
        />
      ))}
    </ScrollView>
  );
}

function WorkerChip({ chip, now, onPress }: { chip: Worker; now: number; onPress: () => void }) {
  const colors = useColors();
  const { state } = chip;
  const clock = chip.startedAt === undefined ? null : runClock((chip.endedAt ?? now) - chip.startedAt);
  return (
    <View testID={`worker-chip-${chip.id}`}>
      <Chip
        label={chip.title}
        tone={state === "failed" ? "danger" : state === "done" ? "muted" : undefined}
        accessibilityLabel={`${chip.title}, ${SAID[state]}${clock === null ? "" : `, ${clock}`}`}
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
  spinner: { transform: [{ scale: 0.6 }], width: 12, height: 12 },
});
