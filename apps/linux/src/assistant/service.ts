// The host's assistant threads: one long-lived omp session per registry agent (`registry.ts`, e.g.
// Astra for eCard Systems work, Nova for personal) that Isaac talks to from the phone and EvaOS,
// apart from the Agent Inbox. Each thread's omp transcript is its only store. An `AssistantService`
//   - finds its agent's session among the provider's (the bridge reports it with `kind: "assistant"`
//     and `assistant: <id>`, started with `RELAY_ASSISTANT=<id>`), and starts or resumes it on the
//     first turn that needs it;
//   - remembers the session file (`assistants/<id>.json`) so a host or omp restart resumes the same
//     transcript (`omp --resume <file>`) rather than opening a new one;
//   - shapes the transcript into `assistant.snapshot` frames for the phones following the thread:
//     the earlier contexts (the transcripts in the store's `history`, which the nightly rollover
//     fills) followed by the live session, debounced, on every change of that session;
//   - hides the machinery: the prime, empty replies and the silence marker; job lines go as `status` rows;
//   - keeps the thread's open asks (`ask-store.ts`): replies rows and omp `ask` cards Isaac has not
//     answered, which every snapshot carries;
//   - pushes each settled reply to every registered phone not looking at the thread;
//   - takes messages from the host's own jobs (`relay-linux assistant say --agent <id>`) as
//     prefixed turns that the agent then relays to Isaac in its own words;
//   - shows another assistant popping into the thread (`relay-guest` rows, `consult.ts`) and a
//     question another assistant put to this one as a quiet row.
// `AssistantThreads` holds one service per registry agent and routes requests by agent id.

import { existsSync, readFileSync, statSync } from "node:fs";
import { basename, join } from "node:path";
import {
  foldGuestWork,
  MAX_ASK_QUESTION,
  OpenAsk,
  roomCardFallback,
  signinHost,
  splitBubbles,
  splitPins,
  splitRoomCards,
  splitSignin,
  foldTurnWork,
  turnWorkDetail,
  untagged,
  type ActivityItem,
  type AgentImage,
  type AgentMessage,
  type AgentSession,
  type AssistantAgent,
  type AssistantFileReq,
  type AssistantFileRes,
  type AssistantMessage,
  type AssistantSnapshot,
  type AssistantStatus,
  type GuestEntry,
  type ProfileAuth,
  type ServerMessage,
} from "@relay/protocol";
import { isProbeLine } from "../agents/ask-hold";
import type { LaunchOptions } from "../agents/herdr";
import { liveSessionId } from "../agents/session-ref";
import { parseSessionRows } from "../agents/transcript";
import type { PushSender } from "../push/notifier";
import { pushPreview } from "../push/preview";
import type { PushTokenSource } from "../push/token-store";
import {
  AckFailure,
  type AgentProvider,
  type AgentProviderChange,
  type AskInput,
  type AskStatus,
  type AssistantConfigChange,
  type AssistantRelaying,
  type AssistantThread,
  type AssistantWorkAnswer,
  type AssistantWorkQuery,
  type ConsultRequest,
  type ConsultResult,
  IndeterminateAck,
} from "../seams";
import type { SessionClock } from "../session";
import { type AskStore, MAX_ASK_FROM, MAX_ASK_REPLIES, MAX_ASK_REPLY } from "./ask-store";
import { type AssistantAgentConfig, RegistryError } from "./registry";
import { CONSULT_TURN, type ConsultDeps, Consults } from "./consult";
import { splitBubbleReplies, splitReplies } from "./replies";
import { type FillSpawn, runFill } from "./signin";
import type { TurnReceipt, TurnReceiptStore } from "./turn-receipts";
import type { QueuedTurn } from "./turn-queue";
import type { AssistantStore } from "./store";
import { errorRow, type FailingAgent, pendingFailure, providerOfModel } from "./turn-failure";
import { splitVoiceTurn, withoutDetailsMarker } from "./voice";
import { transcriptOfRow, WorkReader } from "./work";

/** A turn from the host's jobs rather than from Isaac, for agent `title`; the thread shows it as a `status` row (and hides the agent's silent answer to it). */
export function statusPrefix(title: string): string {
  return `[From ${title}'s background jobs] `;
}
/** Job-line prefixes and prime openings from before the multi-agent registry; recognized only to hide rows of old transcripts. */
const LEGACY_STATUS_PREFIXES = ["[From Astra's background jobs] ", "[From Eva's background jobs] "];
const LEGACY_PRIME_STARTS = [
  "You are Eva, Isaac's personal assistant",
  "You are Astra, Isaac's personal assistant",
];
/** What an agent answers when a job line needs nothing from Isaac; the host hides the reply. */
export const SILENCE_MARKER = "(nothing to report)";

/** Whether `text` is exactly the silence marker. */
export function isSilent(text: string): boolean {
  return text.trim() === SILENCE_MARKER;
}

/** Where the persona for a brand-new thread of agent `id` is read from, under the agent home. */
export function primeFile(id: string): string {
  return join(".omp", "assistant", "agents", id, "prime.md");
}
/** Most characters of a reply a push shows (its opening sentences, as plain text). */
export const MAX_PUSH_BODY = 180;
/** Characters of a reply kept for the agent list's preview line. */
export const MAX_LAST_REPLY = 140;
/** Streaming updates arrive every ~120 ms; snapshots go out at most this often. */
export const SNAPSHOT_DEBOUNCE_MS = 150;
/** How long a launched agent has to register (and, for a primed thread, to take the prime) before the turn fails. */
export const REGISTER_TIMEOUT_MS = 30_000;
/** Phone turn ids a thread remembers (`AssistantService.turns`), oldest forgotten first. */
const MAX_TURN_IDS = 256;

/** A queued turn as a host row quotes it: its words (cut at 300 characters), its pictures and, once moved aside, where they are kept. */
function quoteTurn(text: string, images: readonly AgentImage[] | undefined, kept?: string | null): string {
  const count = images?.length ?? 0;
  const where = kept === undefined || kept === null ? "" : ` (kept in ${kept})`;
  return `“${text.length > 300 ? `${text.slice(0, 300)}…` : text}”${count === 0 ? "" : ` with ${String(count)} picture${count === 1 ? "" : "s"}${where}`}`;
}

export interface AssistantServiceDeps {
  /** The registry entry this thread starts with; `configure` takes later versions of it. */
  readonly agent: AssistantAgentConfig;
  readonly agents: AgentProvider;
  /** Starts omp in the agent home with the given options (the bridge provider's `launchWith`). */
  readonly launch: (options: LaunchOptions) => Promise<void>;
  /** The transcript file of a live session, when omp reported one. */
  readonly sessionFile: (sessionId: string) => string | null;
  /** The live session whose transcript is `file`, whichever omp runs it (the bridge's `sessionForFile`); null when none is. */
  readonly holder: (file: string) => AgentSession | null;
  /** Closes the omp running session `sessionId`; resolves once it is gone (the bridge's `close`). */
  readonly close: (sessionId: string) => Promise<void>;
  /** Resolves once omps that outlived a host restart have had time to reconnect (the bridge's `reconnected`). */
  readonly reconnected: () => Promise<void>;
  /** Where the agent runs and where its prime lives; null when the host has no `--agent-home`. */
  readonly agentHome: string | null;
  readonly store: AssistantStore;
  /** The thread's open asks (`assistants/<id>.asks.json`). */
  readonly asks: AskStore;
  readonly tokens: PushTokenSource & { unregister(deviceId: string): void };
  readonly sender: PushSender;
  /** Sends `message` to every socket following this thread. */
  readonly broadcast: (message: ServerMessage) => void;
  /** Whether `deviceId` is looking at this thread right now; it sees the reply, no push. */
  readonly isViewing: (deviceId: string) => boolean;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
  /** Starts the browser tool that types credentials into a login page (`spawnFill` in the host). */
  readonly spawn: FillSpawn;
  /**
   * Whether omp has an AI account (`hasAiAccount`): false stops a start at once with a sign-in
   * message, since omp without one sits on "No model selected" and never takes the prime.
   */
  readonly aiAccount?: () => Promise<boolean | null>;
  /** The host log a failed start points at, for support. */
  readonly logPath?: string | null;
  /** The host's activity list (`ActivityService.snapshot`): the work this agent owns counts toward its status. */
  readonly activity?: () => readonly ActivityItem[];
  /**
   * How the agent's omp profile stands for its model's provider (`ProfileAuthMonitor.auth`):
   * flagged on its `assistant.agents` row before a turn fails. Absent: rows carry no `auth`.
   */
  readonly auth?: (profile: string | undefined, provider: string | undefined) => ProfileAuth | undefined;
  /** A turn failed for its sign-in: read the profiles' sign-ins again now (`ProfileAuthMonitor.refresh`). */
  readonly authFailed?: () => void;
  /**
   * Managed lanes (`lane.ts`): an agent whose lane file exists runs as the host's own omp RPC child,
   * and these methods take over its liveness, input, record and close. Absent: every agent is a
   * herdr lane and the code below is unchanged.
   */
  readonly lanes?: AssistantLaneHooks;
  /**
   * Durable receipts of phone turns to managed lanes (`turn-receipts.ts`, r7 contract 4). Absent:
   * managed turns dedup in memory only, as herdr lanes always do.
   */
  readonly receipts?: TurnReceiptStore;
}

/** What the thread needs from the managed lanes (`Lanes`). */
export interface AssistantLaneHooks {
  managed(id: string): boolean;
  /** The own child's live session id, if any. */
  sessionOf(id: string): string | null;
  record(id: string): { readonly sessionFile?: string | undefined; readonly history: readonly string[] } | null;
  submit(id: string, text: string, kind: "user" | "background", images?: readonly AgentImage[]): Promise<void>;
  close(id: string): Promise<unknown>;
  /** A flip of herdr lane `id` is under way: its herdr path refuses turns, lines, starts and stray resumes until it ends. */
  flipping(id: string): boolean;
  /**
   * r9 D2: lane `id` is managed now or was ever host-owned (a backout tombstone of any age or a
   * ledger entry; unreadable: true for a canary-eligible id). With a broken receipt store such a
   * lane takes no phone turn that carries an id.
   */
  everManaged(id: string): boolean;
  /**
   * Stacking: a phone turn of `text` now goes to the thread's queue: turns are already queued
   * (`queued`, their order is kept), or the lane still works on Isaac's unfinished last one (its
   * "still working" refusal). Never a lane operation (`/new`, `/exit`) or a refused slash command.
   */
  wouldWait(id: string, text: string, images: readonly AgentImage[] | undefined, queued: boolean): boolean;
  /** Stacking: the lane takes a user turn right now (no unfinished one, not held, closing, switching or sealed). */
  free(id: string): boolean;
}

/** "No AI account" as the start fails with it: what failed, what to do, where the log is. */
export function noAccountMessage(title: string, logPath: string | null): string {
  return `${title} can't think yet: no AI account is signed in on this Mac. Open Settings > Setup in Relay and sign in with Claude or ChatGPT (or add an API key), then start ${title} again.${logPath === null ? "" : ` Host log: ${logPath}`}`;
}

/** What a phone without guest rows shows of guest `entry`'s card: what it said, or where its work stands. */
function guestCardText(entry: GuestEntry, content: string): string {
  const work = entry.work;
  if (entry.kind !== "work" || work === undefined) return entry.text ?? content;
  if (work.state === "working") return `Working on ${work.title} in ${entry.agent.title}'s chat`;
  if (work.state === "done") return entry.text ?? `Finished ${work.title}`;
  return `Stopped ${work.title}${entry.text === undefined ? "" : `: ${entry.text}`}`;
}

/**
 * The thread as the phone shows it: Isaac's turns and the agent's replies, and the host's job lines
 * (`prefix` and the legacy prefixes) and questions other assistants put to the agent as `status`
 * rows, which the phone draws as quiet background rows (an older phone hides them). Left out: tool
 * rows, omp's synthetic system rows, the persona prime (including the pre-registry Eva and Astra
 * primes), a reply with nothing to show (still empty
 * while streaming, or a prime turn that only ran tools), the silence marker, whole or still
 * streaming in, and probe turns (a `[probe]` job line and every reply to it, `isProbeLine`).
 * Isaac's turns show without the surface tag the sending client put on them. A turn
 * said on a call shows its words without the voice note, marked `voice`; a reply's details marker
 * becomes a paragraph break, and its answers token becomes the row's `replies`. `asking`, when
 * given, collects the settled rows that end on answers, with their `[[ask-label]]` (the open asks'
 * sources); the label never reaches the row. Guest rows keep their entry: join and leave as
 * `status`, say and work as a `card` titled with the guest's name (work rows unfolded).
 */
export function toAssistantMessages(
  messages: readonly AgentMessage[],
  prime: string | null,
  prefix: string,
  asking?: Map<string, string | undefined>,
  failing: FailingAgent = { title: "The assistant" },
): AssistantMessage[] {
  const out: AssistantMessage[] = [];
  // A model error the same turn then answered anyway (omp retried, or moved to another account) is
  // noise once the reply is there; a turn refused before it started (`prompt`) always stays: that message was lost.
  const answered = new Set<string>();
  let replied = false;
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i];
    if (message === undefined) continue;
    if (message.role === "user") replied = false;
    else if (message.role === "assistant" && message.streaming !== true && message.text.trim().length > 0) replied = true;
    else if (replied && message.error !== undefined && message.error.prompt === undefined) answered.add(message.id);
  }
  let firstUser = true;
  let probing = false;
  for (const message of messages) {
    if (message.error !== undefined) {
      if (!answered.has(message.id))
        out.push(errorRow(failing, { id: message.id, at: message.at, text: message.text, error: message.error }));
      continue;
    }
    const images =
      message.images === undefined || message.images.length === 0 ? {} : { images: message.images };
    if (message.canvas !== undefined) {
      // A live canvas row (Join card, canvas turn, wrap-up): a card, whatever role the transcript gave it.
      out.push({
        id: message.id,
        role: "card",
        text: message.text,
        at: message.at,
        canvas: message.canvas,
      });
      continue;
    }
    const guest = message.guest;
    if (guest !== undefined) {
      if (guest.kind === "join" || guest.kind === "leave")
        out.push({ id: message.id, role: "status", text: message.text, at: message.at, guest });
      else
        out.push({
          id: message.id,
          role: "card",
          title: guest.agent.title,
          text: guestCardText(guest, message.text),
          at: message.at,
          guest,
        });
      continue;
    }
    if (message.role === "user") {
      const said = untagged(message.text);
      // Earlier contexts may predate edits of prime.md or the move to per-agent primes.
      const isPrime =
        firstUser &&
        ((prime !== null &&
          (said.trim() === prime || said.startsWith(prime.split("\n", 1)[0] ?? prime))) ||
          LEGACY_PRIME_STARTS.some((start) => said.startsWith(start)));
      firstUser = false;
      if (isPrime) continue;
      probing = isProbeLine(said);
      if (probing) continue;
      // A job line (heartbeat, job report, handoff) is not Isaac's: a `status` row, which a phone from
      // before background rows never shows and a newer one draws as a quiet row, not his bubble.
      if (
        said.startsWith(prefix) ||
        LEGACY_STATUS_PREFIXES.some((legacy) => said.startsWith(legacy)) ||
        CONSULT_TURN.test(said)
      ) {
        out.push({ id: message.id, role: "status", text: said, at: message.at });
        continue;
      }
      const { text, voice } = splitVoiceTurn(said);
      out.push({
        id: message.id,
        role: "user",
        text,
        at: message.at,
        ...images,
        ...(voice ? { voice } : {}),
      });
    } else if (message.role === "assistant" && !probing && (message.text.length > 0 || "images" in images)) {
      const trimmed = message.text.trim();
      if (
        trimmed === SILENCE_MARKER ||
        (message.streaming === true && trimmed.length > 0 && SILENCE_MARKER.startsWith(trimmed))
      )
        continue;
      const streaming = message.streaming === true;
      const answered = splitBubbleReplies(splitPins(message.text, streaming).text, streaming);
      const { text, signin } = splitSignin(answered.text, streaming);
      if (text.length === 0 && signin === undefined && !("images" in images)) continue;
      if (asking !== undefined && !streaming && answered.replies !== undefined)
        asking.set(message.id, answered.label);
      out.push({
        id: message.id,
        role: "assistant",
        text: withoutDetailsMarker(text),
        at: message.at,
        ...images,
        ...(signin === undefined ? {} : { signin }),
        ...(answered.replies === undefined ? {} : { replies: answered.replies }),
        ...(answered.replies === undefined || answered.bubble === undefined || answered.bubbles < 2 ? {} : { repliesBubble: answered.bubble }),
      });
    }
  }
  return out;
}

/** The tool omp's `ask` runs under: the session still reports `working`, but it waits on Isaac. */
const ASK_TOOL = "ask";

/**
 * Where an agent stands from its live session and `background`, the work it owns that runs now
 * (`backgroundOf`): a question, an approval or an open omp `ask` (`asking`, the bridge's pending ask,
 * or the session running the ask tool) is "needs_you", its own turn or any background work is
 * "working", else "idle"; no session and nothing running is "not_started".
 */
export function assistantStatus(
  session: AgentSession | undefined,
  background = 0,
  asking = false,
): AssistantStatus {
  const status = session?.status;
  if (status === "waiting" || status === "needs_permission") return "needs_you";
  if (status === "working")
    return asking || session?.statusDetail === ASK_TOOL ? "needs_you" : "working";
  if (background > 0) return "working";
  return session === undefined ? "not_started" : "idle";
}

/**
 * How much work agent `agent` owns that runs now besides its own turn (session `own`): the working
 * items the activity list files under `assistant:<agent>` (sessions it started with `RELAY_OWNER`,
 * its thread's helpers, its canvas rooms) other than its own session.
 */
export function backgroundOf(
  agent: string,
  own: string | undefined,
  activity: readonly ActivityItem[],
): number {
  const owner = `assistant:${agent}`;
  const ownItem = own === undefined ? null : `session:${own}`;
  const running = new Set<string>();
  for (const item of activity)
    if (item.owner === owner && item.status === "working" && item.id !== ownItem)
      running.add(item.id);
  return running.size;
}

/**
 * The newest reply worth previewing in `messages` (already the phone's view of the thread, so job
 * lines, the prime, empty rows and the silence marker are gone): the text of the last assistant
 * row without a surface tag, clipped to `MAX_LAST_REPLY`, or `Sign in to <host>` for a sign-in request with no words.
 * A row with only pictures has no text and is passed over. Null when the agent never said anything.
 */
export function lastReplyOf(
  messages: readonly AssistantMessage[],
): { text: string; at: number } | null {
  for (let index = messages.length - 1; index >= 0; index -= 1) {
    const message = messages[index];
    if (message?.role !== "assistant") continue;
    const said = untagged(message.text).trim();
    const text =
      said === "" && message.signin !== undefined ? `Sign in to ${message.signin.host}` : said;
    if (text === "") continue;
    const head = text.slice(0, MAX_LAST_REPLY - 1);
    const clipped =
      text.length <= MAX_LAST_REPLY
        ? text
        : `${/[\uD800-\uDBFF]$/.test(head) ? head.slice(0, -1) : head.trimEnd()}…`;
    return { text: clipped, at: message.at };
  }
  return null;
}

/** What a launched agent must report before a turn goes in: just a session, or the prime underway. */
interface Starting {
  readonly primed: boolean;
  readonly resolve: (session: AgentSession) => void;
}

export class AssistantService implements AssistantThread {
  readonly id: string;
  /** The registry entry as last read; a registry change swaps it in (`configure`). */
  private agent: AssistantAgentConfig;
  /** This agent's job-line prefix (`statusPrefix(title)`). */
  private prefix: string;
  private rev = 0;
  /** Id and status of the assistant session as last seen, so unrelated session changes stay quiet. */
  private seen: string | null = null;
  /** The live session's id while it was running a turn as last seen, so omp stopping mid-turn shows. */
  private running: string | null = null;
  /** Set while the host itself closes the thread's session (retired), which is no failure. */
  private closing = false;
  /** Turns the host saw end because omp stopped mid-turn ("exit" error rows), oldest first; kept in memory. */
  private exits: AssistantMessage[] = [];
  /** The live turn answers a probe line (`isProbeLine`): its replies push nothing. */
  private probing = false;
  private cancelFlush: (() => void) | null = null;
  private starting: Promise<AgentSession> | null = null;
  /** Herdr-lane deliveries in flight (a flip waits for none). */
  private delivering = 0;
  private waiter: Starting | null = null;
  private persisted: string | null = null;
  /** Set once a stray omp on the remembered transcript set off a resume; cleared when the thread is live again. */
  private strayHandled = false;
  private primeCache: string | null | undefined;
  /** Parsed, filtered earlier transcripts by file, with their asking rows (`toAssistantMessages`); stale once the file's mtime or size moves. */
  private readonly transcripts = new Map<
    string,
    {
      mtimeMs: number;
      size: number;
      messages: AssistantMessage[];
      asking: Map<string, string | undefined>;
    }
  >();
  /** Messages whose sign-in the host has filled. Kept in memory only; a host restart forgets it. */
  private readonly submitted = new Set<string>();
  /**
   * Phone turns by `clientId`, newest last (`MAX_TURN_IDS`): the delivery in flight or done. A turn
   * sent again under the same id (a phone that never heard the ack) shares it instead of landing
   * twice; a failed delivery forgets its id, so a retry does deliver, unless its outcome is unknown
   * (`IndeterminateAck`: it may have landed), which the retry is answered with again.
   */
  private readonly turns = new Map<string, Promise<void>>();
  /** The queue's delivery loop runs (`drainQueue`); `drainAgain` asks it to look once more when it ends. */
  private draining = false;
  private drainAgain = false;
  /** What a dead host left in this thread's queue was surfaced (once per host). */
  private queueRecovered = false;
  /** The thread's transcripts as the work fold reads them (`assistant.work.req`). */
  private readonly workReader = new WorkReader();

  constructor(private readonly deps: AssistantServiceDeps) {
    this.id = deps.agent.id;
    this.agent = deps.agent;
    this.prefix = statusPrefix(deps.agent.title);
    // A host replaced while turns were queued sends them now (or surfaces what it cannot), not on the next message.
    queueMicrotask(() => {
      this.drainQueue();
    });
  }

  get title(): string {
    return this.agent.title;
  }

  /** The pocket-tts voice calls with this agent speak in; undefined for the host's default. */
  get voice(): string | undefined {
    return this.agent.voice;
  }

  /** The registry's GPT-Live voice for this agent; undefined for the host's default. */
  get liveVoice(): string | undefined {
    return this.agent.liveVoice;
  }

  /** The accent of the agent's portrait (`#rrggbb`), when it has one; its guest rows carry it. */
  get color(): string | undefined {
    const accent = this.agent.portrait?.colors?.accent;
    return accent !== undefined && /^#[0-9a-fA-F]{6}$/.test(accent) ? accent : undefined;
  }

  /**
   * Takes the agent's changed registry entry (same id). The live session keeps running; a new
   * title, profile or model applies from its next start, its listing and calls change at once.
   */
  configure(agent: AssistantAgentConfig): void {
    if (agent.id !== this.id)
      throw new Error(`assistant ${this.id} cannot take the entry of ${agent.id}`);
    if (JSON.stringify(agent) === JSON.stringify(this.agent)) return;
    this.agent = agent;
    this.prefix = statusPrefix(agent.title);
    // The cached rows carry the title, profile and model in their prefix filter and error rows.
    this.transcripts.clear();
    this.changed();
  }

  /** Who the thread's error rows are about: title, omp profile and its model's provider. */
  private get failing(): FailingAgent {
    const provider = providerOfModel(this.agent.model);
    return {
      title: this.title,
      ...(this.agent.profile === undefined ? {} : { profile: this.agent.profile }),
      ...(provider === undefined ? {} : { provider }),
    };
  }

  /** Taken out of the registry: closes its live session, if any. Its transcript and store stay. */
  async retire(): Promise<void> {
    if (this.deps.lanes?.managed(this.id) === true) {
      this.deps.log(`assistant ${this.id}: retired; closing its managed lane's child`);
      await this.deps.lanes.close(this.id);
      return;
    }
    const session = this.current();
    if (session === undefined) return;
    this.deps.log(`assistant ${this.id}: retired; closing session ${session.id}`);
    this.closing = true;
    try {
      await this.deps.close(session.id);
    } finally {
      this.closing = false;
    }
  }

  /** A row the host puts into the thread itself (a managed lane's exit, a command's output); kept in memory like exit rows. */
  hostRow(row: AssistantMessage): void {
    this.exits = [...this.exits, row].slice(-20);
    if (row.role === "error") this.pushFailure(row);
    this.changed();
  }

  /** The thread's record: the managed lane's file while it is managed, else the herdr-era store. */
  private record(): { readonly sessionFile?: string | undefined; readonly history: readonly string[] } | null {
    const lanes = this.deps.lanes;
    return lanes?.managed(this.id) === true ? lanes.record(this.id) : this.deps.store.load();
  }

  /** This agent's live session: the assistant session the bridge reports under this registry id, unless it has ended (a dead omp takes no turns). */
  current(): AgentSession | undefined {
    const lanes = this.deps.lanes;
    if (lanes?.managed(this.id) === true) {
      // A managed lane's live session is its own child's, never another omp that names this agent (those are quarantined).
      const own = lanes.sessionOf(this.id);
      return own === null ? undefined : this.deps.agents.sessions.find((session) => session.id === own && session.status !== "ended");
    }
    return this.deps.agents.sessions.find(
      (session) =>
        session.kind === "assistant" && session.assistant === this.id && session.status !== "ended",
    );
  }

  async snapshot(): Promise<AssistantSnapshot> {
    const session = this.current();
    const rev = this.rev;
    const asking = new Map<string, string | undefined>();
    const liveFile = session === undefined ? null : this.deps.sessionFile(session.id);
    const earlier = this.earlier(liveFile, asking);
    const live =
      session === undefined
        ? []
        : toAssistantMessages(
            (await this.deps.agents.conversation(session.id)) ?? [],
            this.prime(),
            this.prefix,
            asking,
            this.failing,
          );
    // One work card per piece of work: its latest state, where it started.
    const messages = this.markSubmitted(foldGuestWork(this.withExits([...earlier, ...live])));
    // A close the thread's rows caused (an exact answer, a superseding question) reaches every device, not just whoever asked for this snapshot.
    if (this.deps.asks.observe(messages, asking)) this.changed();
    const busy = session?.status === "working";
    return {
      rev,
      messages,
      busy,
      sessionId: session?.id ?? "",
      asks: this.deps.asks.open(),
    };
  }

  /**
   * `assistant.work.req`: the work behind the turn holding `query.at` (absent: the newest), in the transcript
   * phone row `query.row` came from (an earlier context's, else the live session's), or with `detail` the full
   * text of one step or of the turn's thinking. The live session's newest turn runs while the session works.
   */
  work(query: AssistantWorkQuery): AssistantWorkAnswer {
    const session = this.current();
    const live = session === undefined ? null : this.deps.sessionFile(session.id);
    const record = this.record();
    const earlier = [
      ...(record?.history ?? []),
      ...(record?.sessionFile === undefined ? [] : [record.sessionFile]),
    ].filter((file) => file !== live);
    const file = transcriptOfRow(query.row, earlier, live ?? record?.sessionFile ?? null);
    if (file === null) return { ok: false, error: `${this.title} has no transcript yet.` };
    const messages = this.workReader.messages(file);
    if (messages === null)
      return { ok: false, error: `${this.title}'s transcript could not be read.` };
    const at = query.at ?? null;
    if (query.detail !== undefined) {
      const detail = turnWorkDetail(messages, at, query.detail);
      return detail === null
        ? { ok: false, error: "That step is not in this turn." }
        : { ok: true, detail };
    }
    const work = foldTurnWork(messages, at, file === live && session?.status === "working");
    return work === null
      ? { ok: false, error: "This turn has no work to show." }
      : { ok: true, work };
  }

  /** The live session's settled rows as the phone shows them, guest rows unfolded; empty while no session is live. */
  async settled(): Promise<AssistantMessage[]> {
    const session = this.current();
    if (session === undefined) return [];
    const live = ((await this.deps.agents.conversation(session.id)) ?? []).filter(
      (message) => message.streaming !== true,
    );
    return toAssistantMessages(live, this.prime(), this.prefix, undefined, this.failing);
  }

  /**
   * Closes open ask `id` (Isaac answered or dismissed it, or the assistant resolved it), keeping
   * `answer` when one came; false when it is not open. A session's ask answered with words hands
   * them to the asking session as `[answer to ask <id>] <answer>`; a failed delivery is logged and
   * the answer stays on the ask.
   */
  resolveAsk(id: string, how: "answered" | "dismissed" | "resolved", answer?: string): boolean {
    if (!this.deps.asks.resolve(id, how, answer)) return false;
    this.deps.log(`assistant ${this.id}: ask ${id} ${how}`);
    this.changed();
    const ask = this.deps.asks.get(id);
    const sessionId = ask?.sessionId;
    if (
      ask?.source !== "session" ||
      how !== "answered" ||
      answer === undefined ||
      sessionId === undefined
    )
      return true;
    this.deps.agents.reply(sessionId, `[answer to ask ${id}] ${answer}`, true).then(
      () => {
        this.deps.asks.markDelivered(id);
        this.deps.log(
          `assistant ${this.id}: answer to ask ${id} delivered to session ${sessionId}`,
        );
      },
      (error: unknown) => {
        this.deps.log(
          `assistant ${this.id}: answer to ask ${id} not delivered to session ${sessionId}: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
    return true;
  }

  /**
   * Puts another omp session's question to Isaac through this thread (`relay-linux asks add`) and
   * returns its id. `session` names the asking session (an id or a subagent's, `liveSessionId`).
   * Throws `AckFailure`: `invalid_command` for bad fields, `agent_not_found` for no such live session.
   */
  addAsk(input: AskInput): string {
    const invalid = (message: string): AckFailure =>
      new AckFailure({ code: "invalid_command", message });
    const from = input.from.trim().replace(/\s+/g, " ");
    if (from === "" || from.length > MAX_ASK_FROM)
      throw invalid(`from must be 1 to ${String(MAX_ASK_FROM)} characters`);
    const question = input.question.trim().replace(/\s+/g, " ");
    if (question === "" || question.length > MAX_ASK_QUESTION)
      throw invalid(`question must be 1 to ${String(MAX_ASK_QUESTION)} characters`);
    const options = input.options
      .map((option) => option.trim().replace(/\s+/g, " "))
      .filter((option) => option !== "");
    if (options.length === 0 || options.length > MAX_ASK_REPLIES)
      throw invalid(`give 1 to ${String(MAX_ASK_REPLIES)} options`);
    const long = options.find((option) => option.length > MAX_ASK_REPLY);
    if (long !== undefined)
      throw invalid(`option "${long}" is longer than ${String(MAX_ASK_REPLY)} characters`);
    const wanted = input.default?.trim();
    const fallback =
      wanted === undefined || wanted === ""
        ? undefined
        : options.find((option) => option.toLowerCase() === wanted.toLowerCase());
    if (wanted !== undefined && wanted !== "" && fallback === undefined)
      throw invalid(`default "${wanted}" is not one of the options`);
    const ref = input.session?.trim();
    const sessionId =
      ref === undefined || ref === ""
        ? undefined
        : (liveSessionId(this.deps.agents.sessions, ref) ?? undefined);
    if (ref !== undefined && ref !== "" && sessionId === undefined)
      throw new AckFailure({
        code: "agent_not_found",
        message: `no live omp session ${ref} on this host`,
      });
    const ask = this.deps.asks.addSession({
      from,
      question,
      options,
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(fallback === undefined ? {} : { default: fallback }),
    });
    this.deps.log(
      `assistant ${this.id}: ask ${ask.id} from ${from}${sessionId === undefined ? "" : ` (session ${sessionId})`}`,
    );
    this.changed();
    return ask.id;
  }

  /** Ask `id` of this thread in whatever state, while it is kept; undefined when it has none. */
  findAsk(id: string): AskStatus | undefined {
    const ask = this.deps.asks.get(id);
    if (ask === undefined) return undefined;
    return {
      ...OpenAsk.parse(ask),
      state: ask.state,
      delivered: ask.delivered === true,
      ...(ask.answer === undefined ? {} : { answer: ask.answer }),
      ...(ask.closedAt === undefined ? {} : { closedAt: ask.closedAt }),
    };
  }

  /**
   * This agent's row in `assistant.agents`. The reply comes from the transcripts the snapshot is
   * built from (earlier contexts, which are cached by mtime, then the live session) minus any
   * reply still streaming in, so the row changes once per settled reply, not once per token.
   */
  async listing(): Promise<AssistantAgent> {
    const session = this.current();
    const earlier = this.earlier(session === undefined ? null : this.deps.sessionFile(session.id));
    const live = await this.settled();
    const shown = this.withExits([...earlier, ...live]);
    const lastReply = lastReplyOf(shown);
    const failure = pendingFailure(shown);
    const auth = this.deps.auth?.(this.agent.profile, providerOfModel(this.agent.model));
    const background = backgroundOf(this.id, session?.id, this.deps.activity?.() ?? []);
    return {
      id: this.id,
      title: this.title,
      ...(this.agent.scope === undefined ? {} : { scope: this.agent.scope }),
      ...(this.agent.avatar === undefined ? {} : { avatar: this.agent.avatar }),
      ...(this.agent.portrait === undefined ? {} : { portrait: this.agent.portrait }),
      ...(this.agent.model === undefined ? {} : { model: this.agent.model }),
      liveVoice: this.agent.liveVoice ?? null,
      ...(this.agent.profile === undefined ? {} : { profile: this.agent.profile }),
      ...(auth === undefined ? {} : { auth }),
      ...(failure === undefined ? {} : { failure }),
      status: assistantStatus(
        session,
        background,
        session !== undefined && this.deps.agents.pendingAsk(session.id) !== null,
      ),
      background,
      ...(lastReply === null ? {} : { lastReply }),
    };
  }

  /**
   * A phone turn. C4 (Sol r8 B1, Astra r8 (b)2): a receipt belongs to the operation, not to the
   * lane's backend today. A turn the durable receipts (`TurnReceipts`) know is answered from its
   * receipt before a transport is chosen, managed now or not (after a backout, a host replacement
   * or an evicted in-memory id): delivered acks, pending or unknown nacks `turn_unknown`, refused
   * nacks the refusal to a `retry` (a send without `retry` of a refused turn is a new attempt:
   * nothing of it was written). Nothing is dispatched in any of these cases, for both wire versions
   * (`retry: true` and the pre-`retry` phone's plain resend), at any age: receipts never expire. Without
   * a receipt: a managed lane goes on to `managedTurn`; a lane managed once (`everManaged`, any age)
   * answers a `retry` `turn_unknown` (receipts are permanent, so this is only a removed or replaced
   * receipts file, or a turn a host build without receipts handed over: never delivered on a guess); a
   * lane never managed has no receipt and takes the herdr path below unchanged. r9 D2: while the
   * receipt store is broken (unreadable, or an invalid line), a turn with an id to a lane managed now
   * or ever is never dispatched: no receipt could prove it new or record it. r10 (Astra 4): a `retry`
   * is answered `turn_unknown` (its first send may have been taken, so the phone keeps the echo with
   * its id and photos); a send without `retry` is refused (a first attempt: nothing of it went out).
   * The operator's receipts reload (`TurnReceipts.reload`) recovers the store on this host.
   */
  async turn(text: string, images?: readonly AgentImage[], clientId?: string, retry?: boolean): Promise<void> {
    const receipts = this.deps.receipts;
    const managed = receipts !== undefined && this.deps.lanes?.managed(this.id) === true;
    if (clientId === undefined) {
      if (managed && retry === true) throw this.unknownTurn("sent again without an id to look up");
      // Stacking queues only turns with an id (receipt before ack); one without (the desktop) never jumps Isaac's queued turns.
      if (managed && receipts.broken === null && receipts.queue(this.id).length > 0 && this.deps.lanes.wouldWait(this.id, text, images, true))
        throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is still working on your last message; send this once it replies.` });
      return this.deliver(text, images);
    }
    if (receipts !== undefined && receipts.broken !== null && (managed || this.deps.lanes?.everManaged(this.id) === true)) {
      if (retry === true) {
        this.deps.log(`assistant ${this.id}: turn ${clientId} sent again, not delivered: turn receipts broken (${receipts.broken})`);
        throw this.unknownTurn("its turn receipts cannot be read");
      }
      this.deps.log(`assistant ${this.id}: turn ${clientId} refused, nothing sent: turn receipts broken (${receipts.broken})`);
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} cannot check whether it already has this message, so nothing was sent. The host's turn receipts need attention.` });
    }
    const known = this.turns.get(clientId);
    if (known !== undefined) {
      this.deps.log(`assistant ${this.id}: turn ${clientId} sent again; delivered once`);
      return known;
    }
    if (receipts !== undefined) {
      const receipt = receipts.get(this.id, clientId);
      if (receipt !== undefined && (retry === true || receipt.state !== "refused")) return this.fromReceipt(receipts, clientId, receipt);
      // Stacking: behind Isaac's unfinished last turn, or behind turns already queued (their order is kept), it is queued.
      if (managed && retry !== true && this.deps.lanes.wouldWait(this.id, text, images, receipts.queue(this.id).length > 0))
        return this.once(clientId, this.enqueue(receipts, text, images, clientId));
      if (managed) return this.managedTurn(receipts, text, images, clientId, retry === true);
      if (retry === true && this.deps.lanes?.everManaged(this.id) === true) {
        this.deps.log(`assistant ${this.id}: turn ${clientId} sent again with no receipt to a lane managed before; not delivered`);
        throw this.unknownTurn("it may have reached its managed lane before it was switched back");
      }
    }
    return this.once(clientId, this.deliver(text, images));
  }

  /**
   * Shares `delivery` with every send of `clientId` while it runs and after (`turns`); a failed
   * delivery forgets its id, unless its outcome is unknown (`IndeterminateAck`).
   */
  private async once(clientId: string, delivery: Promise<void>): Promise<void> {
    this.turns.set(clientId, delivery);
    for (const id of this.turns.keys()) {
      if (this.turns.size <= MAX_TURN_IDS) break;
      this.turns.delete(id);
    }
    try {
      await delivery;
    } catch (error) {
      if (this.turns.get(clientId) === delivery && !(error instanceof IndeterminateAck)) this.turns.delete(clientId);
      throw error;
    }
  }

  private unknownTurn(why: string): IndeterminateAck {
    return new IndeterminateAck({ code: "agent_cannot_respond", message: `${this.title} may already have this message (${why}); check the thread before sending it again.` });
  }

  /**
   * Answers a send again of `clientId` from its receipt; nothing is dispatched. The receipt is
   * written again (same state), recording the phone's latest send of it; receipts never expire, so
   * this is not needed for retention. A failed rewrite still answers from the receipt in memory.
   */
  private fromReceipt(receipts: TurnReceiptStore, clientId: string, receipt: TurnReceipt): Promise<void> {
    this.deps.log(`assistant ${this.id}: turn ${clientId} sent again; answered from its ${receipt.state} receipt`);
    try {
      receipts.record(this.id, clientId, receipt.state, receipt.error);
    } catch (error) {
      this.deps.log(`assistant ${this.id}: turn ${clientId} receipt not renewed: ${error instanceof Error ? error.message : String(error)}`);
    }
    if (receipt.state === "delivered" || receipt.state === "queued") return Promise.resolve();
    if (receipt.state === "refused")
      return Promise.reject(new AckFailure(receipt.error ?? { code: "agent_cannot_respond", message: `${this.title} did not take this message; nothing was sent.` }));
    return Promise.reject(this.unknownTurn("it was handed over before and never confirmed"));
  }

  /**
   * A turn to a managed lane the receipts do not answer (r7 contract 4, Sol B2 / Astra 3a). A
   * `retry` nacks `turn_unknown` (it may have reached an earlier lane or host). Otherwise the
   * receipt is fsync'd as `pending` before the child gets a byte, and its outcome appended after; a
   * turn whose receipt cannot be written is refused with nothing sent. A phone from before `retry`
   * has only its send again of a turn this host never recorded delivered, as it was before.
   */
  private async managedTurn(receipts: TurnReceiptStore, text: string, images: readonly AgentImage[] | undefined, clientId: string, retry: boolean): Promise<void> {
    if (retry) {
      this.deps.log(`assistant ${this.id}: turn ${clientId} sent again with no receipt; not delivered`);
      throw this.unknownTurn("this host has no record of it");
    }
    try {
      receipts.record(this.id, clientId, "pending");
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      this.deps.log(`assistant ${this.id}: turn ${clientId} not recorded (${reason}); nothing sent`);
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} could not record this message, so nothing was sent. Send it again in a minute.` });
    }
    const settle = (state: "delivered" | "unknown" | "refused", error?: AckFailure["error"]): void => {
      try {
        receipts.record(this.id, clientId, state, error);
      } catch (failure) {
        // The `pending` line stays: a send again is answered `turn_unknown`, never delivered twice.
        this.deps.log(`assistant ${this.id}: turn ${clientId} outcome ${state} not recorded: ${failure instanceof Error ? failure.message : String(failure)}`);
      }
    };
    return this.once(
      clientId,
      this.deliver(text, images).then(
        () => {
          settle("delivered");
        },
        (error: unknown) => {
          const refused = error instanceof AckFailure && !(error instanceof IndeterminateAck);
          settle(refused ? "refused" : "unknown", refused ? error.error : undefined);
          throw error;
        },
      ),
    );
  }

  /**
   * Stacking (PLAN §2.13): a phone turn that would wait behind Isaac's unfinished last one, or behind
   * turns already queued. Its words and photos, then its `queued` receipt, go to disk before the ack
   * (`TurnReceipts.enqueue`; unrecordable → refused, nothing kept); a card says it waits. Nothing is
   * written to the child here: `drainQueue` sends it once the lane is free.
   */
  private enqueue(receipts: TurnReceiptStore, text: string, images: readonly AgentImage[] | undefined, clientId: string): Promise<void> {
    try {
      receipts.enqueue(this.id, clientId, text, images);
    } catch (error) {
      this.deps.log(`assistant ${this.id}: turn ${clientId} not queued (${error instanceof Error ? error.message : String(error)}); nothing kept`);
      return Promise.reject(new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is still working and could not keep this message for later, so nothing was sent. Send it again once it replies.` }));
    }
    const waiting = receipts.queue(this.id).length;
    this.deps.log(`assistant ${this.id}: turn ${clientId} queued (${String(waiting)} waiting)`);
    this.hostRow({
      id: `queued-${clientId}`,
      role: "card",
      title: "Queued",
      text: `Will send ${quoteTurn(text, images)} when ${this.title} finishes${waiting > 1 ? ` (${String(waiting)} waiting)` : ""}.`,
      at: this.deps.clock.now(),
    });
    this.drainQueue();
    return Promise.resolve();
  }

  /**
   * Sends the queue, oldest first, one ordinary turn per queued message (as herdr delivers stacked
   * messages: each its own user message, PLAN §2.13), whenever the lane is free: a managed lane once
   * Isaac's last turn finished (`AssistantLaneHooks.free`), a herdr lane (after a backout) at once,
   * as herdr itself stacks them. Each turn's receipt goes `pending` before the write and gets its
   * outcome after, exactly as a direct turn. A refusal while the lane stopped being free (held,
   * closing, switching) leaves the turn queued; any other refusal quotes it back ("Not sent"); an
   * unknown outcome quotes it as unknown and stops. Called on every lane or session change (`observe`),
   * on each new queued turn and once at construction (a replaced host); one loop at a time.
   */
  drainQueue(): void {
    const receipts = this.deps.receipts;
    if (receipts?.broken !== null) return;
    if (this.draining) {
      this.drainAgain = true;
      return;
    }
    if (!this.queueRecovered) {
      this.queueRecovered = true;
      this.surfaceRecovered(receipts);
    }
    if (receipts.queue(this.id).length === 0) return;
    this.draining = true;
    this.drainLoop(receipts)
      .catch((error: unknown) => {
        this.deps.log(`assistant ${this.id}: queue not sent: ${error instanceof Error ? error.message : String(error)}`);
      })
      .finally(() => {
        this.draining = false;
        if (!this.drainAgain) return;
        this.drainAgain = false;
        this.drainQueue();
      });
  }

  /** The lane takes the next queued turn now: a managed one is free, a herdr one is not being flipped. */
  private queueOpen(): boolean {
    const lanes = this.deps.lanes;
    return lanes?.managed(this.id) === true ? lanes.free(this.id) : lanes?.flipping(this.id) !== true;
  }

  private async drainLoop(receipts: TurnReceiptStore): Promise<void> {
    // Never inside the lane's own frame handling or the caller's synchronous work: the loop goes on once that returned.
    await Promise.resolve();
    for (;;) {
      const turn = receipts.queue(this.id)[0];
      if (turn === undefined) return;
      if (!this.queueOpen()) return;
      try {
        receipts.record(this.id, turn.clientId, "pending");
      } catch (error) {
        this.deps.log(`assistant ${this.id}: queued turn ${turn.clientId} not recorded (${error instanceof Error ? error.message : String(error)}); kept queued`);
        return;
      }
      const outcome = (state: "queued" | "delivered" | "unknown" | "refused", error?: AckFailure["error"]): void => {
        try {
          receipts.record(this.id, turn.clientId, state, error);
        } catch (failure) {
          // The `pending` line stays: never sent again (a replaced host quotes it as unknown).
          this.deps.log(`assistant ${this.id}: queued turn ${turn.clientId} outcome ${state} not recorded: ${failure instanceof Error ? failure.message : String(failure)}`);
        }
      };
      try {
        await this.deliver(turn.text, turn.images);
      } catch (error) {
        if (error instanceof AckFailure && !(error instanceof IndeterminateAck)) {
          // Nothing was written. The lane stopped taking turns (held, closing, switching): it waits for the next change.
          if (!this.queueOpen()) {
            this.deps.log(`assistant ${this.id}: queued turn ${turn.clientId} waits (${error.error.message})`);
            outcome("queued");
            return;
          }
          outcome("refused", error.error);
          this.quoteBack(receipts, turn, error.error.message);
          continue;
        }
        outcome("unknown");
        const kept = receipts.finish(turn, true);
        this.hostRow({
          id: `unknown-${turn.clientId}`,
          role: "error",
          title: `${this.title} may not have it`,
          text: `${this.title} did not confirm your queued message ${quoteTurn(turn.text, turn.images, kept)}. It may still answer; check what completed before sending it again.`,
          at: this.deps.clock.now(),
        });
        return;
      }
      outcome("delivered");
      receipts.finish(turn, false);
      this.deps.log(`assistant ${this.id}: queued turn ${turn.clientId} sent`);
    }
  }

  /** A queued turn that will not be sent: its file kept for review, a card quoting it (`why`). Its receipt is recorded by the caller. */
  private quoteBack(receipts: TurnReceiptStore, turn: QueuedTurn, why: string): void {
    const kept = receipts.finish(turn, true);
    this.deps.log(`assistant ${this.id}: queued turn ${turn.clientId} not sent: ${why}`);
    this.hostRow({
      id: `notsent-${turn.clientId}`,
      role: "card",
      title: "Not sent",
      text: `Not sent to ${this.title} (${why}): ${quoteTurn(turn.text, turn.images, kept)}. Send it again if you still want it.`,
      at: this.deps.clock.now(),
    });
  }

  /**
   * Isaac stopped the lane (abort, `/exit`, `/new`; `Lanes` calls this before the stop is written): every
   * turn still queued is quoted back, none sent, as omp's own terminal puts queued messages back in the
   * editor on Esc. A turn already being sent is not queued any more and is left to its own outcome.
   */
  returnQueue(why: string): void {
    const receipts = this.deps.receipts;
    if (receipts?.broken !== null) return;
    for (const turn of receipts.queue(this.id)) {
      if (receipts.get(this.id, turn.clientId)?.state !== "queued") continue;
      try {
        receipts.record(this.id, turn.clientId, "refused", { code: "agent_cannot_respond", message: `${this.title} did not get this message: ${why}.` });
      } catch (error) {
        // Still `queued` on disk: a replaced host would send it. Left queued here as well, so both hosts agree.
        this.deps.log(`assistant ${this.id}: queued turn ${turn.clientId} could not be returned (${error instanceof Error ? error.message : String(error)}); still queued`);
        continue;
      }
      this.quoteBack(receipts, turn, why);
    }
  }

  /**
   * A replaced host's queue (once per thread): a turn the dead host may have written (`pending`) is
   * quoted as unknown and never sent; a queued turn whose words cannot be read is said lost. Both are
   * recorded `unknown` (a phone's send again of either is `turn_unknown`).
   */
  private surfaceRecovered(receipts: TurnReceiptStore): void {
    const { interrupted, lost } = receipts.recover(this.id);
    const unknown = (clientId: string): void => {
      try {
        receipts.record(this.id, clientId, "unknown");
      } catch (error) {
        this.deps.log(`assistant ${this.id}: queued turn ${clientId} outcome unknown not recorded: ${error instanceof Error ? error.message : String(error)}`);
      }
    };
    for (const turn of interrupted) {
      unknown(turn.clientId);
      const kept = receipts.finish(turn, true);
      this.hostRow({
        id: `unknown-${turn.clientId}`,
        role: "error",
        title: `${this.title} may not have it`,
        text: `${this.title} may have received your queued message ${quoteTurn(turn.text, turn.images, kept)} before the host restarted. Check what completed before sending it again.`,
        at: this.deps.clock.now(),
      });
    }
    for (const clientId of lost) {
      unknown(clientId);
      this.hostRow({
        id: `lost-${clientId}`,
        role: "error",
        title: `${this.title} did not get it`,
        text: `A message you queued for ${this.title} could not be read back after the host restarted, so it was not sent. Check the thread and send it again.`,
        at: this.deps.clock.now(),
      });
    }
  }

  /**
   * A herdr-lane start, delivery or host close of this thread is in flight (a flip refuses until none
   * is). Every other write to its session (generic replies, notes, guest rows, settings, answers) is
   * counted by the lanes' mutation gate (`Lanes.admit`), which the flip checks as well.
   */
  legacyBusy(): boolean {
    return this.starting !== null || this.delivering > 0 || this.closing;
  }

  private async deliver(text: string, images?: readonly AgentImage[]): Promise<void> {
    const lanes = this.deps.lanes;
    if (lanes?.managed(this.id) === true) {
      this.deps.log(`assistant ${this.id}: turn to its managed lane`);
      return this.submitManaged(lanes, text, "user", images);
    }
    // A flip closes this thread's pane: nothing may reach it, or start another, until the flip ends.
    if (lanes?.flipping(this.id) === true)
      throw new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is switching over; nothing was sent. Send again in a minute.` });
    this.delivering += 1;
    try {
      const session = await this.ensureSession();
      this.deps.log(`assistant ${this.id}: turn to session ${session.id} (${session.status})`);
      await this.deps.agents.reply(session.id, text, true, images);
    } finally {
      this.delivering -= 1;
    }
  }

  say(text: string): Promise<void> {
    // A job line to a managed lane is refused, not held, while the lane is busy (the caller sees it was not delivered),
    // and while Isaac's turns are queued: it never goes ahead of them.
    const lanes = this.deps.lanes;
    if (lanes?.managed(this.id) === true) {
      if ((this.deps.receipts?.queue(this.id).length ?? 0) > 0) return Promise.reject(new AckFailure({ code: "agent_cannot_respond", message: `${this.title} is busy; nothing was sent` }));
      return this.submitManaged(lanes, `${this.prefix}${text}`, "background");
    }
    return this.turn(`${this.prefix}${text}`);
  }

  /**
   * A managed lane's input. Its refusals (`AckFailure`) and unknowns (`IndeterminateAck`) pass as
   * they are; any other error is unknown too (Astra 4: unknown is not definitely unwritten), so no
   * caller takes it as a refusal it may repeat or replace.
   */
  private async submitManaged(lanes: AssistantLaneHooks, text: string, kind: "user" | "background", images?: readonly AgentImage[]): Promise<void> {
    try {
      await lanes.submit(this.id, text, kind, images);
    } catch (error) {
      if (error instanceof AckFailure) throw error;
      throw new IndeterminateAck({
        code: "agent_cannot_respond",
        message: `${this.title} may have this message (${error instanceof Error ? error.message : String(error)}); check the thread before sending it again.`,
      });
    }
  }

  /**
   * Types Isaac's credentials into the login page the agent pointed him at (message `messageId`,
   * page `url`) through the browser tool, then marks the message submitted and tells the agent to
   * carry on in its tab. Rejects with `AckFailure`: `invalid_command` for a url that is not http(s) or the
   * tool's own error, `internal` when the tool cannot start. The credentials go to the tool's
   * stdin only; they are never logged.
   */
  async signin(messageId: string, url: string, username: string, password: string): Promise<void> {
    const home = this.deps.agentHome;
    if (home === null)
      throw new AckFailure({
        code: "agent_launch_failed",
        message: "host was started without --agent-home",
      });
    const host = signinHost(url);
    if (host === null)
      throw new AckFailure({ code: "invalid_command", message: "sign-in url must be http(s)" });
    try {
      await runFill(this.deps.spawn, home, url, { username, password });
    } catch (error) {
      this.deps.log(
        `assistant ${this.id}: sign-in to ${host} failed: ${error instanceof AckFailure ? error.error.message : "tool did not run"}`,
      );
      throw error;
    }
    this.deps.log(`assistant ${this.id}: credentials submitted for ${host}`);
    this.submitted.add(messageId);
    this.changed();
    this.say(`Credentials submitted for ${host} in your browser tab; continue there.`).catch(
      (error: unknown) => {
        this.deps.log(
          `assistant ${this.id}: sign-in follow-up not delivered: ${error instanceof Error ? error.message : String(error)}`,
        );
      },
    );
  }

  private markSubmitted(messages: AssistantMessage[]): AssistantMessage[] {
    if (this.submitted.size === 0) return messages;
    return messages.map((message) =>
      message.signin !== undefined && this.submitted.has(message.id)
        ? { ...message, signin: { ...message.signin, submitted: true } }
        : message,
    );
  }

  /** Takes a provider change; true when this agent's `assistant.agents` row may have changed (its status moved, an omp `ask` opened or closed, or a reply settled). */
  observe(change: AgentProviderChange): boolean {
    if (change.kind === "sessions") {
      // A lane moved (a turn finished, a hold released, a backout returned): the queue may go on.
      this.drainQueue();
      const managed = this.deps.lanes?.managed(this.id) === true;
      const session = this.current();
      // Before the key check: the file can arrive in a later status report that changes nothing else.
      // A managed lane keeps its own file (`Lanes.observe`) and never resumes over a stray.
      if (!managed && session !== undefined) this.remember(session.id);
      if (!managed && session === undefined) this.resumeOverStray();
      else this.strayHandled = false;
      const key = session === undefined ? null : `${session.id} ${session.status}`;
      if (key === this.seen) return false;
      this.seen = key;
      // The turn's omp went away without the host closing it: the turn died with it (a managed lane shows its own exit row).
      if (!managed && this.running !== null && session?.id !== this.running && !this.closing) this.exited();
      this.running = session?.status === "working" ? session.id : null;
      if (session !== undefined) {
        const waiter = this.waiter;
        if (waiter !== null && (!waiter.primed || session.status === "working")) {
          this.waiter = null;
          waiter.resolve(session);
        }
      }
      this.changed();
      return true;
    }
    if (change.kind === "ask" || change.kind === "ask.resolved") {
      if (change.sessionId !== this.current()?.id) return false;
      const moved =
        change.kind === "ask"
          ? this.deps.asks.addCard(change.sessionId, change.ask)
          : this.deps.asks.cardResolved(change.sessionId, change.id, change.answered);
      if (moved) this.changed();
      // An open omp `ask` reads Needs you.
      return true;
    }
    if (change.kind !== "conversation" && change.kind !== "message") return false;
    if (change.sessionId !== this.current()?.id) return false;
    this.changed();
    if (change.kind === "conversation") {
      let settled = false;
      for (const message of change.appended) {
        if (message.error !== undefined) {
          // A failed turn: its row goes on the agent's listing, and a turn that never started (Isaac's
          // message lost) is pushed like a reply, so a phone in his pocket hears of it.
          settled = true;
          if (message.error.kind === "auth") this.deps.authFailed?.();
          if (message.error.prompt !== undefined)
            this.pushFailure(
              toAssistantMessages([message], null, this.prefix, undefined, this.failing)[0],
            );
          continue;
        }
        if (message.role === "user") this.probing = isProbeLine(untagged(message.text));
        if (message.role !== "assistant" || message.streaming === true) continue;
        settled = true;
        if (message.text.length > 0 && !this.probing) this.push(message.text);
      }
      return settled;
    }
    if (change.streaming) return false;
    if (change.text.length > 0 && !this.probing) this.push(change.text);
    return true;
  }

  private changed(): void {
    this.rev += 1;
    if (this.cancelFlush !== null) return;
    this.cancelFlush = this.deps.clock.after(SNAPSHOT_DEBOUNCE_MS, () => {
      this.cancelFlush = null;
      void this.snapshot().then(
        (snapshot) => {
          this.deps.broadcast({ t: "assistant.snapshot", agent: this.id, snapshot });
        },
        (error: unknown) => {
          this.deps.log(
            `assistant ${this.id}: snapshot failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );
    });
  }

  /** Writes the session file to the store once it is known and whenever it changes; the history stays as the rollover left it. */
  private remember(sessionId: string): void {
    const file = this.deps.sessionFile(sessionId);
    if (file === null || file === this.persisted) return;
    this.persisted = file;
    this.deps.store.save({ history: this.deps.store.load()?.history ?? [], sessionFile: file });
    this.deps.log(`assistant ${this.id}: thread is ${file}`);
  }

  /**
   * The thread before the live session, as the phone shows it: every earlier context's transcript
   * in `history` order, and, while no session is live, the one a restart will resume. Each file is
   * read once and again only when it changes. Text only: the host holds no bytes to serve the
   * images of a finished context.
   */
  private earlier(
    live: string | null,
    asking?: Map<string, string | undefined>,
  ): AssistantMessage[] {
    const record = this.record();
    if (record === null) return [];
    const files = record.history.filter((file) => file !== live);
    if (live === null && record.sessionFile !== undefined && !files.includes(record.sessionFile))
      files.push(record.sessionFile);
    for (const cached of [...this.transcripts.keys()])
      if (!files.includes(cached)) this.transcripts.delete(cached);
    return files.flatMap((file) => {
      const transcript = this.transcript(file);
      if (transcript === null) return [];
      for (const [id, label] of transcript.asking) asking?.set(id, label);
      return transcript.messages;
    });
  }

  private transcript(
    file: string,
  ): { messages: AssistantMessage[]; asking: Map<string, string | undefined> } | null {
    let stat: { mtimeMs: number; size: number };
    try {
      stat = statSync(file);
    } catch {
      return null;
    }
    const cached = this.transcripts.get(file);
    if (cached?.mtimeMs === stat.mtimeMs && cached.size === stat.size) return cached;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return null;
    }
    const stamp = basename(file, ".jsonl");
    let seq = 0;
    const asking = new Map<string, string | undefined>();
    const messages = toAssistantMessages(
      parseSessionRows(raw, null, () => `${stamp}-${++seq}`),
      this.prime(),
      this.prefix,
      asking,
      this.failing,
    );
    const entry = { mtimeMs: stat.mtimeMs, size: stat.size, messages, asking };
    this.transcripts.set(file, entry);
    return entry;
  }

  private ensureSession(): Promise<AgentSession> {
    const live = this.current();
    if (live !== undefined) return Promise.resolve(live);
    this.starting ??= this.start().finally(() => {
      this.starting = null;
    });
    return this.starting;
  }

  /**
   * An omp on the remembered transcript that is not this thread leaves the thread looking unstarted
   * while its transcript is in use: herdr restores the pane after its server restarts (a reboot),
   * resuming the transcript without the env the host started it with. The thread is resumed over
   * it (`start` closes it first), once until the thread is live again, so it comes back by itself
   * and the transcript keeps a single omp.
   */
  private resumeOverStray(): void {
    if (this.strayHandled || this.starting !== null || this.deps.agentHome === null || this.agent.external === true) return;
    // A flip is closing this thread's pane on purpose: no resume over it.
    if (this.deps.lanes?.flipping(this.id) === true) return;
    const file = this.deps.store.load()?.sessionFile;
    if (file === undefined) return;
    const stray = this.deps.holder(file);
    // The thread's own omp on its way out (ended) is not a stray: it was ended on purpose.
    if (stray === null || (stray.kind === "assistant" && stray.assistant === this.id)) return;
    this.strayHandled = true;
    this.ensureSession().catch((error: unknown) => {
      this.deps.log(
        `assistant ${this.id}: could not resume over the omp on its transcript: ${error instanceof Error ? error.message : String(error)}`,
      );
    });
  }

  /**
   * Starts the agent: resumes the remembered transcript when its file is still there, else a new
   * session primed from `<agentHome>/.omp/assistant/agents/<id>/prime.md`. The pane gets
   * `RELAY_ASSISTANT=<id>` and `RELAY_ASSISTANT_TITLE=<title>` and a herdr workspace labelled with
   * the title. Resolves once the session has registered with the bridge; a primed thread also
   * waits for the prime to be underway (status `working`), so the turn that follows steers in
   * behind it rather than racing the typed prime for the editor.
   *
   * A transcript takes one omp at a time. Before a resume the host gives an omp that outlived its
   * own restart time to reconnect (that is the thread, nothing to start), and closes any other omp
   * still on the transcript.
   */
  private async start(): Promise<AgentSession> {
    // An external agent (registry `external`) is its own process that connects as the session; no omp stands in for it.
    if (this.agent.external === true) {
      this.deps.log(`assistant ${this.id}: not starting: it runs outside the host and is not connected`);
      throw new AckFailure({
        code: "agent_launch_failed",
        message: `${this.title} runs outside Relay Host and is not connected right now, so nothing was sent. Try again in a minute.`,
      });
    }
    const home = this.deps.agentHome;
    if (home === null)
      throw new AckFailure({
        code: "agent_launch_failed",
        message: "host was started without --agent-home",
      });
    // A named omp profile holds its own sign-ins the check does not read; only the default is checked.
    if (this.agent.profile === undefined && (await this.deps.aiAccount?.()) === false) {
      this.deps.log(`assistant ${this.id}: not starting: omp has no AI account`);
      throw new AckFailure({
        code: "agent_launch_failed",
        message: noAccountMessage(this.title, this.deps.logPath ?? null),
      });
    }
    const remembered = this.deps.store.load()?.sessionFile ?? null;
    const resume = remembered !== null && existsSync(remembered) ? remembered : null;
    if (resume !== null) {
      await this.deps.reconnected();
      const live = this.current();
      if (live !== undefined) return live;
      const stray = this.deps.holder(resume);
      if (stray !== null) {
        this.deps.log(
          `assistant ${this.id}: closing session ${stray.id} (${stray.title}), which runs the thread's transcript without being the thread`,
        );
        await this.deps.close(stray.id);
      }
    }
    const prime = resume === null ? this.prime(true) : null;
    const { promise, resolve, reject } = Promise.withResolvers<AgentSession>();
    const cancel = this.deps.clock.after(REGISTER_TIMEOUT_MS, () => {
      const registered = this.current() !== undefined;
      this.waiter = null;
      const log = this.deps.logPath ?? null;
      const what = registered
        ? `omp started but did not take ${this.title}'s first prompt within 30 s (it may be waiting on a sign-in or a model choice)`
        : `omp did not connect to Relay Host within 30 s`;
      this.deps.log(`assistant ${this.id}: start failed: ${what}`);
      reject(
        new AckFailure({
          code: "agent_launch_failed",
          message: `${what}. Check Settings > Setup in Relay, then start ${this.title} again.${log === null ? "" : ` Host log: ${log}`}`,
        }),
      );
    });
    this.waiter = { primed: prime !== null, resolve };
    try {
      // Registration is observed from the start: the launcher may itself outlast the deadline, and a
      // timeout rejection nobody awaits yet would be unhandled and take the host down.
      const [session] = await Promise.all([
        promise,
        this.deps.launch({
          env: { RELAY_ASSISTANT: this.id, RELAY_ASSISTANT_TITLE: this.title },
          label: this.title,
          ...(this.agent.profile === undefined ? {} : { profile: this.agent.profile }),
          ...(this.agent.model === undefined ? {} : { model: this.agent.model }),
          ...(resume === null ? {} : { resume }),
          ...(prime === null ? {} : { prompt: prime }),
        }),
      ]);
      this.deps.log(
        resume === null
          ? `assistant ${this.id}: starting a new thread${prime === null ? "" : " with its prime"}`
          : `assistant ${this.id}: resuming from ${resume}`,
      );
      return session;
    } finally {
      cancel();
      this.waiter = null;
    }
  }

  /**
   * The persona prompt for a new thread; null when there is none. A start reads the file afresh
   * (`fresh`), since the host outlives edits of prime.md; the transcript filter reuses that read.
   */
  private prime(fresh = false): string | null {
    if (!fresh && this.primeCache !== undefined) return this.primeCache;
    const home = this.deps.agentHome;
    let text: string | null = null;
    if (home !== null) {
      try {
        text = readFileSync(join(home, primeFile(this.id)), "utf8").trim();
      } catch {
        text = null;
      }
    }
    this.primeCache = text === null || text.length === 0 ? null : text;
    return this.primeCache;
  }

  /**
   * omp stopped while the thread's turn ran (crash, quit, its pane closed): an "exit" error row
   * (kept in memory, newest 20), a push, and the failure on the agent's listing.
   */
  private exited(): void {
    this.deps.log(`assistant ${this.id}: omp stopped in the middle of a turn`);
    const at = this.deps.clock.now();
    const row = errorRow(this.failing, {
      id: `exit-${String(at)}`,
      at,
      text: "its process ended",
      error: { kind: "exit" },
    });
    this.exits = [...this.exits, row].slice(-20);
    this.pushFailure(row);
    this.changed();
  }

  /** `rows` with the host's own "exit" rows put in by time, the rows' own order untouched. */
  private withExits(rows: AssistantMessage[]): AssistantMessage[] {
    if (this.exits.length === 0) return rows;
    const out = [...rows];
    for (const exit of this.exits) {
      const index = out.findIndex((row) => row.at > exit.at);
      out.splice(index === -1 ? out.length : index, 0, exit);
    }
    return out;
  }

  /** A failed turn's error row goes to every phone not looking at the thread, as "<title> couldn't reply: ...". */
  private pushFailure(row: AssistantMessage | undefined): void {
    if (row === undefined) return;
    this.notify(`${row.title ?? this.title}: ${row.text}`);
  }

  /** A settled reply goes to every phone that is not already looking at it. */
  private push(reply: string): void {
    if (isSilent(reply)) return;
    // A push is display: no client's surface tag, even one an agent echoed back.
    // A `[[room:<id>]]` card line reads as `Room: <title>` when it is all the reply says. A reply in
    // several bubbles is one push, previewing its first bubble.
    const first = splitBubbles(splitPins(untagged(reply)).text, false)[0] ?? "";
    const roomed = splitRoomCards(splitReplies(first, false).text);
    const raw =
      roomed.text.trim() === "" && roomed.rooms[0] !== undefined
        ? roomCardFallback(roomed.rooms[0])
        : roomed.text;
    const { text: shown, signin } = splitSignin(raw, false);
    const text =
      signin === undefined
        ? withoutDetailsMarker(raw)
        : shown.trim().length > 0
          ? withoutDetailsMarker(shown.trim())
          : `Sign in to ${signin.host}`;
    this.notify(text);
  }

  /** Pushes `text` (cut to a preview) to every phone registered for this thread that is not looking at it. */
  private notify(text: string): void {
    const recipients: { deviceId: string; token: string }[] = [];
    for (const [deviceId, token] of this.deps.tokens.tokens(this.id)) {
      if (this.deps.isViewing(deviceId)) continue;
      recipients.push({ deviceId, token });
    }
    if (recipients.length === 0) return;
    const body = pushPreview(text, MAX_PUSH_BODY);
    // Titled with the assistant's name and stacked per assistant, like a conversation in Messages; the
    // phone's Notification Service Extension (mutableContent) puts the assistant's portrait on it.
    const message = {
      title: this.title,
      body,
      data: { assistant: true as const, agent: this.id },
      threadId: `assistant:${this.id}`,
      mutableContent: true,
    };
    void this.deps.sender
      .send(recipients.map((recipient) => ({ ...message, to: recipient.token })))
      .then(
        (outcomes) => {
          outcomes.forEach((outcome, index) => {
            if (outcome.ok) return;
            const recipient = recipients[index];
            if (recipient === undefined) return;
            this.deps.log(
              `assistant ${this.id} push to ${recipient.deviceId} failed: ${outcome.error}`,
            );
            if (outcome.unregistered) this.deps.tokens.unregister(recipient.deviceId);
          });
        },
        (error: unknown) => {
          this.deps.log(
            `assistant ${this.id} push failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        },
      );
  }
}

export interface AssistantThreadsDeps {
  /** Sends the refreshed `assistant.agents` frame to every connected phone. */
  readonly broadcast: (message: ServerMessage) => void;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
  /** Builds the thread of an agent a registry change added; without it `reload` only reconfigures and drops. */
  readonly create?: (agent: AssistantAgentConfig) => AssistantService;
  /** Adds an agent to the registry (`AssistantRegistry.create`); without it `create` nacks. */
  readonly register?: (input: unknown) => { readonly id: string; readonly title: string };
  /** Changes an agent's registry entry (`AssistantRegistry.update`); without it `configure` nacks. */
  readonly update?: (id: string, patch: unknown) => unknown;
  /** Reads or saves an agent's prime.md or thread memory (`handleAssistantFile`); without it `assistant.file.req` answers that the host has no agent home. */
  readonly file?: (
    req: Pick<AssistantFileReq, "agent" | "file" | "op" | "text" | "expectedHash" | "force">,
  ) => Omit<AssistantFileRes, "t" | "rid">;
  /** What `consult` needs: posting a guest row into a session's chat (the bridge's `guest`) and the human's name; without it `consult` nacks. */
  readonly guests?: Pick<ConsultDeps, "post" | "human">;
}

/**
 * Every registry agent's thread, in registry order; the first answers requests that name no agent.
 * With `deps`, it also keeps the phones' agent list live: when an agent's status moves, a reply
 * settles or the work it owns starts or ends (`observeActivity`, `relist`) it sends a fresh
 * `assistant.agents` frame, debounced like snapshots and skipped when the list came out the same as
 * the last one sent. `reload` follows registry changes without a restart.
 */
export class AssistantThreads implements AssistantRelaying {
  private cancelFlush: (() => void) | null = null;
  /** The last list broadcast, serialized; null before the first and after a request (which makes the next change always go out). */
  private lastSent: string | null = null;
  private flushes = 0;
  private current: readonly AssistantService[];
  /** One assistant bringing another into its chat (`consult.ts`); null without `deps.post`. */
  private readonly consults: Consults | null;
  /** The working activity items assistants own as last seen, so activity that moves nothing they own stays quiet. */
  private owned = "";

  constructor(
    threads: readonly AssistantService[],
    private readonly deps?: AssistantThreadsDeps,
  ) {
    this.current = threads;
    const guests = deps?.guests;
    this.consults =
      deps === undefined || guests === undefined
        ? null
        : new Consults({
            threads: () => this.current,
            ...guests,
            clock: deps.clock,
            log: deps.log,
          });
  }

  get threads(): readonly AssistantService[] {
    return this.current;
  }

  thread(id: string | undefined): AssistantService | undefined {
    return id === undefined ? this.current[0] : this.current.find((thread) => thread.id === id);
  }

  /** One listing per thread; a thread whose transcript cannot be read still appears, with its registry entry alone. */
  async agents(): Promise<AssistantAgent[]> {
    this.lastSent = null;
    return this.list();
  }

  file(
    req: Pick<AssistantFileReq, "agent" | "file" | "op" | "text" | "expectedHash" | "force">,
  ): Omit<AssistantFileRes, "t" | "rid"> {
    return (
      this.deps?.file?.(req) ?? {
        ok: false,
        code: "invalid",
        error: "This host has no agent home.",
      }
    );
  }

  /** `assistant.work.req` for agent `agent`'s thread (`AssistantService.work`). */
  work(agent: string, query: AssistantWorkQuery): AssistantWorkAnswer {
    const thread = this.thread(agent);
    return thread === undefined
      ? { ok: false, error: `No assistant ${agent} on this host.` }
      : thread.work(query);
  }

  observe(change: AgentProviderChange): void {
    let listed = false;
    for (const thread of this.current) listed = thread.observe(change) || listed;
    if (listed) this.scheduleBroadcast();
    this.consults?.observe(change);
  }

  /** A profile's sign-ins changed (`ProfileAuthMonitor`): the agents' rows carry it, so the list goes out again. */
  authChanged(): void {
    this.scheduleBroadcast();
  }

  /** Takes the host's new activity list: when the work an assistant owns started or ended, the list goes out again. */
  observeActivity(items: readonly ActivityItem[]): void {
    const owned = items
      .filter((item) => item.status === "working" && item.owner.startsWith("assistant:"))
      .map((item) => `${item.owner} ${item.id}`)
      .sort()
      .join("\n");
    if (owned === this.owned) return;
    this.owned = owned;
    this.scheduleBroadcast();
  }

  /** `relay-linux assistant consult`: assistant `request.from` brings `request.agent` into its chat (`Consults.consult`). Rejects with `AckFailure`. */
  consult(request: ConsultRequest): Promise<ConsultResult> {
    if (this.consults === null)
      return Promise.reject(
        new AckFailure({
          code: "invalid_command",
          message: "this host cannot bring assistants into each other's chats",
        }),
      );
    return this.consults.consult(request);
  }

  /**
   * Takes the registry as it now reads: kept agents get their new entry, new ones a thread, and
   * agents no longer listed are retired (their live session closed). Every phone gets the new list.
   */
  reload(agents: readonly AssistantAgentConfig[]): void {
    const known = new Map(this.current.map((thread) => [thread.id, thread]));
    const next: AssistantService[] = [];
    for (const agent of agents) {
      const thread = known.get(agent.id);
      if (thread !== undefined) {
        thread.configure(agent);
        next.push(thread);
      } else if (this.deps?.create !== undefined) {
        next.push(this.deps.create(agent));
      }
    }
    for (const thread of this.current) {
      if (next.includes(thread)) continue;
      thread.retire().catch((error: unknown) => {
        this.deps?.log(
          `assistant ${thread.id}: could not close the retired thread: ${error instanceof Error ? error.message : String(error)}`,
        );
      });
    }
    this.current = next;
    this.deps?.log(
      `assistant threads: ${next.map((thread) => `${thread.title} (${thread.id})`).join(", ")}`,
    );
    this.lastSent = null;
    this.scheduleBroadcast();
  }

  /**
   * Adds an assistant (`assistant.create`): the registry write reloads the threads, so the new one
   * is listed when this resolves. With `start`, its thread starts with "Hi <title>", which kicks off
   * the setup interview its prime holds. Rejects with `AckFailure` (`invalid_command`) for a taken
   * or invalid name.
   */
  create(input: unknown, start: boolean): Promise<{ readonly id: string; readonly title: string }> {
    const register = this.deps?.register;
    if (register === undefined)
      return Promise.reject(
        new AckFailure({ code: "invalid_command", message: "this host cannot add assistants" }),
      );
    let added: { readonly id: string; readonly title: string };
    try {
      added = register(input);
    } catch (error) {
      if (error instanceof RegistryError)
        return Promise.reject(new AckFailure({ code: "invalid_command", message: error.message }));
      return Promise.reject(
        new AckFailure({
          code: "internal",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    if (start) {
      this.thread(added.id)
        ?.turn(`Hi ${added.title}`)
        .catch((error: unknown) => {
          this.deps?.log(
            `assistant ${added.id}: first turn failed: ${error instanceof Error ? error.message : String(error)}`,
          );
        });
    }
    return Promise.resolve(added);
  }

  /**
   * Sets an agent's registry model and/or live-call voice (`assistant.configure`; a null voice clears it
   * to the host's default); the registry write reloads the threads and every phone gets the new list.
   */
  configure(agent: string, change: AssistantConfigChange): Promise<void> {
    const update = this.deps?.update;
    if (update === undefined)
      return Promise.reject(
        new AckFailure({ code: "invalid_command", message: "this host cannot change assistants" }),
      );
    // Only the fields the command names: an absent one stays as the registry has it.
    const patch = {
      ...(change.model === undefined ? {} : { model: change.model }),
      ...(change.liveVoice === undefined ? {} : { liveVoice: change.liveVoice }),
    };
    if (Object.keys(patch).length === 0)
      return Promise.reject(
        new AckFailure({ code: "invalid_command", message: "assistant.configure names nothing to change" }),
      );
    try {
      update(agent, patch);
    } catch (error) {
      if (error instanceof RegistryError)
        return Promise.reject(new AckFailure({ code: "invalid_command", message: error.message }));
      return Promise.reject(
        new AckFailure({
          code: "internal",
          message: error instanceof Error ? error.message : String(error),
        }),
      );
    }
    return Promise.resolve();
  }

  private list(): Promise<AssistantAgent[]> {
    return Promise.all(
      this.threads.map((thread) =>
        thread.listing().catch((error: unknown): AssistantAgent => {
          this.deps?.log(
            `assistant ${thread.id}: listing failed: ${error instanceof Error ? error.message : String(error)}`,
          );
          return { id: thread.id, title: thread.title };
        }),
      ),
    );
  }

  private scheduleBroadcast(): void {
    const deps = this.deps;
    if (deps === undefined || this.cancelFlush !== null) return;
    this.cancelFlush = deps.clock.after(SNAPSHOT_DEBOUNCE_MS, () => {
      this.cancelFlush = null;
      const flush = (this.flushes += 1);
      void this.list().then((agents) => {
        // A later flush owns the newer list.
        if (flush !== this.flushes) return;
        const key = JSON.stringify(agents);
        if (key === this.lastSent) return;
        this.lastSent = key;
        deps.broadcast({ t: "assistant.agents", agents });
      });
    });
  }
}
