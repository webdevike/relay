/**
 * The live call as a slim bar (`useLiveCallStore` `view` `bar`), like a minimised FaceTime call:
 * pinned above the composer of the thread being talked to, so the thread stays in sight and
 * follows as replies and widgets land. The assistant's face, where the call stands and how long it
 * has run, the latest caption line (Isaac's words as "You: ...", or the assistant's), Mute and End.
 * A tap on the bar opens the full-screen call; a tap on the caption shows the newest rows of the
 * thread, where the call's words are written down. A call that ended on an error stays here to say
 * why until it is closed.
 *
 * `LiveCallReturnPill` is the same call while the bar's thread is not on screen: a small pill at
 * the top that goes back to that thread.
 */
import { Pressable, StyleSheet, View } from "react-native";
import { useRouter } from "expo-router";
import { useSafeAreaInsets } from "react-native-safe-area-context";
import { SymbolView } from "expo-symbols";
import { IconButton } from "@/ui/IconButton";
import { Portrait } from "@/ui/Portrait";
import { Text } from "@/ui/Text";
import { mediaClock } from "@/lib/format";
import { useSecondClock } from "@/lib/useSecondClock";
import { radii, spacing, useColors, withAlpha } from "@/theme";
import { agentPortrait, agentTitle, useAssistantStore } from "@/state/assistant";
import { useLiveCallStore } from "@/state/liveCall";
import type { LiveCallPhase, LiveCallSnapshot } from "../../modules/live-call";
import { endLiveCall, setLiveCallMuted } from "./live";

export const LIVE_CALL_LABEL: Record<LiveCallPhase, string> = {
  connecting: "Connecting…",
  listening: "Listening",
  thinking: "Thinking",
  speaking: "Speaking",
  reconnecting: "Reconnecting…",
  ended: "Call ended",
};

const FACE = 28;
const CONTROL = 36;
/** Grows a 36pt control to a 44pt target. */
const SLOP = { top: 4, bottom: 4, left: 4, right: 4 };

/** Where the call stands and for how long, as one line: "Listening · 1:02 · muted". */
function statusLine(call: LiveCallSnapshot, now: number): string {
  if (call.state === "ended") return LIVE_CALL_LABEL.ended;
  return `${LIVE_CALL_LABEL[call.state]} · ${mediaClock((now - call.startedAt) / 1000)}${call.muted ? " · muted" : ""}`;
}

export function LiveCallBar({ agent, onCaption }: { agent: string; onCaption: () => void }) {
  const call = useLiveCallStore((store) => (store.view === "bar" && store.call?.agent === agent ? store.call : null));
  if (call === null) return null;
  return <Bar call={call} onCaption={onCaption} />;
}

function Bar({ call, onCaption }: { call: LiveCallSnapshot; onCaption: () => void }) {
  const colors = useColors();
  const title = useAssistantStore((state) => agentTitle(state.agents, call.agent));
  const portrait = useAssistantStore((state) => agentPortrait(state.agents, call.agent));
  const setView = useLiveCallStore((store) => store.setView);
  const dismiss = useLiveCallStore((store) => store.dismiss);
  const ended = call.state === "ended";
  const now = useSecondClock(!ended);
  const caption = ended ? (call.error ?? null) : call.line.trim() === "" ? null : call.line.trim();

  return (
    <View
      testID="live-call-bar"
      style={[styles.bar, { backgroundColor: colors.surfaceRaised, borderColor: ended ? withAlpha(colors.danger, 0.5) : withAlpha(colors.ok, 0.5) }]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`Open the call with ${title}`}
        onPress={() => {
          setView("full");
        }}
        style={({ pressed }) => [styles.main, pressed && styles.pressed]}
      >
        <Portrait name={title} portrait={portrait} size={FACE} />
        <View style={styles.words}>
          <Text variant="label" tabular numberOfLines={1}>
            {statusLine(call, now)}
          </Text>
          {caption !== null && (
            <Pressable accessibilityRole="button" accessibilityLabel="Show the conversation" onPress={onCaption} hitSlop={SLOP}>
              <Text variant="caption" color={ended ? "danger" : "textMuted"} numberOfLines={1}>
                {caption}
              </Text>
            </Pressable>
          )}
        </View>
      </Pressable>
      {ended ? (
        <IconButton symbol="xmark" size={CONTROL} glyphSize={14} hitSlop={SLOP} onPress={dismiss} accessibilityLabel="Close" />
      ) : (
        <View style={styles.controls}>
          <IconButton
            symbol={call.muted ? "mic.slash.fill" : "mic.fill"}
            size={CONTROL}
            glyphSize={16}
            hitSlop={SLOP}
            {...(call.muted ? { backgroundColor: colors.text, tintColor: colors.bg } : {})}
            onPress={() => {
              setLiveCallMuted(!call.muted);
            }}
            accessibilityLabel={call.muted ? "Unmute" : "Mute"}
          />
          <IconButton
            symbol="phone.down.fill"
            size={CONTROL}
            glyphSize={16}
            hitSlop={SLOP}
            backgroundColor={colors.danger}
            tintColor="#FFFFFF"
            onPress={endLiveCall}
            accessibilityLabel="End call"
          />
        </View>
      )}
    </View>
  );
}

/** The bar's call while its thread is not on screen: a pill under the status bar that goes back to it. */
export function LiveCallReturnPill({ call }: { call: LiveCallSnapshot }) {
  const colors = useColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const title = useAssistantStore((state) => agentTitle(state.agents, call.agent));
  const ended = call.state === "ended";
  const now = useSecondClock(!ended);
  const tint = ended ? colors.danger : colors.ok;
  return (
    <View pointerEvents="box-none" style={[styles.pillLayer, { top: insets.top + spacing.xs }]}>
      <Pressable
        testID="live-call-pill"
        accessibilityRole="button"
        accessibilityLabel={`Back to the call with ${title}`}
        onPress={() => {
          router.navigate({ pathname: "/eva", params: { agent: call.agent } });
        }}
        style={({ pressed }) => [styles.pill, { backgroundColor: tint }, pressed && styles.pressed]}
      >
        <SymbolView name="phone.fill" size={12} tintColor="#FFFFFF" />
        <Text variant="label" tabular numberOfLines={1} style={styles.pillText}>
          {`${title} · ${statusLine(call, now)}`}
        </Text>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  bar: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginHorizontal: spacing.lg,
    marginBottom: spacing.sm,
    paddingHorizontal: spacing.sm,
    minHeight: 52,
    borderRadius: radii.lg,
    borderWidth: StyleSheet.hairlineWidth,
  },
  main: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: spacing.sm, minHeight: 52 },
  words: { flex: 1, minWidth: 0 },
  controls: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  pressed: { opacity: 0.7 },
  pillLayer: { position: "absolute", left: 0, right: 0, alignItems: "center" },
  pill: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.xs,
    maxWidth: "80%",
    minHeight: 28,
    paddingHorizontal: spacing.md,
    borderRadius: 14,
  },
  pillText: { color: "#FFFFFF", flexShrink: 1 },
});
