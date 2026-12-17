import { useState, type MouseEvent } from 'react'
import { ScrollArea, UnstyledButton } from '@mantine/core'
import {
  IconChevronRight,
  IconCircle,
  IconFile,
  IconFileText,
  IconMarkdown,
  IconPhoto,
} from '@tabler/icons-react'
import type { AgentCard, VaultFile, VaultStage, VaultStageId, VaultTicket } from '@evaos/contract'
import { PR_ICON, STATE_ICON, prWords } from '../agents-board/CardChips'
import { startAgentsBoard, useAgentsBoard } from '../agents-board/agents-store'
import { CodeBlock } from '../chat/markdown/CodeBlock'
import { MarkdownMedia } from '../chat/markdown/MarkdownMedia'
import { showPath } from '../files/files-store'
import { useMountEffect } from '../lib/use-mount-effect'
import { openLink } from '../navigation/open-link'
import { openTargetOf } from '../navigation/open-target'
import { startSettings } from '../settings/settings-store'
import { revealTool } from '../tiling/tiling-store'
import { Tooltip } from '../ui/Tooltip'
import { DOT_WORDS, STAGE_LABEL, StageDot, dotState } from './StageStrip'
import { VaultMarkdown, type VaultLinks } from './VaultMarkdown'
import { followFile, followTicket, useVault } from './vault-store'
import './vault.css'

// One ticket's folder as a small read-only vault beside the chat (the rail's ticket cards open
// it): the ledger, the seven build stages with their checks and files, and the proof. Markdown is
// only ever shown rendered; nothing here edits.

/** What the view shows: one file, or a stage's (or the proof's) overview. */
type Selection =
  { kind: 'file'; path: string } | { kind: 'stage'; id: VaultStageId } | { kind: 'proof' }

const FILE_ICON = { markdown: IconMarkdown, image: IconPhoto, text: IconFileText, other: IconFile }

const EXT_LANG: Record<string, string> = {
  json: 'json',
  jsonl: 'json',
  yml: 'yaml',
  yaml: 'yaml',
  ts: 'typescript',
  tsx: 'typescript',
  js: 'javascript',
  mjs: 'javascript',
  html: 'html',
  css: 'css',
  sh: 'bash',
  diff: 'diff',
  patch: 'diff',
}

function FollowFile({ path }: { path: string }) {
  useMountEffect(() => followFile(path))
  return null
}

/** One file of the vault: Markdown rendered, an image inline, other text as a code block. */
function FileView({
  root,
  file,
  links,
}: {
  root: string
  file: VaultFile
  links: Omit<VaultLinks, 'file' | 'root'>
}) {
  const content = useVault((s) => s.files[file.path])
  if (file.kind === 'image')
    return (
      <div className="eva-vault-image">
        <MarkdownMedia src={`${root}/${file.path}`} alt={file.name} />
      </div>
    )
  return (
    <>
      <FollowFile key={file.path} path={file.path} />
      {content === undefined ? (
        <div className="eva-vault-note">Loading</div>
      ) : content.kind === 'error' ? (
        <div className="eva-vault-note">{content.message}</div>
      ) : content.kind === 'too-large' ? (
        <div className="eva-vault-note">Too large to show here</div>
      ) : content.kind !== 'text' ? (
        <div className="eva-vault-note">Not a text file</div>
      ) : file.kind === 'markdown' ? (
        <VaultMarkdown
          key={file.path}
          text={content.text}
          links={{ ...links, root, file: file.path }}
        />
      ) : (
        <div className="eva-vault-doc">
          <CodeBlock
            lang={EXT_LANG[file.name.slice(file.name.lastIndexOf('.') + 1).toLowerCase()] ?? ''}
            title={file.name}
            code={content.text}
          />
        </div>
      )}
    </>
  )
}

/** The PR and Linear chips: the board's live facts, else the ledger's links. */
function Chips({ ticket, card }: { ticket: VaultTicket; card: AgentCard | null }) {
  const pr = card?.ticket?.prs[0] ?? card?.pr ?? null
  const prUrl = pr?.url ?? ticket.pr
  const state = card?.ticket?.state ?? null
  const linearUrl = card?.linear?.url ?? ticket.linear
  const linearWords = state?.name ?? card?.linear?.state ?? 'Linear'
  const StateGlyph = state ? (STATE_ICON[state.type] ?? IconCircle) : IconCircle
  const PrGlyph = PR_ICON[pr?.state ?? 'open']
  const open = (url: string) => (e: MouseEvent) => openLink(url, { target: openTargetOf(e) })
  return (
    <div className="eva-vault-chips">
      {prUrl ? (
        <Tooltip label={pr ? prWords(pr) : prUrl} openDelay={400}>
          <UnstyledButton
            className="eva-vault-chip"
            data-testid="vault-pr"
            data-pr={pr?.state ?? undefined}
            data-checks={pr?.checks ?? undefined}
            onClick={open(prUrl)}
          >
            <PrGlyph size={13} stroke={1.75} aria-hidden />
            {pr ? `#${pr.number}` : 'PR'}
            {pr?.state ? <span className="eva-vault-chip-dim">{pr.state}</span> : null}
            {pr?.checks && pr.checks !== 'none' ? (
              <span className="eva-vault-checks" data-checks={pr.checks} aria-hidden />
            ) : null}
          </UnstyledButton>
        </Tooltip>
      ) : null}
      {linearUrl ? (
        <UnstyledButton
          className="eva-vault-chip"
          data-testid="vault-linear"
          onClick={open(linearUrl)}
        >
          <StateGlyph
            size={13}
            stroke={1.75}
            style={state ? { color: state.color } : undefined}
            aria-hidden
          />
          {linearWords}
        </UnstyledButton>
      ) : null}
    </div>
  )
}

function FileRow({
  file,
  selected,
  onSelect,
}: {
  file: VaultFile
  selected: boolean
  onSelect: () => void
}) {
  const Glyph = FILE_ICON[file.kind]
  return (
    <UnstyledButton
      className="eva-vault-nav-file"
      data-selected={selected || undefined}
      data-testid={`vault-file-${file.name}`}
      onClick={onSelect}
    >
      <Glyph size={13} stroke={1.5} aria-hidden />
      <span className="eva-vault-nav-name">{file.name}</span>
    </UnstyledButton>
  )
}

/** A stage's or the proof's overview: its verdict, then its files (images as a grid). */
function Overview({
  root,
  title,
  stage,
  current,
  files,
  onOpen,
}: {
  root: string
  title: string
  stage: VaultStage | null
  current: VaultStageId | null
  files: readonly VaultFile[]
  onOpen: (path: string) => void
}) {
  const state = stage ? dotState(stage, current) : null
  const images = files.filter((f) => f.kind === 'image')
  const rest = files.filter((f) => f.kind !== 'image')
  return (
    <div className="eva-vault-overview">
      <h3 className="eva-vault-overview-title">{title}</h3>
      {state ? (
        <div className="eva-vault-verdict" data-state={state}>
          <StageDot state={state} />
          <span>{DOT_WORDS[state]}</span>
          {stage?.reason ? <span className="eva-vault-reason">{stage.reason}</span> : null}
        </div>
      ) : null}
      {files.length === 0 ? (
        <div className="eva-vault-note">{stage ? 'Nothing written yet' : 'No proof yet'}</div>
      ) : null}
      {rest.length > 0 ? (
        <div className="eva-vault-list">
          {rest.map((f) => (
            <FileRow key={f.path} file={f} selected={false} onSelect={() => onOpen(f.path)} />
          ))}
        </div>
      ) : null}
      {images.length > 0 ? (
        <div className="eva-vault-grid">
          {images.map((f) => (
            <figure key={f.path} className="eva-vault-shot">
              <MarkdownMedia src={`${root}/${f.path}`} alt={f.name} />
              <figcaption>{f.name}</figcaption>
            </figure>
          ))}
        </div>
      ) : null}
    </div>
  )
}

function Vault({ ticket, card }: { ticket: VaultTicket; card: AgentCard | null }) {
  const root = useVault((s) => s.root)
  const [sel, setSel] = useState<Selection>({ kind: 'file', path: ticket.ledger })
  const all = [...ticket.stages.flatMap((s) => s.files), ...ticket.proof]
  const fileAt = (path: string): VaultFile | null =>
    path === ticket.ledger
      ? { path, name: path.slice(path.lastIndexOf('/') + 1), kind: 'markdown', size: 0 }
      : (all.find((f) => f.path === path) ?? null)
  const homeOf = (path: string): VaultStageId | 'proof' | null =>
    ticket.stages.find((s) => s.files.some((f) => f.path === path))?.id ??
    (ticket.proof.some((f) => f.path === path) ? 'proof' : null)
  const openHere = (path: string) => setSel({ kind: 'file', path })
  // The expanded folder in the nav: the selected stage or proof, or the one holding the file.
  const open = sel.kind === 'file' ? homeOf(sel.path) : sel.kind === 'stage' ? sel.id : 'proof'
  const links: Omit<VaultLinks, 'file' | 'root'> = {
    open(path) {
      if (fileAt(path) === null) return false
      openHere(path)
      return true
    },
    reveal(path) {
      revealTool('files')
      void showPath(path.startsWith('/') || root === null ? path : `${root}/${path}`, null)
    },
  }
  const selected = sel.kind === 'file' ? fileAt(sel.path) : null
  const selectedHome = selected === null ? null : homeOf(selected.path)
  const stage = sel.kind === 'stage' ? (ticket.stages.find((s) => s.id === sel.id) ?? null) : null

  return (
    <div className="eva-vault-body">
      <nav className="eva-vault-nav" aria-label={`${ticket.key} files`}>
        <UnstyledButton
          className="eva-vault-nav-row"
          data-selected={(sel.kind === 'file' && sel.path === ticket.ledger) || undefined}
          data-testid="vault-ledger"
          onClick={() => openHere(ticket.ledger)}
        >
          <IconFileText size={14} stroke={1.5} aria-hidden />
          <span className="eva-vault-nav-name">Ledger</span>
        </UnstyledButton>
        {ticket.layout === 'items' ? (
          <div className="eva-vault-note">Opened before ticket folders: ledger only</div>
        ) : (
          <>
            <div className="eva-vault-nav-head">Stages</div>
            {ticket.stages.map((s) => {
              const state = dotState(s, ticket.current)
              return (
                <div key={s.id} className="eva-vault-nav-group">
                  <UnstyledButton
                    className="eva-vault-nav-row"
                    data-selected={(sel.kind === 'stage' && sel.id === s.id) || undefined}
                    data-testid={`vault-stage-${s.id}`}
                    onClick={() => setSel({ kind: 'stage', id: s.id })}
                  >
                    <StageDot state={state} live={state === 'running' && card?.running === true} />
                    <span className="eva-vault-nav-name">{STAGE_LABEL[s.id]}</span>
                    <span className="eva-vault-nav-state" data-state={state}>
                      {DOT_WORDS[state]}
                    </span>
                  </UnstyledButton>
                  {s.reason && state === 'fail' ? (
                    <div className="eva-vault-nav-reason">{s.reason}</div>
                  ) : null}
                  {open === s.id
                    ? s.files.map((f) => (
                        <FileRow
                          key={f.path}
                          file={f}
                          selected={sel.kind === 'file' && sel.path === f.path}
                          onSelect={() => openHere(f.path)}
                        />
                      ))
                    : null}
                </div>
              )
            })}
            <div className="eva-vault-nav-group">
              <UnstyledButton
                className="eva-vault-nav-row"
                data-selected={sel.kind === 'proof' || undefined}
                data-testid="vault-proof"
                onClick={() => setSel({ kind: 'proof' })}
              >
                <IconPhoto size={14} stroke={1.5} aria-hidden />
                <span className="eva-vault-nav-name">Proof</span>
                <span className="eva-vault-nav-state">{ticket.proof.length || ''}</span>
              </UnstyledButton>
              {open === 'proof'
                ? ticket.proof.map((f) => (
                    <FileRow
                      key={f.path}
                      file={f}
                      selected={sel.kind === 'file' && sel.path === f.path}
                      onSelect={() => openHere(f.path)}
                    />
                  ))
                : null}
            </div>
          </>
        )}
      </nav>
      <ScrollArea className="eva-vault-view" data-testid="vault-view">
        {root === null ? null : sel.kind === 'file' ? (
          selected ? (
            <>
              <div className="eva-vault-crumb">
                {selectedHome === null ? null : (
                  <>
                    <UnstyledButton
                      className="eva-vault-crumb-link"
                      onClick={() =>
                        setSel(
                          selectedHome === 'proof'
                            ? { kind: 'proof' }
                            : { kind: 'stage', id: selectedHome },
                        )
                      }
                    >
                      {selectedHome === 'proof' ? 'Proof' : STAGE_LABEL[selectedHome]}
                    </UnstyledButton>
                    <IconChevronRight size={12} stroke={1.5} aria-hidden />
                  </>
                )}
                <span>{selected.path === ticket.ledger ? 'Ledger' : selected.name}</span>
              </div>
              <FileView root={root} file={selected} links={links} />
            </>
          ) : (
            <div className="eva-vault-note">This file is gone</div>
          )
        ) : sel.kind === 'stage' && stage ? (
          <Overview
            root={root}
            title={STAGE_LABEL[stage.id]}
            stage={stage}
            current={ticket.current}
            files={stage.files}
            onOpen={openHere}
          />
        ) : (
          <Overview
            root={root}
            title="Proof"
            stage={null}
            current={ticket.current}
            files={ticket.proof}
            onOpen={openHere}
          />
        )}
      </ScrollArea>
    </div>
  )
}

/** The vault tool tab for ticket `ticket` (`ENG-8316`). */
export function VaultPanel({ ticket: key }: { ticket: string }) {
  useMountEffect(() => followTicket(key))
  useMountEffect(startAgentsBoard)
  useMountEffect(() => void startSettings())
  const ticket = useVault((s) => s.tickets[key])
  const card = useAgentsBoard((s) => s.board?.cards.find((c) => c.key === key) ?? null)
  if (ticket === undefined) return <div className="eva-vault" data-testid="vault-panel" />
  if ('error' in ticket)
    return (
      <div className="eva-vault" data-testid="vault-panel">
        <div className="eva-vault-note">{ticket.error}</div>
      </div>
    )
  return (
    <div className="eva-vault" data-testid="vault-panel">
      <header className="eva-vault-head">
        <div className="eva-vault-key">{key}</div>
        <h2 className="eva-vault-title">{ticket.title ?? card?.title ?? key}</h2>
        <Chips ticket={ticket} card={card} />
      </header>
      <Vault ticket={ticket} card={card} />
    </div>
  )
}
