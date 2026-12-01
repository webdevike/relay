import type { AgentCard, AgentLink } from '@evaos/contract'

/** The assistant a Board card comment goes to (her id in `.omp/assistant/agents.json`). */
export const COMMENT_AGENT = 'astra'

/** A link's address: its URL, else the file or folder it opens (a session, a worktree). */
function addressOf(link: AgentLink): string | null {
  const open = link.open
  if (open.kind === 'url') return open.url
  if (open.kind === 'files') return open.path
  if (open.kind === 'chat' || open.kind === 'subagent') return open.file
  return null
}

/**
 * Where a card points, each once: its Linear issue, every PR it links (the ticket's, the card's
 * own), then its other web links. A card with none of those gives its first file link instead.
 */
export function cardLinks(card: AgentCard): string[] {
  const urls = [
    card.linear?.url ?? null,
    ...(card.ticket?.prs ?? []).map((pr) => pr.url),
    card.pr?.url ?? null,
    ...card.links.map((l) => (l.open.kind === 'url' ? l.open.url : null)),
  ].filter((u): u is string => u !== null && u !== '')
  if (urls.length > 0) return [...new Set(urls)]
  const other = card.links.map(addressOf).find((a) => a !== null)
  return other ? [other] : []
}

/**
 * Isaac's comment on a Board card as one message: a first line naming the card (key and title)
 * and where it points, a blank line, then his words verbatim.
 */
export function cardCommentMessage(card: AgentCard, comment: string): string {
  const head = card.key ? `${card.key} ${card.title}` : card.title
  return `${[head, ...cardLinks(card)].join(' · ')}\n\n${comment}`
}
