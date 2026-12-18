/**
 * The call voice in the assistant's menu sheet: a row showing the voice its live calls speak in
 * (registry `liveVoice`, Default for the host's), opening into Default and the host's GPT-Live
 * voices. Each has a play button for a short bundled sample (OpenAI's own preview, cut to its first
 * phrase), so hearing one is offline and free; tapping a name writes it through `assistant.configure`
 * and the next call speaks in it.
 */
import { useState } from "react";
import { Pressable, StyleSheet, View } from "react-native";
import { SymbolView } from "expo-symbols";
import {
  setAudioModeAsync,
  useAudioPlayer,
  useAudioPlayerStatus,
  type AudioSource,
} from "expo-audio";
import { DEFAULT_LIVE_VOICE, LIVE_VOICES, type LiveVoice } from "@relay/protocol";
import { IconButton } from "@/ui/IconButton";
import { Text } from "@/ui/Text";
import { spacing, useColors } from "@/theme";
import { tapHaptic } from "@/lib/haptics";

/* eslint-disable @typescript-eslint/no-require-imports -- static asset table; Metro needs literal requires */
const SAMPLES: Record<LiveVoice, AudioSource> = {
  marin: require("../../assets/voices/marin.mp3") as AudioSource,
  cedar: require("../../assets/voices/cedar.mp3") as AudioSource,
  coral: require("../../assets/voices/coral.mp3") as AudioSource,
  sage: require("../../assets/voices/sage.mp3") as AudioSource,
  ash: require("../../assets/voices/ash.mp3") as AudioSource,
  verse: require("../../assets/voices/verse.mp3") as AudioSource,
  alloy: require("../../assets/voices/alloy.mp3") as AudioSource,
  ballad: require("../../assets/voices/ballad.mp3") as AudioSource,
  echo: require("../../assets/voices/echo.mp3") as AudioSource,
  shimmer: require("../../assets/voices/shimmer.mp3") as AudioSource,
};
/* eslint-enable @typescript-eslint/no-require-imports */

const nameOf = (voice: string): string => voice.charAt(0).toUpperCase() + voice.slice(1);

/** Each choice: null is the host's default, which speaks in `DEFAULT_LIVE_VOICE`. */
const CHOICES: readonly { value: LiveVoice | null; label: string; voice: LiveVoice }[] = [
  { value: null, label: `Default (${DEFAULT_LIVE_VOICE})`, voice: DEFAULT_LIVE_VOICE },
  ...LIVE_VOICES.map((voice) => ({ value: voice, label: nameOf(voice), voice })),
];

export interface VoiceChoiceProps {
  /** The registry's voice; null when it names none (the host's default). */
  liveVoice: string | null;
  /** False while offline: the registry write could not reach the host. */
  connected: boolean;
  onSet: (liveVoice: LiveVoice | null) => void;
}

export function VoiceChoice({ liveVoice, connected, onSet }: VoiceChoiceProps) {
  const colors = useColors();
  const [open, setOpen] = useState(false);
  const [sample, setSample] = useState<LiveVoice | null>(null);
  const player = useAudioPlayer(null);
  const status = useAudioPlayerStatus(player);
  const playing = status.playing ? sample : null;

  const play = async (voice: LiveVoice): Promise<void> => {
    tapHaptic();
    if (playing === voice) {
      player.pause();
      return;
    }
    // Dictation can leave the session in a quiet record mode; "doNotMix" resets it (see AudioPlayer).
    await setAudioModeAsync({
      playsInSilentMode: true,
      allowsRecording: false,
      interruptionMode: "doNotMix",
    });
    player.replace(SAMPLES[voice]);
    setSample(voice);
    player.play();
  };

  const shown = liveVoice === null ? CHOICES[0]?.label : nameOf(liveVoice);
  return (
    <View testID="assistant-menu-voice">
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={`Call voice, ${shown ?? "Default"}`}
        onPress={() => {
          tapHaptic();
          setOpen((current) => !current);
        }}
        style={({ pressed }) => [styles.row, pressed && { backgroundColor: colors.surfaceRaised }]}
      >
        <Text variant="body" style={styles.fill}>
          Call voice
        </Text>
        <Text variant="body" color="textMuted" numberOfLines={1}>
          {shown}
        </Text>
        <SymbolView
          name={open ? "chevron.up" : "chevron.down"}
          size={12}
          tintColor={colors.textMuted}
        />
      </Pressable>
      {open &&
        CHOICES.map((choice) => {
          const selected = choice.value === liveVoice;
          return (
            <View key={choice.label} style={styles.choice}>
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ selected, disabled: !connected }}
                disabled={!connected}
                onPress={() => {
                  tapHaptic();
                  if (!selected) onSet(choice.value);
                }}
                style={({ pressed }) => [
                  styles.pick,
                  pressed && { backgroundColor: colors.surfaceRaised },
                ]}
              >
                <Text
                  variant="body"
                  color={selected ? "accent" : "text"}
                  style={styles.fill}
                  numberOfLines={1}
                >
                  {choice.label}
                </Text>
                {selected && <SymbolView name="checkmark" size={14} tintColor={colors.accent} />}
              </Pressable>
              <IconButton
                symbol={playing === choice.voice ? "stop.fill" : "play.fill"}
                size={34}
                accessibilityLabel={`${playing === choice.voice ? "Stop" : "Play"} ${choice.label}`}
                onPress={() => {
                  void play(choice.voice);
                }}
              />
            </View>
          );
        })}
      {open && (
        <Text variant="caption" color="textMuted" style={styles.note}>
          {connected ? "Used from the next call." : "Connect to the host to change this."}
        </Text>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  fill: { flex: 1 },
  row: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.md,
    minHeight: 48,
    paddingHorizontal: spacing.xl,
    paddingVertical: spacing.sm,
  },
  choice: {
    flexDirection: "row",
    alignItems: "center",
    paddingRight: spacing.lg,
  },
  pick: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    minHeight: 44,
    paddingLeft: spacing.xl + spacing.lg,
    paddingRight: spacing.sm,
  },
  note: { paddingHorizontal: spacing.xl, paddingTop: spacing.xs },
});
