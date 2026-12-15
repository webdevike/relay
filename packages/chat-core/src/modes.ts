/**
 * Composer modes (Relay desktop and phone): per-chat dials Isaac sets from the composer's Modes
 * button. Each mode is one row in its menu. A mode away from its default rides with every prompt
 * from that chat inside the surface tag, `<surface>iPhone - Relay · modes: widgets=more</surface>`,
 * so the agent sees it and every client and host already strips it from what Isaac sees.
 * A chat with no choice of its own takes the last one set anywhere.
 */

export interface ModeOption {
  readonly value: string
  readonly label: string
}

export interface ModeDef {
  readonly id: string
  readonly label: string
  readonly options: readonly ModeOption[]
  readonly default: string
}

/** Every mode, in menu order. Add a mode here; both composers draw it as a new row. */
export const MODES = [
  {
    id: 'widgets',
    label: 'Widgets',
    options: [
      { value: 'less', label: 'Less' },
      { value: 'normal', label: 'Normal' },
      { value: 'more', label: 'More' },
    ],
    default: 'normal',
  },
  {
    id: 'briefs',
    label: 'Briefs',
    options: [
      { value: 'literal', label: 'Literal' },
      { value: 'expert', label: 'Expert' },
      { value: 'research', label: 'Research' },
    ],
    default: 'expert',
  },
] as const satisfies readonly ModeDef[]

export type ModeId = (typeof MODES)[number]['id']

/** A chat's modes: only those away from their default are kept. */
export type Modes = Readonly<Partial<Record<ModeId, string>>>

/** What chats chose: each chat's own modes, and the last set anywhere (a new chat's). */
export interface ChatModes {
  readonly chats: Readonly<Record<string, Modes>>
  readonly last: Modes
}

export const NO_CHAT_MODES: ChatModes = { chats: {}, last: {} }

/** Chats remembered; the oldest choice is dropped past this. */
const MAX_CHATS = 300

/** `id`'s value in `modes`, its default when unset or unknown. */
export function modeValue(modes: Modes, id: ModeId): string {
  const def: ModeDef = MODES.find((m) => m.id === id)!
  const v = modes[id]
  return v !== undefined && def.options.some((o) => o.value === v) ? v : def.default
}

/** Known modes with known values away from their default, in menu order. */
export function activeModes(modes: Modes | undefined): Array<readonly [ModeId, string]> {
  if (modes === undefined) return []
  return MODES.flatMap((m) => {
    const v = modeValue(modes, m.id)
    return v === m.default ? [] : [[m.id, v] as const]
  })
}

/** `modes` with `id` set to `value`; a default or unknown value drops it. */
export function withMode(modes: Modes, id: ModeId, value: string): Modes {
  const next: Partial<Record<ModeId, string>> = {}
  for (const [k, v] of activeModes(modes)) next[k] = v
  const def: ModeDef = MODES.find((m) => m.id === id)!
  if (value !== def.default && def.options.some((o) => o.value === value)) next[id] = value
  else delete next[id]
  return next
}

/** The surface tag's modes part, ` · modes: widgets=more`, or '' when every mode is at its default. */
export function modesDetail(modes: Modes | undefined): string {
  const active = activeModes(modes)
  return active.length === 0 ? '' : ` · modes: ${active.map(([k, v]) => `${k}=${v}`).join(', ')}`
}

/** Chat `chat`'s modes: its own, else the last set anywhere. */
export function chatModes(state: ChatModes, chat: string | null): Modes {
  return (chat === null ? undefined : state.chats[chat]) ?? state.last
}

/** `state` with `chat`'s modes set (also the new last); a null chat sets only the last. */
export function withChatModes(state: ChatModes, chat: string | null, modes: Modes): ChatModes {
  if (chat === null) return { chats: state.chats, last: modes }
  const rest = Object.entries(state.chats).filter(([k]) => k !== chat)
  const kept = rest.slice(Math.max(0, rest.length - (MAX_CHATS - 1)))
  return { chats: Object.fromEntries([...kept, [chat, modes]]), last: modes }
}

/** A stored value read back: unknown shapes become no choice. */
export function parseChatModes(raw: unknown): ChatModes {
  const modesOf = (v: unknown): Modes => {
    if (typeof v !== 'object' || v === null) return {}
    let out: Modes = {}
    for (const m of MODES) {
      const value = (v as Record<string, unknown>)[m.id]
      if (typeof value === 'string') out = withMode(out, m.id, value)
    }
    return out
  }
  if (typeof raw !== 'object' || raw === null) return NO_CHAT_MODES
  const r = raw as { chats?: unknown; last?: unknown }
  const chats =
    typeof r.chats === 'object' && r.chats !== null
      ? Object.fromEntries(Object.entries(r.chats).map(([k, v]) => [k, modesOf(v)]))
      : {}
  return { chats, last: modesOf(r.last) }
}
