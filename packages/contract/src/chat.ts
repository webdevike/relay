import { z } from 'zod'
import {
  BgJobSchema,
  ChatMessageSchema,
  DialogSchema,
  GoalSchema,
  ModelInfoSchema,
  SessionMetaSchema,
  SubagentSchema,
} from '@evaos/chat-core/message'
import { CHAT_STATUSES } from '@evaos/chat-core/status'

// Chat channels: transcript (01-03) and the live session (01-05).
export const PaneIdSchema = z.string().regex(/^[a-z0-9-]{1,32}$/)

export const SessionIdSchema = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/)
export const ChatStatusSchema = z.enum(CHAT_STATUSES)
export const ApprovalSchema = z.enum(['yolo', 'write', 'always-ask'])
export const ProfileSchema = z.enum(['personal', 'work'])
export const HarnessSchema = z.enum(['omp', 'claude'])
const AbsPathSchema = z.string().min(1).startsWith('/')

/** A chat omp runs outside this app, driven through Relay; `job` when Eva's job launcher started it. */
export const AwaySchema = z.object({ job: z.boolean() }).strict()
/** base64 of at most 20 MB is about 26.7M characters. */
export const PromptImageSchema = z
  .object({
    mimeType: z.enum(['image/png', 'image/jpeg', 'image/gif', 'image/webp']),
    data: z.string().max(28_000_000),
  })
  .strict()

/** Who a chat belongs to, from its first prompt (native chat.rs agent_for_prompt). */
export const ChatAgentSchema = z.enum(['Eva', 'Eren', 'Elysia', 'Jobs'])
export type ChatAgent = z.infer<typeof ChatAgentSchema>

/** The work a chat is on: a work-item key, the checkout's branch, and the ledger's PR number. */
export const ChatWorkSchema = z.object({
  key: z.string().nullable(),
  branch: z.string().nullable(),
  pr: z.number().int().positive().nullable(),
})

/**
 * The assistant that started a chat (it is in `work/eva/agents/<agent>/sessions.json`, e.g. an
 * auto-work session): the chat lives under that assistant, not in the Chats list. `closed` once
 * the assistant's job no longer needs it (the entry's `closedAt`); the transcript stays.
 */
export const ChatOwnerSchema = z.object({ agent: z.string(), closed: z.boolean() })
export type ChatOwner = z.infer<typeof ChatOwnerSchema>

export const ChatRowSchema = z.object({
  id: z.string(),
  file: z.string(),
  title: z.string(),
  mtimeMs: z.number(),
  archived: z.boolean(),
  pinned: z.boolean(),
  running: z.boolean(),
  status: ChatStatusSchema.nullable(),
  agent: ChatAgentSchema,
  /** Workspace from the paths the session's tool calls touched (native worked_in), or null. */
  workedIn: z.string().nullable(),
  work: ChatWorkSchema.nullable(),
  /** Last model the session used, for the hover card. */
  model: z.string().nullable(),
  /** Open background jobs (native "Monitoring" when > 0). */
  jobs: z.number().int().nonnegative(),
  /** The last reply stopped on an error or abort. */
  failed: z.boolean(),
  /** Native return time (order.rs): the latest idle/blocked/ended transition, else creation. */
  returnedMs: z.number(),
  openedMs: z.number().nullable(),
  /** When Isaac last unsettled it. */
  keptMs: z.number().nullable(),
  snoozedUntilMs: z.number().nullable(),
  /** Set when a snooze ran out and the chat has not been opened since. */
  wokeMs: z.number().nullable(),
  /** Start of the current run while working, for "Working 16s". */
  startedMs: z.number().nullable(),
  /** The assistant that started it, else null (Isaac's own chat). */
  owner: ChatOwnerSchema.nullable(),
  /** "Codex" or "Claude Code" when another harness runs the session; absent for omp. */
  harness: z.string().optional(),
})
export const ChatPrefsSchema = z.object({
  chat_categories: z.array(z.string()),
  chat_group_order: z.array(z.string()),
  chat_assignments: z.record(SessionIdSchema, z.string().max(120)),
  collapsed_groups: z.array(z.string()),
  chat_agent: ChatAgentSchema,
})
/** Every chat main lists (main only: the renderer gets a ChatListView and patches). */
export const ChatListSchema = z.object({
  rows: z.array(ChatRowSchema),
  prefs: ChatPrefsSchema,
  error: z.string().nullable(),
})

/** Counts over every chat, loaded or not: the agent tabs and the Settled fold. */
export const ChatCountsSchema = z.object({
  /** Isaac's own chats (no owner) by agent, settled too. */
  agents: z.record(z.string(), z.number().int().nonnegative()),
  /** Of those, the archived ones by agent. */
  archived: z.record(z.string(), z.number().int().nonnegative()),
})

/**
 * What the renderer holds of the chat list: every chat that is not settled away (unsettled, pinned,
 * running, waiting on Isaac, or in a tab), plus the newest `archived` settled chats of the chosen
 * agent. Older settled chats load on scroll and through `chat.search`. `version` is the base the
 * next `chat.listChanged` patch applies to.
 */
export const ChatListViewSchema = ChatListSchema.extend({
  version: z.number().int().nonnegative(),
  counts: ChatCountsSchema,
  /** How many archived chats of the chosen agent this view holds at most. */
  archivedLimit: z.number().int().nonnegative(),
})

/**
 * The change since view `base`: rows added or changed, ids that left the view, and prefs or
 * counts when they changed (null: as before). Main sends none when nothing the view shows changed.
 */
export const ChatListPatchSchema = z.object({
  base: z.number().int().nonnegative(),
  version: z.number().int().positive(),
  upserts: z.array(ChatRowSchema),
  removed: z.array(z.string()),
  prefs: ChatPrefsSchema.nullable(),
  counts: ChatCountsSchema.nullable(),
  error: z.string().nullable(),
})

export const DialogResponseSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('select'), value: z.string().max(2000) }),
  z.object({ kind: z.literal('confirm'), confirmed: z.boolean() }),
  z.object({ kind: z.literal('text'), value: z.string().max(200_000) }),
  z.object({
    kind: z.literal('ask'),
    answers: z.array(
      z.union([
        z.object({ id: z.string().max(128), picked: z.array(z.string().max(2000)) }),
        z.object({ id: z.string().max(128), typed: z.string().max(200_000) }),
      ]),
    ),
  }),
  z.object({
    kind: z.literal('form'),
    data: z.record(
      z.string().max(256),
      z.union([z.string().max(200_000), z.array(z.string().max(2000)).max(500)]),
    ),
  }),
  z.object({ kind: z.literal('cancel') }),
])

/** Launch strings end up in omp's argv: no leading `-`, so they can never read as another flag. */
const LaunchTokenSchema = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9._:/@+-]*$/)

/** One `/` menu entry from omp's `get_available_commands`. */
export interface SlashCommandShape {
  name: string
  description: string
  hint: string | null
  subcommands: SlashCommandShape[]
}
export const SlashCommandSchema: z.ZodType<SlashCommandShape> = z.lazy(() =>
  z.object({
    name: z.string().max(200),
    description: z.string().max(400),
    hint: z.string().max(400).nullable(),
    subcommands: z.array(SlashCommandSchema),
  }),
)

export const LaunchPatchSchema = z
  .object({
    model: z.object({
      provider: LaunchTokenSchema.max(120),
      modelId: LaunchTokenSchema.max(200),
    }),
    thinking: LaunchTokenSchema.max(32),
    approval: ApprovalSchema,
    profile: ProfileSchema.nullable(),
    fast: z.boolean(),
  })
  .partial()
  .strict()

export const LaunchStateSchema = z.object({
  approval: ApprovalSchema,
  profile: ProfileSchema.nullable(),
  model: z.tuple([z.string(), z.string()]).nullable(),
  thinking: z.string().nullable(),
  fast: z.boolean(),
  unsent: z.boolean(),
  harness: HarnessSchema,
  imagesAllowed: z.boolean(),
})

export const ExtrasSchema = z.object({
  paneId: PaneIdSchema,
  running: z.boolean(),
  subagents: z.array(SubagentSchema),
  jobs: z.array(BgJobSchema),
})

export type ChatList = z.infer<typeof ChatListSchema>
export type ChatListView = z.infer<typeof ChatListViewSchema>
export type ChatListPatch = z.infer<typeof ChatListPatchSchema>
export type ChatCounts = z.infer<typeof ChatCountsSchema>
export type ChatRow = z.infer<typeof ChatRowSchema>
export type ChatPrefs = z.infer<typeof ChatPrefsSchema>
export type DialogResponse = z.infer<typeof DialogResponseSchema>
export type LaunchState = z.infer<typeof LaunchStateSchema>
export type LaunchPatch = z.infer<typeof LaunchPatchSchema>
export type Extras = z.infer<typeof ExtrasSchema>

export const chatInvoke = {
  'chat.listSessions': {
    input: z.object({}).strict(),
    output: z.object({
      sessions: z.array(z.object({ file: z.string(), title: z.string(), mtimeMs: z.number() })),
    }),
  },
  'chat.open': {
    input: z
      .object({
        paneId: PaneIdSchema,
        file: z.string().min(1).startsWith('/'),
      })
      .strict(),
    output: z.object({
      title: z.string(),
      messages: z.array(ChatMessageSchema),
      meta: SessionMetaSchema,
      owner: PaneIdSchema.nullable().optional(),
    }),
  },
  /**
   * A subagent transcript inside a session's folder, or the transcript of a session an assistant
   * registered (`chat.ownedSession`), read only (no pane, no process).
   */
  'chat.readSubagent': {
    input: z.object({ file: AbsPathSchema.endsWith('.jsonl') }).strict(),
    output: z.object({ title: z.string(), messages: z.array(ChatMessageSchema) }),
  },
  /** When a transcript read by `chat.readSubagent` last changed: a cheap poll for a live view. */
  'chat.statSubagent': {
    input: z.object({ file: AbsPathSchema.endsWith('.jsonl') }).strict(),
    output: z.object({ mtimeMs: z.number(), size: z.number() }),
  },
  /**
   * The transcript of an omp session an assistant started (its sessions.json), by omp session id,
   * wherever its folder is; null when no assistant registered it.
   */
  'chat.ownedSession': {
    input: z.object({ session: SessionIdSchema }).strict(),
    output: z
      .object({ file: AbsPathSchema.endsWith('.jsonl'), title: z.string(), closed: z.boolean() })
      .nullable(),
  },
  'chat.send': {
    input: z
      .object({
        paneId: PaneIdSchema,
        text: z.string().max(200_000),
        images: z.array(PromptImageSchema).max(8).optional(),
        force: z.boolean().optional(),
        /** The composer's modes away from their default (`@evaos/chat-core/modes`), for the surface tag. */
        modes: z.record(z.string().max(32), z.string().max(32)).optional(),
      })
      .strict()
      .refine((v) => v.text.trim() !== '' || (v.images?.length ?? 0) > 0, {
        message: 'text or images required',
      }),
    output: z.object({ accepted: z.literal(true) }),
  },
  'chat.abort': {
    input: z.object({ paneId: PaneIdSchema }).strict(),
    output: z.object({ sent: z.boolean() }),
  },
  'chat.close': {
    input: z.object({ paneId: PaneIdSchema }).strict(),
    output: z.object({
      exit: z
        .object({
          code: z.number().nullable(),
          signal: z.string().nullable(),
          timedOut: z.boolean(),
        })
        .nullable(),
    }),
  },
  /**
   * A pane that went away (a tool pane's chat tab closed): main forgets it. Its omp, if it ran
   * one, has stdin closed; a session Relay runs stops being followed for it.
   */
  'chat.drop': {
    input: z.object({ paneId: PaneIdSchema }).strict(),
    output: z.object({}),
  },
  'chat.snapshot': {
    input: z.object({ paneId: PaneIdSchema }).strict(),
    // A resync replaces the pane wholesale, so the snapshot carries every field a meta op can.
    output: z.object({
      seq: z.number().int().nonnegative(),
      messages: z.array(ChatMessageSchema),
      meta: SessionMetaSchema,
      running: z.boolean(),
      connected: z.boolean(),
      error: z.string().nullable(),
      dialog: DialogSchema.nullable().optional(),
      goal: GoalSchema.nullable().optional(),
      handingOff: z.boolean().optional(),
      sessionFile: z.string().nullable().optional(),
      away: AwaySchema.nullable().optional(),
      title: z.string().optional(),
    }),
  },
  /**
   * The renderer's view of the list (ChatListView), and the window later patches keep current:
   * `archived` settled chats of the chosen agent (default a first page), and the chats in `keep`
   * (session files in tabs) whatever their state.
   */
  'chat.list': {
    input: z
      .object({
        archived: z.number().int().nonnegative().max(10_000).optional(),
        keep: z.array(z.string().max(4096)).max(1000).optional(),
      })
      .strict(),
    output: ChatListViewSchema,
  },
  /**
   * Chats whose title holds `query` (any case), or whose session id or file it is, newest first,
   * across every chat main knows (the renderer holds only a window of them). With `agent`: only
   * Isaac's own chats (no owner) of that agent, as the chat list shows them.
   */
  'chat.search': {
    input: z
      .object({
        query: z.string().min(1).max(200),
        limit: z.number().int().positive().max(1000).optional(),
        agent: ChatAgentSchema.optional(),
      })
      .strict(),
    output: z.object({ rows: z.array(ChatRowSchema), more: z.boolean() }),
  },
  'chat.setCollapsed': {
    input: z.object({ groups: z.array(z.string().max(120)).max(200) }).strict(),
    output: z.object({ saved: z.literal(true) }),
  },
  'chat.setCategories': {
    input: z
      .object({
        chat_categories: ChatPrefsSchema.shape.chat_categories,
        chat_group_order: ChatPrefsSchema.shape.chat_group_order,
        chat_assignments: ChatPrefsSchema.shape.chat_assignments,
      })
      .strict(),
    output: z.object({ saved: z.literal(true) }),
  },
  'chat.archive': {
    input: z.object({ id: SessionIdSchema, archived: z.boolean() }).strict(),
    output: z.object({ archived: z.array(SessionIdSchema) }),
  },
  'chat.pin': {
    input: z.object({ id: SessionIdSchema, pinned: z.boolean() }).strict(),
    output: z.object({ pins: z.array(SessionIdSchema) }),
  },
  'chat.setAgent': {
    input: z.object({ agent: ChatAgentSchema }).strict(),
    output: z.object({ saved: z.literal(true) }),
  },
  'chat.markRead': {
    input: z.object({ id: SessionIdSchema }).strict(),
    output: z.object({ saved: z.literal(true) }),
  },
  'chat.snooze': {
    input: z
      .object({ id: SessionIdSchema, untilMs: z.number().int().positive().nullable() })
      .strict(),
    output: z.object({ saved: z.literal(true) }),
  },
  'chat.rename': {
    input: z.object({ file: AbsPathSchema, name: z.string().trim().min(1).max(200) }).strict(),
    output: z.object({ title: z.string(), via: z.enum(['rpc', 'resume', 'relay']) }),
  },
  'chat.delete': {
    input: z.object({ file: AbsPathSchema }).strict(),
    output: z.object({ deleted: z.literal(true) }),
  },
  'chat.openDraft': {
    input: z.object({ paneId: PaneIdSchema }).strict(),
    output: z.object({ meta: SessionMetaSchema, harness: HarnessSchema }),
  },
  'chat.answerUi': {
    input: z
      .object({ paneId: PaneIdSchema, id: z.string().max(128), response: DialogResponseSchema })
      .strict(),
    output: z.object({ sent: z.boolean() }),
  },
  /** The goal strip's buttons: omp's RPC `goal` command; `sent` is false without a local omp. */
  'chat.goal': {
    input: z.object({ paneId: PaneIdSchema, op: z.enum(['pause', 'resume', 'drop']) }).strict(),
    output: z.object({ sent: z.boolean() }),
  },
  'chat.models': {
    input: z.object({}).strict(),
    /** omp's `defaultThinkingLevel` (what a new chat gets), or null when unset. */
    output: z.object({ models: z.array(ModelInfoSchema), thinking: z.string().nullable() }),
  },
  'chat.commands': {
    input: z.object({}).strict(),
    output: z.object({ commands: z.array(SlashCommandSchema) }),
  },
  'chat.launchState': {
    input: z.object({ paneId: PaneIdSchema }).strict(),
    output: LaunchStateSchema,
  },
  'chat.setLaunch': {
    input: z.object({ paneId: PaneIdSchema, patch: LaunchPatchSchema }).strict(),
    output: LaunchStateSchema,
  },
  'chat.readImage': {
    input: z.object({ token: z.string().regex(/^blob:sha256:[a-f0-9]{64}$/) }).strict(),
    output: z.object({
      dataUrl: z.string(),
      width: z.number().nullable(),
      height: z.number().nullable(),
    }),
  },
  'chat.harnessStatus': {
    input: z.object({}).strict(),
    output: z.object({ omp: z.boolean(), claude: z.boolean() }),
  },
} as const

export const MetaPatchSchema = z
  .object({
    running: z.boolean(),
    connected: z.boolean(),
    error: z.string().nullable(),
    notice: z.string().nullable(),
    model: z.tuple([z.string(), z.string()]).nullable(),
    contextTokens: z.number().nullable(),
    contextWindow: z.number().nullable(),
    thinking: z.string().nullable(),
    dialog: DialogSchema.nullable(),
    goal: GoalSchema.nullable(),
    handingOff: z.boolean(),
    sessionFile: z.string().nullable(),
    away: AwaySchema.nullable(),
    title: z.string(),
  })
  .partial()

export const OpSchema = z.discriminatedUnion('op', [
  z.object({
    op: z.literal('upsert'),
    message: ChatMessageSchema,
    at: z.number().int().optional(),
  }),
  z.object({ op: z.literal('remove'), id: z.string() }),
  z.object({ op: z.literal('meta'), patch: MetaPatchSchema }),
])
export const BatchSchema = z.object({
  paneId: PaneIdSchema,
  seq: z.number().int().positive(),
  ops: z.array(OpSchema),
})
export type Batch = z.infer<typeof BatchSchema>
export type Op = z.infer<typeof OpSchema>

export const chatEvents = {
  'chat.batch': BatchSchema,
  'chat.listChanged': ChatListPatchSchema,
  'chat.extras': ExtrasSchema,
  /** A desktop notification was clicked: show this chat. */
  'chat.openRequested': z.object({ file: z.string() }),
} as const
