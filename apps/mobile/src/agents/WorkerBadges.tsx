import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, Pressable, StyleSheet, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { runClock } from "@evaos/chat-core/card-stack";
import { workerBadges, type WorkerBadge } from "@/lib/activity";
import { tapHaptic } from "@/lib/haptics";
import { useActivityStore } from "@/state/activity";
import { ownedBy, useAgentsStore } from "@/state/agents";
import { CHIP_HEIGHT } from "@/ui/Chip";
import { Text } from "@/ui/Text";
import { radii, spacing, toneFill, useColors, useScheme, withAlpha, type ToneToken } from "@/theme";

const SAID = { running: "running", waiting: "waiting on you", done: "done", failed: "failed" } as const;

/**
 * An assistant thread's worker sessions (agent-session runs, auto-work) as badges above the
 * composer, every one in view at once, wrapping onto more rows (Isaac, 2026-12-03: back to badges
 * from the card stack's running cards). The specialist badge's look (6b9fcf4e): squared, the
 * accent's tint with a spinner and a ticking clock while it runs, a hand while it waits on Isaac,
 * quiet grey with a check and how long it took once done, a soft danger tint when failed; a
 * finished one stays for a while (chat-core `WORKER_BADGE_LINGER_MS`), its result already in the
 * chat. A tap opens the session's transcript (`onOpenSession`), else the Artifacts sheet's Working
 * group once the host no longer lists the session (`onOpenWorking`). Reads the host's activity and
 * sessions itself, so their frames and its clock redraw only the badges.
 */
export function WorkerBadges({ agent, thread, onOpenSession, onOpenWorking }: { agent: string; thread: string; onOpenSession: (sessionId: string) => void; onOpenWorking: () => void }) {
  const items = useActivityStore((state) => state.items);
  const sessions = useAgentsStore((state) => state.sessions);
  const owned = useMemo(() => ownedBy(sessions, agent), [sessions, agent]);
  const [now, setNow] = useState(Date.now);
  const badges = useMemo(() => workerBadges(items, thread, owned, now), [items, thread, owned, now]);
  // Each second while one runs (its clock), else each minute while a finished one lingers.
  const tick = badges.some((badge) => badge.endedAt === undefined) ? 1000 : badges.length > 0 ? 60_000 : null;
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
  if (badges.length === 0) return null;
  return (
    <View style={styles.row} accessibilityRole="toolbar" accessibilityLabel="Workers">
      {badges.map((badge) => (
        <Badge
          key={badge.id}
          badge={badge}
          now={now}
          onPress={() => {
            if (badge.sessionId !== undefined && sessions[badge.sessionId] !== undefined) onOpenSession(badge.sessionId);
            else onOpenWorking();
          }}
        />
      ))}
    </View>
  );
}

function Badge({ badge, now, onPress }: { badge: WorkerBadge; now: number; onPress: () => void }) {
  const colors = useColors();
  const dark = useScheme() === "dark";
  const { state } = badge;
  // Running: accent tint. Waiting: warn tint. Done: the raised surface. Failed: a danger tint, much fainter in the dark.
  const tone: ToneToken = state === "running" ? "accent" : state === "waiting" ? "warn" : state === "failed" ? "danger" : "textMuted";
  const fill = toneFill(colors, tone, state === "failed" ? (dark ? 0.08 : 0.1) : 0.12);
  const border = state === "done" ? colors.hairline : withAlpha(colors[tone], dark ? 0.2 : 0.28);
  const clock = badge.startedAt === undefined ? null : runClock((badge.endedAt ?? now) - badge.startedAt);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${badge.title}, ${SAID[state]}${clock === null ? "" : `, ${clock}`}`}
      accessibilityHint="Opens its session"
      onPress={() => {
        tapHaptic();
        onPress();
      }}
      style={({ pressed }) => [styles.badge, { backgroundColor: fill, borderColor: border, opacity: pressed ? 0.7 : 1 }]}
      testID="worker-badge"
    >
      {state === "running" ? (
        <ActivityIndicator size="small" color={colors.accent} style={styles.spinner} />
      ) : (
        <SymbolView name={state === "waiting" ? "hand.raised" : state === "failed" ? "exclamationmark.triangle.fill" : "checkmark"} size={11} tintColor={colors[tone]} />
      )}
      <Text variant="caption" color={tone} numberOfLines={1} style={styles.label}>
        {badge.title}
      </Text>
      {clock !== null && (
        <Text variant="caption" color={state === "done" ? "textFaint" : tone} tabular style={styles.clock}>
          {clock}
        </Text>
      )}
    </Pressable>
  );
}

const styles = StyleSheet.create({
  row: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: spacing.xs, paddingHorizontal: spacing.lg, paddingBottom: spacing.sm },
  spinner: { transform: [{ scale: 0.6 }], width: 12, height: 12 },
  badge: {
    height: CHIP_HEIGHT,
    maxWidth: 240,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    paddingHorizontal: spacing.sm,
    borderRadius: radii.sm,
    borderWidth: 1,
  },
  label: { flexShrink: 1 },
  clock: { opacity: 0.75 },
});
