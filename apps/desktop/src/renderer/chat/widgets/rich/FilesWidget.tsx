import './files.css'
import { useEffect, useMemo, useRef, useState } from 'react'
import { Loader, SegmentedControl, Text, UnstyledButton } from '@mantine/core'
import {
  IconArrowLeft,
  IconChevronRight,
  IconFile,
  IconFolder,
  IconFolderOpen,
  IconPhoto,
} from '@tabler/icons-react'
import {
  fetchRangeReader,
  folderEntryNote,
  folderLanguageOf,
  folderSize,
  folderTree,
  isFolderMarkdown,
  readFolderFile,
  readFolderManifest,
  type FolderEntry,
  type FolderNode,
  type OpenFolder,
} from '@relay/protocol'
import type { FilesSpec } from '@evaos/chat-core/widget'
import { highlight } from '../../markdown/CodeBlock'
import { Markdown } from '../../markdown/Markdown'
import { mediaUrl } from '../media-url'

/** Past this many characters a file shows unhighlighted: highlight.js on half a megabyte stalls the chat. */
const MAX_HIGHLIGHT = 200_000

/** Manifests by drop path: a row the chat log remounts reads it once. A failed read is forgotten. */
const manifests = new Map<string, Promise<OpenFolder>>()

function openFolder(src: string): Promise<OpenFolder> {
  const cached = manifests.get(src)
  if (cached) return cached
  const job = readFolderManifest(fetchRangeReader(mediaUrl(src)))
  manifests.set(src, job)
  job.catch(() => manifests.delete(src))
  return job
}

type Load<T> =
  { state: 'loading' } | { state: 'ready'; value: T } | { state: 'failed'; reason: string }

const reasonOf = (error: unknown) => (error instanceof Error ? error.message : String(error))

/**
 * A read-only folder snapshot (`share <folder>`): a tree with folders first and the top level open;
 * a click on a folder folds it, on a file opens a viewer (highlighted, with line numbers; images
 * drawn; markdown also rendered) whose Back returns to the tree as it was, open folders and
 * scroll position included. Everything is read from the snapshot drop, never the disk.
 */
export function FilesWidget({ spec }: { spec: FilesSpec }) {
  const [folder, setFolder] = useState<Load<OpenFolder>>({ state: 'loading' })
  useEffect(() => {
    let live = true
    setFolder({ state: 'loading' })
    openFolder(spec.src).then(
      (value) => live && setFolder({ state: 'ready', value }),
      (error: unknown) => live && setFolder({ state: 'failed', reason: reasonOf(error) }),
    )
    return () => {
      live = false
    }
  }, [spec.src])
  const manifest = folder.state === 'ready' ? folder.value.manifest : null
  return (
    <div className="eva-w-files" data-testid="widget-files">
      <div className="eva-w-files-head">
        <IconFolder size={18} className="eva-w-files-folder" />
        <Text fw={700} className="eva-w-files-one">
          {spec.title ?? manifest?.name ?? 'Folder'}
        </Text>
        {manifest ? (
          <Text size="xs" c="dimmed" className="eva-w-files-one eva-w-files-meta">
            {manifest.root} · {manifest.files.length + manifest.truncated} files
          </Text>
        ) : null}
      </div>
      {folder.state === 'loading' ? (
        <div className="eva-w-files-status">
          <Loader size="xs" aria-label="Loading folder" />
        </div>
      ) : folder.state === 'failed' ? (
        <Text size="sm" c="dimmed" className="eva-w-files-status">
          Couldn&rsquo;t open this folder snapshot. {folder.reason}
        </Text>
      ) : (
        <FolderBrowser src={spec.src} folder={folder.value} />
      )}
    </div>
  )
}

function FolderBrowser({ src, folder }: { src: string; folder: OpenFolder }) {
  const tree = useMemo(() => folderTree(folder.manifest.files), [folder])
  const [open, setOpen] = useState<ReadonlySet<string>>(
    () => new Set(tree.filter((node) => node.children).map((node) => node.path)),
  )
  const [file, setFile] = useState<FolderEntry | null>(null)
  // The tree's scroll offset when a file opened, put back when Back returns to it.
  const scroll = useRef(0)
  const restore = useRef(false)
  const toggle = (path: string) =>
    setOpen((was) => {
      const next = new Set(was)
      if (!next.delete(path)) next.add(path)
      return next
    })
  if (file !== null)
    return (
      <FileView
        src={src}
        folder={folder}
        entry={file}
        onBack={() => {
          restore.current = true
          setFile(null)
        }}
      />
    )
  return (
    <div
      className="eva-w-files-tree"
      role="tree"
      ref={(el) => {
        if (el && restore.current) {
          el.scrollTop = scroll.current
          restore.current = false
        }
      }}
      onScroll={(e) => {
        scroll.current = e.currentTarget.scrollTop
      }}
    >
      <Rows nodes={tree} depth={0} open={open} onToggle={toggle} onFile={setFile} />
      {folder.manifest.truncated > 0 ? (
        <Text size="xs" c="dimmed" fs="italic" className="eva-w-files-more">
          … {folder.manifest.truncated} more files not in the snapshot
        </Text>
      ) : null}
    </div>
  )
}

function Rows({
  nodes,
  depth,
  open,
  onToggle,
  onFile,
}: {
  nodes: readonly FolderNode[]
  depth: number
  open: ReadonlySet<string>
  onToggle: (path: string) => void
  onFile: (entry: FolderEntry) => void
}) {
  return nodes.map((node) => {
    const expanded = open.has(node.path)
    const entry = node.entry
    return (
      <div key={node.path} role="none">
        <UnstyledButton
          className="eva-w-files-row"
          role="treeitem"
          aria-expanded={node.children ? expanded : undefined}
          style={{ paddingLeft: 6 + depth * 16 }}
          onClick={() => (entry ? onFile(entry) : onToggle(node.path))}
        >
          <span className="eva-w-files-chevron">
            {node.children ? (
              <IconChevronRight size={12} stroke={2.5} data-open={expanded || undefined} />
            ) : null}
          </span>
          {node.children ? (
            expanded ? (
              <IconFolderOpen size={17} className="eva-w-files-folder" />
            ) : (
              <IconFolder size={17} className="eva-w-files-folder" />
            )
          ) : entry?.kind === 'image' ? (
            <IconPhoto size={16} className="eva-w-files-icon" />
          ) : (
            <IconFile size={16} className="eva-w-files-icon" />
          )}
          <span
            className="eva-w-files-one eva-w-files-name"
            data-dir={node.children ? true : undefined}
          >
            {node.name}
          </span>
        </UnstyledButton>
        {node.children && expanded ? (
          <Rows
            nodes={node.children}
            depth={depth + 1}
            open={open}
            onToggle={onToggle}
            onFile={onFile}
          />
        ) : null}
      </div>
    )
  })
}

function FileView({
  src,
  folder,
  entry,
  onBack,
}: {
  src: string
  folder: OpenFolder
  entry: FolderEntry
  onBack: () => void
}) {
  const note = folderEntryNote(entry)
  const [body, setBody] = useState<Load<string>>({ state: 'loading' })
  const markdown = entry.kind === 'text' && isFolderMarkdown(entry.path)
  const [mode, setMode] = useState<'code' | 'preview'>(markdown ? 'preview' : 'code')
  useEffect(() => {
    if (note !== null) return
    let live = true
    readFolderFile(fetchRangeReader(mediaUrl(src)), folder, entry).then(
      (value) => live && setBody({ state: 'ready', value }),
      (error: unknown) => live && setBody({ state: 'failed', reason: reasonOf(error) }),
    )
    return () => {
      live = false
    }
  }, [src, folder, entry, note])
  return (
    <div className="eva-w-files-file">
      <div className="eva-w-files-bar">
        <UnstyledButton className="eva-w-files-back" onClick={onBack} aria-label="Back to files">
          <IconArrowLeft size={14} stroke={2} />
          <span>Files</span>
        </UnstyledButton>
        <span className="eva-w-files-one eva-w-files-path" title={entry.path}>
          {entry.path}
        </span>
        {markdown ? (
          <SegmentedControl
            size="xs"
            value={mode}
            onChange={(value) => setMode(value === 'code' ? 'code' : 'preview')}
            data={[
              { value: 'preview', label: 'Preview' },
              { value: 'code', label: 'Code' },
            ]}
          />
        ) : (
          <Text size="xs" c="dimmed" className="eva-w-files-size">
            {folderSize(entry.size)}
          </Text>
        )}
      </div>
      {note !== null ? (
        <Text size="sm" c="dimmed" className="eva-w-files-status">
          {note}
        </Text>
      ) : body.state === 'loading' ? (
        <div className="eva-w-files-status">
          <Loader size="xs" aria-label="Loading file" />
        </div>
      ) : body.state === 'failed' ? (
        <Text size="sm" c="dimmed" className="eva-w-files-status">
          Couldn&rsquo;t load this file. {body.reason}
        </Text>
      ) : entry.kind === 'image' ? (
        <div className="eva-w-files-image">
          <img src={`data:${entry.mime ?? 'image/png'};base64,${body.value}`} alt={entry.path} />
        </div>
      ) : markdown && mode === 'preview' ? (
        <div className="eva-w-files-preview">
          <Markdown text={body.value} />
        </div>
      ) : (
        <Code path={entry.path} text={body.value} />
      )}
    </div>
  )
}

/** The file's lines with a number gutter; highlighted by the chat's own code-block highlighter. */
function Code({ path, text }: { path: string; text: string }) {
  const html = useMemo(
    () => (text.length > MAX_HIGHLIGHT ? null : highlight(folderLanguageOf(path), text)),
    [path, text],
  )
  const lines = useMemo(() => {
    const count = text.split('\n').length - (text.endsWith('\n') ? 1 : 0)
    return Array.from({ length: Math.max(count, 1) }, (_, i) => i + 1).join('\n')
  }, [text])
  return (
    <div className="eva-w-files-code" data-testid="files-code">
      <pre className="eva-w-files-gutter" aria-hidden>
        {lines}
      </pre>
      <pre className="eva-w-files-text">
        {html === null ? (
          <code>{text}</code>
        ) : (
          // highlight.js escapes the source; only its own span markup is HTML.
          <code className="hljs" dangerouslySetInnerHTML={{ __html: html }} />
        )}
      </pre>
    </div>
  )
}
