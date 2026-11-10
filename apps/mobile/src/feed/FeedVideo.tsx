/**
 * A feed post's video, X style: its poster until the post is the timeline's active one (`active`,
 * the first viewable post with a video), then the stream plays muted on a loop inline. The player
 * exists only while active, so one AVPlayer runs at a time and a post scrolled away is back to its
 * poster. A tap turns the sound on or off for every video (`soundOn` lives on the screen); the corner
 * badge shows which. X videos come from the host's `/feed/video` stream, never video.twimg.com.
 */
import { useEffect, useState } from "react";
import { Image, Pressable, StyleSheet, View } from "react-native";
import { useEvent } from "expo";
import { useVideoPlayer, VideoView, type VideoPlayerStatus } from "expo-video";
import { MediaPlaceholder } from "@/ui/MediaPlaceholder";
import { OverlayTag } from "@/ui/OverlayTag";

export interface FeedVideoProps {
  uri: string;
  poster: string | null;
  width: number;
  height: number;
  radius: number;
  active: boolean;
  soundOn: boolean;
  onToggleSound: () => void;
  /** VoiceOver name of the video (the post's author). */
  label: string;
}

export function FeedVideo({
  uri,
  poster,
  width,
  height,
  radius,
  active,
  soundOn,
  onToggleSound,
  label,
}: FeedVideoProps) {
  const [failed, setFailed] = useState(false);
  if (failed)
    return <MediaPlaceholder label="Could not play this video." width={width} height={height} />;
  return (
    <Pressable
      onPress={onToggleSound}
      accessibilityRole="button"
      accessibilityLabel={`Video: ${label}`}
      accessibilityHint={soundOn ? "Turns the sound off" : "Turns the sound on"}
      style={{
        width,
        height,
        borderRadius: radius,
        overflow: "hidden",
        backgroundColor: "#000000",
      }}
    >
      {active ? (
        <Playback
          uri={uri}
          poster={poster}
          width={width}
          height={height}
          soundOn={soundOn}
          onError={() => {
            setFailed(true);
          }}
        />
      ) : (
        <Poster uri={poster} />
      )}
      <View style={StyleSheet.absoluteFill} pointerEvents="none">
        <OverlayTag
          corner="bottom-right"
          icon={!active ? "play.fill" : soundOn ? "speaker.wave.2.fill" : "speaker.slash.fill"}
        />
      </View>
    </Pressable>
  );
}

function Poster({ uri }: { uri: string | null }) {
  if (uri === null) return null;
  return (
    <Image
      source={{ uri }}
      style={StyleSheet.absoluteFill}
      resizeMode="cover"
      accessibilityIgnoresInvertColors
    />
  );
}

interface PlaybackProps {
  uri: string;
  poster: string | null;
  width: number;
  height: number;
  soundOn: boolean;
  onError: () => void;
}

/**
 * Mounted while the post is active: plays at once on a loop, muted unless Isaac turned the sound on.
 * The poster stays over it until the first frame draws, so activating never flashes black.
 */
function Playback({ uri, poster, width, height, soundOn, onError }: PlaybackProps) {
  const [drawn, setDrawn] = useState(false);
  const player = useVideoPlayer({ uri }, (p) => {
    p.loop = true;
    p.muted = !soundOn;
    p.play();
  });
  const initial: { status: VideoPlayerStatus } = { status: player.status };
  const { status } = useEvent(player, "statusChange", initial);
  useEffect(() => {
    player.muted = !soundOn;
  }, [player, soundOn]);
  useEffect(() => {
    if (status === "error") onError();
  }, [status, onError]);
  return (
    <>
      <VideoView
        player={player}
        nativeControls={false}
        contentFit="contain"
        allowsPictureInPicture={false}
        allowsVideoFrameAnalysis={false}
        onFirstFrameRender={() => {
          setDrawn(true);
        }}
        style={{ width, height }}
        pointerEvents="none"
      />
      {!drawn && <Poster uri={poster} />}
    </>
  );
}
