import { memo } from "react";
import { StyleSheet, View, useWindowDimensions } from "react-native";
import { feedVideoAspect, type FeedAction, type FeedItem } from "@relay/protocol";
import { Avatar } from "@/ui/Avatar";
import { IconButton } from "@/ui/IconButton";
import { ImageFrame } from "@/ui/ImageFrame";
import { Text } from "@/ui/Text";
import { nameTint, relativeTime } from "@/lib/format";
import { feedMediaUri } from "@/lib/feed";
import { spacing, useColors } from "@/theme";
import { FeedVideo } from "./FeedVideo";

/** Photos are 16:10 in the post's text column. */
const IMAGE_RATIO = 10 / 16;
/** Videos without a size in their URL are 16:9; a tall one is capped at this many widths. */
const VIDEO_ASPECT = 16 / 9;
const MAX_VIDEO_HEIGHT = 1.25;
const AVATAR = 40;
/** X's rounded media corners. */
const MEDIA_RADIUS = 16;

export interface FeedPostProps {
  item: FeedItem;
  /** What Isaac already did with it: a liked or saved post shows its glyph filled. */
  action: FeedAction | undefined;
  /** `http://host:port` while connected; where a cached thumbnail or an X video loads from. */
  hostBase: string | null;
  /** This post's video is the one playing (the first viewable post with a video). */
  active: boolean;
  soundOn: boolean;
  onToggleSound: () => void;
  onAct: (item: FeedItem, action: FeedAction) => void;
  onOpen: (item: FeedItem) => void;
}

/**
 * One post of the timeline, X style: a round avatar beside the column of bold author (the X handle,
 * else the source), source, time and popularity on one line, the post text, then its video or
 * picture full width with rounded corners, then like, save, skip and open. A row on a hairline.
 */
export const FeedPost = memo(function FeedPost({
  item,
  action,
  hostBase,
  active,
  soundOn,
  onToggleSound,
  onAct,
  onOpen,
}: FeedPostProps) {
  const colors = useColors();
  const { width } = useWindowDimensions();
  const isX = item.source === "X";
  const author = isX ? item.title : item.source;
  // The avatar's initial: the (first) handle for X, else the source ("Hacker News" -> HN).
  const name = isX ? (author.split(" ")[0] ?? author).replace(/^@/, "") : author;
  const mediaWidth = width - spacing.lg * 2 - AVATAR - spacing.md;
  const image = feedMediaUri(item.image, hostBase);
  const video = feedMediaUri(item.video, hostBase);
  const aspect =
    item.video === undefined ? VIDEO_ASPECT : (feedVideoAspect(item.video) ?? VIDEO_ASPECT);
  const videoHeight = Math.round(Math.min(mediaWidth / aspect, mediaWidth * MAX_VIDEO_HEIGHT));
  const line = [
    isX ? "X" : null,
    relativeTime(item.ts),
    item.meta,
    item.tag,
    item.process === true ? "process" : null,
  ]
    .filter((part) => part !== null && part !== undefined)
    .join(" · ");
  const open = () => {
    onOpen(item);
  };
  return (
    <View style={[styles.post, { borderBottomColor: colors.hairline }]}>
      <Avatar name={name} size={AVATAR} tint={nameTint(name)} />
      <View style={styles.body}>
        <Text variant="body" numberOfLines={1} onPress={open}>
          <Text variant="body" style={styles.author}>
            {author}
          </Text>
          <Text variant="body" color="textMuted">
            {`  ${line}`}
          </Text>
        </Text>
        {!isX && (
          <Text variant="body" style={styles.author} onPress={open}>
            {item.title}
          </Text>
        )}
        {item.why !== "" && (
          <Text variant="body" color={isX ? "text" : "textMuted"}>
            {item.why}
          </Text>
        )}
        {video !== null ? (
          <View style={styles.media}>
            <FeedVideo
              uri={video}
              poster={image}
              width={mediaWidth}
              height={videoHeight}
              radius={MEDIA_RADIUS}
              active={active}
              soundOn={soundOn}
              onToggleSound={onToggleSound}
              label={author}
            />
          </View>
        ) : (
          image !== null && (
            <View style={styles.media}>
              <ImageFrame
                uri={image}
                width={mediaWidth}
                height={mediaWidth * IMAGE_RATIO}
                resizeMode="cover"
                radius={MEDIA_RADIUS}
                onPress={open}
                alt={item.title}
              />
            </View>
          )
        )}
        <View style={styles.actions}>
          <IconButton
            symbol={action === "like" ? "heart.fill" : "heart"}
            accessibilityLabel="Like"
            backgroundColor="transparent"
            tintColor={action === "like" ? colors.danger : colors.textMuted}
            size={40}
            glyphSize={18}
            onPress={() => {
              if (action !== "like") onAct(item, "like");
            }}
          />
          <IconButton
            symbol={action === "save" ? "bookmark.fill" : "bookmark"}
            accessibilityLabel="Save"
            backgroundColor="transparent"
            tintColor={action === "save" ? colors.accent : colors.textMuted}
            size={40}
            glyphSize={18}
            onPress={() => {
              if (action !== "save") onAct(item, "save");
            }}
          />
          <IconButton
            symbol="xmark"
            accessibilityLabel="Skip"
            backgroundColor="transparent"
            tintColor={colors.textMuted}
            size={40}
            glyphSize={18}
            onPress={() => {
              onAct(item, "skip");
            }}
          />
          <View style={styles.spacer} />
          <IconButton
            symbol="arrow.up.right"
            accessibilityLabel="Open"
            backgroundColor="transparent"
            tintColor={colors.textMuted}
            size={40}
            glyphSize={18}
            onPress={open}
          />
        </View>
      </View>
    </View>
  );
});

const styles = StyleSheet.create({
  post: {
    flexDirection: "row",
    gap: spacing.md,
    paddingHorizontal: spacing.lg,
    paddingTop: spacing.md,
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  body: { flex: 1, gap: spacing.xs },
  author: { fontWeight: "700" },
  media: { marginTop: spacing.xs },
  actions: { flexDirection: "row", alignItems: "center", marginLeft: -spacing.md },
  spacer: { flex: 1 },
});
