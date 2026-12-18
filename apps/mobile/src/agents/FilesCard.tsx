/**
 * The ```openui `Files(...)` widget: a read-only folder snapshot (`share <folder>` on the host) as a
 * collapsible tree, folders first and the top level open. Tapping a file opens `FileViewer` over
 * the chat; closing it leaves the tree (open folders, chat scroll) exactly as it was. Only the
 * snapshot drop is read: its manifest first, then one file per open, by byte range.
 */
import { useEffect, useMemo, useState } from "react";
import { ActivityIndicator, View } from "react-native";
import { SymbolView } from "expo-symbols";
import {
  fetchRangeReader,
  folderTree,
  readFolderManifest,
  type FolderEntry,
  type FolderNode,
  type OpenFolder,
} from "@relay/protocol";
import { spacing, useColors } from "@/theme";
import { Text } from "@/ui/Text";
import { TreeRow } from "@/ui/TreeRow";
import { useDropSrc } from "./dropSrc";
import { FileViewer, reasonOf, type Load } from "./FileViewer";
import type { FilesSpec } from "./widget";

/** Manifests by URL, so a row the list remounts reads it once. A failed read is forgotten. */
const manifests = new Map<string, Promise<OpenFolder>>();

function openFolder(url: string): Promise<OpenFolder> {
  const cached = manifests.get(url);
  if (cached !== undefined) return cached;
  const job = readFolderManifest(fetchRangeReader(url));
  manifests.set(url, job);
  job.catch(() => manifests.delete(url));
  return job;
}

export function FilesCard({ spec }: { spec: FilesSpec }) {
  const colors = useColors();
  const url = useDropSrc(spec.src);
  const [folder, setFolder] = useState<Load<OpenFolder>>({ state: "loading" });
  useEffect(() => {
    if (url === null) return;
    let live = true;
    setFolder({ state: "loading" });
    openFolder(url).then(
      (value) => {
        if (live) setFolder({ state: "ready", value });
      },
      (error: unknown) => {
        if (live) setFolder({ state: "failed", reason: reasonOf(error) });
      },
    );
    return () => {
      live = false;
    };
  }, [url]);
  const manifest = folder.state === "ready" ? folder.value.manifest : null;
  return (
    <View style={{ gap: spacing.xs }}>
      <View
        style={{
          flexDirection: "row",
          alignItems: "center",
          gap: spacing.sm,
          paddingBottom: spacing.sm,
          borderBottomWidth: 1,
          borderBottomColor: colors.hairline,
        }}
      >
        <SymbolView name="folder.fill" size={18} tintColor={colors.accent} />
        <View style={{ flex: 1 }}>
          <Text variant="title" numberOfLines={1}>
            {spec.title ?? manifest?.name ?? "Folder"}
          </Text>
          {manifest !== null && (
            <Text variant="caption" color="textMuted" numberOfLines={1}>
              {`${manifest.root} · ${String(manifest.files.length + manifest.truncated)} files`}
            </Text>
          )}
        </View>
      </View>
      {url === null ? (
        <Text variant="caption" color="textMuted" style={{ paddingVertical: spacing.sm }}>
          Connect to the host to open this folder.
        </Text>
      ) : folder.state === "loading" ? (
        <ActivityIndicator style={{ paddingVertical: spacing.md }} color={colors.textMuted} />
      ) : folder.state === "failed" ? (
        <Text variant="caption" color="textMuted" style={{ paddingVertical: spacing.sm }}>
          {`Couldn’t open this folder snapshot. ${folder.reason}`}
        </Text>
      ) : (
        <Browser url={url} folder={folder.value} />
      )}
    </View>
  );
}

function Browser({ url, folder }: { url: string; folder: OpenFolder }) {
  const tree = useMemo(() => folderTree(folder.manifest.files), [folder]);
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(tree.filter((node) => node.children !== undefined).map((node) => node.path)),
  );
  const [file, setFile] = useState<FolderEntry | null>(null);
  const toggle = (path: string) => {
    setOpen((was) => {
      const next = new Set(was);
      if (!next.delete(path)) next.add(path);
      return next;
    });
  };
  const rows: { node: FolderNode; depth: number }[] = [];
  const collect = (nodes: readonly FolderNode[], depth: number) => {
    for (const node of nodes) {
      rows.push({ node, depth });
      if (node.children !== undefined && open.has(node.path)) collect(node.children, depth + 1);
    }
  };
  collect(tree, 0);
  return (
    <View>
      {rows.map(({ node, depth }) => {
        const entry = node.entry;
        return (
          <TreeRow
            key={node.path}
            name={node.name}
            depth={depth}
            kind={entry === undefined ? "folder" : entry.kind === "image" ? "image" : "file"}
            expanded={open.has(node.path)}
            onPress={() => {
              if (entry === undefined) toggle(node.path);
              else setFile(entry);
            }}
          />
        );
      })}
      {folder.manifest.truncated > 0 && (
        <Text variant="caption" color="textMuted" style={{ fontStyle: "italic", paddingVertical: spacing.xs, paddingLeft: spacing.xxl }}>
          {`… ${String(folder.manifest.truncated)} more files not in the snapshot`}
        </Text>
      )}
      {file !== null && (
        <FileViewer
          url={url}
          folder={folder}
          entry={file}
          onClose={() => {
            setFile(null);
          }}
        />
      )}
    </View>
  );
}
