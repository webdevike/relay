// An assistant reply in several bubbles (protocol `splitBubbles`: lines holding only `[[bubble]]`)
// shows as consecutive rows from that assistant, one per bubble, so each groups, reacts, copies,
// pins, quotes and flashes like a message of its own. A bubble row keeps the reply's fields with its
// own text, id (`bubbleId`) and time (`bubbleAt`, its reaction key); `bubble` names the reply. The
// replies token belongs to the bubble it ends: that bubble (the last one carrying a token, else the
// last bubble) `asks`, holding the reply's question and any open ask on it; a bubble the token alone
// made goes onto the bubble before it. A reply without a marker line is its own row, the very same
// object.
import { bubbleAt, bubbleId, splitBubbles } from '@relay/protocol'
import { stripComputerPlan } from './computer-plan'
import type { ChatMessage } from './message'
import { splitPins } from './pins'
import { splitReplies } from './replies'
import { withoutDetailsMarker } from './voice'

const expanded = new WeakMap<ChatMessage, readonly ChatMessage[]>()

/** The rows message `m` shows as: one per bubble of an assistant reply, else `[m]`. Cached per message object. */
export function messageBubbles(m: ChatMessage): readonly ChatMessage[] {
  if (m.role !== 'assistant' || !m.text.includes('[[')) return [m]
  const known = expanded.get(m)
  if (known !== undefined) return known
  const rows = bubbleRows(m)
  expanded.set(m, rows)
  return rows
}

function bubbleRows(m: ChatMessage): readonly ChatMessage[] {
  // Pins, the `@computer` plan and the call's details marker are the whole reply's: cut first, so
  // no bubble is made of them alone.
  const shown = splitPins(withoutDetailsMarker(stripComputerPlan(m.text)), m.streaming).text
  const parts = splitBubbles(shown, m.streaming)
  if (parts.length === 1) return parts[0] === shown ? [m] : [{ ...m, text: parts[0]! }]
  const texts: string[] = []
  let asked = -1
  parts.forEach((part, index) => {
    const cut = splitReplies(part, m.streaming && index === parts.length - 1)
    if (cut.text.trim() === '' && texts.length > 0) texts[texts.length - 1] += `\n${part}`
    else texts.push(part)
    if (cut.replies !== undefined) asked = texts.length - 1
  })
  if (texts.length === 1) return [{ ...m, text: texts[0]! }]
  const count = texts.length
  if (asked < 0) asked = count - 1
  return texts.map((text, index) => ({
    ...m,
    id: bubbleId(m.id, index),
    text,
    streaming: m.streaming && index === count - 1,
    images: index === 0 ? m.images : [],
    ...(m.at === undefined ? {} : { at: bubbleAt(m.at, index) }),
    bubble: { of: m.id, index, count, asks: index === asked },
  }))
}

/** `list` with each assistant reply in several bubbles as its bubble rows; `list` itself when none is. */
export function expandBubbles(list: readonly ChatMessage[]): readonly ChatMessage[] {
  let out: ChatMessage[] | null = null
  for (let index = 0; index < list.length; index++) {
    const m = list[index]!
    const rows = messageBubbles(m)
    if (out === null && rows.length === 1 && rows[0] === m) continue
    out ??= list.slice(0, index)
    out.push(...rows)
  }
  return out ?? list
}
