/**
 * One file of a folder snapshot (`FilesCard`), read-only, in a page sheet over the chat: code
 * highlighted by the transcript's own Prism setup (`CodeBlock`) with line numbers, scrolling both
 * ways; images drawn; markdown rendered by default with a Code tab. "Files" (or a swipe down)
 * closes it and the tree underneath is as it was.
 */
import { useEffect, useState } from "react";
import { ActivityIndicator, FlatList, Image, Modal, Platform, Pressable, ScrollView, Text as RNText, useWindowDimensions, View } from "react-native";
import { SymbolView } from "expo-symbols";
import { Highlight, type Token, type TokenInputProps, type TokenOutputProps } from "prism-react-renderer";
import {
  fetchRangeReader,
  folderEntryNote,
  folderLanguageOf,
  folderSize,
  isFolderMarkdown,
  readFolderFile,
  type FolderEntry,
  type OpenFolder,
} from "@relay/protocol";
import { spacing, useColors, useScheme } from "@/theme";
import { SegmentedTabs } from "@/ui/SegmentedTabs";
import { Text } from "@/ui/Text";
import { codeThemes, prismLanguage } from "./CodeBlock";
import { MessageText } from "./MessageText";

export type Load<T> = { state: "loading" } | { state: "ready"; value: T } | { state: "failed"; reason: string };

export const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error));

const mono = Platform.select({ ios: "Menlo", default: "monospace" });
const FONT_SIZE = 13;
const LINE_HEIGHT = 20;
/** Menlo's advance at FONT_SIZE, to size the sideways scroll to the longest line. */
const CHAR_WIDTH = 7.9;
/** Longer lines (minified files) are cut with an ellipsis instead of a mile-wide scroll. */
const MAX_COLUMNS = 800;
/** Past this many characters a file shows unhighlighted: tokenizing half a megabyte stalls the phone. */
const MAX_HIGHLIGHT = 200_000;

export function FileViewer({
  url,
  folder,
  entry,
  onClose,
}: {
  url: string;
  folder: OpenFolder;
  entry: FolderEntry;
  onClose: () => void;
}) {
  const colors = useColors();
  const note = folderEntryNote(entry);
  const markdown = entry.kind === "text" && isFolderMarkdown(entry.path);
  const [mode, setMode] = useState<"preview" | "code">(markdown ? "preview" : "code");
  const [body, setBody] = useState<Load<string>>({ state: "loading" });
  useEffect(() => {
    if (note !== null) return;
    let live = true;
    readFolderFile(fetchRangeReader(url), folder, entry).then(
      (value) => {
        if (live) setBody({ state: "ready", value });
      },
      (error: unknown) => {
        if (live) setBody({ state: "failed", reason: reasonOf(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [url, folder, entry, note]);
  const name = entry.path.slice(entry.path.lastIndexOf("/") + 1);
  return (
    <Modal visible animationType="slide" presentationStyle="pageSheet" onRequestClose={onClose}>
      <View style={{ flex: 1, backgroundColor: colors.bg }}>
        <View style={{ flexDirection: "row", alignItems: "center", gap: spacing.sm, paddingTop: spacing.md, paddingHorizontal: spacing.sm }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Back to files"
            onPress={onClose}
            hitSlop={8}
            style={({ pressed }) => ({ minHeight: 44, flexDirection: "row", alignItems: "center", gap: 2, paddingHorizontal: spacing.xs, opacity: pressed ? 0.6 : 1 })}
          >
            <SymbolView name="chevron.left" size={17} weight="semibold" tintColor={colors.accent} />
            <Text variant="body" style={{ color: colors.accent }}>
              Files
            </Text>
          </Pressable>
          <Text variant="title" numberOfLines={1} style={{ flex: 1, textAlign: "center" }}>
            {name}
          </Text>
          <Text variant="caption" color="textMuted" style={{ minWidth: 64, textAlign: "right", paddingRight: spacing.xs }}>
            {folderSize(entry.size)}
          </Text>
        </View>
        <Text variant="caption" color="textMuted" numberOfLines={1} ellipsizeMode="head" style={{ textAlign: "center", paddingHorizontal: spacing.lg, paddingBottom: spacing.sm }}>
          {entry.path}
        </Text>
        {markdown && (
          <View style={{ paddingHorizontal: spacing.lg, paddingBottom: spacing.sm }}>
            <SegmentedTabs
              tabs={[
                { key: "preview", label: "Preview" },
                { key: "code", label: "Code" },
              ]}
              value={mode}
              onChange={setMode}
            />
          </View>
        )}
        <View style={{ flex: 1, borderTopWidth: 1, borderTopColor: colors.hairline }}>
          {note !== null ? (
            <Notice text={note} />
          ) : body.state === "loading" ? (
            <ActivityIndicator style={{ marginTop: spacing.xxxl }} color={colors.textMuted} />
          ) : body.state === "failed" ? (
            <Notice text={`Couldn’t load this file. ${body.reason}`} />
          ) : entry.kind === "image" ? (
            <ImageView uri={`data:${entry.mime ?? "image/png"};base64,${body.value}`} />
          ) : markdown && mode === "preview" ? (
            <ScrollView contentContainerStyle={{ padding: spacing.lg, paddingBottom: spacing.xxxl }}>
              <MessageText text={body.value} />
            </ScrollView>
          ) : (
            <CodeLines path={entry.path} text={body.value} />
          )}
        </View>
      </View>
    </Modal>
  );
}

function Notice({ text }: { text: string }) {
  return (
    <Text variant="body" color="textMuted" style={{ padding: spacing.xl, textAlign: "center" }}>
      {text}
    </Text>
  );
}

function ImageView({ uri }: { uri: string }) {
  const window = useWindowDimensions();
  const width = window.width - spacing.lg * 2;
  return (
    <ScrollView contentContainerStyle={{ padding: spacing.lg, alignItems: "center" }}>
      <Image source={{ uri }} style={{ width, height: window.height * 0.6 }} resizeMode="contain" accessibilityIgnoresInvertColors />
    </ScrollView>
  );
}

/** The file highlighted, one virtualized row per line with its number, scrolling sideways as one. */
function CodeLines({ path, text }: { path: string; text: string }) {
  const scheme = useScheme();
  const [height, setHeight] = useState(0);
  const language = text.length > MAX_HIGHLIGHT ? "text" : prismLanguage(folderLanguageOf(path) || null);
  return (
    <View
      style={{ flex: 1 }}
      onLayout={(e) => {
        setHeight(e.nativeEvent.layout.height);
      }}
    >
      {height > 0 && (
        <Highlight code={text.endsWith("\n") ? text.slice(0, -1) : text} language={language} theme={codeThemes[scheme]}>
          {({ tokens, getTokenProps }) => <Lines tokens={tokens} getTokenProps={getTokenProps} height={height} />}
        </Highlight>
      )}
    </View>
  );
}

function Lines({
  tokens,
  getTokenProps,
  height,
}: {
  tokens: Token[][];
  getTokenProps: (input: TokenInputProps) => TokenOutputProps;
  height: number;
}) {
  const colors = useColors();
  const window = useWindowDimensions();
  const gutter = String(tokens.length).length * CHAR_WIDTH + spacing.md * 2;
  const longest = tokens.reduce((max, line) => Math.max(max, line.reduce((sum, token) => sum + token.content.length, 0)), 0);
  const width = Math.max(window.width, gutter + Math.min(longest, MAX_COLUMNS) * CHAR_WIDTH + spacing.lg);
  const code = { fontFamily: mono, fontSize: FONT_SIZE, lineHeight: LINE_HEIGHT } as const;
  return (
    <ScrollView horizontal bounces={false} showsHorizontalScrollIndicator={false}>
      <FlatList
        data={tokens}
        style={{ width, height }}
        keyExtractor={(_, i) => String(i)}
        getItemLayout={(_, index) => ({ length: LINE_HEIGHT, offset: LINE_HEIGHT * index, index })}
        initialNumToRender={60}
        windowSize={9}
        renderItem={({ item, index }) => (
          <View style={{ flexDirection: "row", height: LINE_HEIGHT }}>
            <RNText style={[code, { width: gutter, paddingRight: spacing.md, textAlign: "right", color: colors.textFaint }]}>
              {index + 1}
            </RNText>
            <RNText numberOfLines={1} style={[code, { flex: 1, color: colors.text }]}>
              {item.map((token, j) => {
                const { style, children } = getTokenProps({ token });
                return (
                  <RNText
                    key={j}
                    style={{
                      color: typeof style?.color === "string" ? style.color : colors.text,
                      fontStyle: style?.fontStyle === "italic" ? "italic" : "normal",
                      fontWeight: style?.fontWeight === "bold" ? "700" : "400",
                    }}
                  >
                    {token.empty ? "" : children}
                  </RNText>
                );
              })}
            </RNText>
          </View>
        )}
      />
    </ScrollView>
  );
}
