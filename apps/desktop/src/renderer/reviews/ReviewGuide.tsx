import { useEffect, useMemo, useRef, useState, type MutableRefObject } from 'react'
import { Button, Checkbox } from '@mantine/core'
import { IconCheck, IconChevronRight, IconDots, IconFile, IconSparkles } from '@tabler/icons-react'
import type { ReviewGuide as Guide, ReviewGuideHunk, ReviewPr } from '@evaos/contract'
import type { GuideCallout } from '@relay/protocol/review-guide'
import { invoke } from '../ipc'
import { openLink } from '../navigation/open-link'
import { EvaMenu } from '../overlay'
import { RecordMarkdown } from '../tickets/RecordMarkdown'
import { parseOneOf, usePref } from '../ui-prefs'
import { DiffView } from './DiffView'
import { calloutsFor, sectionCode, type SectionFile } from './guide-hunks'
import { useLocal } from './review-ui'
import { parseDiff, splitPath, type DiffFile } from '@relay/protocol/unified-diff'

const two = (n: number): string => String(n).padStart(2, '0')
/** The runner's answer when the PR moved on under the request (the page reloads the PR once). */
const HEAD_CHANGED = 'PR changed; regenerating'
/** Shown when the PR moved again after that one reload. */
const STILL_CHANGING = 'The PR changed again while its walkthrough was loading.'
/** Shown when that reload of the PR failed (a host gone, gh failing). */
const RELOAD_FAILED = "The PR changed and reloading it didn't work."
const parseDiffMode = parseOneOf<'split' | 'unified'>(['split', 'unified'])

type Section = Guide['sections'][number]

/** An explicit proof section from the PR, including any nested headings and localized images. */
export function proofOf(body: string): string {
  const lines = body.replace(/<!--[\s\S]*?-->/g, '').split(/\r?\n/)
  let from = -1
  let level = 0
  let fence = ''
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!
    const mark = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line)
    if (mark) {
      const token = mark[1]!
      if (!fence) fence = token
      else if (token[0] === fence[0] && token.length >= fence.length && !mark[2]?.trim()) fence = ''
      continue
    }
    if (fence) continue
    const heading = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/.exec(line)
    if (!heading) continue
    const rank = heading[1]!.length
    if (from >= 0 && rank <= level) return lines.slice(from, i).join('\n').trim()
    if (
      from < 0 &&
      /^(?:(?:before\s*(?:\/|&|and)\s*after|visual|ui)\s+)?proof(?: of work)?$/i.test(heading[2]!)
    ) {
      from = i + 1
      level = rank
    }
  }
  return from < 0 ? '' : lines.slice(from).join('\n').trim()
}

function GuideProof({ body }: { body: string }) {
  const proof = useMemo(() => proofOf(body), [body])
  if (!proof) return null
  return (
    <section className="eva-rv-gblock eva-rv-guide-proof" data-testid="review-guide-proof">
      <h2 className="eva-rv-lsec-title">Proof from the pull request</h2>
      <div className="eva-rv-gblock-body">
        <RecordMarkdown text={proof} />
      </div>
    </section>
  )
}

function FileMenu({ onViewInDiff, url }: { onViewInDiff: () => void; url: string }) {
  const [open, setOpen] = useState(false)
  return (
    <EvaMenu opened={open} onChange={setOpen} position="bottom-end" width={180}>
      <EvaMenu.Target>
        <button type="button" className="eva-rv-iconbtn" aria-label="File actions">
          <IconDots size={14} />
        </button>
      </EvaMenu.Target>
      <EvaMenu.Dropdown>
        <EvaMenu.Item onClick={onViewInDiff}>View in diff</EvaMenu.Item>
        <EvaMenu.Item onClick={() => openLink(url, { reviews: false })}>
          Open on GitHub
        </EvaMenu.Item>
      </EvaMenu.Dropdown>
    </EvaMenu>
  )
}

interface GuideProps {
  pr: ReviewPr
  viewed: ReadonlySet<string>
  onViewed: (path: string, on: boolean) => void
  onViewInDiff: (path: string) => void
  /** Reloads the PR: true when a new PR came (its commits ask for the Guide again), false when it failed. */
  onStale?: (() => Promise<boolean>) | undefined
}

/** Waits on one reload of the PR; a failed one ends the wait with an error (Retry), never a spinner. */
async function reloadPr(
  reload: (() => Promise<boolean>) | undefined,
  setGuide: (g: string) => void,
  live: () => boolean,
): Promise<void> {
  setGuide(HEAD_CHANGED)
  const loaded = reload ? await reload().catch(() => false) : false
  if (!loaded && live()) setGuide(RELOAD_FAILED)
}

/**
 * The Guide for the PR's base and head as shown. When the runner reads other commits (a push or a
 * base move landed after the PR loaded) the page reloads the PR once; if that reload fails, or the
 * reloaded PR moved again, the answer is an error with Retry, never an endless spinner.
 */
function useGuide(pr: ReviewPr, onStale: (() => Promise<boolean>) | undefined) {
  const [guide, setGuide] = useState<Guide | string | null>(null)
  const reloadedFor = useRef<string | null>(null)
  const stale = useRef(onStale)
  useEffect(() => {
    stale.current = onStale
  })
  useEffect(() => {
    let live = true
    setGuide(null)
    const pin = { repo: pr.repo, number: pr.number, headSha: pr.headSha, baseSha: pr.baseSha }
    void invoke('reviews.guide', pin).then((r) => {
      if (!live) return
      if (r.ok) reloadedFor.current = null
      const moved = !r.ok && r.error.message === HEAD_CHANGED
      if (moved && reloadedFor.current !== pr.url && stale.current) {
        reloadedFor.current = pr.url
        void reloadPr(stale.current, setGuide, () => live)
        return
      }
      setGuide(r.ok ? r.value : moved ? STILL_CHANGING : r.error.message)
    })
    return () => {
      live = false
    }
    // A reloaded PR is a new object: it asks again even when its commits are the same.
  }, [pr])
  const retry = (): void => void reloadPr(stale.current, setGuide, () => true)
  return { guide, retry: onStale ? retry : null }
}

/**
 * The PR as a walkthrough in one scroll, like Linear's Guide. Main (or the host) has a model write
 * it from the title, description and annotated diff, cached per base and head commit. A v2 Guide
 * opens with an overview and risk, then 3 to 7 sections that each explain one concept, say what to
 * check and what could break, and show only the lines it cites with notes under them; files no
 * section shows are listed with View in diff, then follow-ups and a checklist. A v1 record (and
 * the folder fallback) shows each section's whole files, as before.
 */
export function ReviewGuide(props: GuideProps) {
  const { pr } = props
  const { guide, retry } = useGuide(pr, props.onStale)

  if (guide === null || typeof guide === 'string') {
    return (
      <div className="eva-rv-lguide" data-testid="review-guide">
        <nav className="eva-rv-ticks" aria-hidden />
        <div className="eva-rv-lguide-col">
          <GuideWaiting error={guide} onRetry={retry} />
          <GuideProof body={pr.body} />
        </div>
      </div>
    )
  }
  return guide.version === 2 ? (
    <GuideV2 {...props} guide={guide} />
  ) : (
    <GuideV1 {...props} guide={guide} />
  )
}

function GuideWaiting({ error, onRetry }: { error: string | null; onRetry: (() => void) | null }) {
  if (error !== null && error !== HEAD_CHANGED) {
    const retryable = onRetry !== null
    return (
      <div className="eva-rv-error" data-testid="review-guide-error">
        Couldn't build the guide: {error}
        {retryable && onRetry ? (
          <Button size="compact-xs" variant="subtle" onClick={onRetry}>
            Retry
          </Button>
        ) : null}
      </div>
    )
  }
  return (
    <div className="eva-rv-lguide-wait" data-testid="review-guide-loading">
      <IconSparkles size={15} stroke={1.75} className="eva-rv-pulse" aria-hidden />
      {error === HEAD_CHANGED ? (
        'The PR changed; reloading it to write the guide for the new commits...'
      ) : (
        <>
          Writing the guide...
          <span className="eva-rv-dim">
            It reads the PR&apos;s title, description and diff. About a minute the first time,
            instant after that.
          </span>
        </>
      )}
    </div>
  )
}

function Ticks({
  sections,
  done,
  refs,
}: {
  sections: readonly Section[]
  done: (i: number) => boolean
  refs: MutableRefObject<Array<HTMLElement | null>>
}) {
  return (
    <nav className="eva-rv-ticks" aria-label="Sections">
      {sections.map((s, i) => (
        <button
          key={i}
          type="button"
          className="eva-rv-tick"
          data-done={done(i) || undefined}
          title={`${two(i + 1)} ${s.title}`}
          aria-label={`Section ${i + 1}: ${s.title}`}
          onClick={() => refs.current[i]?.scrollIntoView({ block: 'start', behavior: 'smooth' })}
        />
      ))}
    </nav>
  )
}

function FileStats({ pr, path }: { pr: ReviewPr; path: string }) {
  const f = pr.files.find((x) => x.path === path)
  return (
    <>
      {f?.additions ? <span className="eva-rv-add">+{f.additions}</span> : null}
      {f?.deletions ? <span className="eva-rv-del">-{f.deletions}</span> : null}
    </>
  )
}

// ---- v1: each section's whole files (also the folder fallback) ----

function GuideV1({ pr, guide, viewed, onViewed, onViewInDiff }: GuideProps & { guide: Guide }) {
  const refs = useRef<Array<HTMLElement | null>>([])
  const diffs = useMemo(() => new Map(parseDiff(pr.diff).map((f) => [f.path, f])), [pr.diff])
  const sections = guide.sections
  return (
    <div className="eva-rv-lguide" data-testid="review-guide" data-source={guide.source}>
      <Ticks
        sections={sections}
        refs={refs}
        done={(i) => sections[i]!.files.every((f) => viewed.has(f))}
      />
      <div className="eva-rv-lguide-col">
        {guide.source === 'folders' ? (
          <div className="eva-rv-dim eva-rv-small" data-testid="review-guide-fallback">
            Grouped by folder (the walkthrough couldn't be written): {guide.error}
          </div>
        ) : null}
        {sections.map((s, i) => (
          <section
            key={i}
            className="eva-rv-lsec"
            ref={(el) => {
              refs.current[i] = el
            }}
            data-testid="review-guide-section"
          >
            <div className="eva-rv-lsec-left">
              <div className="eva-rv-dim eva-rv-small">
                {two(i + 1)} / {two(sections.length)}
              </div>
              <h2 className="eva-rv-lsec-title">{s.title}</h2>
              {s.why ? (
                <div className="eva-rv-lsec-why">
                  <RecordMarkdown text={s.why} />
                </div>
              ) : null}
              <div className="eva-rv-lsec-files">
                {s.files.map((path) => (
                  <V1FileLink
                    key={path}
                    pr={pr}
                    path={path}
                    viewed={viewed}
                    section={() => refs.current[i]}
                  />
                ))}
              </div>
            </div>
            <div className="eva-rv-lsec-right">
              {s.files.map((path) => (
                <V1FileCard
                  key={path}
                  pr={pr}
                  path={path}
                  diff={diffs.get(path)}
                  reviewed={viewed.has(path)}
                  onViewed={onViewed}
                  onViewInDiff={onViewInDiff}
                />
              ))}
            </div>
          </section>
        ))}
        <GuideProof body={pr.body} />
      </div>
    </div>
  )
}

function V1FileLink({
  pr,
  path,
  viewed,
  section,
}: {
  pr: ReviewPr
  path: string
  viewed: ReadonlySet<string>
  section: () => HTMLElement | null | undefined
}) {
  const { dir, name } = splitPath(path)
  return (
    <button
      type="button"
      className="eva-rv-lsec-file"
      onClick={() =>
        section()
          ?.querySelector(`[data-gfile="${CSS.escape(path)}"]`)
          ?.scrollIntoView({ block: 'center', behavior: 'smooth' })
      }
    >
      <IconFile size={13} className="eva-rv-dim" />
      <span className="eva-rv-ellipsis">
        {name} <span className="eva-rv-dim">{dir.replace(/\/$/, '')}</span>
      </span>
      <span className="eva-rv-spacer" />
      <FileStats pr={pr} path={path} />
      {viewed.has(path) ? <IconCheck size={13} className="eva-rv-accent" /> : null}
    </button>
  )
}

function V1FileCard({
  pr,
  path,
  diff,
  reviewed,
  onViewed,
  onViewInDiff,
}: {
  pr: ReviewPr
  path: string
  diff: DiffFile | undefined
  reviewed: boolean
  onViewed: (path: string, on: boolean) => void
  onViewInDiff: (path: string) => void
}) {
  const { dir, name } = splitPath(path)
  return (
    <div className="eva-rv-gcard" data-gfile={path}>
      <div className="eva-rv-gcard-head">
        <IconFile size={14} className="eva-rv-dim" />
        <span className="eva-rv-ellipsis">
          {name} <span className="eva-rv-dim">{dir}</span>
        </span>
        <span className="eva-rv-spacer" />
        <FileStats pr={pr} path={path} />
        <Checkbox
          size="xs"
          label="Reviewed"
          checked={reviewed}
          onChange={(e) => onViewed(path, e.currentTarget.checked)}
        />
        <FileMenu url={`${pr.url}/files`} onViewInDiff={() => onViewInDiff(path)} />
      </div>
      {reviewed ? null : diff && diff.hunks.length > 0 ? (
        <DiffView hunks={diff.hunks} mode="unified" path={path} />
      ) : (
        <div className="eva-rv-empty">
          {diff?.binary ? 'Binary file' : 'No text changes to show'}
        </div>
      )}
    </div>
  )
}

// ---- v2: overview, concept sections with only their hunks, not covered, checklist ----

/** Ticked indexes kept per PR and head commit (a new push starts a fresh review). */
function useTicks(kind: string, pr: ReviewPr, headSha: string) {
  const [ticks, setTicks] = useLocal<number[]>(`eva-reviews-guide-${kind}:${pr.url}@${headSha}`, [])
  const set = new Set(ticks)
  const toggle = (i: number, on: boolean): void =>
    setTicks(on ? [...ticks.filter((t) => t !== i), i] : ticks.filter((t) => t !== i))
  return [set, toggle] as const
}

function GuideV2({ pr, guide, onViewInDiff }: GuideProps & { guide: Guide }) {
  const refs = useRef<Array<HTMLElement | null>>([])
  const diffs = useMemo(() => new Map(parseDiff(pr.diff).map((f) => [f.path, f])), [pr.diff])
  // Concept sections only: the hunk-less "Other changed files" section is old clients' copy of notCovered.
  const sections = useMemo(() => guide.sections.filter((s) => (s.hunks?.length ?? 0) > 0), [guide])
  // One cited-range subset per section, kept while the diff is the same (DiffView's highlight cache is per array).
  const code = useMemo(
    () => sections.map((s) => sectionCode(diffs, s.hunks ?? [])),
    [diffs, sections],
  )
  const [savedMode] = usePref<'split' | 'unified' | null>('reviews.diffMode', null, parseDiffMode)
  const [reviewed, setReviewed] = useTicks('sections', pr, guide.headSha)
  const [checked, setChecked] = useTicks('checklist', pr, guide.headSha)
  return (
    <div
      className="eva-rv-lguide"
      data-testid="review-guide"
      data-source={guide.source}
      data-version="2"
    >
      <Ticks sections={sections} refs={refs} done={(i) => reviewed.has(i)} />
      <div className="eva-rv-lguide-col">
        <Overview guide={guide} />
        {sections.map((s, i) => (
          <section
            key={i}
            className="eva-rv-lsec"
            ref={(el) => {
              refs.current[i] = el
            }}
            data-testid="review-guide-section"
          >
            <SectionText
              section={s}
              index={i}
              total={sections.length}
              reviewed={reviewed.has(i)}
              onReviewed={(on) => setReviewed(i, on)}
              files={code[i]!.files}
              onFile={(path) => {
                const card = refs.current[i]?.querySelector<HTMLElement>(
                  `[data-gfile="${CSS.escape(path)}"]`,
                )
                const details = card?.querySelector('details')
                if (details) details.open = true
                card?.scrollIntoView({ block: 'nearest' })
                card?.querySelector('summary')?.focus({ preventScroll: true })
              }}
            />
            <div className="eva-rv-lsec-right">
              {code[i]!.files.map((f) => (
                <SectionHunks
                  key={f.path}
                  pr={pr}
                  file={f}
                  mode={savedMode ?? 'unified'}
                  onViewInDiff={onViewInDiff}
                />
              ))}
              <MissingHunks refs={code[i]!.missing} onViewInDiff={onViewInDiff} />
            </div>
          </section>
        ))}
        <GuideProof body={pr.body} />
        <GuideEnd
          guide={guide}
          checked={checked}
          onCheck={setChecked}
          onViewInDiff={onViewInDiff}
        />
      </div>
    </div>
  )
}

function Overview({ guide }: { guide: Guide }) {
  const risk = guide.risk ?? 'medium'
  return (
    <div className="eva-rv-goverview" data-testid="review-guide-overview">
      <div className="eva-rv-goverview-head">
        <IconSparkles size={14} stroke={1.75} aria-hidden />
        Overview
        <span className="eva-rv-spacer" />
        <span className="eva-rv-riskchip" data-risk={risk}>
          {risk} risk
        </span>
      </div>
      {guide.overview ? (
        <div className="eva-rv-lsec-why">
          <RecordMarkdown text={guide.overview} />
        </div>
      ) : null}
      {guide.riskWhy ? (
        <p className="eva-rv-lsec-why eva-rv-goverview-riskwhy">
          <b>Main risk:</b> {guide.riskWhy}
        </p>
      ) : null}
      {guide.partial ? (
        <div className="eva-rv-dim eva-rv-small" data-testid="review-guide-partial">
          Written from part of the PR: the prompt was cut for size. Files the model didn't see are
          under Not covered.
        </div>
      ) : null}
    </div>
  )
}

/** Citations the loaded diff has no lines for: said, with View in Diff, never dropped silently. */
function MissingHunks({
  refs,
  onViewInDiff,
}: {
  refs: readonly ReviewGuideHunk[]
  onViewInDiff: (path: string) => void
}) {
  if (refs.length === 0) return null
  return (
    <div className="eva-rv-gblock" data-testid="review-guide-missing">
      <div className="eva-rv-dim eva-rv-small">
        Not in the loaded diff (it was cut for size or the PR changed):
      </div>
      {refs.map((r) => (
        <div key={r.id} className="eva-rv-gnot">
          <span className="eva-rv-mono eva-rv-ellipsis">
            {r.path} {r.side === 'old' ? 'old ' : ''}
            {r.start}-{r.end}
          </span>
          <Button size="compact-xs" variant="subtle" onClick={() => onViewInDiff(r.path)}>
            View in Diff
          </Button>
        </div>
      ))}
    </div>
  )
}

function Bullets({ label, items }: { label: string; items: readonly string[] | undefined }) {
  if (!items || items.length === 0) return null
  return (
    <div className="eva-rv-gbullets">
      {label ? <div className="eva-rv-dim eva-rv-small">{label}</div> : null}
      <ul>
        {items.map((t, i) => (
          <li key={i}>{t}</li>
        ))}
      </ul>
    </div>
  )
}

function SectionText({
  section,
  index,
  total,
  reviewed,
  onReviewed,
  files,
  onFile,
}: {
  section: Section
  index: number
  total: number
  reviewed: boolean
  onReviewed: (on: boolean) => void
  files: readonly SectionFile[]
  onFile: (path: string) => void
}) {
  return (
    <div className="eva-rv-lsec-left">
      <div className="eva-rv-gsec-top">
        <span className="eva-rv-dim eva-rv-small" title={`Section ${index + 1} of ${total}`}>
          {two(index + 1)}
        </span>
        <Checkbox
          size="xs"
          label="Reviewed"
          checked={reviewed}
          onChange={(e) => onReviewed(e.currentTarget.checked)}
        />
      </div>
      <h2 className="eva-rv-lsec-title">{section.title}</h2>
      {section.explanation ? (
        <div className="eva-rv-lsec-why">
          <RecordMarkdown text={section.explanation} />
        </div>
      ) : null}
      <Bullets label="What to check" items={section.check} />
      <Bullets label="Risks" items={section.risks} />
      {files.length > 0 ? (
        <div className="eva-rv-lsec-files" aria-label="Files in this step">
          {files.map((file) => (
            <button
              type="button"
              key={file.path}
              className="eva-rv-lsec-file"
              title={file.path}
              onClick={() => onFile(file.path)}
            >
              <IconFile size={13} className="eva-rv-dim" aria-hidden />
              <span className="eva-rv-ellipsis">{splitPath(file.path).name}</span>
            </button>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function Callouts({ items }: { items: readonly GuideCallout[] }) {
  return (
    <div className="eva-rv-callouts">
      {items.map((c, i) => (
        <div key={i} className="eva-rv-callout" data-side={c.side}>
          <span className="eva-rv-mono eva-rv-dim">
            {c.side === 'old' ? 'old ' : ''}
            {c.line}
          </span>
          {c.note}
        </div>
      ))}
    </div>
  )
}

/** "lines 18-98 +83 -0": the new-side range a section shows of a file, and its changed lines. */
function CitedStats({ file }: { file: SectionFile }) {
  const lines = file.hunks.flatMap((h) => h.lines)
  const news = lines.flatMap((l) => (l.new === null ? [] : [l.new]))
  const add = lines.filter((l) => l.kind === 'add').length
  const del = lines.filter((l) => l.kind === 'del').length
  return (
    <>
      {news.length > 0 ? (
        <span className="eva-rv-dim">
          lines {Math.min(...news)}-{Math.max(...news)}
        </span>
      ) : null}
      <span className="eva-rv-add">+{add}</span>
      <span className="eva-rv-del">-{del}</span>
    </>
  )
}

function SectionHunks({
  pr,
  file,
  mode,
  onViewInDiff,
}: {
  pr: ReviewPr
  file: SectionFile
  mode: 'split' | 'unified'
  onViewInDiff: (path: string) => void
}) {
  const { dir, name } = splitPath(file.path)
  return (
    <div className="eva-rv-gcard eva-rv-ghunk" data-gfile={file.path}>
      <details open>
        <summary className="eva-rv-gcard-head">
          <IconChevronRight size={14} className="eva-rv-ghunk-caret eva-rv-dim" aria-hidden />
          <IconFile size={14} className="eva-rv-dim" aria-hidden />
          <span className="eva-rv-ellipsis">
            {name} <span className="eva-rv-dim">{dir}</span>
          </span>
          <span className="eva-rv-spacer" />
          <CitedStats file={file} />
        </summary>
        <DiffView
          hunks={file.hunks}
          mode={mode}
          path={file.path}
          annotate={(lines) => {
            const items = calloutsFor(file.callouts, lines)
            return items.length > 0 ? <Callouts items={items} /> : null
          }}
        />
      </details>
      <div className="eva-rv-ghunk-tools">
        <FileMenu url={`${pr.url}/files`} onViewInDiff={() => onViewInDiff(file.path)} />
      </div>
    </div>
  )
}

function GuideEnd({
  guide,
  checked,
  onCheck,
  onViewInDiff,
}: {
  guide: Guide
  checked: ReadonlySet<number>
  onCheck: (i: number, on: boolean) => void
  onViewInDiff: (path: string) => void
}) {
  const notCovered = guide.notCovered ?? []
  const checklist = guide.checklist ?? []
  return (
    <div className="eva-rv-gend">
      {notCovered.length > 0 ? (
        <div className="eva-rv-gblock" data-testid="review-guide-not-covered">
          <h2 className="eva-rv-lsec-title">Not covered</h2>
          <div className="eva-rv-gblock-body">
            {notCovered.map((n) => (
              <div key={n.path} className="eva-rv-gnot">
                <span className="eva-rv-mono eva-rv-ellipsis">{n.path}</span>
                <span className="eva-rv-dim eva-rv-small eva-rv-gnot-why">{n.why}</span>
                <Button size="compact-xs" variant="subtle" onClick={() => onViewInDiff(n.path)}>
                  View in Diff
                </Button>
              </div>
            ))}
          </div>
        </div>
      ) : null}
      {guide.followUps && guide.followUps.length > 0 ? (
        <div className="eva-rv-gblock">
          <h2 className="eva-rv-lsec-title">Follow-ups</h2>
          <div className="eva-rv-gblock-body">
            <Bullets label="" items={guide.followUps} />
          </div>
        </div>
      ) : null}
      {checklist.length > 0 ? (
        <div className="eva-rv-gblock" data-testid="review-guide-checklist">
          <h2 className="eva-rv-lsec-title">Review checklist</h2>
          <div className="eva-rv-gblock-body">
            {checklist.map((item, i) => (
              <Checkbox
                key={i}
                size="xs"
                label={item}
                checked={checked.has(i)}
                onChange={(e) => onCheck(i, e.currentTarget.checked)}
              />
            ))}
          </div>
        </div>
      ) : null}
    </div>
  )
}
