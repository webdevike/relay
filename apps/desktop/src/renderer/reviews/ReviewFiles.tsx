import { useEffect, useMemo, useRef, useState, type UIEvent } from 'react'
import { Checkbox, SegmentedControl, TextInput } from '@mantine/core'
import {
  IconChevronUp,
  IconFile,
  IconChevronLeft,
  IconChevronDown,
  IconChevronRight,
  IconDots,
  IconLayoutSidebarLeftCollapse,
  IconLayoutSidebarLeftExpand,
  IconSearch,
} from '@tabler/icons-react'
import type { ReviewPr } from '@evaos/contract'
import { EvaDrawer, EvaMenu } from '../overlay'
import { DiffView } from './DiffView'
import { parseDiff, splitPath, type DiffFile } from '@relay/protocol/unified-diff'
import { parseBool, parseOneOf, usePref } from '../ui-prefs'
import { buildFileTree, treeOrder, visibleFiles, type FileFilter } from './file-tree'
import { FileTree, useFileRail } from './FileTree'
import { useInlineThreads, type InlineThreads } from './ReviewThreads'
import './diff-tree.css'

type DiffMode = 'split' | 'unified'
const parseDiffMode = parseOneOf<DiffMode>(['split', 'unified'])

const CHANGE_LABEL: Record<string, string> = {
  ADDED: 'added',
  DELETED: 'deleted',
  RENAMED: 'renamed',
}

type PrFile = ReviewPr['files'][number]

function FileCard({
  f,
  d,
  mode,
  viewed,
  onViewed,
  open,
  onToggle,
  threads,
}: {
  f: PrFile
  d: DiffFile | undefined
  mode: DiffMode
  viewed: boolean
  onViewed: (path: string, on: boolean) => void
  open: boolean
  onToggle: () => void
  threads: InlineThreads
}) {
  const { dir, name } = splitPath(f.path)
  return (
    <section className="eva-rv-filecard" data-file={f.path}>
      <header className="eva-rv-filecard-head">
        <button
          type="button"
          className="eva-rv-iconbtn"
          aria-label={open ? 'Collapse' : 'Expand'}
          aria-expanded={open}
          title={`${open ? 'Collapse' : 'Expand'} ${f.path}`}
          onClick={onToggle}
        >
          {open ? <IconChevronDown size={14} /> : <IconChevronRight size={14} />}
        </button>
        <button
          className="eva-rv-path eva-rv-file-title"
          type="button"
          aria-expanded={open}
          onClick={onToggle}
        >
          <IconFile size={14} className="eva-rv-dim" aria-hidden />
          {name} <span className="eva-rv-dim">{dir}</span>
        </button>
        <span className="eva-rv-spacer" />
        {CHANGE_LABEL[f.change] ? (
          <span className="eva-rv-pill" data-tone="green">
            {CHANGE_LABEL[f.change]}
          </span>
        ) : null}
        <span className="eva-rv-add">+{f.additions}</span>
        <span className="eva-rv-del">-{f.deletions}</span>
        <Checkbox
          size="xs"
          label="Viewed"
          checked={viewed}
          onChange={(e) => onViewed(f.path, e.currentTarget.checked)}
        />
      </header>
      {open ? <FileBody f={f} d={d} mode={mode} threads={threads} /> : null}
    </section>
  )
}

function FileBody({
  f,
  d,
  mode,
  threads,
}: {
  f: PrFile
  d: DiffFile | undefined
  mode: DiffMode
  threads: InlineThreads
}) {
  if (!d || d.hunks.length === 0)
    return (
      <>
        {threads.unplaced(f.path, d?.hunks ?? [])}
        <div className="eva-rv-empty">{d?.binary ? 'Binary file' : 'No text changes to show'}</div>
      </>
    )
  return (
    <>
      {threads.unplaced(f.path, d.hunks)}
      <DiffView
        hunks={d.hunks}
        mode={mode}
        path={f.path}
        annotate={threads.annotate(f.path)}
        onComment={threads.onComment(f.path)}
      />
    </>
  )
}

/**
 * Files: a folder tree rail (filter, Viewed boxes, resizable, hideable) beside every file's diff,
 * unified by default (Split kept once picked), lines wrapped unless Wrap lines is off, with the
 * PR's review threads on their lines. Narrow panes omit the rail; compact panes show one
 * unified, wrapped file at a time with a file-picker sheet.
 */
export function ReviewFiles({
  pr,
  viewed,
  onViewed,
  focus,
  layout,
  onChanged,
}: {
  pr: ReviewPr
  viewed: ReadonlySet<string>
  onViewed: (path: string, on: boolean) => void
  /** A path to scroll to (from the Guide's View in diff); shown even when the filter hides it. */
  focus: string | null
  layout: 'wide' | 'narrow' | 'compact'
  /** A review comment was posted (the caller may read the PR again). */
  onChanged?: () => void
}) {
  const compact = layout === 'compact'
  const [picker, setPicker] = useState(false)
  const [filterMenu, setFilterMenu] = useState(false)
  const diffs = useMemo(() => new Map(parseDiff(pr.diff).map((f) => [f.path, f])), [pr.diff])
  const [query, setQuery] = useState('')
  const [filter, setFilter] = useState<FileFilter>('all')
  const [savedMode, setMode] = usePref<DiffMode | null>('reviews.diffMode', null, parseDiffMode)
  const mode: DiffMode = compact ? 'unified' : (savedMode ?? 'unified')
  const [wrap, setWrap] = usePref<boolean>('reviews.diffWrap', true, parseBool)
  const large = useMemo(() => {
    const paths = new Set<string>()
    for (const [path, diff] of diffs)
      if (diff.hunks.reduce((total, hunk) => total + hunk.lines.length, 0) > 150) paths.add(path)
    return paths
  }, [diffs])
  const [expansion, setExpansion] = useState<ReadonlyMap<string, boolean>>(new Map())
  const [active, setActive] = useState<string | null>(focus)
  const scroller = useRef<HTMLDivElement>(null)
  const rail = useFileRail()
  const threads = useInlineThreads(pr, onChanged)

  const shown = useMemo(
    () => visibleFiles(pr.files, { query: '', filter, viewed, reveal: focus }),
    [pr.files, filter, viewed, focus],
  )
  const nodes = useMemo(() => buildFileTree(shown, viewed), [shown, viewed])
  const filteredTree = useMemo(
    () =>
      query
        ? buildFileTree(
            visibleFiles(shown, { query, filter: 'all', viewed, reveal: focus }),
            viewed,
          )
        : nodes,
    [nodes, query, shown, viewed, focus],
  )
  const files = useMemo(() => {
    if (compact) return pr.files
    const byPath = new Map(shown.map((f) => [f.path, f]))
    return treeOrder(nodes).flatMap((path) => byPath.get(path) ?? [])
  }, [compact, nodes, pr.files, shown])

  const jump = (path: string): void => {
    setActive(path)
    setExpansion((current) => new Map(current).set(path, true))
    if (compact) {
      if (scroller.current) scroller.current.scrollTop = 0
      return
    }
    scroller.current
      ?.querySelector(`[data-file="${CSS.escape(path)}"]`)
      ?.scrollIntoView({ block: 'start' })
  }
  useEffect(() => {
    if (focus) jump(focus)
  }, [focus])

  const track = (e: UIEvent<HTMLDivElement>): void => {
    if (compact) return
    const scrolled = e.currentTarget
    if (scrolled.clientHeight === 0) return
    const top = scrolled.getBoundingClientRect().top
    const current = Array.from(scrolled.children).find(
      (child) =>
        child instanceof HTMLElement &&
        child.dataset.file &&
        child.getBoundingClientRect().bottom > top + 4,
    )
    if (current instanceof HTMLElement && current.dataset.file) setActive(current.dataset.file)
  }
  const activeIndex = files.findIndex((f) => f.path === active)
  const index = compact && activeIndex === -1 ? 0 : activeIndex
  const selected = files[index]
  const displayed = compact ? (selected ? [selected] : []) : files
  const next = files[index + 1]
  const previous = index > 0 ? files[index - 1] : undefined

  return (
    <div
      className="eva-rv-files"
      data-compact={compact || undefined}
      data-wrap={compact || wrap ? 'on' : 'off'}
      data-testid="review-files"
      onKeyDown={(e) => {
        if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey || e.shiftKey) return
        if ((e.target as HTMLElement).closest('input, textarea, [contenteditable]')) return
        const file = e.key === 'j' ? next : e.key === 'k' ? previous : undefined
        if (!file) return
        e.preventDefault()
        jump(file.path)
      }}
    >
      <div className="eva-rv-files-body">
        {layout === 'wide' && rail.open ? (
          <FileTree
            nodes={filteredTree}
            viewed={viewed}
            onViewed={onViewed}
            active={selected?.path ?? null}
            reveal={focus}
            onOpen={jump}
            header={
              <div className="eva-rv-ftree-tools">
                <div className="eva-rv-ftree-title">
                  <span>Files · {pr.files.length}</span>
                  <button
                    type="button"
                    className="eva-rv-iconbtn"
                    aria-label="Hide files"
                    aria-pressed="true"
                    onClick={() => rail.setOpen(false)}
                    data-testid="review-rail-toggle"
                  >
                    <IconLayoutSidebarLeftCollapse size={15} />
                  </button>
                </div>
                <TextInput
                  size="xs"
                  aria-label="Filter files by path"
                  leftSection={<IconSearch size={13} />}
                  placeholder="Filter files"
                  value={query}
                  onChange={(e) => setQuery(e.currentTarget.value)}
                  data-testid="review-files-filter"
                />
              </div>
            }
          />
        ) : null}
        <div className="eva-rv-file-main">
          {compact ? (
            <div className="eva-rv-files-bar eva-rv-file-picker-bar">
              <button
                type="button"
                className="eva-rv-file-picker"
                aria-label="Choose a changed file"
                disabled={!selected}
                onClick={() => setPicker(true)}
                data-testid="review-file-picker"
              >
                <IconFile size={15} aria-hidden />
                <span className="eva-rv-ellipsis">
                  {selected ? splitPath(selected.path).name : 'No changed files'}
                </span>
                {selected ? (
                  <span className="eva-rv-dim">
                    {index + 1}/{files.length}
                  </span>
                ) : null}
              </button>
              <button
                type="button"
                className="eva-rv-iconbtn"
                aria-label="Previous file"
                disabled={!previous}
                onClick={() => previous && jump(previous.path)}
              >
                <IconChevronLeft size={16} />
              </button>
              <button
                type="button"
                className="eva-rv-iconbtn"
                aria-label="Next file"
                disabled={!next}
                onClick={() => next && jump(next.path)}
              >
                <IconChevronRight size={16} />
              </button>
            </div>
          ) : (
            <div className="eva-rv-files-bar">
              {layout === 'wide' && !rail.open ? (
                <button
                  type="button"
                  className="eva-rv-iconbtn"
                  aria-label="Show files"
                  aria-pressed="false"
                  onClick={() => rail.setOpen(true)}
                  data-testid="review-rail-toggle"
                >
                  <IconLayoutSidebarLeftExpand size={15} />
                </button>
              ) : null}
              <SegmentedControl
                size="xs"
                value={mode}
                onChange={(v) => setMode(v as DiffMode)}
                data={[
                  { value: 'unified', label: 'Unified' },
                  { value: 'split', label: 'Split' },
                ]}
                data-testid="review-diff-mode"
              />
              <Checkbox
                size="xs"
                label="Wrap lines"
                checked={wrap}
                onChange={(e) => setWrap(e.currentTarget.checked)}
                data-testid="review-diff-wrap"
              />
              <span className="eva-rv-spacer" />
              <button
                type="button"
                className="eva-rv-iconbtn"
                aria-label="Previous file"
                title="Previous file (k)"
                disabled={!previous}
                onClick={() => previous && jump(previous.path)}
              >
                <IconChevronUp size={14} />
              </button>
              <button
                type="button"
                className="eva-rv-iconbtn"
                aria-label="Next file"
                title="Next file (j)"
                disabled={!next}
                onClick={() => next && jump(next.path)}
              >
                <IconChevronDown size={14} />
              </button>
              <EvaMenu opened={filterMenu} onChange={setFilterMenu} position="bottom-end">
                <EvaMenu.Target>
                  <button
                    type="button"
                    className="eva-rv-iconbtn"
                    aria-label="File display options"
                  >
                    <IconDots size={14} />
                  </button>
                </EvaMenu.Target>
                <EvaMenu.Dropdown>
                  <EvaMenu.Label>
                    {pr.files.filter((f) => viewed.has(f.path)).length} of {pr.files.length} viewed
                  </EvaMenu.Label>
                  <EvaMenu.Item
                    leftSection={filter === 'all' ? '✓' : null}
                    onClick={() => setFilter('all')}
                  >
                    All files
                  </EvaMenu.Item>
                  <EvaMenu.Item
                    leftSection={filter === 'unviewed' ? '✓' : null}
                    onClick={() => setFilter('unviewed')}
                  >
                    Unviewed files
                  </EvaMenu.Item>
                  <EvaMenu.Item
                    leftSection={filter === 'viewed' ? '✓' : null}
                    onClick={() => setFilter('viewed')}
                  >
                    Viewed files
                  </EvaMenu.Item>
                </EvaMenu.Dropdown>
              </EvaMenu>
            </div>
          )}
          <div className="eva-rv-filediffs" ref={scroller} onScroll={track}>
            {files.length === 0 ? (
              <div className="eva-rv-empty">
                {pr.files.length === 0 ? 'No changed files' : 'No files match this filter'}
              </div>
            ) : null}
            {displayed.map((f) => {
              const open = expansion.get(f.path) ?? (!large.has(f.path) && !viewed.has(f.path))
              return (
                <FileCard
                  key={f.path}
                  f={f}
                  d={diffs.get(f.path)}
                  mode={mode}
                  viewed={viewed.has(f.path)}
                  onViewed={(path, on) => {
                    onViewed(path, on)
                    setExpansion((current) => new Map(current).set(path, !on))
                  }}
                  open={open}
                  onToggle={() => setExpansion((current) => new Map(current).set(f.path, !open))}
                  threads={threads}
                />
              )
            })}
          </div>
        </div>
      </div>
      {compact ? (
        <EvaDrawer
          opened={picker}
          onClose={() => setPicker(false)}
          position="bottom"
          size="78%"
          title={`Files · ${files.length}`}
          testid="review-file-picker-sheet"
        >
          <div className="eva-rv-picker-files">
            {files.map((f) => {
              const { name, dir } = splitPath(f.path)
              return (
                <button
                  key={f.path}
                  type="button"
                  className="eva-rv-picker-file"
                  data-testid="review-file-picker-row"
                  aria-current={f.path === selected?.path || undefined}
                  onClick={() => {
                    jump(f.path)
                    setPicker(false)
                  }}
                >
                  <span className="eva-rv-ellipsis">{name}</span>
                  <span className="eva-rv-dim eva-rv-ellipsis">{dir}</span>
                  <span className="eva-rv-add">+{f.additions}</span>
                  <span className="eva-rv-del">-{f.deletions}</span>
                </button>
              )
            })}
          </div>
        </EvaDrawer>
      ) : null}
      {threads.overlay}
    </div>
  )
}
