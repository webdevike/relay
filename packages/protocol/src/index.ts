/**
 * Relay wire protocol, v1.
 *
 * One WebSocket per phone<->Mac connection. Every frame is a UTF-8 JSON text frame with a `t`
 * discriminator. The Mac is authoritative for all stateful data; the phone keeps a cache so the
 * UI is immediate, then overwrites it with the Mac's snapshot on every (re)connect.
 *
 * Three traffic classes, never mixed:
 *  - handshake   hello / challenge / auth / pair.* / welcome. Ordered, one in flight.
 *  - ephemeral   `input` batches, `call.*` and `live.*` frames. Fire-and-forget. Dropped when not
 *                connected, never queued.
 *  - reliable    `cmd` with a client-generated id, answered by exactly one `ack`. The phone
 *                retries un-acked cmds on reconnect; the Mac dedups by id.
 *  - state       Mac -> phone snapshots and deltas with a monotonically increasing `rev` per
 *                topic. A gap (`rev !== known + 1`) means the phone re-requests the snapshot.
 *
 * The Swift mirror lives in apps/mac/Sources/RelayProtocol and is conformance-tested against
 * packages/protocol/fixtures. Change both or neither.
 */
import { z } from "zod";
import { untagged } from "./surface";
import { WidgetNode } from "./widget";
import { MAX_LIVE_OPENUI } from "./openui/live";
import {
  Artifact,
  ArtifactAction,
  ArtifactActor,
  ArtifactTab,
  ArtifactThread,
  MAX_ARTIFACTS,
  MAX_ARTIFACT_TABS,
} from "./artifacts";
import {
  StudioJob,
  StudioLibrary,
  StudioOp,
  StudioResult,
  StudioRid,
  StudioSegments,
  StudioState,
} from "./studio";
import { MeetingsClientFrames, MeetingsServerFrames } from "./meetings";
import { RoomsClientFrames, RoomsServerFrames } from "./rooms";
import { WorkspaceClientFrames, WorkspaceServerFrames } from "./workspace";
import { CanvasFilesClientFrames, CanvasFilesServerFrames } from "./canvas-files";
import { VaultClientFrames, VaultServerFrames } from "./vault";
import { TicketsClientFrames, TicketsServerFrames } from "./tickets";
import { AstraItem, ReviewQueue, ReviewsOp, ReviewsResult, ReviewsRid } from "./reviews";
import { ActivityItem, MAX_ACTIVITY } from "./activity";
import { StatsSnapshot } from "./stats";
import { TurnWork, TurnWorkDetail } from "./turn-work";

export const PROTOCOL_VERSION = 1 as const;
export const BONJOUR_SERVICE_TYPE = "_relay._tcp" as const;
export const WS_PATH = "/relay" as const;
/**
 * The host's VNC bridge: a binary WebSocket (subprotocol `binary`, websockify semantics) piped to
 * the Mac's own Screen Sharing server on 127.0.0.1:5900. Opened as `VNC_PATH?ticket=<ticket>` with
 * a ticket from `vnc.open`; anything else is refused with 401.
 */
export const VNC_PATH = "/vnc" as const;
export const VNC_SUBPROTOCOL = "binary" as const;
/** A `vnc.ticket` opens one bridge within this long of being issued, and only once. */
export const VNC_TICKET_TTL_MS = 30_000;

// ---------------------------------------------------------------------------------------------
// Shared value types
// ---------------------------------------------------------------------------------------------

const ms = z.number().finite();
const nonEmpty = z.string().min(1);

export const AgentStatus = z.enum(["working", "waiting", "needs_permission", "idle", "ended"]);
export type AgentStatus = z.infer<typeof AgentStatus>;

/**
 * Registry id of one of the host's long-lived assistant threads (e.g. "astra", "nova"). Requests
 * that omit it address the registry's first agent, which is what older phone builds expect.
 */
export const AssistantAgentId = z.string().regex(/^[a-z][a-z0-9-]*$/);
export type AssistantAgentId = z.infer<typeof AssistantAgentId>;

/** The GPT-Live voices an assistant's live calls can speak in (the registry's `liveVoice`). */
export const LIVE_VOICES = [
  "marin",
  "cedar",
  "coral",
  "sage",
  "ash",
  "verse",
  "alloy",
  "ballad",
  "echo",
  "shimmer",
] as const;
export const LiveVoice = z.enum(LIVE_VOICES);
export type LiveVoice = z.infer<typeof LiveVoice>;
/** The voice a live call speaks in when the registry names none and the host sets no `$RELAY_LIVE_VOICE`. */
export const DEFAULT_LIVE_VOICE: LiveVoice = "marin";

/** The omp profile a session runs on and the email it is signed in with. */
export const AgentAccount = z.object({
  /** `OMP_PROFILE` ("personal", "work"), or "current" for omp's unprofiled default. */
  profile: nonEmpty,
  email: nonEmpty.optional(),
});
export type AgentAccount = z.infer<typeof AgentAccount>;

/**
 * What a session shows for its account: "Personal · <email>" or "Work · <email>". The current
 * profile is Isaac's work login, so anything but "personal" reads as Work.
 */
export function accountLabel(account: AgentAccount): string {
  const kind = account.profile === "personal" ? "Personal" : "Work";
  return account.email === undefined ? kind : `${kind} · ${account.email}`;
}

/** Where a background job stands: still running, or how it ended. */
export const AgentBackgroundJobState = z.enum(["running", "done", "failed", "cancelled"]);
export type AgentBackgroundJobState = z.infer<typeof AgentBackgroundJobState>;

/**
 * Async work a session started and left running while it carries on: omp's `bg_N` bash commands
 * and eval cells. Subagents are not listed here; they are sessions of their own (`parentId`).
 */
export const AgentBackgroundJob = z.object({
  /** omp's job id (`bg_3`). */
  id: nonEmpty,
  /** omp's job type (`bash`, `eval`). */
  type: nonEmpty,
  /** What it runs: the command, the cell's title or first line, else the id. */
  label: nonEmpty,
  state: AgentBackgroundJobState,
  startedAt: ms,
});
export type AgentBackgroundJob = z.infer<typeof AgentBackgroundJob>;

/**
 * The session's goal (omp's goal mode: a persistent objective it keeps working toward), while it
 * is active or paused. A goal that was met or dropped is gone.
 */
export const AgentGoal = z.object({
  objective: nonEmpty,
  /** Set aside with `/goal pause`; `/goal resume` picks it up again. */
  paused: z.boolean(),
  /** Tokens spent on it so far. */
  tokensUsed: z.number().int().nonnegative(),
});
export type AgentGoal = z.infer<typeof AgentGoal>;

/** Provider-independent view of one coding-agent session. */
export const AgentSession = z.object({
  id: nonEmpty,
  provider: nonEmpty, // "claude-code" in v1; open string so new providers need no schema change
  title: nonEmpty, // usually the project directory name
  projectPath: nonEmpty,
  status: AgentStatus,
  /** Optional short human string for status (e.g. the tool awaiting permission). */
  statusDetail: z.string().optional(),
  /** One line describing the most recent thing that happened. */
  lastActivity: z.string(),
  lastActivityAt: ms, // unix epoch ms
  /** Whether the Mac knows how to deliver a reply into this session. */
  canRespond: z.boolean(),
  /** Display name of the model the session is currently using, when the provider reports it. */
  model: z.string().optional(),
  /** Company behind `model` (e.g. "anthropic"), when the provider reports it. */
  modelVendor: z.string().optional(),
  /** Current thinking level selector (e.g. "off", "low", "high"), when the provider reports it. */
  thinkingLevel: z.string().optional(),
  /** Share of the model's context window in use, 0..1, when the provider reports it. */
  contextUsed: z.number().min(0).max(1).optional(),
  /**
   * The omp account the session runs on: its profile (`OMP_PROFILE`, "current" when unset) and
   * the email that profile is signed in with, when known. Absent from providers without accounts.
   */
  account: AgentAccount.optional(),
  /**
   * Hand-started, a run the host's job launcher scheduled, or one of the host's long-lived
   * assistant threads (hidden from inbox lists, read through `assistant.get`). Absent on older
   * hosts, which only ever had manual sessions.
   */
  kind: z.enum(["manual", "job", "assistant"]).optional(),
  /** The registry id of the assistant this session runs; present exactly when `kind` is "assistant". */
  assistant: AssistantAgentId.optional(),
  /** The scheduled job this session is a run of; present exactly when `kind` is "job". */
  job: z.object({ name: nonEmpty, runId: nonEmpty }).optional(),
  /**
   * The registry id of the assistant that started this session for its own work (Astra's
   * `<KEY> auto-work`, launched with `RELAY_OWNER=<id>`). Phones list it under that assistant's
   * thread, not in the inbox. Absent on Isaac's own sessions and from older hosts.
   */
  owner: AssistantAgentId.optional(),
  /**
   * Set on a subagent: the id of the session that spawned it. Phones list subagents under their
   * parent rather than in the inbox. Absent on top-level sessions and from older hosts.
   */
  parentId: nonEmpty.optional(),
  /**
   * The session's background jobs: every running one, plus ones that ended within the last minute
   * so the phone can show how they finished. Absent when there are none and from older hosts.
   */
  backgroundJobs: z.array(AgentBackgroundJob).optional(),
  /**
   * True while the session summarizes itself and compacts in place: a `/handoff` is running or
   * omp started compacting on its own. Absent otherwise and from older hosts.
   */
  handingOff: z.boolean().optional(),
  /** The session's goal while active or paused; absent when it has none and from older hosts. */
  goal: AgentGoal.optional(),
  /**
   * The transcript omp writes now (absolute path on the host), once omp reported one. Not always
   * named after `id`: a resumed omp can write a new file (its header's `parentSession` is the old
   * id) and keep reporting the old id. Absent from older hosts.
   */
  sessionFile: z.string().optional(),
});
export type AgentSession = z.infer<typeof AgentSession>;

/**
 * A model the session could switch to, with the thinking levels it accepts. The host lists
 * these grouped by vendor, newest revision first within each vendor.
 */
export const AgentModel = z.object({
  provider: nonEmpty,
  id: nonEmpty,
  name: nonEmpty,
  /** Company behind the model (e.g. "anthropic"), which may differ from the hosting provider. */
  vendor: nonEmpty,
  thinkingLevels: z.array(nonEmpty),
  /** Context window in tokens, when the model's catalog entry states one (older hosts omit it). */
  contextWindow: z.number().int().positive().optional(),
});
export type AgentModel = z.infer<typeof AgentModel>;

/**
 * Something the session can be pointed at from the wheel: an authored skill or a slash command.
 * `command` is exactly what the host puts before the dictation: the slash token, plus the
 * subcommand word when the text belongs to one (`/goal set`). `takesText` false means the command
 * is complete on its own and is sent as soon as it is picked.
 */
export const AgentSkillChoice = z.object({
  name: nonEmpty,
  description: z.string(),
  command: nonEmpty.regex(/^\/\S+( \S+)*$/),
  takesText: z.boolean(),
  /** What the command expects after it (`[focus instructions]`, `<objective>`), when it says. */
  hint: z.string().optional(),
});
export type AgentSkillChoice = z.infer<typeof AgentSkillChoice>;

/** A wheel entry; with `choices`, it opens a second ring of subcommands (`/goal` → set, show, pause...). */
export const AgentSkill = AgentSkillChoice.extend({
  choices: z.array(AgentSkillChoice).optional(),
});
export type AgentSkill = z.infer<typeof AgentSkill>;

/** What a session can be switched to or pointed at; answered per `agent.options` request. */
export const AgentOptions = z.object({
  models: z.array(AgentModel),
  skills: z.array(AgentSkill),
});
export type AgentOptions = z.infer<typeof AgentOptions>;

/** One selectable answer in an ask question: a label, with optional help and a rich preview. */
export const AgentAskOption = z.object({
  label: nonEmpty,
  description: z.string().optional(),
  preview: z.string().optional(),
});
export type AgentAskOption = z.infer<typeof AgentAskOption>;

/** One question omp's `ask` tool poses: a prompt and its options, single- or multi-select. */
export const AgentAskQuestion = z.object({
  id: nonEmpty,
  question: nonEmpty,
  header: z.string().optional(),
  options: z.array(AgentAskOption).min(1),
  multi: z.boolean().optional(),
  /** Index of the option the agent recommends, if any. */
  recommended: z.number().int().nonnegative().optional(),
});
export type AgentAskQuestion = z.infer<typeof AgentAskQuestion>;

/** A pending choice the session is blocked on; the phone renders it and answers with `agent.ask.answer`. */
export const AgentAsk = z.object({
  id: nonEmpty,
  questions: z.array(AgentAskQuestion).min(1),
});
export type AgentAsk = z.infer<typeof AgentAsk>;

/**
 * A tool call omp is blocked on until it is approved or denied. `id` is omp's tool call id;
 * `command` is what omp's own approval prompt shows, verbatim (the shell command for `bash`).
 * When `requiresBiometric` is set the call matches a destructive pattern (force push, `rm -rf`,
 * deploy, prod writes): a phone must have Face ID confirmed before it sends `agent.approve`, and
 * must never offer "always allow" for it. `destructive` names the pattern, for display.
 */
export const AgentApproval = z.object({
  id: nonEmpty,
  toolName: nonEmpty,
  command: z.string(),
  reason: z.string().optional(),
  destructive: nonEmpty.optional(),
  requiresBiometric: z.boolean(),
});
export type AgentApproval = z.infer<typeof AgentApproval>;

/**
 * How the person approving was confirmed. `biometric`: Face ID or Touch ID on the device sending
 * the command. `desktop`: they are at the host's own screen, looking at the command (EvaOS).
 * An approval with `requiresBiometric` is refused without one of them.
 */
export const ApprovalConfirmation = z.enum(["biometric", "desktop"]);
export type ApprovalConfirmation = z.infer<typeof ApprovalConfirmation>;

/**
 * The device id EvaOS pairs with: the escalation engine that decides what reaches the phone. The
 * host suppresses its own "session is waiting" pushes while this device is connected, because the
 * engine already applies the away, 45 s, quiet hours, habit break and rate-limit rules.
 */
export const ESCALATOR_DEVICE_ID = "evaos" as const;

/**
 * Notification categories the phone registers at launch and the host names in an inbox push, so a
 * lock-screen notification carries its actions. A destructive approval gets its own category: its
 * Approve opens the app for Face ID instead of acting from the lock screen.
 */
export const INBOX_CATEGORY = {
  approval: "relay.approval",
  approvalBiometric: "relay.approval.biometric",
  ask: "relay.ask",
} as const;

const InboxItemBase = {
  /** `approval:<approval id>` or `ask:<ask id>` for the two actionable kinds, so the host can name them from a command. */
  id: nonEmpty,
  sessionId: nonEmpty.optional(),
  title: z.string(),
  /** What it is about, verbatim for an agent's question. */
  body: z.string(),
  /** When it began waiting on the Mac, epoch ms. */
  at: ms,
  /** Other items folded into this one's notification ("+1 more"). */
  more: z.number().int().nonnegative().optional(),
  /** Deliver to a connected phone but do not push (a second blocked agent inside the fold window). */
  silent: z.boolean().optional(),
  /**
   * A digest, not something waiting on Isaac: pushed without a sound and without breaking through
   * Focus (`passive`), relayed to connected phones, and not kept to replay or withdraw.
   */
  passive: z.boolean().optional(),
};

/**
 * One thing waiting on Isaac. `approval` items carry omp's approval verbatim, with
 * `requiresBiometric` for destructive calls: Approve then needs Face ID on the phone. `ask` items
 * carry the question's options so a phone answers inline; an ask that has several questions or
 * free text only is an `alert`, answered by opening the app.
 */
export const InboxItem = z.discriminatedUnion("kind", [
  z.object({ ...InboxItemBase, kind: z.literal("approval"), approval: AgentApproval }),
  z.object({
    ...InboxItemBase,
    kind: z.literal("ask"),
    ask: z.object({
      id: nonEmpty,
      questionId: nonEmpty,
      question: z.string(),
      options: z.array(nonEmpty).min(1).max(4),
    }),
  }),
  z.object({ ...InboxItemBase, kind: z.literal("alert") }),
]);
export type InboxItem = z.infer<typeof InboxItem>;

/**
 * Where an item was settled: `mac` (EvaOS, the chat, the terminal) or `phone`. `answer` is the
 * short outcome for display ("Approved", "Denied", or the picked option).
 */
const InboxResolveFields = {
  id: nonEmpty,
  by: z.enum(["mac", "phone"]),
  answer: z.string().optional(),
};
export type InboxResolve = z.infer<z.ZodObject<typeof InboxResolveFields>>;

/** The phone's answer to one question: the chosen option labels, plus any typed input or note. */
export const AgentAskAnswer = z.object({
  id: nonEmpty,
  selectedOptions: z.array(z.string()),
  customInput: z.string().optional(),
  note: z.string().optional(),
});
export type AgentAskAnswer = z.infer<typeof AgentAskAnswer>;

/** Largest image payload (base64 length) one frame carries; a phone screenshot as JPEG is well under. */
export const MAX_IMAGE_BASE64 = 6 * 1024 * 1024;
export const MAX_REPLY_IMAGES = 4;

/** Image bytes crossing the wire: base64. WebP is what omp re-encodes attachments to. */
export const AgentImage = z.object({
  mimeType: z.enum(["image/jpeg", "image/png", "image/webp"]),
  data: z.string().min(1).max(MAX_IMAGE_BASE64),
});
export type AgentImage = z.infer<typeof AgentImage>;

// ---------------------------------------------------------------------------------------------
// Drops: a shared drop box between the phone and the host. The host owns the history (newest
// first, bounded); either side adds to it explicitly. Text and links ride the socket; image and
// file bytes are fetched over HTTP from the host at `Drop.file.path` on the relay port.
// ---------------------------------------------------------------------------------------------

export const MAX_DROPS = 100;
/** Longest text drop, in UTF-16 code units; anything bigger goes as a file. */
export const MAX_DROP_TEXT = 64 * 1024;
/** Longest username or password a sign-in command carries, in UTF-16 code units. */
export const MAX_SIGNIN_FIELD = 1024;
/** Largest blob the host keeps per drop, in bytes. */
export const MAX_DROP_BYTES = 50 * 1024 * 1024;

export const DropKind = z.enum(["text", "link", "image", "file"]);
export type DropKind = z.infer<typeof DropKind>;

export const DropOrigin = z.enum(["host", "phone"]);
export type DropOrigin = z.infer<typeof DropOrigin>;

export const DropFile = z.object({
  name: nonEmpty,
  mimeType: nonEmpty,
  /** Bytes on disk. */
  size: z.number().int().nonnegative(),
  /**
   * Path on the relay HTTP port, `/drops/<id>/<token>`; the token is unguessable and is the only
   * credential the fetch needs. Prefix it with `http://<host>:<port>` of the live connection.
   */
  path: nonEmpty,
  /** Display size: image pixels, or a video's frame with its rotation applied. */
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
  /** Video drops (`video/*` mimeType, kind `file`): length in ms, when the host could read it. */
  durationMs: z.number().int().nonnegative().optional(),
  /** Video drops: `<path>/poster`, a JPEG frame to show before playing (absent without ffmpeg). */
  poster: nonEmpty.optional(),
});
export type DropFile = z.infer<typeof DropFile>;

export const Drop = z.object({
  id: nonEmpty,
  kind: DropKind,
  origin: DropOrigin,
  createdAt: ms, // unix epoch ms
  /** One-line preview: the first line of text, the URL, or the file name. */
  title: nonEmpty,
  /** Full content for `text` and `link`; absent for `image` and `file`. */
  text: z.string().max(MAX_DROP_TEXT).optional(),
  /** Present for `image` and `file`; absent for `text` and `link`. */
  file: DropFile.optional(),
});
export type Drop = z.infer<typeof Drop>;

/**
 * An image attached to a transcript message. Only a reference travels with the transcript; the
 * bytes are fetched once per `id` with `agent.image` so a re-sent conversation stays small.
 */
export const AgentImageRef = z.object({
  id: nonEmpty,
  mimeType: AgentImage.shape.mimeType,
  width: z.number().int().positive().optional(),
  height: z.number().int().positive().optional(),
});
export type AgentImageRef = z.infer<typeof AgentImageRef>;

export const AgentMessageRole = z.enum(["user", "assistant", "tool", "system"]);
export type AgentMessageRole = z.infer<typeof AgentMessageRole>;

// ---------------------------------------------------------------------------------------------
// Live canvas: an omp session (any kind) takes the chat into a shared board room on the host.
// The room is a Yjs doc served at `/canvas/<slug>/ws?token=…`; the board JSON stays the record.
// The chat gets `CanvasEntry` rows: `start` (the Join card), one `turn` per exchange, `end`
// (the wrap-up summary). They live in the session file as `relay-canvas` custom messages.
// ---------------------------------------------------------------------------------------------

/** A board's file stem (EvaOS `board::valid_slug`). */
export const CanvasSlug = z.string().regex(/^[a-z0-9-]{1,80}$/);
export type CanvasSlug = z.infer<typeof CanvasSlug>;

/** The agent in a canvas room: the session's own name and color; `avatar` is a host path (`/canvas/avatar/<key>`). */
export const CanvasAgent = z.object({
  name: nonEmpty,
  color: z.string().regex(/^#[0-9a-fA-F]{6}$/),
  avatar: z.string().max(300).optional(),
});
export type CanvasAgent = z.infer<typeof CanvasAgent>;

/** One canvas row in a chat: `start` = Join card, `turn` = a note and the agent's answer, `end` = wrap-up summary. */
export const CanvasEntry = z.object({
  kind: z.enum(["start", "turn", "end"]),
  roomId: nonEmpty,
  slug: CanvasSlug,
  /** The board's title. */
  board: z.string().max(400),
  agent: CanvasAgent,
  /** `turn`: what the human said at the canvas. */
  human: z.object({ name: nonEmpty, text: z.string().max(20_000) }).optional(),
  /** `turn`: the agent's reply; `end`: the summary; `start`: the one-line purpose. */
  text: z.string().max(20_000).optional(),
});
export type CanvasEntry = z.infer<typeof CanvasEntry>;

/** A canvas room the host holds (live, or ended and still listed for its cards). */
export const CanvasRoomInfo = z.object({
  id: nonEmpty,
  slug: CanvasSlug,
  board: z.string().max(400),
  live: z.boolean(),
  agent: CanvasAgent,
  /** The chat the session came from: an omp session id and, for assistant threads, the assistant id. */
  chat: z.object({
    sessionId: z.string().optional(),
    assistant: z.string().optional(),
    title: z.string().max(400).optional(),
  }),
  /** Names of the humans in the room now. */
  humans: z.array(z.string().max(100)).max(50),
  startedAt: ms,
  endedAt: ms.optional(),
});
export type CanvasRoomInfo = z.infer<typeof CanvasRoomInfo>;

/** A canvas room's web client is opened with a token from `canvas.open`; it stays valid this long (reloads and reconnects reuse it). */
export const CANVAS_TOKEN_TTL_MS = 12 * 60 * 60 * 1000;

// ---------------------------------------------------------------------------------------------
// Guests: another assistant pops into an assistant's chat. The host's consult flow (`relay-linux
// assistant consult`) writes `GuestEntry` rows into the asking assistant's session file as
// `relay-guest` custom messages: the guest joined, said something, left, or took the question
// away as work (a card; each state change is a new row with the same `work.id`, and clients
// show one row per piece of work: the latest state, where it started). Phones draw guest rows
// only from a host with ASSISTANT_GUESTS_FEATURE; older phones get the `status` and `card` rows.
// ---------------------------------------------------------------------------------------------

export const ASSISTANT_GUESTS_FEATURE = "assistant.guests";

/** The assistant that popped in: its registry id, title and accent when it has one. */
export const GuestAgent = z.object({
  id: z.string().min(1).max(100),
  title: z.string().min(1).max(100),
  color: z
    .string()
    .regex(/^#[0-9a-fA-F]{6}$/)
    .optional()
    .catch(undefined),
});
export type GuestAgent = z.infer<typeof GuestAgent>;

/** Work a guest took on in its own chat; `link` is where the card opens (a place such as `agent:<id>`, the guest's chat when absent). */
export const GuestWork = z.object({
  id: z.string().min(1).max(100),
  title: z.string().max(400),
  state: z.enum(["working", "done", "failed"]),
  startedAt: ms,
  endedAt: ms.optional(),
  link: z.string().max(400).optional(),
});
export type GuestWork = z.infer<typeof GuestWork>;

/** One guest row: `text` is what it said (`say`), the result line (`done`) or the reason (`failed`). */
export const GuestEntry = z.object({
  kind: z.enum(["join", "leave", "say", "work"]),
  agent: GuestAgent,
  text: z.string().max(20_000).optional(),
  work: GuestWork.optional(),
});
export type GuestEntry = z.infer<typeof GuestEntry>;

/** `list` with each piece of work as one row: the latest state of a `work.id`, at the place (and under the id) of its first row. */
export function foldGuestWork<T extends { id: string; guest?: GuestEntry | undefined }>(
  list: readonly T[],
): T[] {
  const latest = new Map<string, T>();
  for (const m of list) {
    const id = m.guest?.work?.id;
    if (m.guest?.kind === "work" && id !== undefined) latest.set(id, m);
  }
  if (latest.size === 0) return [...list];
  const placed = new Set<string>();
  const out: T[] = [];
  for (const m of list) {
    const id = m.guest?.kind === "work" ? m.guest.work?.id : undefined;
    if (id === undefined) {
      out.push(m);
      continue;
    }
    if (placed.has(id)) continue;
    placed.add(id);
    const last = latest.get(id) ?? m;
    out.push(last === m ? m : { ...last, id: m.id });
  }
  return out;
}

/**
 * Why an assistant's (or any omp session's) turn failed: its model sign-in is missing or expired
 * ("auth"), the provider's rate or usage limit ("rate_limit"), any other model or provider error
 * ("model"), or its omp stopped in the middle of the turn ("exit").
 */
export const TurnFailureKind = z.enum(["auth", "rate_limit", "model", "exit"]);
export type TurnFailureKind = z.infer<typeof TurnFailureKind>;

/** An omp profile name (`~/.omp/profiles/<name>`); absent wherever one is optional means omp's default profile. */
export const OmpProfileName = z.string().regex(/^[a-z][a-z0-9-]{0,39}$/);

/**
 * The one-tap fix of an auth failure or a signed-out profile: sign in to omp provider `provider`
 * (e.g. "anthropic", "openai-codex") again under omp profile `profile` (absent: the default
 * profile), on the Mac the host runs on (`omp --profile <profile> login <provider>`).
 */
export const SigninFix = z.object({
  kind: z.literal("signin"),
  provider: nonEmpty,
  profile: OmpProfileName.optional(),
});
export type SigninFix = z.infer<typeof SigninFix>;

/**
 * A failed turn as the omp bridge reports it on a `system` row: the kind, the provider of the
 * model it ran on, and the start of the message that never reached the model (`prompt`, when the
 * turn failed before it started), so the thread can say what was lost.
 */
export const TurnError = z.object({
  kind: TurnFailureKind,
  provider: z.string().optional(),
  prompt: z.string().optional(),
});
export type TurnError = z.infer<typeof TurnError>;

export const AgentMessage = z.object({
  id: nonEmpty,
  role: AgentMessageRole,
  text: z.string(),
  at: ms,
  /**
   * Present when role === "tool": the tool that ran and a one-line summary of its input; `paths`
   * are the files an editing tool (edit, write, ...) writes, as it named them (relative to the
   * session's `projectPath` unless absolute), so the host can tell whose edit an open file got.
   */
  tool: z
    .object({
      name: nonEmpty,
      summary: z.string(),
      paths: z.array(z.string().min(1).max(4096)).max(20).optional(),
    })
    .optional(),
  /** Images the message carried (a pasted screenshot, a tool's rendered page). */
  images: z.array(AgentImageRef).optional(),
  /** True while the assistant is still producing `text`; `agent.message.update` frames carry the growth. */
  streaming: z.boolean().optional(),
  /** A live canvas row (role "system"): Join card, canvas turn or wrap-up; builds without canvas show `text`. */
  canvas: CanvasEntry.optional().catch(undefined),
  /** A guest row (role "system"): another assistant joined, spoke, left, or works on something; builds without guests show `text`. */
  guest: GuestEntry.optional().catch(undefined),
  /** A failed turn (role "system"): `text` is omp's error; builds without it show nothing for the row. */
  error: TurnError.optional().catch(undefined),
});
export type AgentMessage = z.infer<typeof AgentMessage>;

// ---------------------------------------------------------------------------------------------
// Live file presence: Relay desktop tells the host which files it has open (absolute paths on the
// host) and where Isaac's caret is; the host watches those files and, when one changes on disk,
// tells every desktop which lines changed and which agent's tool wrote them. Only sent to a host
// whose `welcome.features` has FILES_PRESENCE_FEATURE.
// ---------------------------------------------------------------------------------------------

export const FILES_PRESENCE_FEATURE = "files.presence";

/** An absolute path on the host. */
export const HostFilePath = z.string().min(2).max(4096).startsWith("/");

const linePos = z.number().int().positive();

/** 1-based inclusive lines of the file as it is now. */
export const FileLineRange = z.object({ startLine: linePos, endLine: linePos });
export type FileLineRange = z.infer<typeof FileLineRange>;

/** A 1-based line and column. */
export const FileCaret = z.object({ line: linePos, column: linePos });
export type FileCaret = z.infer<typeof FileCaret>;

/** Where Isaac is in a file: the caret, the selection when there is one, and its text (clipped). */
export const FileFocus = z.object({
  path: HostFilePath,
  caret: FileCaret,
  selection: z.object({ start: FileCaret, end: FileCaret }).optional(),
  selectedText: z.string().max(2000).optional(),
});
export type FileFocus = z.infer<typeof FileFocus>;

/** Another device's focus, as the host relays it. */
export const DeviceFileFocus = FileFocus.extend({
  device: nonEmpty,
  deviceName: z.string().max(200),
  at: ms,
});
export type DeviceFileFocus = z.infer<typeof DeviceFileFocus>;

/** Who wrote an edit: the session's agent look (as on a canvas), or the generic "Agent" when no tool claimed the file. */
export const FileEditAgent = CanvasAgent.extend({ sessionId: nonEmpty.optional() });
export type FileEditAgent = z.infer<typeof FileEditAgent>;

/** One write to an open file: what it is now (`hash`: sha1 hex of its bytes), the lines it changed, where the writer's caret ends. */
export const FileEdit = z.object({
  path: HostFilePath,
  hash: z.string().min(1).max(128),
  ranges: z.array(FileLineRange).max(50),
  caret: FileCaret,
  agent: FileEditAgent,
  /** The tool call's one-line intent, when it gave one. */
  intent: z.string().max(300).optional(),
  at: ms,
});
export type FileEdit = z.infer<typeof FileEdit>;

// ---------------------------------------------------------------------------------------------
// Remote control: agents on the host's Mac drive Relay Desktop on whichever Mac Isaac is using.
// A desktop on a host whose `welcome.features` has CONTROL_FEATURE says it can be driven
// (`control.presence`, again after input, a page change or a focus change); the host forwards an
// agent's request (loopback `POST /control/run`, apps/linux README) as `control.req` to the device
// it targets, which runs it like a request to its own loopback control API and answers
// `control.res` with the same rid. `control.req` is a host frame only: no phone or desktop can
// send one, so only processes on the host's Mac reach another device's app.
// ---------------------------------------------------------------------------------------------

export const CONTROL_FEATURE = "control";

export const ControlRid = z.string().min(1).max(64);
/** An agent action id from Relay Desktop's catalog (`settings.set`), or `@actions` for the catalog itself. */
export const ControlAction = z.string().regex(/^@?[A-Za-z][\w.-]{0,63}$/);
/** The page or chat a panel action lands in (Relay Desktop's AgentScopeSchema). */
export const ControlScope = z.string().min(1).max(4096);

/** What the desktop answers: its control API's result as is. */
export const ControlResult = z.union([
  z.object({ ok: z.literal(true), value: z.unknown().optional(), queued: z.boolean().optional() }),
  z.object({
    ok: z.literal(false),
    code: z.string().min(1).max(64),
    message: z.string().max(4000),
  }),
]);
export type ControlResult = z.infer<typeof ControlResult>;

/** One action for one desktop: the body its loopback `POST /actions/<action>` takes. */
export const ControlRun = z.object({
  action: ControlAction,
  params: z.unknown().optional(),
  confirm: z.boolean().optional(),
  scope: ControlScope.optional(),
});
export type ControlRun = z.infer<typeof ControlRun>;

/** An agent's request to the host: `target` is "active" (the desktop Isaac used last), a device id or a device name. */
export const ControlRequest = ControlRun.extend({
  target: z.string().min(1).max(200).default("active"),
});
export type ControlRequest = z.infer<typeof ControlRequest>;

export const ControlPresence = z.object({
  t: z.literal("control.presence"),
  /** The Mac's name (`Isaacs-MacBook-Pro`). */
  name: z.string().min(1).max(200),
  /** Which build answers (`stable`, `dev`): two instances on one Mac are two devices. */
  instance: z.string().min(1).max(40),
  /** Ms since Isaac last used the window (key, click, scroll, focus); null before any input. */
  idleMs: z.number().int().min(0).nullable(),
  /** The page in front (`chat`, `agent:nova`, `settings`), null before the window says. */
  page: z.string().max(300).nullable(),
  /** Whether the window has OS focus. */
  focused: z.boolean(),
  /** A thin client of a host on another Mac (remote mode). */
  remote: z.boolean(),
});
export type ControlPresence = z.infer<typeof ControlPresence>;

/** A desktop the host can drive, as `GET /control/devices` lists it. */
export const ControlDevice = z.object({
  /** The hello's device id, `:<instance>` appended for builds other than `stable`. */
  id: nonEmpty,
  name: z.string(),
  instance: z.string(),
  /** Runs on the host's Mac (loopback, not remote mode): "active" falls back to it. */
  local: z.boolean(),
  /** When Isaac last used it, on the host's clock; null before any input. */
  lastInputAt: ms.nullable(),
  page: z.string().nullable(),
  focused: z.boolean(),
  connectedAt: ms,
  /** The one "active" resolves to now. */
  active: z.boolean(),
});
export type ControlDevice = z.infer<typeof ControlDevice>;

/**
 * Where an assistant stands, from its live omp session and the work it owns: needing Isaac (a question,
 * an approval, omp's `ask`) wins, then working (its own turn, or any `AssistantAgent.background` work),
 * else idle; no session and nothing running is "not_started".
 */
export const AssistantStatus = z.enum(["working", "needs_you", "idle", "not_started"]);
export type AssistantStatus = z.infer<typeof AssistantStatus>;

/** A DiceBear generator an assistant's portrait can be drawn with. */
export const PortraitStyle = z.enum(["notionists", "micah"]);
export type PortraitStyle = z.infer<typeof PortraitStyle>;

const hexColor = z.string().regex(/^#[0-9a-fA-F]{6}$/);

/**
 * An assistant's designed portrait (the registry's object `avatar`): a DiceBear `style`, its
 * `seed`, the explicit DiceBear `options` that pin its parts (e.g. micah's `glasses: ["round"]`),
 * and its colors: `paper` fills the disc behind it, `accent` tints its animations. `image`, when
 * set, is a photo drawn instead of the DiceBear face everywhere (a circle on `paper`); the style and
 * seed stay as the face builds from before it draw. The registry holds a path under the agent home
 * or a drop (`/drops/<id>/<token>`); the host sends a host path (`ASSISTANT_AVATAR_PREFIX` or the
 * drop) that clients load from the host they are connected to, like a drop.
 */
export const AssistantPortrait = z.object({
  style: PortraitStyle,
  seed: nonEmpty,
  options: z.record(z.string(), z.union([z.array(z.string()), z.number(), z.boolean()])).optional(),
  colors: z.object({ paper: hexColor.optional(), accent: hexColor.optional() }).optional(),
  image: z.string().trim().min(1).max(500).optional(),
});
export type AssistantPortrait = z.infer<typeof AssistantPortrait>;

/** Where the host serves an assistant's `image` portrait: `/assistant/avatar/<id>/<hash>` (the hash of its bytes, so a new photo is a new URL). */
export const ASSISTANT_AVATAR_PREFIX = "/assistant/avatar/";

/**
 * How an omp profile's sign-in to a model provider stands on the host: "ok"; "signed_out" (every
 * credential it had is disabled, e.g. an expired OAuth refresh); "missing" (it never had one);
 * "shared" (its sign-in is a copy of another profile's: the provider rotates the refresh token on
 * use, so the first of the two to refresh signs the other out).
 */
export const ProfileAuthState = z.enum(["ok", "signed_out", "missing", "shared"]);
export type ProfileAuthState = z.infer<typeof ProfileAuthState>;

export const ProfileAuth = z.object({
  /** Absent: omp's default profile. */
  profile: OmpProfileName.optional(),
  provider: nonEmpty,
  state: ProfileAuthState,
  /** One plain sentence for any state but "ok": the disabled cause, or which profile holds the same sign-in. */
  detail: z.string().optional(),
  /** The account signed in (its email), when the credential names one. */
  account: z.string().optional(),
});
export type ProfileAuth = z.infer<typeof ProfileAuth>;

/** The thread's newest failed turn that no reply has followed yet, as its error row says it. */
export const TurnFailure = z.object({
  at: ms,
  kind: TurnFailureKind,
  title: z.string(),
  text: z.string(),
  fix: SigninFix.optional().catch(undefined),
});
export type TurnFailure = z.infer<typeof TurnFailure>;

/**
 * One assistant thread the host runs, as listed by `assistant.agents`. Everything beyond `id` and
 * `title` is optional so builds from before the Assistants screen keep parsing, and hosts from
 * before it keep parsing here.
 */
export const AssistantAgent = z.object({
  id: AssistantAgentId,
  title: nonEmpty,
  /** What the registry says the agent covers, e.g. "eCard Systems work". */
  scope: z.string().optional(),
  /**
   * Seed of the agent's DiceBear notionists portrait (the registry's `avatar`, or its `seed` when
   * the registry designs one); absent means the phone seeds it with `id`. Builds from before
   * `portrait` draw this.
   */
  avatar: z.string().optional(),
  /** The agent's designed portrait, drawn instead of `avatar`; one this build cannot read is dropped, leaving `avatar`. */
  portrait: AssistantPortrait.optional().catch(undefined),
  status: AssistantStatus.optional(),
  /**
   * Work the agent owns that runs now besides its own turn: sessions it started (`RELAY_OWNER`), its
   * thread's helpers and canvas rooms (the activity list's working items under `assistant:<id>`).
   * Above 0 the status is "working" unless it needs Isaac; clients show the count ("Working · 3
   * tasks"). Absent from hosts before it.
   */
  background: z.number().int().min(0).optional(),
  /** The newest reply of the agent worth showing (never the silence marker), one clipped line. */
  lastReply: z.object({ text: z.string(), at: ms }).optional(),
  /** The model the registry starts the agent's session on (`provider/id`, optionally `:thinking`); absent when the registry names none and from older hosts. */
  model: z.string().optional(),
  /**
   * The GPT-Live voice the agent's live calls speak in (registry `liveVoice`); null when the registry
   * names none (the host's default). Absent from older hosts, whose `assistant.configure` cannot set it:
   * clients hide the voice choice then.
   */
  liveVoice: z.string().nullable().optional(),
  /** The omp profile the agent runs under; absent for omp's default profile and from older hosts. */
  profile: OmpProfileName.optional().catch(undefined),
  /** How the agent's profile is signed in to its model's provider, when the host could read it; anything but "ok" is flagged before a turn fails. */
  auth: ProfileAuth.optional().catch(undefined),
  /** The thread's newest failed turn with no reply since (cleared by the next reply); absent from older hosts. */
  failure: TurnFailure.optional().catch(undefined),
});
export type AssistantAgent = z.infer<typeof AssistantAgent>;

/** The quiet count a working assistant's status shows for its `background` work ("Working · 3 tasks"): "1 task", "3 tasks"; null for none. */
export function backgroundTasks(background: number | undefined): string | null {
  if (background === undefined || background <= 0) return null;
  return background === 1 ? "1 task" : `${String(background)} tasks`;
}

/**
 * Each assistant is a first-class conversation, separate from omp's operational session inbox.
 * Its durable transcript is owned by the host and replayed on every phone connection.
 */
export const AssistantMessage = z.object({
  id: nonEmpty,
  role: z.enum(["user", "assistant", "card", "status", "error"]),
  text: z.string(),
  title: z.string().optional(),
  at: ms,
  /** Pictures on the row: Isaac's attachments, or screenshots Eva produced. Bytes come from `agent.image` for the snapshot's `sessionId`. */
  images: z.array(AgentImageRef).optional(),
  /** Eva asked Isaac to sign in to a site in her browser: the page and its host. `submitted` once the host typed credentials into the login page. */
  signin: z.object({ url: nonEmpty, host: nonEmpty, submitted: z.boolean().optional() }).optional(),
  /** Short answers to the question an assistant row ends on (its `[[replies: a | b]]` token): the newest row shows them as buttons, and a tap sends one as Isaac's message. */
  replies: z.array(z.string().min(1).max(24)).min(2).max(4).optional(),
  /**
   * A row of several bubbles (its text holds `[[bubble]]` lines): the bubble (0-based, among the
   * shown ones) the `replies` and the row's open ask belong to, the one its token ended. Absent: the last.
   */
  repliesBubble: z.number().int().nonnegative().optional(),
  /** A user row Isaac said on a call rather than typed (the host strips the voice-turn note from its text). */
  voice: z.boolean().optional(),
  /** A live canvas row (role "card"): Join card, canvas turn or wrap-up; builds without canvas show `text`. */
  canvas: CanvasEntry.optional().catch(undefined),
  /**
   * A guest row: join and leave come as `status`, say and work as `card` titled with the guest's
   * name (what a phone without guests shows). Work rows are folded by `work.id` (latest state).
   */
  guest: GuestEntry.optional().catch(undefined),
  /** Role "error": why the turn failed. */
  failure: TurnFailureKind.optional().catch(undefined),
  /** Role "error": the one-tap fix (sign in again under the agent's profile). */
  fix: SigninFix.optional().catch(undefined),
});
export type AssistantMessage = z.infer<typeof AssistantMessage>;

/** The most open asks a snapshot carries; the oldest beyond it wait on the host until newer ones close. */
export const MAX_OPEN_ASKS = 20;
/** Characters of an open ask's badge label (`[[ask-label: ...]]`, or the question cut down). */
export const MAX_ASK_LABEL = 40;
/** Characters of an open ask's question as its badge's inline card shows it. */
export const MAX_ASK_QUESTION = 280;
/** Characters of an answer a client sends with `assistant.ask.resolve` (an option's words, or free text from a client that offers it). */
export const MAX_ASK_ANSWER = 500;
/** Characters of `assistant.turn`'s `clientId`. */
export const MAX_CLIENT_ID = 64;
/** The most rows a socket may ask an `assistant.snapshot` to hold (`assistant.get` `rows`). */
export const MAX_ASSISTANT_ROWS = 100_000;

/**
 * A question waiting on Isaac in an assistant's thread: an assistant row that ended on
 * `[[replies: a | b]]` (`source` "replies", `messageId` that row), an omp `ask` tool card
 * (`source` "ask", `sessionId` + `askId` the bridge's ask, while it is pending its card shows above
 * the composer instead), or a question another omp session put to him through the thread
 * (`source` "session", `relay-linux asks add`: `from` names it, `sessionId` is where the answer goes,
 * `default` is what it does unless he says otherwise). The host keeps them per thread until Isaac
 * taps an answer, dismisses one, or the assistant resolves one (`relay-linux asks resolve <id>`).
 * The thread's own asks also close from his later turns: one naming it in an `[answer to: ...]`
 * tag, one a model judge reads as clearly answering it, and the third later turn that does neither.
 * A session's ask never closes from the thread.
 */
export const OpenAsk = z.object({
  /** Short stable id (8 hex), what `relay-linux asks resolve` takes. */
  id: z.string().regex(/^[0-9a-f]{8}$/),
  source: z.enum(["replies", "ask", "session"]),
  /** The badge text: the reply's `[[ask-label: ...]]`, else the question sentence cut to `MAX_ASK_LABEL`; a session's ask leads with its `from`. */
  label: z.string().min(1).max(MAX_ASK_LABEL),
  question: z.string().min(1).max(MAX_ASK_QUESTION),
  /** The answers a tap sends: as Isaac's turn for "replies" and "ask" (the reply's chips, or the card's first question's options), to the asking session for "session". Empty when none fit. */
  replies: z.array(z.string().min(1).max(80)).max(8),
  /** When it was asked (the row's or the card's time). */
  at: ms,
  /** The thread row that asked it ("replies"), for scrolling to it; absent once it has left the thread. */
  messageId: nonEmpty.optional(),
  /** The omp session of an "ask" card (with the bridge's `askId`, so a phone can tell the card it is showing), or the session a "session" ask answers to. */
  sessionId: nonEmpty.optional(),
  askId: nonEmpty.optional(),
  /** "session": who asks (the asking session's title, e.g. "Golf"). */
  from: z.string().min(1).max(80).optional(),
  /** "session": the answer the asking session goes with unless Isaac says otherwise (one of `replies`). */
  default: z.string().min(1).max(80).optional(),
});
export type OpenAsk = z.infer<typeof OpenAsk>;

export const AssistantSnapshot = z.object({
  rev: z.number().int().nonnegative(),
  messages: z.array(AssistantMessage),
  busy: z.boolean(),
  /** The omp session the thread runs in (what `agent.image` takes); empty while the assistant is not running. */
  sessionId: z.string(),
  /** The thread's open asks, oldest first (`MAX_OPEN_ASKS` newest). Absent from hosts that predate them; a phone then shows no badges and never sends `assistant.ask.resolve`. */
  asks: z.array(OpenAsk).max(MAX_OPEN_ASKS).optional(),
  /** Rows of the thread older than `messages[0]` that this snapshot leaves out (`assistant.get` `rows`); absent or 0 when it holds them all. */
  older: z.number().int().nonnegative().optional(),
});
export type AssistantSnapshot = z.infer<typeof AssistantSnapshot>;

export const MacState = z.object({
  name: nonEmpty,
  version: nonEmpty,
  /** AXIsProcessTrusted(). False means pointer/keyboard commands will be refused. */
  accessibilityGranted: z.boolean(),
  /** At least one agent provider is installed and observing. */
  agentsAvailable: z.boolean(),
});
export type MacState = z.infer<typeof MacState>;

export const AgentsSnapshot = z.object({
  rev: z.number().int().nonnegative(),
  sessions: z.array(AgentSession),
});
export type AgentsSnapshot = z.infer<typeof AgentsSnapshot>;

export const Snapshot = z.object({
  mac: MacState,
  agents: AgentsSnapshot,
});
export type Snapshot = z.infer<typeof Snapshot>;

// ---------------------------------------------------------------------------------------------
// Live view: the phone runs a VNC client (noVNC) against the Mac's built-in Screen Sharing,
// through the host's authenticated bridge at VNC_PATH. `vnc.open` asks for a ticket; the host
// answers `vnc.ticket` when Screen Sharing is reachable, `vnc.unavailable` when it is off.
// ---------------------------------------------------------------------------------------------

// ---------------------------------------------------------------------------------------------
// Calls: a live voice conversation with one assistant thread over this socket (not telephony).
// The phone streams its microphone as `call.audio` (PCM16 LE mono at CALL_INPUT_RATE, base64,
// about 100 ms a frame) and plays the host's `call.audio` (PCM16 LE mono at CALL_OUTPUT_RATE).
// The host finds the utterances (VAD + speech-to-text), hands each one to the assistant as a
// voice turn in its normal thread, and speaks the reply. Speech while the host is talking is a
// barge-in: it sends `call.flush` and starts a new audio generation. A call lives and dies with
// its socket; there is at most one per socket.
// ---------------------------------------------------------------------------------------------

export const CALL_INPUT_RATE = 16_000;
export const CALL_OUTPUT_RATE = 24_000;
/** Largest audio payload (base64 length) one call frame carries, either way: about a second. */
export const MAX_CALL_AUDIO_BASE64 = 64 * 1024;

export const CallId = z.string().min(1).max(64);

/**
 * Where a call stands. `connecting`: the host is warming its speech models; `listening`: waiting
 * for Isaac; `hearing`: he is talking; `thinking`: his words went to the assistant, no reply audio
 * yet; `speaking`: reply (or filler) audio is playing; `ended`: over, `error` says why if it failed.
 */
export const CallState = z.enum([
  "connecting",
  "listening",
  "hearing",
  "thinking",
  "speaking",
  "ended",
]);
export type CallState = z.infer<typeof CallState>;

const CallAudio = z.string().min(1).max(MAX_CALL_AUDIO_BASE64);

// ---------------------------------------------------------------------------------------------
// Live calls: a GPT-Live voice conversation with one assistant thread. Audio does not cross this
// socket: the phone sends its WebRTC SDP offer (`live.start`), the host creates the GPT-Live
// session with it (the OpenAI key never leaves the host) and answers with OpenAI's SDP
// (`live.answer`); microphone and voice then flow phone <-> OpenAI over WebRTC. The host attaches
// to the session's sideband and answers every delegation by giving Isaac's words to the
// assistant's normal thread as a voice turn, handing the reply back for the voice to say. The
// phone ends the call with `session.close` on its data channel and `live.end` here. When the
// phone's socket closes mid-call, the host keeps the call LIVE_RECONNECT_GRACE_MS for the phone to
// reconnect and claim it (`live.resume`), then ends it (and the GPT-Live session with it); a call
// is never longer than MAX_LIVE_CALL_MS.
// ---------------------------------------------------------------------------------------------

/** Longest SDP offer or answer a live frame carries. */
export const MAX_LIVE_SDP = 64 * 1024;
/** A live call the phone never ends is closed by the host after this long. */
export const MAX_LIVE_CALL_MS = 30 * 60_000;
/** How long a live call outlives its phone's socket, for the phone to reconnect with `live.resume`. */
export const LIVE_RECONNECT_GRACE_MS = 20_000;

/**
 * Where a live call stands, as the host sees it. `connecting`: creating the GPT-Live session;
 * `listening`: the voice is talking with Isaac; `thinking`: the assistant is working on what he
 * asked (`text`: his words); `ended`: over, `error` says why if it failed. `fallback` on `ended`:
 * GPT-Live is unavailable (no key, OpenAI refused), so the phone should start a `call.*` call.
 */
export const LiveState = z.enum(["connecting", "listening", "thinking", "ended"]);
export type LiveState = z.infer<typeof LiveState>;

const LiveSdp = z.string().min(1).max(MAX_LIVE_SDP);

// ---------------------------------------------------------------------------------------------
// Habit gate: at planned breaks the host locks its AI tools until a habit (or a one-time task) is
// done. The host only relays: the gate's own CLI owns the state, the omp bridge reports it as
// `gate.status` and runs the phone's `gate.start` / `gate.done` / `gate.override` through it.
// ---------------------------------------------------------------------------------------------

/** Longest typed override reason. */
export const MAX_GATE_REASON = 500;

/** A recurring habit; `photo` means `gate.done` needs a proof picture. */
export const GateHabit = z.object({
  id: nonEmpty,
  name: nonEmpty,
  minutes: z.number().nonnegative(),
  photo: z.boolean(),
});
export type GateHabit = z.infer<typeof GateHabit>;

/** A one-time task; `minutes: null` has no timer, `done` ones are no longer offered. */
export const GateTask = z.object({
  id: nonEmpty,
  name: nonEmpty,
  minutes: z.number().nonnegative().nullable(),
  done: z.boolean(),
});
export type GateTask = z.infer<typeof GateTask>;

/** The habit or task whose timer is running; times are ISO 8601. */
export const GateActive = z.object({
  kind: z.enum(["habit", "task"]),
  id: nonEmpty,
  startedAt: nonEmpty,
  endsAt: nonEmpty,
});
export type GateActive = z.infer<typeof GateActive>;

/** Today's planned breaks, placed around the calendar (or evenly spaced when it could not be read). */
export const GatePlan = z.object({
  date: nonEmpty,
  breaks: z.array(z.object({ at: nonEmpty, done: z.boolean() })),
  source: z.enum(["calendar", "fallback"]),
});
export type GatePlan = z.infer<typeof GatePlan>;

/**
 * The gate as its CLI reports it. `blocked`: locked with no finished habit, so AI tools refuse;
 * `canFinish`: the active timer has run out and `gate.done` will be accepted.
 */
export const GateStatus = z.object({
  locked: z.boolean(),
  blocked: z.boolean(),
  reason: z.string().nullable(),
  active: GateActive.nullable(),
  habits: z.array(GateHabit),
  tasks: z.array(GateTask),
  canFinish: z.boolean(),
  remainingSeconds: z.number().nullable(),
  plan: GatePlan.nullable().optional(),
});
export type GateStatus = z.infer<typeof GateStatus>;

// ---------------------------------------------------------------------------------------------
// Usage: plan limits of every omp account (profile x provider) on the host, from
// `omp --profile <p> usage --json`. Same shape as Relay desktop's usage meter.
// ---------------------------------------------------------------------------------------------

/** Providers shown for every omp profile, in display order. */
export const USAGE_PROVIDERS = ["anthropic", "openai-codex"] as const;
export const UsageProvider = z.enum(USAGE_PROVIDERS);
export type UsageProvider = z.infer<typeof UsageProvider>;

export const UsageWindow = z.object({
  /** omp's limit id, for example `anthropic:7d:fable`. */
  id: z.string(),
  /** Display label, for example `7 days (Fable)`. */
  label: z.string(),
  usedFraction: z.number().min(0),
  /** Epoch ms; null when omp reports none. */
  resetsAt: z.number().nullable(),
  /** omp's status; anything but `ok` means the window is limited. */
  status: z.string(),
});
export type UsageWindow = z.infer<typeof UsageWindow>;

export const UsageAccount = z.object({
  /** `<profile>:<provider>`. */
  key: z.string(),
  profile: z.string(),
  profileLabel: z.string(),
  provider: UsageProvider,
  email: z.string().nullable(),
  windows: z.array(UsageWindow),
  /** When omp fetched these windows (epoch ms); null when there never was data. */
  fetchedAt: z.number().nullable(),
  /** The last fetch failed and `windows` are from an earlier one. */
  stale: z.boolean(),
  /** Why the last fetch gave no data for this account; null when it succeeded. */
  error: z.string().nullable(),
});
export type UsageAccount = z.infer<typeof UsageAccount>;

export const UsageSnapshot = z.object({
  accounts: z.array(UsageAccount),
  /** When the last refresh finished (epoch ms); null before the first one. */
  updatedAt: z.number().nullable(),
  refreshing: z.boolean(),
});
export type UsageSnapshot = z.infer<typeof UsageSnapshot>;

// ---------------------------------------------------------------------------------------------
// Catch Up: a deck of things that need Isaac's attention (Slack, PR reviews, meeting action
// items, work items whose move is his). The feed is written by `catchup-build` in the Eva hub
// (`work/elysia/catchup.json`, `CatchUpFeed`); the host adds read state and pushes
// `catchup.snapshot` to every phone whenever the feed or the read state changes. A card can be handed
// to an assistant (`catchup.handoff`: the host messages that assistant's thread and marks it read);
// the assistant can hand it back (`catchup.bounce`: unread again, first in the deck, with its reason).
// Isaac can also say why a card does or does not need him (`catchup.note`: a signal chip and/or free
// text); the host appends it to Nova's `catchup-notes.jsonl`, and Nova turns notes into the feed's rules
// and taste guide so the deck learns what is actionable for him. The card stays in the deck.
// ---------------------------------------------------------------------------------------------

export const CATCHUP_SOURCES = ["slack", "github", "meeting", "work"] as const;
export const CatchUpSource = z.enum(CATCHUP_SOURCES);
export type CatchUpSource = z.infer<typeof CatchUpSource>;

export const CatchUpItem = z.object({
  /** Stable hash of source + ref, so read state survives rebuilds of the feed. */
  id: nonEmpty,
  source: CatchUpSource,
  /** Where it came from, shown above the title: `#release-management`, `PR #234`, `Meeting`. */
  label: nonEmpty,
  title: nonEmpty,
  /** Markdown. */
  body: z.string(),
  /** Opened by the card's Open link; http(s) only (a phone cannot open the Mac's file:// notes). */
  url: z
    .string()
    .regex(/^https?:\/\//i)
    .optional(),
  /** ISO 8601. */
  ts: z.string().datetime({ offset: true }),
  /** 3 = most important; the builder orders the feed by it (after Isaac's pinned cards), then newer first. */
  importance: z.number().int().min(1).max(3),
  /** The assistant whose lane this is (`astra` for eCard work, `nova` for personal); the default handoff target. */
  assistant: AssistantAgentId.optional(),
  /** One line under the title: why this needs Isaac, or the move that is his. */
  why: z.string().optional(),
  /** Finer than `source`, for Isaac's notes and the feed's rules: `dm`, `group-dm`, `channel`, `review`, `action-item`, `move`, `stale`. */
  kind: z.string().optional(),
  /** Where it lives: the Slack workspace, GitHub org or work-item workspace. */
  workspace: z.string().optional(),
});
export type CatchUpItem = z.infer<typeof CatchUpItem>;

/** The feed file as the builder writes it. */
export const CatchUpFeed = z.object({ items: z.array(CatchUpItem) });
export type CatchUpFeed = z.infer<typeof CatchUpFeed>;

/** Longest handoff note or bounce reason the host takes. */
export const MAX_CATCHUP_NOTE = 2000;

/** Isaac's quick verdict on a card in the note sheet. */
export const CATCHUP_SIGNALS = ["needs-me", "not-actionable", "fyi"] as const;
export const CatchUpSignal = z.enum(CATCHUP_SIGNALS);
export type CatchUpSignal = z.infer<typeof CatchUpSignal>;

/** An assistant handing a card back: it could not act on it, and says why in one line. */
export const CatchUpBounce = z.object({
  agent: AssistantAgentId,
  reason: nonEmpty,
  /** ISO 8601. */
  at: z.string(),
});
export type CatchUpBounce = z.infer<typeof CatchUpBounce>;

/** A feed item with the host's state: read, handed to an assistant, or bounced back by one. */
export const CatchUpCard = CatchUpItem.extend({
  read: z.boolean(),
  /** The assistant it was handed to (it is read then), until it bounces. */
  handedTo: AssistantAgentId.optional(),
  /** Set while a bounced card waits for Isaac (unread, first in the deck). */
  bounce: CatchUpBounce.optional(),
});
export type CatchUpCard = z.infer<typeof CatchUpCard>;

export const CatchUpSnapshot = z.object({
  /** Every feed item in deck order (bounced first, then the feed's order), read ones included. */
  items: z.array(CatchUpCard),
  unreadCount: z.number().int().min(0),
});
export type CatchUpSnapshot = z.infer<typeof CatchUpSnapshot>;

// ---------------------------------------------------------------------------------------------
// Feed: Isaac's discovery feed, a vertical scroll of cards (tools, designs, process videos) that
// `work/discovery-feed/fetch.ts` ranks into `feed.json`. The host reads it on `feed.list` and appends
// each `feed.signal` (like, save, skip) to `signals.jsonl`, the same files Relay Desktop's Feed page
// uses. A thumbnail the container cached from a host blocked on Isaac's devices (X, Behance, twimg)
// arrives as `image: "/feed/media/<file>"`, which the phone fetches from the host's own HTTP port;
// any other image is its https URL.

export const FEED_ACTIONS = ["like", "skip", "save"] as const;
export const FeedAction = z.enum(FEED_ACTIONS);
export type FeedAction = z.infer<typeof FeedAction>;

export const FeedItem = z.object({
  id: z.string().min(1).max(200),
  source: z.string().max(80),
  title: z.string().max(400),
  why: z.string().max(600),
  /** https URL, or `/feed/media/<file>` on the host. */
  image: z.string().max(2000).optional(),
  url: z.string().max(2000),
  ts: z.number(),
  meta: z.string().max(200).optional(),
  /** Interest chip the card files under (`game-dev`, `3d`, `woodworking`, ...). */
  tag: z.string().max(40).optional(),
  /** A build log, devlog or "how I made": ranked higher by the fetcher. */
  process: z.boolean().optional(),
});
export type FeedItem = z.infer<typeof FeedItem>;

export const FeedSnapshot = z.object({
  generatedAt: z.string().nullable(),
  items: z.array(FeedItem),
  /** id -> the action Isaac last took on it (newest signal wins). */
  acted: z.record(z.string(), FeedAction),
});
export type FeedSnapshot = z.infer<typeof FeedSnapshot>;

// ---------------------------------------------------------------------------------------------
// Reactions: iMessage-style tapbacks Isaac puts on a chat bubble (his own or the agent's), in an
// assistant thread or a regular session. One reaction per bubble: a new emoji replaces the old,
// the same one again clears it (`toggleReaction`). The host stores them per thread and message
// (`reaction.set` / `reaction.clear`), persists them, and pushes the thread's `reactions.snapshot`
// to every device, so the phone and Relay desktop agree. Reactions never start a turn: the host
// hands the agent a quiet note (a line per change) that it sees on its next turn, and logs a 👎
// or ❓ on an assistant's reply to that assistant's `reactions.jsonl` so it can learn. Assistants react
// too, to Isaac's bubbles (the host's `react` CLI from their session, `POST /reactions/agent` on
// loopback): quietly, never a turn or a push. So a bubble holds one reaction per reactor: Isaac
// (`ISAAC_REACTOR`, the only one the client frames set) and any assistant by its agent id.
// ---------------------------------------------------------------------------------------------

/** The bar's quick picks, in order: heart, thumbs up, thumbs down, haha, emphasis, question. Any other single emoji comes from "more". */
export const QUICK_REACTIONS = ["❤️", "👍", "👎", "😂", "‼️", "❓"] as const;
/** Reactions on an assistant's reply that are also logged as feedback for it. */
export const FEEDBACK_REACTIONS: readonly string[] = ["👎", "❓"];
/** Longest message excerpt a reaction carries (the agent's note quotes its first 80 characters). */
export const MAX_REACTION_EXCERPT = 200;

/** One emoji (a grapheme of pictographs, joiners, selectors, keycaps or flags), at most 32 UTF-16 units. */
export const ReactionEmoji = z
  .string()
  .min(1)
  .max(32)
  // Emoji_Component covers the joiner, the variation selector, keycaps, skin tones and tag characters.
  .regex(/^(?:\p{Extended_Pictographic}|\p{Emoji_Component})+$/u)
  .refine(
    (value) => /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(value),
    "not an emoji",
  );

/**
 * The conversation a reaction belongs to: `assistant:<agent id>` for an assistant's thread (it
 * spans the thread's sessions), `session:<omp session id>` for any other session.
 */
export const ReactionThread = z.string().regex(/^(?:assistant:[a-z][a-z0-9-]*|session:\S+)$/);
export type ReactionThread = z.infer<typeof ReactionThread>;

/** The reaction thread of assistant `agent`. */
export function assistantReactionThread(agent: string): string {
  return `assistant:${agent}`;
}

/** The reaction thread of a session: its assistant's thread when it runs one, else its own. */
export function sessionReactionThread(session: {
  readonly id: string;
  readonly kind?: string | undefined;
  readonly assistant?: string | undefined;
}): string {
  return session.kind === "assistant" && session.assistant !== undefined
    ? assistantReactionThread(session.assistant)
    : `session:${session.id}`;
}

/**
 * A bubble's reaction key, the same on every client: its role and omp timestamp (ms). Row ids are
 * not: the host's are minted per omp process and Relay desktop reads omp's entry ids.
 */
export const ReactionKey = z.string().regex(/^(?:user|assistant)@\d+$/);
export type ReactionKey = z.infer<typeof ReactionKey>;

/** The reaction key of a `user` or `assistant` bubble sent at `at` (epoch ms). */
export function reactionKey(role: "user" | "assistant", at: number): string {
  return `${role}@${Math.trunc(at)}`;
}

/** The role a reaction key names. */
export function reactionRole(key: string): "user" | "assistant" {
  return key.startsWith("assistant@") ? "assistant" : "user";
}

/** What tapping `emoji` does to a bubble reacted `current` (null: none): the same one clears it, any other replaces it. */
export function toggleReaction(current: string | null, emoji: string): string | null {
  return current === emoji ? null : emoji;
}

export const Reaction = z.object({
  emoji: ReactionEmoji,
  /** The start of the bubble's text, so the agent's note and the feedback log can quote it. */
  excerpt: z.string().max(MAX_REACTION_EXCERPT),
  /** When Isaac reacted (epoch ms). */
  at: ms,
});
export type Reaction = z.infer<typeof Reaction>;

/** Who reacted: Isaac, or an assistant by its agent id. */
export const ISAAC_REACTOR = "isaac";
export const Reactor = AssistantAgentId;
export type Reactor = z.infer<typeof Reactor>;

/** One thread's reactions by `ReactionKey`, then by `Reactor`. */
export const ThreadReactions = z.record(ReactionKey, z.record(Reactor, Reaction));
export type ThreadReactions = z.infer<typeof ThreadReactions>;

/** The excerpt a client sends with a reaction: the bubble's text on one line, cut to MAX_REACTION_EXCERPT. */
export function reactionExcerpt(text: string): string {
  const line = untagged(text).replace(/\s+/g, " ").trim();
  return line.length > MAX_REACTION_EXCERPT ? line.slice(0, MAX_REACTION_EXCERPT) : line;
}

// ---------------------------------------------------------------------------------------------
// Bookmarks: turns Isaac marked in a chat (the turn navigator, Relay desktop and the phone). A turn
// is named by the `ReactionKey` of the bubble it starts at (his message, or an assistant message
// that spoke first), so every device agrees on it. The host keeps one set per thread
// (`bookmark.set`), persists it, and pushes the thread's `bookmarks.snapshot` to every device. Only
// sent to a host whose `welcome.features` has BOOKMARKS_FEATURE; older hosts ignore the frames and
// clients keep bookmarks on the device.
// ---------------------------------------------------------------------------------------------

export const BOOKMARKS_FEATURE = "bookmarks";

/** Most bookmarks kept per thread; the oldest go first. */
export const MAX_BOOKMARKS = 500;

/** One thread's bookmarked turns, oldest first. */
export const ThreadBookmarks = z.array(ReactionKey).max(MAX_BOOKMARKS);
export type ThreadBookmarks = z.infer<typeof ThreadBookmarks>;

// ---------------------------------------------------------------------------------------------
// Dismissed status cards: the one-row cards above a chat's composer (browser work, canvas Join and
// wrap-up, meeting, sign-in, room ready, session work) that Isaac closed. A card's id is the
// client's stable name for it (`canvas:<message id>`, `work:<work id>`, `meeting:<recording id>`,
// `room:<id>:ready`, `signin:<agent>:<message id>`); an id ending in DISMISSED_RUNNING_SUFFIX hides
// the card only while its work runs and lapses when it finishes. The host keeps one set for every
// device (`card.dismiss`), persists it, and pushes the whole `cards.dismissed` set to every device
// on each change. Only sent to a host whose `welcome.features` has CARDS_DISMISSED_FEATURE; older
// hosts ignore the frames and clients keep the set on the device.
// ---------------------------------------------------------------------------------------------

export const CARDS_DISMISSED_FEATURE = "cards.dismissed";

/** Most dismissed card ids kept; the oldest go first. */
export const MAX_DISMISSED_CARDS = 500;

/** Appended to a card's id when it was dismissed while its work still ran: hidden only until it finishes. */
export const DISMISSED_RUNNING_SUFFIX = "#running";

export const DismissedCardId = z.string().min(1).max(200);
export type DismissedCardId = z.infer<typeof DismissedCardId>;

/** Every dismissed card id, oldest first. */
export const DismissedCards = z.array(DismissedCardId).max(MAX_DISMISSED_CARDS);
export type DismissedCards = z.infer<typeof DismissedCards>;

// ---------------------------------------------------------------------------------------------
// Render failures: a chat bubble's media (a markdown image/video/audio, an OpenUI Image, Gallery,
// Compare, Video, Audio or Model) that failed to load or render on a device. Agents can't see the
// client, so Relay desktop and the phone report each failure once per bubble and src
// (`render.failed`); the host logs it to `render-failures.jsonl` and tells the owning agent in a
// quiet background line so it reposts the media in a working form. Only sent to a host whose
// `welcome.features` has RENDER_REPORT_FEATURE.
// ---------------------------------------------------------------------------------------------

export const RENDER_REPORT_FEATURE = "render.report";

/** What failed: the media kind of the element that errored. */
export const RenderKind = z.enum(["image", "video", "audio", "model", "gallery", "compare"]);
export type RenderKind = z.infer<typeof RenderKind>;

/** How the agent embedded it: markdown `![..](..)`, an ```openui block, or a legacy ```ui block. */
export const RenderForm = z.enum(["markdown", "openui", "ui"]);
export type RenderForm = z.infer<typeof RenderForm>;

export const RenderSurface = z.enum(["desktop", "phone"]);
export type RenderSurface = z.infer<typeof RenderSurface>;

/** Longest src and error a report carries; longer ones are cut by the client. */
export const MAX_RENDER_SRC = 2048;
export const MAX_RENDER_ERROR = 300;

/** One render failure as a client reports it (the `render.failed` frame minus `t`). */
export const RenderFailure = z.object({
  thread: ReactionThread,
  message: ReactionKey,
  kind: RenderKind,
  form: RenderForm,
  src: z.string().min(1).max(MAX_RENDER_SRC),
  error: z.string().max(MAX_RENDER_ERROR),
  surface: RenderSurface,
});
export type RenderFailure = z.infer<typeof RenderFailure>;

/** A report's text fields cut to the frame's limits. */
export function renderFailure(failure: RenderFailure): RenderFailure {
  return {
    ...failure,
    src: failure.src.slice(0, MAX_RENDER_SRC),
    error: failure.error.slice(0, MAX_RENDER_ERROR),
  };
}

// ---------------------------------------------------------------------------------------------
// Boards: live dashboards. A board is a titled grid of widget tiles the host stores as JSON and
// streams to subscribed clients. One global `rev` covers every board; each successful write bumps
// it by one and sends the full changed board (or its removal) as a `board.delta`.
// ---------------------------------------------------------------------------------------------

export const MAX_BOARD_WIDGETS = 48;
export const MAX_BOARD_TABS = 12;
export const BOARD_COLUMNS = 12;

/** Board slugs, tab ids and tile ids: lowercase, file-name safe. */
export const BoardSlug = z.string().regex(/^[a-z0-9][a-z0-9-]{0,63}$/);
export const BoardWidgetId = BoardSlug;
export const BoardTabId = BoardSlug;
export const BoardTabTitle = z.string().min(1).max(60);

const BoardSpan = z.number().int().min(1).max(BOARD_COLUMNS);

/** A board widget's live OpenUI Lang source (`Query(...)` for data, refreshing while on screen). */
export const BoardOpenUI = z.string().min(1).max(MAX_LIVE_OPENUI);

/** Longest JSX a Mantine tile holds: room for a few inlined `data:` images (or many https ones). */
export const MAX_BOARD_MANTINE = 200_000;

/**
 * A board tile's ```mantine-widget JSX: the chat fence's contract (a component body or one
 * element, every Mantine name in scope) in the same sandbox (no network but https and `data:` images).
 */
export const BoardMantine = z.string().min(1).max(MAX_BOARD_MANTINE);

/** A Mantine tile's fixed height in px; without it the tile is as tall as its content (up to 1200). */
export const BoardTileHeight = z.number().int().min(40).max(1200);

/**
 * One tile spanning `span` of the board's 12 columns. A live tile carries its `openui` source,
 * which clients that run OpenUI draw (with query data); `spec` is then the host's static render of
 * it at write time, what older clients draw. A Mantine tile carries its `mantine` JSX, drawn in a
 * sandboxed page the tile's width (and `height`, when set) by clients that know the field; `spec`
 * is its fallback for older clients, which drop the unknown keys.
 */
export const BoardWidget = z.object({
  id: BoardWidgetId,
  span: BoardSpan.default(BOARD_COLUMNS),
  spec: WidgetNode,
  openui: BoardOpenUI.optional(),
  mantine: BoardMantine.optional(),
  height: BoardTileHeight.optional(),
});
export type BoardWidget = z.infer<typeof BoardWidget>;

/**
 * A tile as written: a `spec`, an `openui` source the host checks and renders (a `spec` next to it
 * is replaced), or `mantine` JSX the host checks (a `spec` next to it is the older clients' fallback).
 */
export const BoardWidgetInput = z.object({
  id: BoardWidgetId,
  span: BoardSpan.default(BOARD_COLUMNS),
  spec: WidgetNode.optional(),
  openui: BoardOpenUI.optional(),
  mantine: BoardMantine.optional(),
  height: BoardTileHeight.optional(),
});
export type BoardWidgetInput = z.infer<typeof BoardWidgetInput>;

export const BoardTitle = z.string().min(1).max(120);

/** One tab of a board: its own tiles, drawn on their own grid when the tab is picked. */
export const BoardTab = z.object({
  id: BoardTabId,
  title: BoardTabTitle,
  widgets: z.array(BoardWidget).max(MAX_BOARD_WIDGETS),
});
export type BoardTab = z.infer<typeof BoardTab>;

/**
 * A board's tiles live in `widgets`, or, once it has `tabs`, in its tabs (then `widgets` is empty).
 * Tile ids are unique across the whole board, so an id names one tile whichever tab holds it.
 */
export const Board = z
  .object({
    slug: BoardSlug,
    title: BoardTitle,
    workspace: z.string().optional(),
    icon: z.string().optional(),
    widgets: z.array(BoardWidget).max(MAX_BOARD_WIDGETS),
    tabs: z.array(BoardTab).min(1).max(MAX_BOARD_TABS).optional(),
    updatedAt: z.string().datetime(),
  })
  .superRefine((board, ctx) => {
    const seen = new Set<string>();
    const check = (widgets: readonly BoardWidget[], path: (string | number)[]): void => {
      for (const [index, widget] of widgets.entries()) {
        if (seen.has(widget.id))
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            path: [...path, index, "id"],
            message: `duplicate widget id ${widget.id}`,
          });
        seen.add(widget.id);
      }
    };
    check(board.widgets, ["widgets"]);
    if (board.tabs === undefined) return;
    if (board.widgets.length > 0)
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["widgets"],
        message: "a board with tabs keeps its tiles in its tabs",
      });
    const tabs = new Set<string>();
    for (const [index, tab] of board.tabs.entries()) {
      if (tabs.has(tab.id))
        ctx.addIssue({
          code: z.ZodIssueCode.custom,
          path: ["tabs", index, "id"],
          message: `duplicate tab id ${tab.id}`,
        });
      tabs.add(tab.id);
      check(tab.widgets, ["tabs", index, "widgets"]);
    }
  });
export type Board = z.infer<typeof Board>;

/** Every tile of a board, tab by tab (a board without tabs: its `widgets`). */
export function boardWidgets(board: Pick<Board, "widgets" | "tabs">): BoardWidget[] {
  return board.tabs === undefined ? board.widgets : board.tabs.flatMap((tab) => tab.widgets);
}

/** One tab as written in a `BoardPut`. */
export const BoardTabInput = z.object({
  id: BoardTabId,
  title: BoardTabTitle,
  widgets: z.array(BoardWidgetInput).max(MAX_BOARD_WIDGETS).optional(),
});
export type BoardTabInput = z.infer<typeof BoardTabInput>;

/** Body of a create/replace (`PUT /boards/<slug>`); the host fills `slug` and `updatedAt`. */
export const BoardPut = z.object({
  title: BoardTitle,
  workspace: z.string().optional(),
  icon: z.string().optional(),
  widgets: z.array(BoardWidgetInput).max(MAX_BOARD_WIDGETS).optional(),
  tabs: z.array(BoardTabInput).min(1).max(MAX_BOARD_TABS).optional(),
});
export type BoardPut = z.infer<typeof BoardPut>;

/**
 * One edit to an existing board. `upsert.after`: the tile id to place it after (in the same list),
 * null for first; absent keeps an existing tile where it is and appends a new one. An upsert gives
 * `spec`, a live `openui` source (checked and rendered by the host; it wins over a `spec` beside it)
 * or `mantine` JSX (checked by the host; a `spec` beside it is the fallback older clients draw).
 * `upsert.tab` puts the tile in that tab (moving it there from another tab); without it an existing
 * tile stays in its list, and a new one on a board with tabs is refused.
 *
 * `tab` adds a tab (`title` required) or renames (`title`) or moves (`after`: the tab to follow,
 * null for first) an existing one. The first tab of a board takes the board's tiles with it.
 * `remove-tab` drops a tab and its tiles; dropping the last leaves a board without tabs.
 */
export const BoardOp = z.discriminatedUnion("op", [
  z.object({
    op: z.literal("upsert"),
    id: BoardWidgetId,
    span: BoardSpan.optional(),
    spec: WidgetNode.optional(),
    openui: BoardOpenUI.optional(),
    mantine: BoardMantine.optional(),
    height: BoardTileHeight.optional(),
    after: BoardWidgetId.nullable().optional(),
    tab: BoardTabId.optional(),
  }),
  z.object({ op: z.literal("remove"), id: BoardWidgetId }),
  z.object({
    op: z.literal("meta"),
    title: BoardTitle.optional(),
    workspace: z.string().optional(),
    icon: z.string().optional(),
  }),
  z.object({
    op: z.literal("tab"),
    id: BoardTabId,
    title: BoardTabTitle.optional(),
    after: BoardTabId.nullable().optional(),
  }),
  z.object({ op: z.literal("remove-tab"), id: BoardTabId }),
]);
export type BoardOp = z.infer<typeof BoardOp>;

/**
 * A read-only link to one board, or one tab of it (`tab`), served by the host at `/share/<token>`
 * to anyone holding the token: only that board or tab, never its siblings or the board list.
 */
export const BoardShare = z.object({
  token: z.string().regex(/^[A-Za-z0-9_-]{32,64}$/),
  slug: BoardSlug,
  tab: BoardTabId.optional(),
  createdAt: z.string().datetime(),
});
export type BoardShare = z.infer<typeof BoardShare>;

/** Body of `POST /boards/<slug>/shares`: share the whole board, or `tab` alone. */
export const BoardShareCreate = z.object({ tab: BoardTabId.optional() });
export type BoardShareCreate = z.infer<typeof BoardShareCreate>;

/** One tile as a share page draws it: a live tile's `spec` is rendered with data from the page load. */
export type SharedTile = Omit<BoardWidget, "openui">;

/**
 * What `/share/<token>` draws, built by the host on every load. A whole board brings every tab (or
 * one untitled tab for a board without tabs); a shared tab brings only itself, and `tab` names it.
 */
export interface SharedBoard {
  title: string;
  /** The shared tab's title; null when the whole board is shared. */
  tab: string | null;
  updatedAt: string;
  renderedAt: string;
  tabs: { id: string; title: string; widgets: SharedTile[] }[];
  /** The Mantine theme config (`@relay/widget-runtime/theme`) for Mantine tiles; null without any. */
  mantineConfig: unknown;
}

// ---------------------------------------------------------------------------------------------
// Ephemeral input events (phone -> Mac). Units: phone points; t: phone monotonic ms.
// ---------------------------------------------------------------------------------------------

export const ScrollPhase = z.enum(["began", "changed", "ended", "momentum", "momentumEnded"]);
export type ScrollPhase = z.infer<typeof ScrollPhase>;

export const InputEvent = z.discriminatedUnion("k", [
  z.object({ k: z.literal("move"), dx: z.number(), dy: z.number(), t: ms }),
  z.object({ k: z.literal("click"), button: z.enum(["left", "right"]), t: ms }),
  /** Drag = left button held while `move` events flow. `start` presses, `end` releases. */
  z.object({ k: z.literal("drag"), phase: z.enum(["start", "end"]), t: ms }),
  z.object({ k: z.literal("scroll"), dx: z.number(), dy: z.number(), phase: ScrollPhase, t: ms }),
]);
export type InputEvent = z.infer<typeof InputEvent>;

// ---------------------------------------------------------------------------------------------
// Reliable commands (phone -> Mac), acked exactly once.
// ---------------------------------------------------------------------------------------------

export const KeyName = z.enum(["return", "escape", "backspace", "tab"]);
export type KeyName = z.infer<typeof KeyName>;

export const Command = z.discriminatedUnion("kind", [
  /** Type `text` into whatever has keyboard focus on the Mac. */
  z.object({ kind: z.literal("text.insert"), text: z.string().min(1) }),
  z.object({ kind: z.literal("key.press"), key: KeyName }),
  /**
   * Put `image` on the host clipboard and paste it into whatever has keyboard focus (Ctrl+V on
   * Linux, Cmd+V on the Mac). Text from the phone's clipboard goes through `text.insert` instead.
   */
  z.object({ kind: z.literal("clipboard.paste"), image: AgentImage }),
  /**
   * Hand `text` (and any `images`) to an agent session. `submit: true` sends it as the next user
   * turn; `false` only places the text in the session's input so the user can finish it at the
   * keyboard (images cannot be parked there, so they require `submit`). Text may be empty only
   * when images are present.
   */
  z.object({
    kind: z.literal("agent.reply"),
    sessionId: nonEmpty,
    text: z.string(),
    submit: z.boolean(),
    images: z.array(AgentImage).min(1).max(MAX_REPLY_IMAGES).optional(),
  }),
  /**
   * Open a fresh agent session on the host (it shows up in `agents.*` once it registers), or with
   * `resume` (an omp session id) reopen that past session in its own profile. With `prompt`, the
   * host hands that text to the session as its first turn the moment it is ready. After the ack,
   * the host answers `agent.started` with the session id once omp joins.
   */
  z.object({
    kind: z.literal("agent.start"),
    prompt: z.string().min(1).max(MAX_DROP_TEXT).optional(),
    /** Thinking level the session opens with; ignored when its model lacks it. */
    thinkingLevel: nonEmpty.optional(),
    /** Isolated omp auth/session profile. Omitted keeps the host's current account. */
    profile: z.enum(["personal", "work"]).optional(),
    resume: nonEmpty.optional(),
  }),
  /** Change one or more session settings; omitted fields are left alone. */
  z.object({
    kind: z.literal("agent.configure"),
    sessionId: nonEmpty,
    title: nonEmpty.optional(),
    model: z.object({ provider: nonEmpty, id: nonEmpty }).optional(),
    thinkingLevel: nonEmpty.optional(),
  }),
  /** Interrupt whatever the session is doing right now. */
  z.object({ kind: z.literal("agent.abort"), sessionId: nonEmpty }),
  /** Shut the session down: omp exits and the terminal it ran in closes. */
  z.object({ kind: z.literal("agent.end"), sessionId: nonEmpty }),
  /** Answer a pending `agent.ask`: the phone's selections for each question. */
  z.object({
    kind: z.literal("agent.ask.answer"),
    sessionId: nonEmpty,
    askId: nonEmpty,
    results: z.array(AgentAskAnswer).min(1),
  }),
  /** Dismiss a pending `agent.ask` without answering: omp's ask dialog resolves as cancelled. */
  z.object({ kind: z.literal("agent.ask.cancel"), sessionId: nonEmpty, askId: nonEmpty }),
  /**
   * Approve the tool call omp is blocked on (`approvalId` is `AgentApproval.id`); omp then runs
   * it. Destructive calls (`requiresBiometric`) need `confirmed`, else the ack is
   * `biometric_required`.
   */
  z.object({
    kind: z.literal("agent.approve"),
    sessionId: nonEmpty,
    approvalId: nonEmpty,
    confirmed: ApprovalConfirmation.optional(),
  }),
  /** Deny the tool call omp is blocked on; omp reports it denied and carries on. Needs no confirmation. */
  z.object({ kind: z.literal("agent.deny"), sessionId: nonEmpty, approvalId: nonEmpty }),
  /**
   * Add a drop from the phone. Exactly one of `text` or `image`; the host classifies text that
   * is a single URL as a `link`.
   */
  z.object({
    kind: z.literal("drop.put"),
    text: z.string().min(1).max(MAX_DROP_TEXT).optional(),
    image: AgentImage.optional(),
  }),
  z.object({ kind: z.literal("drop.delete"), id: nonEmpty }),
  /** Start the timer of a habit or one-time task (by id) while the gate is locked. */
  z.object({ kind: z.literal("gate.start"), id: nonEmpty }),
  /** Finish the active habit or task; `photo` is the proof a photo habit requires. */
  z.object({ kind: z.literal("gate.done"), id: nonEmpty, photo: AgentImage.optional() }),
  /** Unlock without a habit; the typed reason is logged with the gate's history. */
  z.object({
    kind: z.literal("gate.override"),
    reason: z.string().trim().min(1).max(MAX_GATE_REASON),
  }),
  /**
   * Give a persistent assistant (`agent`, default the registry's first) a new turn. Text may be empty only when images are present (the host nacks a turn with neither).
   * `clientId` names the message, not the attempt: a phone sends it again with the same id after a send it never heard back on,
   * and a host that already delivered that id acks without delivering it twice. Hosts before it ignore it.
   * `retry: true` marks such a send again of a turn already written to a socket and never acked (same `clientId`). A host running
   * the agent as a managed lane keeps a durable receipt per `clientId` written before the turn reaches the agent, and never
   * delivers a retry: it answers from the receipt, or nacks `turn_unknown` (with the `clientId`) when it has none (the turn
   * may have reached an earlier lane or host whose record is gone). A turn without `retry` and without a receipt is new.
   * Other lanes and hosts before it ignore `retry`.
   */
  z.object({
    kind: z.literal("assistant.turn"),
    agent: AssistantAgentId.optional(),
    text: z.string().trim().max(MAX_DROP_TEXT),
    images: z.array(AgentImage).min(1).max(MAX_REPLY_IMAGES).optional(),
    clientId: z.string().min(1).max(MAX_CLIENT_ID).optional(),
    retry: z.literal(true).optional(),
  }),
  /**
   * Credentials for the sign-in an assistant (`agent`, default the registry's first) asked for in
   * message `messageId`. The host types them into the login page of `url` in its browser; the
   * model never sees them.
   */
  z.object({
    kind: z.literal("assistant.signin"),
    agent: AssistantAgentId.optional(),
    messageId: nonEmpty,
    url: nonEmpty,
    username: z.string().max(MAX_SIGNIN_FIELD),
    password: z.string().min(1).max(MAX_SIGNIN_FIELD),
  }),
  /**
   * Close open ask `id` (`OpenAsk.id`) of assistant `agent`'s thread: `answered` when Isaac tapped
   * one of its answers or typed one on its card (`answer`), `dismissed` when he waved it away. For a
   * "replies" or "ask" ask the phone also sends the answer as his turn; a "session" ask's answer goes
   * only here, and the host delivers it to the asking session. Every client gets the thread's next
   * `assistant.snapshot` without it. An id no longer open acks ok; an unknown agent nacks
   * `invalid_command`. Only sent to a host whose snapshots carry `asks`.
   */
  z.object({
    kind: z.literal("assistant.ask.resolve"),
    agent: AssistantAgentId,
    id: z.string().regex(/^[0-9a-f]{8}$/),
    how: z.enum(["answered", "dismissed"]),
    answer: z.string().trim().min(1).max(MAX_ASK_ANSWER).optional(),
  }),
  /**
   * Add an assistant to the host's registry: `title` names it, `id` defaults to the title in
   * lowercase-dash form, `scope` is what it is for in the user's words. The host scaffolds its
   * prime (a setup interview) and memory; every client gets the new `assistant.agents` list. With
   * `start`, the host starts its thread with "Hi <title>", which begins the interview. A taken or
   * invalid id or title nacks `invalid_command`.
   */
  z.object({
    kind: z.literal("assistant.create"),
    id: AssistantAgentId.max(32).optional(),
    title: z.string().trim().min(1).max(40),
    scope: z.string().trim().max(200).optional(),
    start: z.boolean().optional(),
  }),
  /**
   * Set assistant `agent`'s model and/or live-call voice in the host's registry. `model`: omp's
   * `provider/id`, optionally `:thinking` (e.g. `anthropic/claude-opus-5-5:high`); it applies when the
   * assistant's session next starts. `liveVoice`: one of `LIVE_VOICES`, or null for the host's default;
   * it applies from the next call. Every client gets the new `assistant.agents` list. An unknown agent,
   * an invalid model or neither field nacks `invalid_command`.
   */
  z.object({
    kind: z.literal("assistant.configure"),
    agent: AssistantAgentId,
    model: z.string().trim().min(1).max(120).optional(),
    liveVoice: LiveVoice.nullable().optional(),
  }),
]);
export type Command = z.infer<typeof Command>;

/**
 * Why a command was not carried out. `turn_unknown` is not a refusal: an `assistant.turn` was
 * handed to the assistant but the host never saw it taken, so it may have landed. The phone keeps
 * that turn (words, photos, `clientId`) as "may have been delivered" and sends it again only on
 * Isaac's tap, with the same `clientId`, which the host answers once. `clientId` is that turn's.
 * A phone from before the code fails to parse the frame and drops it, so its turn times out as
 * Not confirmed (Try again with the same `clientId`), never back to the composer.
 */
export const AckError = z.object({
  code: z.enum([
    "accessibility_denied",
    "agent_not_found",
    "agent_cannot_respond",
    "biometric_required",
    "agent_launch_failed",
    "agent_configure_failed",
    "invalid_command",
    "internal",
    "drop_unavailable",
    "drop_not_found",
    "gate_unavailable",
    "gate_failed",
    "turn_unknown",
  ]),
  message: z.string(),
  clientId: z.string().min(1).max(MAX_CLIENT_ID).optional(),
});
export type AckError = z.infer<typeof AckError>;

// ---------------------------------------------------------------------------------------------
// Phone -> Mac frames
// ---------------------------------------------------------------------------------------------

export const ClientHello = z.object({
  t: z.literal("hello"),
  v: z.literal(PROTOCOL_VERSION),
  deviceId: nonEmpty,
  deviceName: nonEmpty,
  platform: z.literal("ios"),
});

/** A file in a transcript's subagent folder: a subagent's transcript (`.jsonl`) or its result note (`.md`). */
export const SessionSub = z.object({
  name: nonEmpty,
  size: z.number().int().nonnegative(),
  mtime: z.number(),
});
export type SessionSub = z.infer<typeof SessionSub>;
/** A top-level omp transcript on the host: `sessions/<dir>/<name>`, `mtime` in ms. */
export const SessionFile = z.object({
  /** The named omp profile whose store holds the transcript; absent for the default `~/.omp/agent`. */
  profile: nonEmpty.optional(),
  dir: nonEmpty,
  name: nonEmpty,
  size: z.number().int().nonnegative(),
  mtime: z.number(),
  /**
   * A recently written transcript's direct subagent files (`<dir>/<session stem>/<name>`), read with
   * `session.read` and `parent` = the session stem; absent when it has none (or older hosts).
   */
  subs: z.array(SessionSub).optional(),
});
export type SessionFile = z.infer<typeof SessionFile>;
/**
 * Read or save one of an assistant's two instruction files on the host, for a desktop that has no
 * copy of them (a thin client): `prime` is `.omp/assistant/agents/<agent>/prime.md`, `thread` is
 * the agent's thread memory (`work/eva/agents/<agent>/thread.md`, or `work/agents/...` in a
 * starter home). Nothing else is reachable. `version` is `read` without the text, for a poll.
 * `save` replaces an existing file atomically; it fails `changed-on-disk` when the file no longer
 * has `expectedHash` (unless `force`).
 */
export const AssistantFileReq = z.object({
  t: z.literal("assistant.file.req"),
  rid: z.string().min(1).max(64),
  agent: AssistantAgentId,
  file: z.enum(["prime", "thread"]),
  op: z.enum(["read", "version", "save"]),
  text: z.string().max(2_000_000).optional(),
  expectedHash: z.string().max(128).nullable().optional(),
  force: z.boolean().optional(),
});
export type AssistantFileReq = z.infer<typeof AssistantFileReq>;

/** What a file was when read; a save refuses when the host's copy no longer matches `hash` (sha1 of its bytes). */
export const AssistantFileVersion = z.object({
  mtimeMs: z.number(),
  size: z.number().int().nonnegative(),
  hash: z.string().max(128),
});
export type AssistantFileVersion = z.infer<typeof AssistantFileVersion>;

/** Answer to `assistant.file.req`. `code` names a failure a client acts on; `error` is for people. */
export const AssistantFileRes = z.object({
  t: z.literal("assistant.file.res"),
  rid: z.string().min(1).max(64),
  ok: z.boolean(),
  /** `read`: the file's text (absent when it is binary or too large, see `kind`). */
  text: z.string().optional(),
  kind: z.enum(["text", "binary", "too-large"]).optional(),
  /** The file's absolute path on the host (its real path), for clients that key a file by it. */
  path: z.string().optional(),
  version: AssistantFileVersion.optional(),
  code: z.enum(["not-found", "changed-on-disk", "unknown-agent", "invalid", "internal"]).optional(),
  error: z.string().optional(),
});
export type AssistantFileRes = z.infer<typeof AssistantFileRes>;

export const ClientMessage = z.discriminatedUnion("t", [
  ClientHello,
  /** proof = hex(HMAC-SHA256(secret, nonce)) */
  z.object({ t: z.literal("auth"), proof: nonEmpty }),
  z.object({ t: z.literal("pair.request") }),
  z.object({ t: z.literal("pair.confirm"), pin: z.string().regex(/^\d{6}$/) }),
  z.object({ t: z.literal("input"), events: z.array(InputEvent).min(1).max(256) }),
  z.object({ t: z.literal("cmd"), id: nonEmpty, cmd: Command }),
  z.object({ t: z.literal("ping"), ts: ms }),
  z.object({ t: z.literal("agents.get") }),
  z.object({ t: z.literal("agent.subscribe"), sessionId: nonEmpty }),
  z.object({ t: z.literal("agent.unsubscribe"), sessionId: nonEmpty }),
  /** Ask which models/thinking levels/skills a session offers; answered by `agent.options`. */
  z.object({ t: z.literal("agent.options"), sessionId: nonEmpty }),
  /** Fetch the bytes behind an `AgentImageRef`; answered by `agent.image`. */
  z.object({ t: z.literal("agent.image"), sessionId: nonEmpty, id: nonEmpty }),
  /** List the host's omp transcripts, past and live; answered by `sessions.list`. */
  z.object({ t: z.literal("sessions.list") }),
  /**
   * Raw transcript bytes from `offset` (capped per frame); answered by `session.chunk`. `parent` names a
   * subagent transcript: the folders below `dir` that hold it (`<session stem>[/<subagent stem>...]`, "/"-joined).
   */
  z.object({
    t: z.literal("session.read"),
    profile: nonEmpty.optional(),
    dir: nonEmpty,
    parent: nonEmpty.optional(),
    name: nonEmpty,
    offset: z.number().int().nonnegative(),
    limit: z.number().int().positive().optional(),
  }),
  /** An omp image blob by sha256; answered by `blob.data`. */
  z.object({ t: z.literal("blob.read"), hash: nonEmpty }),
  /**
   * Have the host push a notification to this device when a session starts waiting on the user.
   * `token` is an Expo push token; the host keeps it per paired device until `push.unregister`.
   */
  z.object({ t: z.literal("push.register"), token: nonEmpty }),
  z.object({ t: z.literal("push.unregister") }),
  /**
   * The assistants this device wants no pushes from (replies, waits, canvas invitations). The host
   * keeps the list per paired device (`muted` replaces it) and filters every push on it. Sent on
   * each connection and on each change; an older host ignores the frame.
   */
  z.object({ t: z.literal("push.prefs"), muted: z.array(AssistantAgentId).max(100) }),
  /** Ask for the drop history; answered by `drop.list`. */
  z.object({ t: z.literal("drop.list") }),
  /** Start receiving `board.delta` on this socket; answered by `board.snapshot`. */
  z.object({ t: z.literal("board.subscribe") }),
  /** Re-request every board (after a rev gap); answered by `board.snapshot`. */
  z.object({ t: z.literal("board.get") }),
  /**
   * Ask for an assistant's durable conversation (`agent`, default the registry's first); answered by `assistant.snapshot`.
   * `rows`: send this socket only the newest `rows` rows of it, now and on every later change (`older` counts the rest).
   * Absent, the whole thread, as hosts before it always send.
   */
  z.object({
    t: z.literal("assistant.get"),
    agent: AssistantAgentId.optional(),
    rows: z.number().int().positive().max(MAX_ASSISTANT_ROWS).optional(),
  }),
  /** Ask which assistant threads the host runs; answered by `assistant.agents`. */
  z.object({ t: z.literal("assistant.agents") }),
  /** Ask for the habit gate's current state; answered by `gate.status`. */
  z.object({ t: z.literal("gate.get") }),
  /** Ask for every omp account's plan usage; answered by `usage.snapshot` (refreshes when older than a minute). */
  z.object({ t: z.literal("usage.get") }),
  /** Refetch usage now; `usage.snapshot` follows (refreshing, then done). */
  z.object({ t: z.literal("usage.refresh") }),
  /** Ask for what the host's omp sessions cost; answered at once by the cached `stats.snapshot` (refreshes in the background when stale). Only sent to a host whose `welcome.features` has STATS_FEATURE. */
  z.object({ t: z.literal("stats.get") }),
  /** Ask for the Catch Up deck; answered by `catchup.snapshot`. */
  z.object({ t: z.literal("catchup.list") }),
  /** Mark a Catch Up item read or unread; every phone gets the new `catchup.snapshot`. Unknown ids are ignored. */
  z.object({ t: z.literal("catchup.mark"), id: nonEmpty, read: z.boolean() }),
  /**
   * Hand a Catch Up item to an assistant: the host sends it (with `note`) to that assistant's thread as
   * Isaac's turn and marks it read with `handedTo`. Unknown ids or agents re-send the snapshot unchanged.
   */
  z.object({
    t: z.literal("catchup.handoff"),
    id: nonEmpty,
    agent: AssistantAgentId,
    note: z.string().trim().max(MAX_CATCHUP_NOTE).optional(),
  }),
  /** An assistant hands an item back (also `POST /catchup/bounce` on loopback): unread again, first in the deck, `reason` shown on the card. */
  z.object({
    t: z.literal("catchup.bounce"),
    id: nonEmpty,
    agent: AssistantAgentId,
    reason: z.string().trim().min(1).max(MAX_CATCHUP_NOTE),
  }),
  /**
   * Isaac's note on why a card does or does not need him (`signal`, `text` or both; neither is answered
   * `ok: false`): the host appends it with the card's fields to Nova's notes and answers `catchup.noted`.
   * The card's state does not change.
   */
  z.object({
    t: z.literal("catchup.note"),
    id: nonEmpty,
    signal: CatchUpSignal.optional(),
    text: z.string().trim().max(MAX_CATCHUP_NOTE).default(""),
  }),
  /** Ask for the discovery feed; answered by `feed.snapshot`. */
  z.object({ t: z.literal("feed.list") }),
  /** Isaac liked, saved or skipped a feed card: the host appends it to `signals.jsonl`, which the next fetch ranks with. No answer. */
  z.object({
    t: z.literal("feed.signal"),
    id: nonEmpty,
    action: FeedAction,
    title: z.string().max(400),
    source: z.string().max(80),
  }),
  /** Ask for a thread's reactions; answered by `reactions.snapshot`. */
  z.object({ t: z.literal("reactions.get"), thread: ReactionThread }),
  /** Ask for a thread's bookmarks; answered by `bookmarks.snapshot`. Only sent to a host whose `welcome.features` has BOOKMARKS_FEATURE. */
  z.object({ t: z.literal("bookmarks.get"), thread: ReactionThread }),
  /** Bookmark (`on`) or unbookmark the turn that starts at bubble `message` of `thread`. Every device gets the new `bookmarks.snapshot`; no change re-sends it to the sender only. */
  z.object({
    t: z.literal("bookmark.set"),
    thread: ReactionThread,
    message: ReactionKey,
    on: z.boolean(),
  }),
  /** Ask for the dismissed status cards; answered by `cards.dismissed`. Only sent to a host whose `welcome.features` has CARDS_DISMISSED_FEATURE. */
  z.object({ t: z.literal("cards.get") }),
  /** Dismiss (`on`) or restore (undo) status card `id`. Every device gets the new `cards.dismissed`; no change re-sends it to the sender only. */
  z.object({ t: z.literal("card.dismiss"), id: DismissedCardId, on: z.boolean() }),
  /**
   * React `emoji` to bubble `message` (its `reactionKey`) of `thread`, replacing any reaction it had.
   * `excerpt` is `reactionExcerpt` of its text. Every device gets the thread's new `reactions.snapshot`;
   * the agent hears it quietly on its next turn.
   */
  z.object({
    t: z.literal("reaction.set"),
    thread: ReactionThread,
    message: ReactionKey,
    emoji: ReactionEmoji,
    excerpt: z.string().max(MAX_REACTION_EXCERPT),
  }),
  /** Take back the reaction on bubble `message` of `thread`; unknown ones re-send the snapshot unchanged. */
  z.object({ t: z.literal("reaction.clear"), thread: ReactionThread, message: ReactionKey }),
  /**
   * Bubble `message` of `thread` failed to show media `src` on this device (see RenderFailure).
   * Fire and forget; clients send each message+src once. Only sent to a host whose
   * `welcome.features` has RENDER_REPORT_FEATURE.
   */
  RenderFailure.extend({ t: z.literal("render.failed") }),
  /** Ask for a thread's artifacts; every device gets its `artifacts.snapshot` (Relay desktop refreshes stale states from it). */
  z.object({ t: z.literal("artifacts.get"), thread: ArtifactThread }),
  /** Ask for the activity list; every device gets its `activity.snapshot` (the host also pushes one after every change). */
  z.object({ t: z.literal("activity.get") }),
  /**
   * Change a thread's artifacts or tabs as `by` (`isaac` from the UI, else the agent). Answered by
   * `artifacts.acted` with the same `rid`; a change also pushes the thread's snapshot to every device.
   */
  z.object({
    t: z.literal("artifacts.act"),
    thread: ArtifactThread,
    rid: z.string().min(1).max(64),
    by: ArtifactActor,
    action: ArtifactAction,
  }),
  /** Ask for a one-time ticket to open VNC_PATH; answered by `vnc.ticket` or `vnc.unavailable`. */
  z.object({ t: z.literal("vnc.open") }),
  /** List the canvas rooms the host holds; answered by `canvas.rooms` (also pushed on every change). */
  z.object({ t: z.literal("canvas.get") }),
  /** Ask to enter the canvas room on `slug`; answered by `canvas.access`, or `canvas.unavailable` when no room is live there. */
  z.object({ t: z.literal("canvas.open"), slug: CanvasSlug }),
  /**
   * Escalate `item` to the phone. Only the escalator (`ESCALATOR_DEVICE_ID`) may send it; the host
   * stores it, relays it to every other device and pushes a notification for a new id.
   */
  z.object({ t: z.literal("inbox.item"), item: InboxItem }),
  /**
   * An item closed on this device (EvaOS: answered on the Mac or in the chat). The host forgets it,
   * relays the frame to the other devices and withdraws the phone notification. A phone does not
   * send it for its own answer: the host derives it from the `agent.approve`, `agent.deny` or
   * `agent.ask.answer` it carries out.
   */
  z.object({ t: z.literal("inbox.resolve"), ...InboxResolveFields }),
  /**
   * Call assistant `agent` on this socket; ends any call already on it. Answered by `call.state`.
   * `request`: the "call me when it's done" request whose ring the phone answered (the "<assistant> is
   * calling" push); the host opens the call with that request's greeting. Older hosts drop it.
   */
  z.object({
    t: z.literal("call.start"),
    callId: CallId,
    agent: AssistantAgentId,
    request: z.string().min(1).max(100).optional(),
  }),
  /** About 100 ms of microphone, PCM16 LE mono at CALL_INPUT_RATE, base64. Ignored for any other call. */
  z.object({ t: z.literal("call.audio"), callId: CallId, pcm: CallAudio }),
  /** The phone stopped (or resumed) sending its microphone; the host drops any half-heard utterance. */
  z.object({ t: z.literal("call.mute"), callId: CallId, muted: z.boolean() }),
  /** Hang up. `reason`: why the phone ended it (a failure, with diagnostics); the host logs it. Answered with `call.state` `ended`. */
  z.object({ t: z.literal("call.end"), callId: CallId, reason: z.string().max(2000).optional() }),
  /** Start a GPT-Live call with assistant `agent` from this WebRTC SDP offer. Answered by `live.answer`, or `live.state` `ended`. */
  z.object({ t: z.literal("live.start"), callId: CallId, agent: AssistantAgentId, sdp: LiveSdp }),
  /** Hang up live call `callId` (the phone also sends `session.close` on its data channel). `reason`: why, when it failed. */
  z.object({ t: z.literal("live.end"), callId: CallId, reason: z.string().max(2000).optional() }),
  /** Claim live call `callId` with `agent` again on a new socket after the old one closed. Answered by `live.state`: where it stands, or `ended` when the host no longer has it. */
  z.object({ t: z.literal("live.resume"), callId: CallId, agent: AssistantAgentId }),
  /** Ask for Studio's jobs, uploads and backends; answered by `studio.state`. */
  z.object({ t: z.literal("studio.list") }),
  /** Create, quote, cancel, delete, upload, grab a frame or refresh in Studio; answered by `studio.res` with the same `rid`. */
  z.object({ t: z.literal("studio.req"), rid: StudioRid, op: StudioOp }),
  /** Reviews: the queue, one item's detail, Done, a confirmed post, an Astra ask; answered by `reviews.res` with the same `rid`. */
  z.object({ t: z.literal("reviews.req"), rid: ReviewsRid, op: ReviewsOp }),
  /** Read or save an assistant's prime.md or thread.md on the host (`AssistantFileReq`); answered by `assistant.file.res` with the same `rid`. */
  AssistantFileReq,
  /**
   * A look at the work behind one turn of assistant `agent`'s thread (`turn-work.ts`): the turn holding `at`
   * (a row's or a turn's `at`; absent: the live session's newest turn), `row` the phone row's id, which names the
   * earlier transcript an older row came from. With `detail` (a step id, or THINKING_DETAIL) the full text behind
   * that part instead. Answered by `assistant.work.res` with the same `rid`. Only sent to a host whose
   * `welcome.features` has ASSISTANT_WORK_FEATURE.
   */
  z.object({
    t: z.literal("assistant.work.req"),
    rid: z.string().min(1).max(64),
    agent: AssistantAgentId,
    at: ms.optional(),
    row: z.string().min(1).max(200).optional(),
    detail: z.string().min(1).max(200).optional(),
  }),
  /** Run one allowlisted read-only query tool (`QUERY_TOOLS`) for a live widget; answered by `query.res` with the same `rid`. Only sent to a host whose `welcome.features` has "query". */
  z.object({
    t: z.literal("query.req"),
    rid: z.string().min(1).max(64),
    tool: z.string().min(1).max(64),
    args: z.record(z.unknown()).optional(),
  }),
  /**
   * The files this socket's editor has open (absolute host paths), replacing what it said before.
   * The host watches them and sends `files.edit` when one changes; the first one also starts
   * `files.presence` on this socket. Only sent to a host whose `welcome.features` has FILES_PRESENCE_FEATURE.
   */
  z.object({ t: z.literal("files.open"), paths: z.array(HostFilePath).max(200) }),
  /** Where Isaac's caret is now in an open file; null when no file has it. Agents read it through the host. */
  z.object({ t: z.literal("files.caret"), focus: FileFocus.nullable() }),
  /** Isaac's editor is saving `path` with these bytes (sha1 hex): that write is his, not an agent's. */
  z.object({ t: z.literal("files.saved"), path: HostFilePath, hash: z.string().min(1).max(128) }),
  ...MeetingsClientFrames,
  ...RoomsClientFrames,
  /** This desktop can be driven by the host's agents (ControlPresence). Only sent to a host whose `welcome.features` has CONTROL_FEATURE. */
  ControlPresence,
  ...WorkspaceClientFrames,
  ...CanvasFilesClientFrames,
  ...VaultClientFrames,
  ...TicketsClientFrames,
  /** The answer to `control.req` with the same rid. */
  z.object({ t: z.literal("control.res"), rid: ControlRid, result: ControlResult }),
]);
export type ClientMessage = z.infer<typeof ClientMessage>;

// ---------------------------------------------------------------------------------------------
// Mac -> phone frames
// ---------------------------------------------------------------------------------------------

export const ErrorCode = z.enum([
  "version_mismatch",
  "unknown_device", // secret no longer on the Mac; phone must forget it and re-pair
  "auth_failed",
  "protocol", // malformed frame or wrong phase
  "busy", // another pairing is in progress
]);
export type ErrorCode = z.infer<typeof ErrorCode>;

export const PairFailure = z.enum(["wrong_pin", "rejected", "timeout", "too_many_attempts"]);
export type PairFailure = z.infer<typeof PairFailure>;

/** How omp handled a device's answer to a dialog (`agent.ask.resolved` / `agent.approval.resolved` `outcome`). */
export const DialogAnswerOutcome = z.enum(["observed", "cancelled", "unknown"]);
export type DialogAnswerOutcome = z.infer<typeof DialogAnswerOutcome>;

export const ServerMessage = z.discriminatedUnion("t", [
  z.object({ t: z.literal("challenge"), nonce: nonEmpty }),
  /** Device not paired. Phone shows the pairing UI and sends pair.request. */
  z.object({ t: z.literal("unpaired") }),
  /** Mac is showing the PIN; phone shows the PIN entry. */
  z.object({ t: z.literal("pair.pending") }),
  /** Paired. `secret` is hex; the phone stores it and never sends it again. */
  z.object({ t: z.literal("pair.ok"), secret: nonEmpty }),
  z.object({ t: z.literal("pair.failed"), reason: PairFailure }),
  /** `features`: what this host answers beyond the base protocol ("query": `query.req`); absent on older hosts. */
  z.object({ t: z.literal("welcome"), state: Snapshot, features: z.array(z.string()).optional() }),
  z.object({ t: z.literal("error"), code: ErrorCode, message: z.string() }),
  z.object({ t: z.literal("mac.state"), mac: MacState }),
  z.object({
    t: z.literal("agents.snapshot"),
    rev: z.number().int(),
    sessions: z.array(AgentSession),
  }),
  z.object({
    t: z.literal("agents.delta"),
    rev: z.number().int(),
    upsert: z.array(AgentSession).optional(),
    remove: z.array(nonEmpty).optional(),
  }),
  z.object({
    t: z.literal("agent.conversation"),
    sessionId: nonEmpty,
    rev: z.number().int(),
    messages: z.array(AgentMessage),
  }),
  z.object({
    t: z.literal("agent.messages"),
    sessionId: nonEmpty,
    rev: z.number().int(),
    append: z.array(AgentMessage),
  }),
  /**
   * The full text so far of a message that was appended with `streaming: true`. Idempotent and
   * unsequenced: the last one (`streaming: false`) is the final text. Ignored when the phone does
   * not hold `id`; the next `agent.conversation` carries the settled message.
   */
  z.object({
    t: z.literal("agent.message.update"),
    sessionId: nonEmpty,
    id: nonEmpty,
    text: z.string(),
    streaming: z.boolean(),
  }),
  z.object({
    t: z.literal("agent.options"),
    sessionId: nonEmpty,
    models: z.array(AgentModel),
    skills: z.array(AgentSkill),
  }),
  /** The session is blocked on omp's `ask` tool; render the choices and answer with `agent.ask.answer`. */
  z.object({ t: z.literal("agent.ask"), sessionId: nonEmpty, ask: AgentAsk }),
  /**
   * A pending ask was answered or cancelled (from the terminal or another device); dismiss its card.
   * `outcome` (own `rpc-ui` lanes only): how omp handled an answer a device wrote; the answer's ack
   * means only sent. `observed` taken, `cancelled` omp had closed the dialog (not used), `unknown` unconfirmed.
   */
  z.object({ t: z.literal("agent.ask.resolved"), sessionId: nonEmpty, id: nonEmpty, outcome: DialogAnswerOutcome.optional() }),
  /** The session is blocked on a tool approval; answer with `agent.approve` or `agent.deny`. */
  z.object({ t: z.literal("agent.approval"), sessionId: nonEmpty, approval: AgentApproval }),
  /** A pending approval was settled (here, in the terminal or on another device); dismiss it. `outcome` as for `agent.ask.resolved`. */
  z.object({ t: z.literal("agent.approval.resolved"), sessionId: nonEmpty, id: nonEmpty, outcome: DialogAnswerOutcome.optional() }),
  /**
   * An item the escalation engine in EvaOS wants Isaac to see on the phone (`ESCALATOR_DEVICE_ID`
   * sends it, the host relays it to every other device). A new id also pushes a Time Sensitive
   * notification; the same id again (a changed `more`) updates what is already shown, and `silent`
   * skips the push. Replayed to a device right after it authenticates, so a phone never misses
   * one that opened while it was away.
   */
  z.object({ t: z.literal("inbox.item"), item: InboxItem }),
  /** The item closed (answered on the Mac, in the chat, or on a phone); withdraw its notification. */
  z.object({ t: z.literal("inbox.resolve"), ...InboxResolveFields }),
  /** `image` is null when the session no longer has that image. */
  z.object({
    t: z.literal("agent.image"),
    sessionId: nonEmpty,
    id: nonEmpty,
    image: AgentImage.nullable(),
  }),
  /** Answer to `sessions.list`: top-level transcripts, newest first. */
  z.object({ t: z.literal("sessions.list"), files: z.array(SessionFile) }),
  /** `data` is base64 of the bytes at `offset`; null when the file is missing or not an allowed transcript. `size` is the whole file's. */
  z.object({
    t: z.literal("session.chunk"),
    profile: nonEmpty.optional(),
    dir: nonEmpty,
    parent: nonEmpty.optional(),
    name: nonEmpty,
    offset: z.number().int().nonnegative(),
    data: z.string().nullable(),
    size: z.number().int().nonnegative(),
  }),
  /**
   * Sent after the ack of `agent.start` (request `id`) once the launched omp has joined: the
   * session it became (the resumed one's own id for `resume`).
   */
  z.object({ t: z.literal("agent.started"), id: nonEmpty, sessionId: nonEmpty }),
  /** `data` is base64; `mime` and `data` are null when there is no such blob. */
  z.object({
    t: z.literal("blob.data"),
    hash: nonEmpty,
    mime: z.string().nullable(),
    data: z.string().nullable(),
  }),
  /** Full durable thread of assistant `agent`, sent on request and after each completed turn. */
  z.object({
    t: z.literal("assistant.snapshot"),
    agent: AssistantAgentId,
    snapshot: AssistantSnapshot,
  }),
  /** Answer to `assistant.agents`: the host's assistant threads in registry order (the first is the default). */
  z.object({ t: z.literal("assistant.agents"), agents: z.array(AssistantAgent) }),
  /** A drop was added on either side; also mirrored as a push notification for host-origin drops. */
  z.object({ t: z.literal("drop.new"), drop: Drop }),
  z.object({ t: z.literal("drop.removed"), id: nonEmpty }),
  /** Answer to `drop.list`: the whole history, newest first. */
  z.object({ t: z.literal("drop.list"), drops: z.array(Drop).max(MAX_DROPS) }),
  /** Every board at `rev`; the answer to `board.subscribe` and `board.get`. */
  z.object({ t: z.literal("board.snapshot"), rev: z.number().int(), boards: z.array(Board) }),
  /** One write: the changed board in full, or the slug that was deleted (exactly one of the two). */
  z.object({
    t: z.literal("board.delta"),
    rev: z.number().int(),
    board: Board.optional(),
    removed: BoardSlug.optional(),
  }),
  /** The habit gate changed, or the answer to `gate.get`. `null`: no bridge reports a gate on this host. */
  z.object({ t: z.literal("gate.status"), gate: GateStatus.nullable() }),
  /** Usage of every omp account; the answer to `usage.get`/`usage.refresh`, and pushed when a refresh ends. */
  z.object({ t: z.literal("usage.snapshot"), usage: UsageSnapshot }),
  /** omp usage stats (cost, requests, models, folders, agents); the answer to `stats.get`, and pushed when a refresh starts and ends. */
  z.object({ t: z.literal("stats.snapshot"), stats: StatsSnapshot }),
  /** The Catch Up deck; the answer to `catchup.list`, and pushed when the feed or read state changes. */
  CatchUpSnapshot.extend({ t: z.literal("catchup.snapshot") }),
  /** Answer to `catchup.note`: `ok` false when the host has no notes file or the card left the feed. */
  z.object({ t: z.literal("catchup.noted"), id: nonEmpty, ok: z.boolean() }),
  /** Isaac's discovery feed (`work/discovery-feed/feed.json` in the Eva hub); the answer to `feed.list`. */
  FeedSnapshot.extend({ t: z.literal("feed.snapshot") }),
  /** A thread's reactions: the answer to `reactions.get`, and pushed to every device when they change. */
  z.object({
    t: z.literal("reactions.snapshot"),
    thread: ReactionThread,
    reactions: ThreadReactions,
  }),
  /** A thread's bookmarked turns: the answer to `bookmarks.get`, and pushed to every device when they change. */
  z.object({
    t: z.literal("bookmarks.snapshot"),
    thread: ReactionThread,
    messages: ThreadBookmarks,
  }),
  /** Every dismissed status card id: the answer to `cards.get`, and pushed to every device when the set changes. */
  z.object({ t: z.literal("cards.dismissed"), ids: DismissedCards }),
  /** A thread's artifacts and tab bar: the answer to `artifacts.get`, and pushed to every device when they change. */
  z.object({
    t: z.literal("artifacts.snapshot"),
    thread: ArtifactThread,
    items: z.array(Artifact).max(MAX_ARTIFACTS),
    tabs: z.array(ArtifactTab).max(MAX_ARTIFACT_TABS),
  }),
  /** Everything agents are running now and earlier today: helpers, sessions, harnesses and canvas rooms. */
  z.object({ t: z.literal("activity.snapshot"), items: z.array(ActivityItem).max(MAX_ACTIVITY) }),
  /** Answer to `artifacts.act`: `error` says why it was refused (shown to the agent as is); `id` names what `add` / `tab.add` made. */
  z.object({
    t: z.literal("artifacts.acted"),
    rid: z.string().min(1).max(64),
    ok: z.boolean(),
    error: z.string().max(400).optional(),
    id: z.string().max(2100).optional(),
  }),
  /** Answer to `vnc.open`: open `VNC_PATH?ticket=<ticket>` within VNC_TICKET_TTL_MS. Single use. */
  z.object({ t: z.literal("vnc.ticket"), ticket: nonEmpty }),
  /** Answer to `vnc.open` when nothing listens on the Mac's VNC port: Screen Sharing is off. */
  z.object({ t: z.literal("vnc.unavailable") }),
  /** Every canvas room the host holds at `rev`: the answer to `canvas.get`, and pushed to every socket on any change. */
  z.object({
    t: z.literal("canvas.rooms"),
    rev: z.number().int().nonnegative(),
    rooms: z.array(CanvasRoomInfo).max(200),
  }),
  /**
   * Answer to `canvas.open`: load `path` (host-relative, e.g. `/canvas/<slug>/?token=…`) from the
   * host's http origin. The token opens the page, its websocket and its images until `expiresAt`.
   */
  z.object({
    t: z.literal("canvas.access"),
    slug: CanvasSlug,
    path: z.string().min(1).max(500),
    token: nonEmpty,
    expiresAt: ms,
  }),
  /** Answer to `canvas.open` when no live room is on `slug` (the session ended): `reason` is one line for the UI. */
  z.object({ t: z.literal("canvas.unavailable"), slug: CanvasSlug, reason: z.string().max(400) }),
  /**
   * Where call `callId` with assistant `agent` stands. `text` is what was just heard (`thinking`)
   * or is being said (`speaking`); `error` comes with `ended` when the call failed.
   */
  z.object({
    t: z.literal("call.state"),
    callId: CallId,
    agent: AssistantAgentId,
    state: CallState,
    text: z.string().optional(),
    error: z.string().optional(),
  }),
  /** Reply audio, PCM16 LE mono at CALL_OUTPUT_RATE, base64; play in order, dropping any `gen` below the last `call.flush`. */
  z.object({
    t: z.literal("call.audio"),
    callId: CallId,
    gen: z.number().int().nonnegative(),
    pcm: CallAudio,
  }),
  /** Barge-in: stop playback now and drop queued or late audio of generations below `gen`. */
  z.object({ t: z.literal("call.flush"), callId: CallId, gen: z.number().int().nonnegative() }),
  /** OpenAI's SDP answer for the offer in `live.start`; `sessionId` is the GPT-Live session. */
  z.object({
    t: z.literal("live.answer"),
    callId: CallId,
    agent: AssistantAgentId,
    sessionId: nonEmpty,
    sdp: LiveSdp,
  }),
  /** Where live call `callId` stands (see LiveState); `text`: the words the assistant is working on (`thinking`). */
  z.object({
    t: z.literal("live.state"),
    callId: CallId,
    agent: AssistantAgentId,
    state: LiveState,
    text: z.string().optional(),
    error: z.string().optional(),
    fallback: z.boolean().optional(),
  }),
  /** Studio's jobs, uploads and backends: the answer to `studio.list`, and pushed when uploads or backends change. */
  StudioState.extend({ t: z.literal("studio.state") }),
  /** One Studio job changed (created, progressed, finished); pushed to every device. */
  z.object({ t: z.literal("studio.job"), job: StudioJob }),
  /** A Studio job or upload was deleted. */
  z.object({ t: z.literal("studio.removed"), id: nonEmpty }),
  /** Studio's projects or references changed; pushed to every device. */
  StudioLibrary.extend({ t: z.literal("studio.library") }),
  /** SAM 2.1's objects for one image changed (queued, running, done, failed); pushed to every device. */
  StudioSegments.extend({ t: z.literal("studio.segments") }),
  /** Answer to `studio.req`. */
  StudioResult.extend({ t: z.literal("studio.res") }),
  /** Answer to `reviews.req`. */
  ReviewsResult.extend({ t: z.literal("reviews.res") }),
  /** Answer to `assistant.file.req`. */
  AssistantFileRes,
  /** Answer to `assistant.work.req`: the turn's `work`, or with `detail` asked the part's full text, or why not (`error`). */
  z.object({
    t: z.literal("assistant.work.res"),
    rid: z.string().min(1).max(64),
    ok: z.boolean(),
    work: TurnWork.optional(),
    detail: TurnWorkDetail.optional(),
    error: z.string().max(400).optional(),
  }),
  /** The Reviews queue changed (a source finished reading, an item marked Done); pushed to every device. */
  z.object({ t: z.literal("reviews.queue"), queue: ReviewQueue }),
  /** An item's Astra session changed (streamed text, a turn ending); pushed to every device. */
  z.object({ t: z.literal("reviews.astra"), item: AstraItem }),
  /** Answer to `query.req`: the tool's result, or why it was refused (unknown tool, bad args, rate limit, a source failing). */
  z.object({
    t: z.literal("query.res"),
    rid: z.string().min(1).max(64),
    ok: z.boolean(),
    data: z.unknown().optional(),
    error: z.string().optional(),
  }),
  /** An open file changed on disk (see FileEdit); sent to every socket that sent `files.open`. */
  FileEdit.extend({ t: z.literal("files.edit") }),
  /** Every other device's caret in an open file (`files.caret`), newest first; sent on `files.open` and on every change. */
  z.object({ t: z.literal("files.presence"), focus: z.array(DeviceFileFocus).max(20) }),
  /** Run one agent action in this desktop's app; answered by `control.res`. Sent only to sockets that sent `control.presence`. */
  ControlRun.extend({ t: z.literal("control.req"), rid: ControlRid }),
  z.object({ t: z.literal("ack"), id: nonEmpty }),
  z.object({ t: z.literal("nack"), id: nonEmpty, error: AckError }),
  z.object({ t: z.literal("pong"), ts: ms, serverTs: ms }),
  ...MeetingsServerFrames,
  ...RoomsServerFrames,
  ...WorkspaceServerFrames,
  ...CanvasFilesServerFrames,
  ...VaultServerFrames,
  ...TicketsServerFrames,
]);
export type ServerMessage = z.infer<typeof ServerMessage>;

// ---------------------------------------------------------------------------------------------
// Codec helpers
// ---------------------------------------------------------------------------------------------

export type ParseResult<T> = { ok: true; value: T } | { ok: false; error: string };

export function parseServerMessage(raw: string): ParseResult<ServerMessage> {
  return parseWith(ServerMessage, raw);
}

export function parseClientMessage(raw: string): ParseResult<ClientMessage> {
  return parseWith(ClientMessage, raw);
}

function parseWith<S extends z.ZodTypeAny>(schema: S, raw: string): ParseResult<z.infer<S>> {
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return { ok: false, error: "invalid json" };
  }
  const result = schema.safeParse(json);
  if (!result.success) {
    return { ok: false, error: result.error.issues.map((i) => i.message).join("; ") };
  }
  return { ok: true, value: result.data as z.infer<S> };
}

export function encode(message: ClientMessage | ServerMessage): string {
  return JSON.stringify(message);
}

export * from "./hmac";
export * from "./widget";
export * from "./folder-drop";
export * from "./openui";
export * from "./surface";
export * from "./artifacts";
export * from "./pins";
export * from "./activity";
export * from "./eta";
export * from "./studio";
export * from "./reviews";
export * from "./meetings";
export * from "./meeting-moments";
export * from "./rooms";
export * from "./rooms-council";
export * from "./query";
export * from "./stats";
export * from "./workspace";
export * from "./canvas-files";
export * from "./vault";
export * from "./answer-context";
export * from "./signin";
export * from "./room-card";
export * from "./turn-work";
export * from "./tickets";
export * from "./bubbles";
