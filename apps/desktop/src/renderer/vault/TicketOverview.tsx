import { useState } from 'react'
import { Accordion, ScrollArea, UnstyledButton } from '@mantine/core'
import type { VaultFile, VaultTicket } from '@evaos/contract'
import { startAgentsBoard, useAgentsBoard } from '../agents-board/agents-store'
import { CodeBlock } from '../chat/markdown/CodeBlock'
import { MarkdownMedia } from '../chat/markdown/MarkdownMedia'
import { openFile, showPath } from '../files/files-store'
import { useMountEffect } from '../lib/use-mount-effect'
import { DOT_WORDS, STAGE_LABEL, StageDot, dotState } from './StageStrip'
import { TicketChips } from './TicketChips'
import { VaultMarkdown, type VaultLinks } from './VaultMarkdown'
import { followFile, followTicket, useVault } from './vault-store'
import './vault.css'

// A ticket's ledger as Files shows it (work/ecard/ENG-n/ENG-n.md, rendered): the ledger, then the
// build flow's seven stages as accordions with their check verdicts, each opening to its files
// rendered inline, then the proof. Read-only; "Open as source" in the tab menu edits the ledger.

type Links = Omit<VaultLinks, 'file' | 'root'>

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

/** One file of a stage: Markdown rendered, an image inline, other text as a code block. */
function FileView({ root, file, links }: { root: string; file: VaultFile; links: Links }) {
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

/** A stage's files one under another, each name opening it as its own Files tab. */
function StageFiles({
  root,
  files,
  links,
}: {
  root: string
  files: readonly VaultFile[]
  links: Links
}) {
  if (files.length === 0) return <div className="eva-vault-note">Nothing written yet</div>
  return (
    <>
      {files.map((f) => (
        <StageFile key={f.path} root={root} file={f} links={links} />
      ))}
    </>
  )
}

function StageFile({ root, file: f, links }: { root: string; file: VaultFile; links: Links }) {
  return (
    <section className="eva-vault-file">
      <UnstyledButton
        className="eva-vault-file-name"
        title={`Open ${f.path}`}
        onClick={() => openFile(root, f.path, { pin: true })}
      >
        {f.name}
      </UnstyledButton>
      <FileView root={root} file={f} links={links} />
    </section>
  )
}

/** The seven stages and the proof as accordions; a failed stage and the ledger's stage start open. */
function Stages({
  root,
  ticket,
  live,
  links,
}: {
  root: string
  ticket: VaultTicket
  live: boolean
  links: Links
}) {
  const [open, setOpen] = useState<string[]>(() =>
    ticket.stages.filter((s) => s.status === 'fail' || s.id === ticket.current).map((s) => s.id),
  )
  if (ticket.layout === 'items')
    return <div className="eva-vault-note">Opened before ticket folders: ledger only</div>
  return (
    <Accordion
      multiple
      value={open}
      onChange={setOpen}
      chevronPosition="left"
      className="eva-vault-stages"
      classNames={{ control: 'eva-vault-stage-control', content: 'eva-vault-stage-content' }}
      data-testid="ticket-stages"
    >
      {ticket.stages.map((s) => {
        const state = dotState(s, ticket.current)
        return (
          <Accordion.Item key={s.id} value={s.id}>
            <Accordion.Control data-testid={`ticket-stage-${s.id}`}>
              <span className="eva-vault-stage-head">
                <StageDot state={state} live={live} />
                <span className="eva-vault-stage-name">{STAGE_LABEL[s.id]}</span>
                <span className="eva-vault-stage-state" data-state={state}>
                  {DOT_WORDS[state]}
                </span>
                {(s.headline ?? s.reason) && state === 'fail' ? (
                  <span className="eva-vault-stage-reason">{s.headline ?? s.reason}</span>
                ) : null}
              </span>
            </Accordion.Control>
            <Accordion.Panel>
              {open.includes(s.id) ? (
                <StageFiles root={root} files={s.files} links={links} />
              ) : null}
            </Accordion.Panel>
          </Accordion.Item>
        )
      })}
      <Accordion.Item value="proof">
        <Accordion.Control data-testid="ticket-stage-proof">
          <span className="eva-vault-stage-head">
            <span className="eva-vault-stage-name">Proof</span>
            <span className="eva-vault-stage-state">{ticket.proof.length || ''}</span>
          </span>
        </Accordion.Control>
        <Accordion.Panel>
          {!open.includes('proof') ? null : ticket.proof.length === 0 ? (
            <div className="eva-vault-note">No proof yet</div>
          ) : (
            <div className="eva-vault-grid">
              {ticket.proof.map((f) =>
                f.kind === 'image' ? (
                  <figure key={f.path} className="eva-vault-shot">
                    <MarkdownMedia src={`${root}/${f.path}`} alt={f.name} />
                    <figcaption>{f.name}</figcaption>
                  </figure>
                ) : (
                  <UnstyledButton
                    key={f.path}
                    className="eva-vault-file-name"
                    onClick={() => openFile(root, f.path, { pin: true })}
                  >
                    {f.name}
                  </UnstyledButton>
                ),
              )}
            </div>
          )}
        </Accordion.Panel>
      </Accordion.Item>
    </Accordion>
  )
}

/**
 * Files' view of ticket `ticketKey`'s ledger (`ledger`, relative to the Files `root`, with its
 * buffer `text`): header with PR and Linear chips, the ledger rendered, then its stages.
 */
export function TicketOverview({
  root,
  ticketKey,
  ledger,
  text,
}: {
  root: string
  ticketKey: string
  ledger: string
  text: string
}) {
  useMountEffect(() => followTicket(ticketKey))
  useMountEffect(startAgentsBoard)
  const ticket = useVault((s) => s.tickets[ticketKey])
  const card = useAgentsBoard((s) => s.board?.cards.find((c) => c.key === ticketKey) ?? null)
  const loaded = ticket === undefined || 'error' in ticket ? null : ticket
  // Relative links open as Files tabs; absolute paths go through Files' own reveal.
  const links: Links = {
    open(path) {
      openFile(root, path, { pin: true })
      return true
    },
    reveal(path) {
      void showPath(path.startsWith('/') ? path : `${root}/${path}`, null)
    },
  }
  return (
    <ScrollArea className="eva-vault-files" data-testid="ticket-overview">
      <header className="eva-vault-head">
        <div className="eva-vault-key">{ticketKey}</div>
        <h2 className="eva-vault-title">{loaded?.title ?? card?.title ?? ticketKey}</h2>
        <TicketChips card={card} pr={loaded?.pr ?? null} linear={loaded?.linear ?? null} />
      </header>
      <VaultMarkdown text={text} links={{ ...links, root, file: ledger }} />
      {loaded ? (
        <Stages root={root} ticket={loaded} live={card?.running === true} links={links} />
      ) : ticket !== undefined && 'error' in ticket ? (
        <div className="eva-vault-note">{ticket.error}</div>
      ) : null}
    </ScrollArea>
  )
}
