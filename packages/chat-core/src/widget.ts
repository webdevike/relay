/**
 * Generative-UI widget specs: the typed, safe payload an agent emits inside a ```ui fence. The
 * chat renders a fixed catalogue of widgets from these specs; no code from the reply runs, and a
 * malformed or hostile payload is rejected so the transcript falls back to showing it as code.
 *
 * Port of the Relay protocol schema, ~/Eva/work/relay/packages/protocol/src/widget.ts at commit
 * 48a708f (zod 3 there, zod 4 here), plus the EvaOS-only `diagram` node as
 * ~/Eva/apps/evaos/src/rich/widgets.rs parses it. Keep the three in step.
 */
import { z } from 'zod'

const Series = z.object({
  name: z.string().optional(),
  color: z.string().optional(),
  points: z.array(z.number()).min(1),
})

const Chart = z.object({
  widget: z.literal('chart'),
  kind: z.enum(['bar', 'line']),
  stacked: z.boolean().optional(),
  title: z.string().optional(),
  labels: z.array(z.string()).optional(),
  series: z.array(Series).min(1),
})

const Stat = z.object({
  widget: z.literal('stat'),
  label: z.string(),
  value: z.string(),
  delta: z
    .object({
      value: z.string(),
      direction: z.enum(['up', 'down', 'flat']).catch('flat'),
    })
    .optional(),
})

/** An absolute http(s) URL, validated strictly: required links reject the spec when it's bad. */
const WebUrl = z.url().refine((u) => /^https?:\/\//.test(u))

/** An optional http(s) link that degrades to absent when it's bad, rather than rejecting. */
const HttpUrl = WebUrl.optional().catch(undefined)

/** Query keys a `relay://open/...` link may carry: what to show inside the page. */
export const APP_LINK_PARAMS = [
  'item',
  'setting',
  'connect',
  'canvas',
  'meeting',
  'experiment',
  'arm',
  'job',
  /** `open/chat`: the chat session file, and a message in it. */
  'chat',
  'message',
  /** `open/web`: the page's http(s) URL. */
  'url',
  /** `open/files`: a path (absolute or Eva-root relative), a line, and the last line of a range to select. */
  'path',
  'line',
  'end',
  /** `open/canvas`: a node on the board. */
  'node',
  /** The workspace key a tool tab (web, files) belongs to. */
  'ws',
  'skill',
] as const
export type AppLinkParam = (typeof APP_LINK_PARAMS)[number]

/** Query keys a `relay://assistant/<id>` link may carry, at most one: `send` posts the text as
 * Isaac's turn in that thread (only when his tap opened the link; otherwise it lands as a draft),
 * `draft` puts it in the thread's composer without sending. */
export const ASSISTANT_LINK_PARAMS = ['send', 'draft'] as const
export type AssistantLinkParam = (typeof ASSISTANT_LINK_PARAMS)[number]

/** An in-app destination a widget or a chat message can link to: `relay://assistant/<id>` opens
 * that assistant's thread (`?send=<text>` or `?draft=<text>` also hands it Isaac's words),
 * `relay://open/<page>[/<sub>][?<param>=<value>&...]` a page, its part
 * (`settings/connections`, `workspace/<slug>`, `board/<slug>`) and what to show in it
 * (`?item=<review url>`, `?setting=theme.mode`, `?connect=github`). The app resolves it; nothing
 * leaves the app. Same grammar as @relay/protocol's `parseAppLink`. */
export type AppLink =
  | { kind: 'assistant'; id: string; send?: string; draft?: string }
  | {
      kind: 'open'
      page: string
      sub?: string
      params?: Partial<Record<AppLinkParam, string>>
    }

const LINK_NAME = /^[a-z0-9][a-z0-9-]{0,63}$/
/** An assistant registry id, as the host's `assistant.turn` takes it. */
const AssistantId = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/)
const LINK_SUB = /^[a-z0-9][a-z0-9._-]{0,199}$/
/** Slips an agent makes in the page name, read as the page it meant (`relay://open/setting`). */
const PAGE_ALIASES: Readonly<Record<string, string>> = { setting: 'settings' }
const MAX_APP_LINK = 4096
const MAX_LINK_VALUE = 2048

const isLinkParam = (key: string): key is AppLinkParam =>
  (APP_LINK_PARAMS as readonly string[]).includes(key)

function parseLinkQuery(query: string): Partial<Record<AppLinkParam, string>> | null {
  const out: Partial<Record<AppLinkParam, string>> = {}
  for (const pair of query.split('&')) {
    const eq = pair.indexOf('=')
    const key = eq < 0 ? pair : pair.slice(0, eq)
    if (eq <= 0 || !isLinkParam(key) || out[key] !== undefined) return null
    let value: string
    try {
      value = decodeURIComponent(pair.slice(eq + 1))
    } catch {
      return null
    }
    if (value === '' || value.length > MAX_LINK_VALUE) return null
    out[key] = value
  }
  return out
}

/** The one `send` or `draft` of an assistant link's query; null for anything else. */
function parseAssistantQuery(query: string): { send: string } | { draft: string } | null {
  const eq = query.indexOf('=')
  const key = query.slice(0, eq)
  const known = (ASSISTANT_LINK_PARAMS as readonly string[]).includes(key)
  if (eq <= 0 || query.includes('&') || !known) return null
  let value: string
  try {
    value = decodeURIComponent(query.slice(eq + 1))
  } catch {
    return null
  }
  if (value.trim() === '' || value.length > MAX_LINK_VALUE) return null
  return key === 'send' ? { send: value } : { draft: value }
}

/** Parses a `relay://assistant/<id>` or `relay://open/...` URL; null for anything else. */
export function parseAppLink(url: string): AppLink | null {
  if (url.length > MAX_APP_LINK || !url.startsWith('relay://')) return null
  const rest = url.slice('relay://'.length)
  const q = rest.indexOf('?')
  const path = q < 0 ? rest : rest.slice(0, q)
  const [kind, name, sub, ...more] = path.split('/')
  if (more.length > 0 || name === undefined || !LINK_NAME.test(name)) return null
  if (kind === 'assistant') {
    if (sub !== undefined) return null
    if (q < 0) return { kind, id: name }
    const words = parseAssistantQuery(rest.slice(q + 1))
    return words === null ? null : { kind, id: name, ...words }
  }
  if (kind !== 'open' || (sub !== undefined && !LINK_SUB.test(sub))) return null
  const params = q < 0 ? undefined : parseLinkQuery(rest.slice(q + 1))
  if (params === null) return null
  return {
    kind: 'open',
    page: PAGE_ALIASES[name] ?? name,
    ...(sub === undefined ? {} : { sub }),
    ...(params === undefined ? {} : { params }),
  }
}

/** The canonical URL of `link` (params in APP_LINK_PARAMS order); parseAppLink reads it back. */
export function buildAppLink(link: AppLink): string {
  if (link.kind === 'assistant') {
    const words =
      link.send !== undefined
        ? `?send=${encodeURIComponent(link.send)}`
        : link.draft !== undefined
          ? `?draft=${encodeURIComponent(link.draft)}`
          : ''
    return `relay://assistant/${link.id}${words}`
  }
  const query = APP_LINK_PARAMS.flatMap((k) => {
    const v = link.params?.[k]
    return v === undefined ? [] : [`${k}=${encodeURIComponent(v)}`]
  }).join('&')
  return `relay://open/${link.page}${link.sub === undefined ? '' : `/${link.sub}`}${query ? `?${query}` : ''}`
}

const ASSISTANT_AVATAR = /^relay:\/\/assistant\/([a-z0-9][a-z0-9-]{0,63})\/avatar$/

/** The assistant id in a `relay://assistant/<id>/avatar` source, or null for anything else. The app
 * draws that assistant's own animated portrait instead of fetching an image. Same grammar as
 * @relay/protocol's `parseAssistantAvatar`. */
export function parseAssistantAvatar(src: string): string | null {
  return ASSISTANT_AVATAR.exec(src)?.[1] ?? null
}

/** Where a tappable widget goes: an absolute http(s) URL or an in-app `relay://` link. */
const LinkUrl = z.union([WebUrl, z.string().refine((u) => parseAppLink(u) !== null)])

/** One ticket card. `stateType` mirrors Linear's workflow-state type and only picks the pill tone;
 * an unknown value degrades to neutral rather than rejecting the whole carousel. */
const Ticket = z.object({
  id: z.string(),
  title: z.string(),
  summary: z.string(),
  state: z.string().optional(),
  stateType: z
    .enum(['triage', 'backlog', 'unstarted', 'started', 'completed', 'canceled'])
    .optional()
    .catch(undefined),
  priority: z.string().optional(),
  assignee: z.string().optional(),
  updated: z.string().optional(),
  url: z.url().optional().catch(undefined),
})

const Tickets = z.object({
  widget: z.literal('tickets'),
  title: z.string().optional(),
  tickets: z.array(Ticket).min(1),
})

/** A media source: a host drop path (`/drops/<id>/<token>`, fetched from the local Relay host) or
 * an absolute http(s) URL. Anything else (local file paths, data URIs) is rejected. */
const MediaSrc = z
  .string()
  .refine((s) => /^\/drops\/[^/]+\/[^/]+$/.test(s) || /^https?:\/\//.test(s))

/** Deliberate desktop deviation from the Relay protocol, matching widgets.rs: compare, audio and
 * gallery also take a local file (`~/` or absolute), since this app runs on the same Mac as the
 * files. The phone can't open those, so Relay rejects them there. */
const LocalMediaSrc = z.string().refine((s) => /^(?:~\/|\/)/.test(s) || /^https?:\/\//.test(s))

const CompareSide = z.object({
  src: LocalMediaSrc,
  label: z.string().optional(),
})

/** Before/after slider: both images share one frame; dragging the divider reveals more of either. */
const Compare = z.object({
  widget: z.literal('compare'),
  title: z.string().optional(),
  before: CompareSide,
  after: CompareSide,
})

/** Inline audio player: play/pause, a seekable progress bar, elapsed/total time. */
const Audio = z.object({
  widget: z.literal('audio'),
  title: z.string().optional(),
  src: LocalMediaSrc,
})

/** Inline video player: a frame at the video's aspect ratio, play/pause, a seekable progress bar,
 * elapsed/total time. */
const Video = z.object({
  widget: z.literal('video'),
  title: z.string().optional(),
  src: MediaSrc,
})

/** One gallery image. `url` (http(s) only) is the source page, e.g. the Dribbble shot. */
const GalleryImage = z.object({
  src: LocalMediaSrc,
  title: z.string().optional(),
  caption: z.string().optional(),
  url: HttpUrl,
})

/** Image carousel: chevrons inline; a click opens the full-screen viewer. */
const Gallery = z.object({
  widget: z.literal('gallery'),
  title: z.string().optional(),
  images: z.array(GalleryImage).min(1).max(50),
})

/** Interactive 3D model (GLB, or glTF with embedded buffers): framed to fit, drag orbits, scroll
 * zooms. `autoRotate` spins it on a turntable until touched; a bad value just leaves it still. */
const Model = z.object({
  widget: z.literal('model'),
  src: MediaSrc,
  title: z.string().optional(),
  caption: z.string().optional(),
  autoRotate: z.boolean().optional().catch(undefined),
})

/** A read-only snapshot of a folder (`share <dir>` prints it): a collapsible tree, folders first;
 * clicking a file opens it highlighted with line numbers (images drawn, markdown also rendered).
 * `src` is the folder drop (`/drops/<id>/<token>`, @relay/protocol folder-drop.ts). */
const Files = z.object({
  widget: z.literal('files'),
  src: z.string().regex(/^\/drops\/[^/]+\/[^/]+$/),
  title: z.string().optional(),
})

/** The portrait the avatar editor starts from and Save sends back: the shape of the registry's
 * `avatar`. */
const EditorPortrait = z.object({
  style: z.enum(['notionists', 'micah']),
  seed: z.string().min(1),
  options: z.record(z.string(), z.union([z.array(z.string()), z.number(), z.boolean()])).optional(),
  colors: z
    .object({
      paper: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
      accent: z
        .string()
        .regex(/^#[0-9a-fA-F]{6}$/)
        .optional(),
    })
    .optional(),
  /** A photo portrait (`AssistantPortrait.image`); a style, part or shuffle edit drops it for the drawing. */
  image: z.string().min(1).max(500).optional(),
})

/** A live editor for assistant `agent`'s avatar: animated preview, style, shuffle, part pickers and
 * colors starting from `current`. Save sends `Save my avatar: {"agent":...,"avatar":{...}}` as the
 * user's next message; the assistant applies it. */
const AvatarEditor = z.object({
  widget: z.literal('avatarEditor'),
  agent: z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/),
  current: EditorPortrait,
})

/** A host-rendered diagram image (EvaOS only). Unlike the other media nodes, `src` is any string:
 * EvaOS also shows a local file path here. */
const Diagram = z.object({
  widget: z.literal('diagram'),
  src: z.string(),
  title: z.string().optional(),
  caption: z.string().optional(),
  url: HttpUrl,
})

/** A required string with something other than whitespace in it. */
const NonEmpty = z.string().refine((s) => s.trim().length > 0)

const RecipeIngredient = z.object({
  item: z.string().min(1),
  section: z.string().optional(),
})

/** Interactive recipe: ingredients are checkable and directions live on a separate tab. */
const Recipe = z.object({
  widget: z.literal('recipe'),
  title: z.string().min(1),
  meta: z.array(z.string().min(1)).max(4).optional(),
  ingredients: z.array(RecipeIngredient).min(1).max(50),
  directions: z.array(z.string().min(1)).min(1).max(30),
  source: HttpUrl,
})

/** A line of text. `style` picks the type scale (`display` is the large, tabular-numeral readout of
 * a calculator or counter); an unknown style degrades to body. `align` defaults to left. */
const TextNode = z.object({
  widget: z.literal('text'),
  text: z.string().min(1),
  style: z.enum(['heading', 'body', 'caption', 'muted', 'display']).optional().catch(undefined),
  align: z.enum(['left', 'center', 'right']).optional().catch(undefined),
})

/** Tones shared by badges and row values; an unknown tone degrades to neutral. */
const ToneName = z.enum(['accent', 'ok', 'warn', 'danger', 'muted'])
const Tone = ToneName.optional().catch(undefined)
/** A tone that falls back to accent when missing or unknown. */
const AccentTone = ToneName.catch('accent')

/** Label/value pairs on hairline dividers: summaries, checks, key facts. */
const Rows = z.object({
  widget: z.literal('rows'),
  rows: z.array(z.object({ label: z.string(), value: z.string(), tone: Tone })).min(1),
})

const Badge = z.object({
  widget: z.literal('badge'),
  label: z.string().min(1),
  tone: Tone,
})

const Divider = z.object({ widget: z.literal('divider') })

/** A unified diff (`git diff` output, one file) rendered with line numbers and tinted rows. */
const Diff = z.object({
  widget: z.literal('diff'),
  file: z.string().optional(),
  patch: z.string().min(1).max(50_000),
})

/** One message row. `url` (http(s) only, e.g. the Gmail thread link) makes the row open it. */
const Email = z.object({
  from: z.string(),
  subject: z.string(),
  snippet: z.string().optional(),
  date: z.string().optional(),
  unread: z.boolean().optional(),
  url: HttpUrl,
})

/** An inbox list: sender, subject, snippet, time, unread dot; flat rows on hairlines. */
const Emails = z.object({
  widget: z.literal('emails'),
  title: z.string().optional(),
  emails: z.array(Email).min(1).max(50),
})

/** One CI run (a GitHub Actions job). An unknown status degrades to pending. */
const PrCheck = z.object({
  name: z.string(),
  status: z.enum(['success', 'failure', 'pending', 'skipped']).catch('pending'),
  duration: z.string().optional(),
  url: HttpUrl,
})

/** A pull request, GitHub-mobile style: header, then Overview (markdown body + reviewers),
 * Checks, and Files (one unified diff per file) tabs. */
const Pr = z.object({
  widget: z.literal('pr'),
  repo: z.string(),
  number: z.number().int().positive(),
  title: z.string(),
  state: z.enum(['open', 'draft', 'merged', 'closed']).catch('open'),
  author: z.string().optional(),
  branch: z.string().optional(),
  base: z.string().optional(),
  url: HttpUrl,
  body: z.string().max(50_000).optional(),
  reviewers: z
    .array(
      z.object({
        name: z.string(),
        state: z.enum(['approved', 'changes', 'pending', 'commented']).catch('pending'),
      }),
    )
    .max(20)
    .optional(),
  checks: z.array(PrCheck).max(50).optional(),
  files: z
    .array(
      z.object({
        file: z.string(),
        patch: z.string().min(1).max(50_000),
        additions: z.number().int().optional(),
        deletions: z.number().int().optional(),
      }),
    )
    .max(30)
    .optional(),
})

/** A clickable action: `url` opens it, `reply` sends text as the session's next turn (or, with
 * `agent`, as Isaac's turn in that assistant's thread, which also works where there is no session,
 * like a dashboard), and `action` (OpenUI runtime widgets only) is an opaque id the renderer passes
 * to `OpenUIRuntime.dispatch` instead. Exactly one of the three (enforced in `finish`); an unknown
 * variant degrades to secondary. */
const Button = z.object({
  widget: z.literal('button'),
  label: NonEmpty,
  url: LinkUrl.optional(),
  reply: NonEmpty.optional(),
  agent: AssistantId.optional(),
  action: NonEmpty.optional(),
  variant: z.enum(['primary', 'secondary', 'subtle']).catch('secondary'),
  tone: Tone,
})

/** Inline text link to an http(s) page. */
const Link = z.object({
  widget: z.literal('link'),
  label: NonEmpty,
  url: LinkUrl,
})

/** One framed image; a click opens the full-screen viewer. `aspect` is width/height, and one
 * outside 0.25..4 falls back to the image's own shape. */
const ImageNode = z.object({
  widget: z.literal('image'),
  src: MediaSrc,
  alt: z.string().optional(),
  caption: z.string().optional(),
  url: HttpUrl,
  aspect: z.number().min(0.25).max(4).optional().catch(undefined),
})

const TableColumn = z.union([
  z.string(),
  z.object({
    label: z.string(),
    align: z.enum(['left', 'right', 'center']).optional().catch(undefined),
  }),
])

/** Brand marks a table cell can draw before its text (monochrome, in the text color). */
export const TABLE_CELL_ICONS = ['github', 'linear'] as const

/** A cell with `url` is a clickable link (http(s) only, like `link`); with an `icon`, `text` may
 * be empty for an icon-only cell. */
const TableCell = z.union([
  z.string(),
  z.number(),
  z.object({
    text: z.string(),
    tone: Tone,
    bold: z.boolean().optional(),
    url: WebUrl.optional(),
    icon: z.enum(TABLE_CELL_ICONS).optional(),
  }),
])

/** A data table. Every row has exactly one cell per column (enforced in `finish`). */
const Table = z.object({
  widget: z.literal('table'),
  title: z.string().optional(),
  columns: z.array(TableColumn).min(1).max(8),
  rows: z.array(z.array(TableCell)).min(1).max(100),
})

/** A labelled bar. A bad `max` degrades to 100; `value` is clamped into 0..max in `finish`. */
const Progress = z.object({
  widget: z.literal('progress'),
  value: z.number(),
  max: z.number().positive().catch(100),
  label: z.string().optional(),
  caption: z.string().optional(),
  tone: AccentTone,
})

const ListItem = z.union([
  z.string(),
  z.object({ text: NonEmpty, caption: z.string().optional(), checked: z.boolean().optional() }),
])

/** Bulleted, numbered, or static checklist; an unknown style degrades to bullets. */
const List = z.object({
  widget: z.literal('list'),
  style: z.enum(['bullet', 'number', 'check']).catch('bullet'),
  items: z.array(ListItem).min(1).max(50),
})

/** A tinted note with a tone icon. */
const Callout = z.object({
  widget: z.literal('callout'),
  text: NonEmpty,
  title: z.string().optional(),
  tone: AccentTone,
})

/** A syntax-highlighted code block with an optional title. */
const Code = z.object({
  widget: z.literal('code'),
  code: z
    .string()
    .max(50_000)
    .refine((s) => s.trim().length > 0),
  language: z.string().optional(),
  title: z.string().optional(),
})

const Quote = z.object({
  widget: z.literal('quote'),
  text: NonEmpty,
  cite: z.string().optional(),
})

/** A person: photo (or initials when there's none or it's not a valid source), name, subtitle. */
const Avatar = z.object({
  widget: z.literal('avatar'),
  name: NonEmpty,
  subtitle: z.string().optional(),
  src: MediaSrc.or(z.string().refine((s) => parseAssistantAvatar(s) !== null))
    .optional()
    .catch(undefined),
})

const TimelineEntry = z.object({
  title: NonEmpty,
  time: z.string().optional(),
  text: z.string().optional(),
  tone: Tone,
})

const Timeline = z.object({
  widget: z.literal('timeline'),
  items: z.array(TimelineEntry).min(1).max(30),
})

/** A text field whose submit sends `reply` with `{value}` replaced by the typed text. `bind`
 * (OpenUI runtime widgets only) is an opaque id: the renderer shows `value` and reports each edit
 * through `OpenUIRuntime.setInput(bind, text)`. */
const Input = z.object({
  widget: z.literal('input'),
  placeholder: z.string().optional(),
  button: z.string().default('Send'),
  reply: z
    .string()
    .refine((s) => s.includes('{value}'))
    .default('{value}'),
  multiline: z.boolean().optional(),
  bind: NonEmpty.optional(),
  value: z.string().optional(),
})

/** Most children a container takes and deepest containers nest; past either, the whole spec
 * falls back to code rather than rendering something unbounded. */
export const MAX_CHILDREN = 24
export const MAX_DEPTH = 4

type Leaf =
  | z.infer<typeof Chart>
  | z.infer<typeof Stat>
  | z.infer<typeof Tickets>
  | z.infer<typeof Compare>
  | z.infer<typeof Audio>
  | z.infer<typeof Video>
  | z.infer<typeof Gallery>
  | z.infer<typeof Model>
  | z.infer<typeof Files>
  | z.infer<typeof AvatarEditor>
  | z.infer<typeof Diagram>
  | z.infer<typeof Recipe>
  | z.infer<typeof TextNode>
  | z.infer<typeof Rows>
  | z.infer<typeof Badge>
  | z.infer<typeof Divider>
  | z.infer<typeof Diff>
  | z.infer<typeof Emails>
  | z.infer<typeof Pr>
  | z.infer<typeof Button>
  | z.infer<typeof Link>
  | z.infer<typeof ImageNode>
  | z.infer<typeof Table>
  | z.infer<typeof Progress>
  | z.infer<typeof List>
  | z.infer<typeof Callout>
  | z.infer<typeof Code>
  | z.infer<typeof Quote>
  | z.infer<typeof Avatar>
  | z.infer<typeof Timeline>
  | z.infer<typeof Input>

const Gap = z.enum(['xs', 'sm', 'md', 'lg'])
export type Gap = z.infer<typeof Gap>

/** Lays children out in a column (default) or a row of equal-width columns. */
export interface StackSpec {
  widget: 'stack'
  direction?: 'vertical' | 'horizontal' | undefined
  gap?: Gap | undefined
  children: WidgetSpec[]
}

/** Groups children inside a hairline border, with an optional heading. A `compact` card (a keypad,
 * a small form) caps its width on wide surfaces; `full` (the default) spans the column. */
export interface CardSpec {
  widget: 'card'
  title?: string | undefined
  /** Makes the whole card a link: http(s), or `relay://assistant/<id>` / `relay://open/<page>`. */
  url?: string | undefined
  width?: 'compact' | 'full' | undefined
  children: WidgetSpec[]
}

/** Wraps children into rows of `columns` equal cells. */
export interface GridSpec {
  widget: 'grid'
  columns: 2 | 3 | 4
  gap?: Gap | undefined
  children: WidgetSpec[]
}

/** A tab bar over one visible pane per tab. */
export interface TabsSpec {
  widget: 'tabs'
  tabs: { label: string; children: WidgetSpec[] }[]
}

/** A header row that shows or hides its children. */
export interface CollapseSpec {
  widget: 'collapse'
  title: string
  open: boolean
  children: WidgetSpec[]
}

export type WidgetSpec = Leaf | StackSpec | CardSpec | GridSpec | TabsSpec | CollapseSpec

/** Every node kind, for registries keyed by `widget`. */
export type WidgetKind = WidgetSpec['widget']

// Input is `unknown`: the `.catch` fields accept shapes the output type doesn't.
const Children: z.ZodType<WidgetSpec[], unknown> = z.lazy(() =>
  z.array(Node).min(1).max(MAX_CHILDREN),
)

const Stack = z.object({
  widget: z.literal('stack'),
  direction: z.enum(['vertical', 'horizontal']).optional().catch(undefined),
  gap: Gap.optional().catch(undefined),
  children: Children,
})

const Card = z.object({
  widget: z.literal('card'),
  title: z.string().optional(),
  url: LinkUrl.optional().catch(undefined),
  width: z.enum(['compact', 'full']).optional().catch(undefined),
  children: Children,
})

const Grid = z.object({
  widget: z.literal('grid'),
  columns: z.union([z.literal(2), z.literal(3), z.literal(4)]).catch(2),
  gap: Gap.optional().catch(undefined),
  children: Children,
})

const Tabs = z.object({
  widget: z.literal('tabs'),
  tabs: z
    .array(z.object({ label: NonEmpty, children: Children }))
    .min(2)
    .max(6),
})

const Collapse = z.object({
  widget: z.literal('collapse'),
  title: NonEmpty,
  open: z.boolean().default(false),
  children: Children,
})

/** Agents habitually write `"type"` (the Block Kit / Adaptive Cards convention) for the node kind,
 * so it is accepted as an alias for `"widget"` on every node. */
function aliasType(raw: unknown): unknown {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw) || 'widget' in raw) return raw
  const { type, ...rest } = raw as Record<string, unknown>
  return typeof type === 'string' ? { widget: type, ...rest } : raw
}

const Node: z.ZodType<WidgetSpec, unknown> = z.preprocess(
  aliasType,
  z
    .discriminatedUnion('widget', [
      Chart,
      Stat,
      Tickets,
      Compare,
      Audio,
      Video,
      Gallery,
      Model,
      Files,
      AvatarEditor,
      Diagram,
      Recipe,
      TextNode,
      Rows,
      Badge,
      Divider,
      Diff,
      Emails,
      Pr,
      Button,
      Link,
      ImageNode,
      Table,
      Progress,
      List,
      Callout,
      Code,
      Quote,
      Avatar,
      Timeline,
      Input,
      Stack,
      Card,
      Grid,
      Tabs,
      Collapse,
    ])
    .transform(finish),
)

/** Rules spanning several fields, which zod's discriminated union members can't carry themselves. */
function finish(node: WidgetSpec, ctx: z.RefinementCtx): WidgetSpec {
  const reject = (message: string): never => {
    ctx.addIssue({ code: 'custom', message })
    return z.NEVER
  }
  if (
    node.widget === 'button' &&
    [node.url, node.reply, node.action].filter((v) => v !== undefined).length !== 1
  )
    return reject('a button needs exactly one of url, reply or action')
  if (node.widget === 'button' && node.agent !== undefined && node.reply === undefined)
    return reject("a button's agent goes with its reply")
  if (node.widget === 'table' && node.rows.some((row) => row.length !== node.columns.length))
    return reject('every table row needs one cell per column')
  if (node.widget === 'progress')
    return { ...node, value: Math.min(Math.max(node.value, 0), node.max) }
  return node
}

export type Series = z.infer<typeof Series>
export type ChartSpec = z.infer<typeof Chart>
export type StatSpec = z.infer<typeof Stat>
export type TicketSpec = z.infer<typeof Ticket>
export type TicketsSpec = z.infer<typeof Tickets>
export type CompareSpec = z.infer<typeof Compare>
export type AudioSpec = z.infer<typeof Audio>
export type VideoSpec = z.infer<typeof Video>
export type GallerySpec = z.infer<typeof Gallery>
export type ModelSpec = z.infer<typeof Model>
export type FilesSpec = z.infer<typeof Files>
export type AvatarEditorSpec = z.infer<typeof AvatarEditor>
export type DiagramSpec = z.infer<typeof Diagram>
export type RecipeIngredient = z.infer<typeof RecipeIngredient>
export type RecipeSpec = z.infer<typeof Recipe>
export type TextSpec = z.infer<typeof TextNode>
export type RowsSpec = z.infer<typeof Rows>
export type BadgeSpec = z.infer<typeof Badge>
export type DividerSpec = z.infer<typeof Divider>
export type DiffSpec = z.infer<typeof Diff>
export type EmailSpec = z.infer<typeof Email>
export type EmailsSpec = z.infer<typeof Emails>
export type PrSpec = z.infer<typeof Pr>
export type ButtonSpec = z.infer<typeof Button>
export type LinkSpec = z.infer<typeof Link>
export type ImageSpec = z.infer<typeof ImageNode>
export type TableColumn = z.infer<typeof TableColumn>
export type TableCell = z.infer<typeof TableCell>
export type TableCellIcon = (typeof TABLE_CELL_ICONS)[number]
export type TableSpec = z.infer<typeof Table>
export type ProgressSpec = z.infer<typeof Progress>
export type ListItem = z.infer<typeof ListItem>
export type ListSpec = z.infer<typeof List>
export type CalloutSpec = z.infer<typeof Callout>
export type CodeSpec = z.infer<typeof Code>
export type QuoteSpec = z.infer<typeof Quote>
export type AvatarSpec = z.infer<typeof Avatar>
export type TimelineEntry = z.infer<typeof TimelineEntry>
export type TimelineSpec = z.infer<typeof Timeline>
export type InputSpec = z.infer<typeof Input>
export type Tone = NonNullable<z.infer<typeof Tone>>

/** A widget tree as an embeddable schema: container depth is checked before zod descends. */
export const WidgetNode = z
  .unknown()
  .superRefine((raw, ctx) => {
    if (containerDepth(raw, MAX_DEPTH) > MAX_DEPTH)
      ctx.addIssue({ code: 'custom', message: `containers nest deeper than ${MAX_DEPTH}` })
  })
  .pipe(Node)

/** Container nesting depth of raw JSON, checked before zod so a hostile spec can't recurse deep. */
function containerDepth(node: unknown, limit: number): number {
  const children = childLists(node)
  if (children === null) return 0
  if (limit <= 0) return 1
  let deepest = 0
  for (const child of children) deepest = Math.max(deepest, containerDepth(child, limit - 1))
  return 1 + deepest
}

/** A raw node's children, or null for a leaf. A `tabs` node is one container level: every tab's
 * children sit one level below it. */
function childLists(node: unknown): unknown[] | null {
  if (typeof node !== 'object' || node === null) return null
  if ('children' in node && Array.isArray(node.children)) {
    const children: unknown[] = node.children
    return children
  }
  if ('tabs' in node && Array.isArray(node.tabs)) {
    const tabs: unknown[] = node.tabs
    return tabs.flatMap((tab): unknown[] =>
      typeof tab === 'object' && tab !== null && 'children' in tab && Array.isArray(tab.children)
        ? (tab.children as unknown[])
        : [],
    )
  }
  return null
}

/** Parses and validates a ```ui payload. Returns null on any malformed field so the transcript
 * can fall back to rendering the block as literal code. Static JSON never carries the OpenUI
 * runtime fields (button `action`, input `bind`/`value`): they are dropped before validation. */
export function parseWidget(text: string): WidgetSpec | null {
  let raw: unknown
  try {
    // The reviver's `this` is the object or array holding `key`.
    raw = JSON.parse(text, function (this: Record<string, unknown>, key: string, value: unknown) {
      if (key === 'action' || key === 'bind') return undefined
      const isInput = this['widget'] === 'input' || this['type'] === 'input'
      return key === 'value' && isInput ? undefined : value
    })
  } catch {
    return null
  }
  const result = WidgetNode.safeParse(raw)
  return result.success ? result.data : null
}
