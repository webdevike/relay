// omp extension: publishes this session to the Relay Linux host so the phone's Agent Inbox can
// list it, read its conversation, and send follow-up prompts (text and pasted images). Install by
// symlinking this file into ~/.omp/agent/extensions/ (global) so every interactive omp session
// registers itself.
//
// Transport: JSONL over the host's unix socket (see apps/linux/src/agents/bridge.ts for the
// frame contract). The extension reconnects forever with a small backoff, so the host may be
// started or restarted at any time. Headless/subagent sessions (no UI) do not register on their
// own: the interactive parent mirrors each of its subagents instead, as a session of its own with
// `parentId` set (one socket per subagent, transcript tailed from the subagent's session file,
// phone replies steering it the way omp's `steer_subagent` does).
//
// Images in the transcript travel as references (id = first 16 hex chars of the sha256 of the
// bytes); the bytes stay here, newest MAX_IMAGES kept, and the host fetches them with `image`.
//
// Habit gate: each top-level session reads Eva's gate CLI (`habit-gate.ts status`) every few
// seconds and reports changes as `gate.status`; the phone's start/done/override come back as a
// `gate` request run through the same CLI (a proof photo is handed over as a temp file).

import { execFile } from "node:child_process";
import {
  closeSync,
  existsSync,
  openSync,
  readFileSync,
  readSync,
  rmSync,
  statSync,
  writeFileSync,
} from "node:fs";
import { createConnection, type Socket } from "node:net";
import { homedir, tmpdir } from "node:os";
import { basename, join } from "node:path";
import type { ImageContent, TextContent } from "@oh-my-pi/pi-ai";
import type { ExtensionAPI, ExtensionContext, SessionManager } from "@oh-my-pi/pi-coding-agent";
import { BUILTIN_SLASH_COMMAND_DEFS } from "@oh-my-pi/pi-coding-agent/slash-commands/builtin-registry";
// omp's own agent registry and lifecycle singletons: the registry reports a subagent's run state,
// the lifecycle manager revives a parked one and hands back its live session for a steer.
import { AgentLifecycleManager } from "@oh-my-pi/pi-coding-agent/registry/agent-lifecycle";
import { AgentRegistry } from "@oh-my-pi/pi-coding-agent/registry/agent-registry";
// The ask tool's blocking dialog is mirrored to the phone: these describe the omp dialog shape this
// wraps (from omp's own install) and the protocol frames the phone speaks. Both are type-only, erased.
import type {
  ExtensionAskDialogResult,
  ExtensionAskDialogResultItem,
} from "@oh-my-pi/pi-coding-agent/extensibility/extensions/types";
import type { AgentAskAnswer, AgentAskQuestion } from "@relay/protocol";
// Since omp 18.18.3 the ask tool opens one HTML <form> (ui.formDialog). omp's own parser and data
// rules shape it into card questions and the card's answers back into form data (ask-form.ts);
// they are loaded at startup (loadHtmlForm), not imported.
import { formAsk } from "../src/agents/ask-form";
// Shared with the host's assistant service: omp's session transcript read into inbox rows. Imported
// by relative path (this file is symlinked into omp's extensions dir, and bun resolves the real path).
import {
  COMPACTION_NOTICE,
  firstLine,
  imageRefsOf,
  parseSessionRows,
  skillCommandOf,
  CANVAS_MESSAGE_TYPE,
  MEETING_CONTEXT_TYPE,
  type CanvasRow,
  GUEST_MESSAGE_TYPE,
  type GuestRow,
  textOf,
  toolCallOf,
  type Image,
  type InboxMessage,
} from "../src/agents/transcript";
// Same constraint: a failed turn as a row.
import { MAX_ERROR_TEXT, oneLine, TURN_ERROR_TYPE, turnErrorOf } from "../src/agents/turn-error";
// Same constraint: the session's async jobs (`bg_N` bash, eval cells) read from its messages.
import {
  BackgroundJobs,
  ENDED_JOB_LINGER_MS,
  type BackgroundJob,
} from "../src/agents/background-jobs";
// And omp's goal mode: what the phone shows of it, and the `/goal` forms it can send.
import { AskGate } from "../src/agents/ask-hold";
import { goalFromEntries, goalOf, phoneGoalCommand, sameGoal, type Goal } from "../src/agents/goal";

type Model = NonNullable<ExtensionContext["model"]>;
type ThinkingLevel = Parameters<ExtensionAPI["setThinkingLevel"]>[0];
type SlashCommand = ReturnType<ExtensionAPI["getCommands"]>[number];

type Status = "working" | "waiting" | "needs_permission" | "idle" | "ended";

interface JobRef {
  /** The job folder name (`furry-drop`). */
  name: string;
  /** The launcher's run id (`2026-09-16T2130`). */
  runId: string;
}

interface Settings {
  title: string;
  /** Hand-started omp, a run the job launcher scheduled, or one of the host's assistant threads; the phone files each apart. */
  kind: "manual" | "job" | "assistant";
  /** The registry id of the assistant thread this session runs; set exactly when `kind` is "assistant". */
  assistant?: string;
  /** The assistant that started this session for its own work (`RELAY_OWNER`); the phone lists it under that assistant. */
  owner?: string;
  job?: JobRef;
  /** The transcript on disk, once omp has one; the host keeps the assistant's to resume it after a restart. */
  sessionFile?: string;
  model?: string;
  modelVendor?: string;
  thinkingLevel?: string;
  /** Share of the context window in use, 0..1. */
  contextUsed?: number;
  /** The omp profile this process runs on and the email it is signed in with, once probed. */
  account?: Account;
}

/** What the session is busy with besides its turn; every status report carries the current state. */
interface Activity {
  /** Running async jobs and the ones that ended within the last minute; absent when there are none. */
  backgroundJobs?: BackgroundJob[];
  /** Set while a `/handoff` or a compaction is summarizing the session; absent otherwise. */
  handingOff?: true;
  /** The session's goal while active or paused; absent when it has none. */
  goal?: Goal;
}

interface SessionInfo extends Settings, Activity {
  sessionId: string;
  provider: "omp";
  projectPath: string;
  status: Status;
  statusDetail?: string;
  lastActivity: string;
  lastActivityAt: number;
  canRespond: boolean;
  /** Set on a mirrored subagent: the host-facing id of the session that spawned it. */
  parentId?: string;
}

interface ModelOption {
  provider: string;
  id: string;
  name: string;
  vendor: string;
  thinkingLevels: string[];
  contextWindow?: number;
}

interface SkillChoice {
  name: string;
  description: string;
  /** Exactly what the host puts before the dictated text (`/handoff`, `/goal set`). */
  command: string;
  /** False: complete on its own, sent as soon as it is picked. */
  takesText: boolean;
  /** What the command expects after it (`[focus instructions]`, `<objective>`), when omp says. */
  hint?: string;
}

interface SkillOption extends SkillChoice {
  /** Subcommands, when the command has them; the phone opens them as a second ring. */
  choices?: SkillChoice[];
}

const SKILL_COMMAND_PREFIX = "skill:";

/**
 * What the phone's wheel and slash menu offer, in omp's own order: authored skills first, then
 * prompt and extension commands, then the built-ins that take an argument. A built-in with
 * subcommands is one entry whose choices are the subcommands (`/goal` → set, show, pause...); a
 * subcommand with a usage takes dictated text, the rest are complete on their own. Built-ins carry
 * omp's argument hint (`inlineHint`, a subcommand's `usage`); omp reports none for the others.
 */
function listSkillOptions(commands: readonly SlashCommand[]): SkillOption[] {
  const skills: SkillOption[] = [];
  const others: SkillOption[] = [];
  for (const command of commands) {
    const option = {
      name: command.name,
      description: command.description ?? "",
      command: `/${command.name}`,
      takesText: true,
    };
    if (command.source === "skill" && command.name.startsWith(SKILL_COMMAND_PREFIX)) {
      skills.push({ ...option, name: command.name.slice(SKILL_COMMAND_PREFIX.length) });
    } else {
      others.push(option);
    }
  }
  const builtins: SkillOption[] = [];
  for (const command of BUILTIN_SLASH_COMMAND_DEFS) {
    const takesText = command.allowArgs === true;
    const hint =
      "inlineHint" in command &&
      typeof command.inlineHint === "string" &&
      command.inlineHint.length > 0
        ? { hint: command.inlineHint }
        : {};
    if (command.subcommands !== undefined) {
      const choices = command.subcommands.map((sub) => ({
        name: sub.name,
        description: sub.description ?? "",
        command: `/${command.name} ${sub.name}`,
        takesText: sub.usage !== undefined,
        ...(sub.usage === undefined || sub.usage.length === 0 ? {} : { hint: sub.usage }),
      }));
      builtins.push({
        name: command.name,
        description: command.description,
        command: `/${command.name}`,
        takesText,
        ...hint,
        choices,
      });
      continue;
    }
    if (!takesText) continue;
    builtins.push({
      name: command.name,
      description: command.description,
      command: `/${command.name}`,
      takesText,
      ...hint,
    });
  }
  return [...skills, ...others, ...builtins];
}

/**
 * Voice-command routing. A dictated reply from the phone is normally a plain prompt, but the
 * speaker may open it by naming a command ("handoff the auth work...", "slash goal set ship it").
 * Jev (TypeSafe System One) reads the transcript and picks one of the session's commands or `none`;
 * on a confident hit the spoken command phrase is stripped and the real `/command` is prepended so
 * the editor submit path runs it. Anything uncertain stays `none` and the dictation goes in as-is.
 */
const JEV_ENDPOINT = "https://api.typesafe.ai/v1/systemone";
const JEV_MODEL = "jev-latest";
/** The picked command needs at least this probability, else the utterance is treated as plain speech. */
const ROUTE_MIN_PROB = 0.6;
/** Jev answers in ~0.5s; past this the dictation commits unrouted rather than making the reply hang. */
const ROUTE_TIMEOUT_MS = 2000;
const NONE_OPTION = "none";

interface RouteCandidate {
  /** The `/command` (or `/command sub`) fed to the editor when this option wins. */
  command: string;
  /** How the command is said out loud; stripped from the front of the transcript. */
  spoken: string;
  description: string;
}

/** Flattens the wheel options to leaf commands: a command with subcommands yields one leaf each. */
function routeCandidates(options: readonly SkillOption[]): RouteCandidate[] {
  const out: RouteCandidate[] = [];
  for (const option of options) {
    if (option.choices !== undefined && option.choices.length > 0) {
      for (const sub of option.choices) {
        out.push({
          command: sub.command,
          spoken: `${option.name} ${sub.name}`,
          description: sub.description || `${option.name} ${sub.name}`,
        });
      }
    } else {
      out.push({
        command: option.command,
        spoken: option.name,
        description: option.description || option.name,
      });
    }
  }
  return out;
}

/** The TypeSafe key from the environment, falling back to Eva's secrets file. Read once; null disables routing. */
let cachedTypeSafeKey: string | null | undefined;
function typeSafeKey(): string | null {
  if (cachedTypeSafeKey !== undefined) return cachedTypeSafeKey;
  const fromEnv = process.env["TYPESAFE_API_KEY"];
  if (fromEnv !== undefined && fromEnv.length > 0) {
    cachedTypeSafeKey = fromEnv;
    return cachedTypeSafeKey;
  }
  try {
    const text = readFileSync(`${homedir()}/Eva/secrets/jev.env`, "utf8");
    const match = text.match(/^TYPESAFE_API_KEY=(.+)$/m);
    cachedTypeSafeKey = match !== null ? match[1].trim() : null;
  } catch {
    cachedTypeSafeKey = null;
  }
  return cachedTypeSafeKey;
}

const ROUTE_FILLER = "(?:slash\\s+|command\\s+|run\\s+)?";

/** Removes the leading spoken command phrase ("slash handoff", "goal set") from the transcript. */
function stripSpokenPrefix(text: string, spoken: string): string {
  const words = spoken
    .trim()
    .split(/\s+/)
    .map((word) => word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"))
    .join("\\s+");
  if (words.length === 0) return text;
  const prefix = new RegExp(`^\\s*${ROUTE_FILLER}${words}\\b[\\s,:.!-]*`, "i");
  return text.replace(prefix, "").trimStart();
}

/**
 * Asks Jev which command (if any) a dictated transcript invokes. Returns the rewritten `/command …`
 * text on a confident hit, or null to leave the dictation untouched (no key, no candidates, low
 * confidence, timeout, or any error: routing never blocks a reply from going through).
 */
async function routeVoiceCommand(
  commands: readonly SlashCommand[],
  text: string,
): Promise<string | null> {
  const key = typeSafeKey();
  if (key === null) return null;
  const candidates = routeCandidates(listSkillOptions(commands));
  if (candidates.length === 0) return null;
  const criteria: Record<string, string> = {
    [NONE_OPTION]: "Normal dictation that does not invoke any command.",
  };
  for (const candidate of candidates) {
    criteria[candidate.command] = `spoken as: ${candidate.spoken}. ${candidate.description}`.slice(
      0,
      300,
    );
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), ROUTE_TIMEOUT_MS);
  try {
    const response = await fetch(JEV_ENDPOINT, {
      method: "POST",
      headers: { Authorization: `Bearer ${key}`, "Content-Type": "application/json" },
      signal: controller.signal,
      body: JSON.stringify({
        model: JEV_MODEL,
        state: { transcript: text },
        questions: {
          command: {
            type: "choice",
            instructions:
              "The user is dictating by voice into a coding agent. If the utterance begins by naming one of these slash commands (optionally prefixed with the spoken word 'slash'), pick that command. Otherwise pick none. The spoken name for each command is at the start of its description.",
            criteria,
          },
        },
      }),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as {
      answers?: { command?: { choice?: string; probabilities?: Record<string, number> } };
    };
    const answer = body.answers?.command;
    if (answer === undefined || answer.choice === undefined || answer.choice === NONE_OPTION)
      return null;
    const probability = answer.probabilities?.[answer.choice] ?? 0;
    if (probability < ROUTE_MIN_PROB) return null;
    const picked = candidates.find((candidate) => candidate.command === answer.choice);
    if (picked === undefined) return null;
    const payload = stripSpokenPrefix(text, picked.spoken);
    return payload.length > 0 ? `${picked.command} ${payload}` : picked.command;
  } catch {
    return null;
  } finally {
    clearTimeout(timer);
  }
}

/** Numeric compare of "major.minor.patch" revisions; unknown revisions sort last. */
function compareRevision(a: string | undefined, b: string | undefined): number {
  if (a === undefined || b === undefined) return a === b ? 0 : a === undefined ? 1 : -1;
  const left = a.split(".").map(Number);
  const right = b.split(".").map(Number);
  for (let i = 0; i < Math.max(left.length, right.length); i += 1) {
    const delta = (right[i] ?? 0) - (left[i] ?? 0);
    if (delta !== 0) return delta;
  }
  return 0;
}

/** "Claude 4.1 Opus" and "Claude Opus 4.1" are the same product: compare the words, not the order. */
function productKey(model: Model): string {
  const words = model.name.toLowerCase().split(/\s+/).sort().join(" ");
  return `${model.provider}/${model.identity.class}/${words}`;
}

/**
 * The Inbox's model policy (Isaac, 2026-12-01): no xAI (Grok) by any route, nothing served on this
 * machine or the LAN (Ollama, LM Studio, mlx servers, Apple's on-device model), and Claude only
 * through Anthropic itself, never a reseller such as OpenRouter. The phone lists only these, a
 * pick outside them is refused, and a session that settles on one it did not name with `--model`
 * (restored from its transcript, or omp's own pick) falls back to omp's default model.
 */
const DENIED_VENDORS: Readonly<Record<string, true>> = { xai: true };
const LOCAL_APIS: Readonly<Record<string, true>> = {
  "ollama-chat": true,
  "apple-foundation-models": true,
  "local-inference": true,
};
const LOCAL_HOST =
  /^(localhost|0\.0\.0\.0|\[::1\]|127(\.\d+){3}|10(\.\d+){3}|192\.168(\.\d+){2}|172\.(1[6-9]|2\d|3[01])(\.\d+){2})$|\.local$/;
/** `--model` on omp's command line is a deliberate choice (a job, a test bench arm): never overridden. */
const EXPLICIT_MODEL = process.argv.some((arg) => arg === "--model" || arg.startsWith("--model="));

function servedLocally(model: Model): boolean {
  if (LOCAL_APIS[model.api] === true) return true;
  try {
    return LOCAL_HOST.test(new URL(model.baseUrl).hostname);
  } catch {
    return false; // no URL: a hosted provider's built-in endpoint
  }
}

function offered(model: Model): boolean {
  if (DENIED_VENDORS[model.provider] === true || DENIED_VENDORS[model.identity.class] === true)
    return false;
  if (model.identity.class === "anthropic" && model.provider !== "anthropic") return false;
  return !servedLocally(model);
}

/** omp's configured default model when the policy allows it, else the first allowed one signed in. */
function defaultOffered(context: ExtensionContext): Model | undefined {
  const preferred = context.models.resolve("@default");
  return preferred !== undefined && offered(preferred)
    ? preferred
    : context.models.list().find(offered);
}

/**
 * Models the phone can offer: one entry per product (date-stamped snapshots and reordered-name
 * aliases collapse into the shortest id), grouped by vendor with the newest revision first.
 */
function listModelOptions(models: readonly Model[]): ModelOption[] {
  const byProduct = new Map<string, Model>();
  for (const model of models) {
    const key = productKey(model);
    const existing = byProduct.get(key);
    // Snapshot ids carry a date suffix and legacy aliases are longer; the shortest id follows upgrades.
    if (existing === undefined || model.id.length < existing.id.length) byProduct.set(key, model);
  }
  return [...byProduct.values()]
    .sort(
      (a, b) =>
        a.identity.class.localeCompare(b.identity.class) ||
        compareRevision(a.identity.revision, b.identity.revision) ||
        a.name.localeCompare(b.name),
    )
    .map((model) => ({
      provider: model.provider,
      id: model.id,
      name: model.name,
      vendor: model.identity.class,
      thinkingLevels: thinkingLevelsFor(model),
      ...(typeof model.contextWindow === "number" && model.contextWindow > 0
        ? { contextWindow: model.contextWindow }
        : {}),
    }));
}

type Outbound =
  | ({ t: "hello"; launchId?: string; pid?: number; herdrPane?: string } & SessionInfo)
  | ({
      t: "status";
      status: Status;
      statusDetail?: string;
      lastActivity: string;
      lastActivityAt: number;
      canRespond?: boolean;
    } & Settings &
      Activity)
  | { t: "messages"; append: InboxMessage[] }
  | { t: "message.update"; id: string; text: string; streaming: boolean }
  | { t: "result"; id: string; ok: boolean; error?: string; value?: unknown }
  // The ask tool is now blocking in the TUI: mirror its choices to the phone, and tell the phone
  // when that ask closed (answered in the terminal, cancelled, or answered from the phone itself).
  // `answered` is false when it closed without an answer (cancelled, or abandoned when the session ended).
  | { t: "ask.request"; id: string; questions: AgentAskQuestion[] }
  | { t: "ask.resolved"; id: string; answered: boolean }
  // A tool call is blocked on omp's approval prompt in the TUI: mirror it (the prompt's detail lines
  // verbatim) and tell the host when it settled (approved or denied in the terminal, or from a phone).
  | { t: "approval.request"; id: string; toolName: string; command: string; reason?: string }
  | { t: "approval.resolved"; id: string }
  // What the habit gate CLI reports (validated by the host); null when the CLI is missing or failing.
  | { t: "gate.status"; gate: unknown };

type Inbound =
  | { t: "conversation"; id: string }
  | { t: "reply"; id: string; text: string; submit: boolean; images?: Image[] }
  // A quiet note from the host (Isaac's reactions): context for the next turn, never shown, never a turn.
  | { t: "note"; id: string; text: string }
  | { t: "options"; id: string }
  | { t: "image"; id: string; imageId: string }
  | {
      t: "configure";
      id: string;
      title?: string;
      model?: { provider: string; id: string };
      thinkingLevel?: string;
    }
  | { t: "abort"; id: string }
  | { t: "end"; id: string }
  // The phone answered a pending ask (askId is the ask.request id), or cancelled it (cancel: true).
  | { t: "ask"; id: string; askId: string; results?: AgentAskAnswer[]; cancel?: boolean }
  // A device approved (allow: true) or denied the pending tool approval (approvalId is the approval.request id).
  | { t: "approval"; id: string; approvalId: string; allow: boolean }
  // A phone's habit gate command: start or finish a habit/task (`target`), or override with a reason.
  | {
      t: "gate";
      id: string;
      action: "start" | "done" | "override";
      target?: string;
      reason?: string;
      photo?: Image;
    }
  // A live canvas row for this chat (Join card, canvas turn, wrap-up): `content` is the line the model reads.
  | { t: "canvas"; id: string; content: string; details: CanvasRow }
  // Another assistant in this chat (joined, said, left, works on something): `content` is the line the model reads.
  | { t: "guest"; id: string; content: string; details: GuestRow };

/**
 * omp's approval prompt detail (its lines after "Allow tool: <name>") as devices show it: the
 * Reason line left out, bash's "Command: " label cut so the command itself is verbatim.
 */
function approvalCommand(toolName: string, lines: string[]): string {
  const detail = lines.filter((line) => !line.startsWith("Reason: "));
  if (toolName === "bash" && detail[0]?.startsWith("Command: "))
    detail[0] = detail[0].slice("Command: ".length);
  return detail.join("\n");
}

/** What omp 19.5+ adds to tool_approval_requested so an extension can answer it; null on older omp. */
interface AnswerableApproval {
  approvalId: string;
  prompt: string;
  answerable: boolean;
}
function answerableApproval(event: object): AnswerableApproval | null {
  if (!("approvalId" in event) || typeof event.approvalId !== "string") return null;
  if (!("prompt" in event) || typeof event.prompt !== "object" || event.prompt === null)
    return null;
  if (!("full" in event.prompt) || typeof event.prompt.full !== "string") return null;
  const answerable = "answerable" in event && event.answerable === true;
  return { approvalId: event.approvalId, prompt: event.prompt.full, answerable };
}

/** omp 19.5+'s ctx.resolveToolApproval, bound to its context; null on older omp. */
type ResolveToolApproval = (approvalId: string, answer: "once" | "deny") => boolean;
function approvalResolver(context: object): ResolveToolApproval | null {
  if (!("resolveToolApproval" in context) || typeof context.resolveToolApproval !== "function")
    return null;
  // The extension types this bridge builds against predate the method; omp documents its signature.
  const resolve = context.resolveToolApproval as ResolveToolApproval;
  return resolve.bind(context);
}

/** Thinking selectors a model accepts; "off" applies to any model, the rest come from its catalog entry. */
function thinkingLevelsFor(model: Model): ThinkingLevel[] {
  return model.reasoning ? ["off", ...(model.thinking?.efforts ?? [])] : ["off"];
}

const RECONNECT_MS = 3000;
/** ctx.model is still unresolved during session_start; the settings get a second report after this. */
const SETTINGS_SETTLE_MS = 2000;
/** Time for the fed Enter to clear the editor before a held draft is put back. */
const SUBMIT_SETTLE_MS = 150;
/** Time for a cancelled ask's terminal dialog to close (the Escape fed to askDialog's, formDialog's abort) before a reply goes in. */
const ASK_DISMISS_SETTLE_MS = 80;
/**
 * omp's own form parser and rules, so a card answer submits what the same answer submits in the
 * terminal form. Loaded, not imported: omp keeps them here since 19.2 (pi-tui/html-form before), and
 * a Relay install runs whatever omp its user has. A static import this omp cannot resolve fails the
 * whole extension, so no session registers and every assistant turn times out; this way an older omp
 * only keeps its forms in the terminal. The old path cannot be tried too: omp's loader resolves only
 * literal specifiers, and from 19.2 a literal one it lacks fails the load even in a dynamic import.
 */
async function loadHtmlForm() {
  try {
    const [parse, data] = await Promise.all([
      import("@oh-my-pi/pi-coding-agent/tools/html-form/parse"),
      import("@oh-my-pi/pi-coding-agent/tools/html-form/data"),
    ]);
    return {
      parseHtmlForm: parse.parseHtmlForm,
      fieldQuestions: data.fieldQuestions,
      fieldContexts: data.fieldContexts,
      defaultFormData: data.defaultFormData,
      choiceValue: data.choiceValue,
      textValue: data.textValue,
      isArrayChoice: data.isArrayChoice,
    };
  } catch {
    return null;
  }
}
const HTML_FORM = await loadHtmlForm();
/**
 * A handoff that never compacts (refused, failed, cancelled; omp only says so in the TUI) stops
 * showing as in progress after this, the bound EvaOS uses too.
 */
const HANDOFF_TIMEOUT_MS = 5 * 60_000;
/** A `/handoff` typed in the terminal or fed from the phone, with or without focus instructions. */
const HANDOFF_COMMAND = /^\/handoff(\s|$)/;
/** omp's own refusal of a handoff mid-turn, shown in the phone's transcript instead of the terminal's status line. */
const HANDOFF_BUSY_NOTICE =
  "Handoff not started: wait for the current response to finish or stop it first.";
/**
 * omp confirms a goal drop in the terminal ("Drop goal?", Yes first). A drop sent from the phone is
 * its own confirmation, so Enter is fed to take "Yes": once the command has opened the dialog, and
 * again (up to GOAL_DROP_CONFIRM_TRIES) while the goal is still there.
 */
const GOAL_DROP_CONFIRM_MS = 300;
const GOAL_DROP_CONFIRM_TRIES = 3;

/** omp's subagent channels on the extension event bus (`pi.events`), emitted by the task tool. */
const SUBAGENT_LIFECYCLE = "task:subagent:lifecycle";
const SUBAGENT_PROGRESS = "task:subagent:progress";
/** How often a mirrored subagent's session file is checked for new transcript entries. */
const TAIL_MS = 500;

/** The task tool's lifecycle payload (`task:subagent:lifecycle`); only the fields used here. */
interface SubagentLifecycle {
  id: string;
  agent: string;
  description?: string;
  status: "started" | "completed" | "failed" | "aborted";
  sessionFile?: string;
}

/** The task tool's progress payload (`task:subagent:progress`); only the fields used here. */
interface SubagentProgress {
  agent: string;
  sessionFile?: string;
  progress: { id: string; description?: string; lastIntent?: string; currentTool?: string };
}

/** One socket to the host carrying one session; reconnects with a backoff until closed. */
interface HostLink {
  send: (frame: Outbound) => void;
  close: () => void;
}

/**
 * Opens a session's connection to the host. `hello` is asked again on every (re)connect so the
 * host always gets the current state; returning null skips the attempt.
 */
function openHostLink(
  hello: () => Outbound | null,
  onFrame: (frame: Inbound) => void,
  onConnect?: () => void,
): HostLink {
  let socket: Socket | null = null;
  let timer: ReturnType<typeof setTimeout> | null = null;
  let closed = false;
  let buffer = "";
  const send = (frame: Outbound): void => {
    if (socket === null || socket.destroyed || !socket.writable) return;
    socket.write(`${JSON.stringify(frame)}\n`);
  };
  const schedule = (): void => {
    if (closed || timer !== null) return;
    timer = setTimeout(() => {
      timer = null;
      connect();
    }, RECONNECT_MS);
    timer.unref();
  };
  const connect = (): void => {
    if (closed || socket !== null || hello() === null) return;
    const next = createConnection(socketPath());
    socket = next;
    buffer = "";
    next.setNoDelay(true);
    next.on("connect", () => {
      const frame = hello();
      if (frame !== null) send(frame);
      onConnect?.();
    });
    next.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim().length > 0) {
          try {
            onFrame(JSON.parse(line) as Inbound);
          } catch {
            // A malformed host frame must never take the session down.
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    const drop = (): void => {
      if (socket === next) socket = null;
      next.destroy();
      schedule();
    };
    next.on("error", drop);
    next.on("close", drop);
  };
  connect();
  return {
    send,
    close: () => {
      closed = true;
      clearTimeout(timer ?? undefined);
      timer = null;
      socket?.end();
      socket = null;
    },
  };
}

export function socketPath(): string {
  const runtime = process.env["RELAY_AGENTS_SOCKET"];
  if (runtime !== undefined && runtime.length > 0) return runtime;
  const base = process.env["XDG_RUNTIME_DIR"] ?? "/tmp";
  return `${base}/relay-agents.sock`;
}

/**
 * The job launcher (`.omp/tools/job-run.ts`) starts omp with `JOB_NAME` and `JOB_RUN` set; without
 * both this is a hand-started session. Read once: the env does not change under a running session.
 */
function jobRef(): JobRef | undefined {
  const name = process.env["JOB_NAME"];
  const runId = process.env["JOB_RUN"];
  if (name === undefined || name.length === 0 || runId === undefined || runId.length === 0)
    return undefined;
  return { name, runId };
}
const JOB = jobRef();
/**
 * The relay host starts each long-lived assistant thread with `RELAY_ASSISTANT=<registry id>` and
 * `RELAY_ASSISTANT_TITLE=<title>` (apps/linux/src/assistant/service.ts): it registers as kind
 * "assistant" with `assistant: <id>` under that title, never as a job, and its transcript is seeded
 * from the session file so a resumed thread (`omp -r`) shows its history rather than starting
 * blank on the phone. The former `ASTRA_ASSISTANT`/`EVA_ASSISTANT` markers are intentionally not
 * accepted, so stale pre-registry sessions cannot claim a thread's slot.
 */
const ASSISTANT: { readonly id: string; readonly title: string } | null = (() => {
  const id = process.env["RELAY_ASSISTANT"];
  if (id === undefined || id.length === 0) return null;
  const title = process.env["RELAY_ASSISTANT_TITLE"];
  return { id, title: title === undefined || title.length === 0 ? id : title };
})();
/** Set by the relay host on a session it launches (apps/linux/src/agents/bridge.ts); echoed in `hello` so the host learns which session that launch became. */
const LAUNCH_ID = process.env["RELAY_LAUNCH_ID"] || undefined;
/** Set by an assistant's job on a session it starts for its own work (jobs/astra-auto-work: `RELAY_OWNER=astra`). Read once, like the others. */
const OWNER = process.env["RELAY_OWNER"] || undefined;
/** Local wall-clock start, "HH:MM": the job's default title carries it so runs of one job tell apart. */
const JOB_START = new Date().toLocaleTimeString([], {
  hour: "2-digit",
  minute: "2-digit",
  hour12: false,
});

/**
 * The meeting transcript the host has for assistant `agent`'s next turn, or null (no meeting in its
 * chat, nothing new, or no host). The host is `$RELAY_HOST_URL`/`$RELAY_HOST_TOKEN` when it handed
 * them down, else the one serve.json names; 2 s at most, so a stuck host never holds a turn.
 */
async function meetingContext(agent: string): Promise<{ id: string; text: string } | null> {
  try {
    let url = process.env["RELAY_HOST_URL"]?.trim().replace(/\/+$/, "") ?? "";
    let token = process.env["RELAY_HOST_TOKEN"]?.trim() ?? "";
    if (url === "" || token === "") {
      const info = JSON.parse(
        readFileSync(
          join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "relay", "serve.json"),
          "utf8",
        ),
      ) as { port?: unknown; controlToken?: unknown };
      if (url === "" && typeof info.port === "number")
        url = `http://127.0.0.1:${String(info.port)}`;
      if (token === "" && typeof info.controlToken === "string") token = info.controlToken;
    }
    if (url === "" || token === "") return null;
    const response = await fetch(`${url}/meetings/context`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ agent }),
      signal: AbortSignal.timeout(2000),
    });
    if (!response.ok) return null;
    const body = (await response.json()) as { id?: unknown; text?: unknown };
    return typeof body.id === "string" && typeof body.text === "string"
      ? { id: body.id, text: body.text }
      : null;
  } catch {
    return null;
  }
}

/**
 * Where this session sits in Herdr, from the env Herdr gives every pane it launches. The tab
 * is always ours to name; the workspace only when the relay host created it for this session
 * (`RELAY_HERDR_OWNED=1`, set by apps/linux/src/agents/herdr.ts) rather than Isaac's shared one.
 */
interface HerdrSlot {
  tab: string;
  workspace: string | undefined;
}
function herdrSlot(): HerdrSlot | undefined {
  const tab = process.env["HERDR_TAB_ID"];
  if (tab === undefined || tab.length === 0) return undefined;
  const workspace = process.env["HERDR_WORKSPACE_ID"];
  const owned =
    process.env["RELAY_HERDR_OWNED"] === "1" && workspace !== undefined && workspace.length > 0;
  return { tab, workspace: owned ? workspace : undefined };
}
const HERDR = herdrSlot();
/**
 * This omp to the host: its pid, and the herdr pane it runs in (herdr sets HERDR_PANE_ID, also on
 * a pane it restores). Two omps on one transcript are told apart by the pid, and the host closes
 * the one it drops through its pane (apps/linux/src/agents/bridge.ts).
 */
const HERDR_PANE = process.env["HERDR_PANE_ID"] || undefined;
const PROCESS: { pid: number; herdrPane?: string } = {
  pid: process.pid,
  ...(HERDR_PANE === undefined ? {} : { herdrPane: HERDR_PANE }),
};
const MAX_HERDR_LABEL = 48;

/** Mirrors omp's session title onto the Herdr tab (and workspace, when it is ours). Fire and forget. */
function renameInHerdr(title: string): void {
  if (HERDR === undefined) return;
  const label = title.length > MAX_HERDR_LABEL ? `${title.slice(0, MAX_HERDR_LABEL - 1)}…` : title;
  const rename = (args: string[]): void => {
    execFile("herdr", args, { timeout: 3000 }, () => {
      // Best effort: a missing herdr or a closed pane must not touch the session.
    });
  };
  rename(["tab", "rename", HERDR.tab, label]);
  if (HERDR.workspace !== undefined) rename(["workspace", "rename", HERDR.workspace, label]);
}

/** The habit gate CLI (Eva's `habit-gate.ts`); every gate read and change goes through it. */
const GATE_CLI =
  process.env["RELAY_GATE_CLI"] ?? join(homedir(), "Eva", ".omp", "tools", "habit-gate.ts");
/** omp runs as its own binary, so the CLI needs a real bun; herdr panes may not have ~/.bun/bin on PATH. */
const BUN = existsSync(join(homedir(), ".bun", "bin", "bun"))
  ? join(homedir(), ".bun", "bin", "bun")
  : "bun";
/** How often each session re-reads the gate; changes reach the host (and the phone) on the next read. */
const GATE_POLL_MS = 5000;
const GATE_CLI_TIMEOUT_MS = 10_000;

/**
 * Runs `habit-gate.ts <args> --json` and resolves with its JSON. A non-zero exit rejects with the
 * CLI's `{ error }` message, so the phone sees why (timer not done, photo missing).
 */
function runGateCli(args: string[]): Promise<unknown> {
  const { promise, resolve, reject } = Promise.withResolvers<unknown>();
  execFile(
    BUN,
    [GATE_CLI, ...args, "--json"],
    { timeout: GATE_CLI_TIMEOUT_MS },
    (error, stdout, stderr) => {
      let parsed: unknown;
      try {
        parsed = JSON.parse(stdout);
      } catch {
        parsed = undefined;
      }
      if (error === null && parsed !== undefined) {
        resolve(parsed);
        return;
      }
      const cliError =
        typeof parsed === "object" &&
        parsed !== null &&
        "error" in parsed &&
        typeof parsed.error === "string"
          ? parsed.error
          : undefined;
      reject(
        new Error(
          cliError ?? (stderr.trim() || error?.message || "habit gate CLI printed no JSON"),
        ),
      );
    },
  );
  return promise;
}

interface Account {
  profile: string;
  email?: string;
}

/** `--profile` sets OMP_PROFILE inside omp; unset means the unprofiled "current" store. */
const PROFILE = (process.env["OMP_PROFILE"] ?? process.env["PI_PROFILE"] ?? "").trim() || "current";
/** omp is its own compiled binary; a source run under bun falls back to `omp` on PATH. */
const OMP = basename(process.execPath).startsWith("omp") ? process.execPath : "omp";
let account: Account = { profile: PROFILE };

/**
 * Reads the profile's signed-in email from `omp usage accounts --json` (`identityKey` is
 * `email:<address>|org:<id>`), once per process. Resolves either way; the profile alone stands
 * when omp can't say.
 */
function probeAccount(): Promise<void> {
  const { promise, resolve } = Promise.withResolvers<void>();
  const args = PROFILE === "current" ? [] : ["--profile", PROFILE];
  execFile(OMP, [...args, "usage", "accounts", "--json"], { timeout: 15_000 }, (_error, stdout) => {
    try {
      const report = JSON.parse(stdout) as { accounts?: { identityKey?: unknown }[] };
      for (const entry of report.accounts ?? []) {
        if (typeof entry.identityKey !== "string") continue;
        const email = entry.identityKey
          .split("|")
          .find((part) => part.startsWith("email:"))
          ?.slice("email:".length);
        if (email !== undefined && email.length > 0) {
          account = { profile: PROFILE, email };
          break;
        }
      }
    } catch {
      // No JSON: keep the profile alone.
    }
    resolve();
  });
  return promise;
}
let accountProbe: Promise<void> | null = null;
/** Probes on the first interactive session, not at load: every omp process loads this file. */
function probedAccount(): Promise<void> {
  accountProbe ??= probeAccount();
  return accountProbe;
}

/** Runs one phone gate command; a proof photo goes to the CLI as a temp file it copies away. */
async function performGate(frame: Extract<Inbound, { t: "gate" }>): Promise<unknown> {
  if (frame.action === "override") return runGateCli(["override", frame.reason ?? ""]);
  if (frame.target === undefined) throw new Error(`gate ${frame.action} needs a habit or task id`);
  if (frame.action === "start") return runGateCli(["start", frame.target]);
  if (frame.photo === undefined) return runGateCli(["done", frame.target]);
  const ext =
    frame.photo.mimeType === "image/png"
      ? "png"
      : frame.photo.mimeType === "image/webp"
        ? "webp"
        : "jpg";
  const path = join(tmpdir(), `relay-gate-${Date.now()}.${ext}`);
  writeFileSync(path, Buffer.from(frame.photo.data, "base64"));
  try {
    return await runGateCli(["done", frame.target, "--photo", path]);
  } finally {
    rmSync(path, { force: true });
  }
}

/** A mirrored subagent, driven by the parent's lifecycle/progress events. */
interface SubagentMirror {
  readonly running: boolean;
  lifecycle: (event: SubagentLifecycle) => void;
  progress: (event: SubagentProgress) => void;
  close: () => void;
}

/** Finished subagents kept listed under their parent; older ones are dropped from the host. */
const MAX_FINISHED_SUBAGENTS = 20;
/** A finished subagent's file is still read this long, for the entries written after its end event. */
const TAIL_AFTER_END_MS = 10_000;

const endedLabel: Record<Exclude<SubagentLifecycle["status"], "started">, string> = {
  completed: "Done",
  failed: "Failed",
  aborted: "Cancelled",
};

/**
 * Delivers a phone message to a running subagent the way omp's `steer_subagent` does: revive the
 * session through the lifecycle manager if it was parked, then prompt it with steer semantics (a
 * streaming subagent takes it at its next step, an idle one starts a turn). Resolves once the
 * message is accepted.
 */
async function steerSubagent(id: string, text: string, images: ImageContent[]): Promise<void> {
  const ref = AgentRegistry.global().get(id);
  if (ref === undefined || ref.kind !== "sub") throw new Error(`Subagent not running: ${id}`);
  const session = await AgentLifecycleManager.global().ensureLive(id);
  const accepted = Promise.withResolvers<void>();
  const unsubscribe = session.subscribe((event: { type: string }) => {
    if (event.type === "agent_start") accepted.resolve();
  });
  session
    .prompt(text, {
      streamingBehavior: "steer",
      throwOnDrop: true,
      ...(images.length > 0 ? { images } : {}),
    })
    .then(() => {
      accepted.resolve();
    }, accepted.reject);
  try {
    await accepted.promise;
  } finally {
    unsubscribe();
  }
}

/**
 * Registers one subagent with the host as its own session (`parentId` = the parent's id), tails its
 * session file into the transcript, and answers the host's requests for it.
 */
function mirrorSubagent(
  parentId: string,
  projectPath: string,
  first: SubagentLifecycle,
  onDismiss: () => void,
): SubagentMirror {
  const id = first.id;
  const sessionId = `${parentId}:${id}`;
  const history: InboxMessage[] = [];
  const images = new Map<string, Image>();
  let seq = 0;
  let state: SubagentLifecycle["status"] = first.status;
  let description = first.description;
  let detail: string | undefined;
  let lastActivity = first.description ?? first.agent;
  let lastActivityAt = Date.now();
  let sessionFile = first.sessionFile;
  let offset = 0;
  let partial = "";
  let tailTimer: ReturnType<typeof setInterval> | null = null;
  let tailStop: ReturnType<typeof setTimeout> | null = null;

  const nextId = (): string => {
    seq += 1;
    return `${id}-${seq}`;
  };

  /** Name, run state and what it is doing right now; the chip on the parent shows these. */
  const current = () => {
    const running = state === "started";
    const shown = running ? detail : endedLabel[state as keyof typeof endedLabel];
    return {
      title: id,
      kind: "manual" as const,
      status: (running ? "working" : "ended") as Status,
      lastActivity,
      lastActivityAt,
      canRespond: running,
      ...(shown === undefined ? {} : { statusDetail: shown }),
      account,
    };
  };
  const hello = (): Outbound => ({
    t: "hello",
    sessionId,
    provider: "omp",
    projectPath,
    parentId,
    ...current(),
  });
  const sendStatus = (): void => {
    link.send({ t: "status", ...current() });
  };

  const perform = async (frame: Inbound): Promise<unknown> => {
    switch (frame.t) {
      case "conversation":
        return history;
      case "reply": {
        if (state !== "started") throw new Error(`${id} has finished; it no longer takes messages`);
        const attached: ImageContent[] = (frame.images ?? []).map((image) => ({
          type: "image",
          data: image.data,
          mimeType: image.mimeType,
        }));
        await steerSubagent(id, frame.text, attached);
        return undefined;
      }
      case "image":
        return images.get(frame.imageId) ?? null;
      case "options":
        return { models: [], skills: [] };
      case "abort": {
        const live = AgentRegistry.global().get(id)?.session;
        if (live === undefined || live === null) throw new Error(`Subagent not running: ${id}`);
        await live.abort();
        return undefined;
      }
      case "end": {
        // A running subagent is stopped; a finished one is cleared off the phone (the host drops it
        // once this link closes, after the ack below has gone out).
        const live = state === "started" ? AgentRegistry.global().get(id)?.session : undefined;
        if (live !== undefined && live !== null) await live.abort();
        setTimeout(onDismiss, 0);
        return undefined;
      }
      case "configure":
        throw new Error("a subagent's model and title are set by its parent");
      case "ask":
        throw new Error("subagents do not ask the phone");
      case "gate":
        throw new Error("the habit gate is reached through top-level sessions");
    }
  };

  const link = openHostLink(hello, (frame) => {
    void perform(frame).then(
      (value) => {
        link.send({ t: "result", id: frame.id, ok: true, value });
      },
      (error: unknown) => {
        link.send({
          t: "result",
          id: frame.id,
          ok: false,
          error: error instanceof Error ? error.message : String(error),
        });
      },
    );
  });

  /** Reads whatever the subagent appended to its session file since the last look. */
  const tail = (): void => {
    if (sessionFile === undefined) return;
    let size: number;
    try {
      size = statSync(sessionFile).size;
    } catch {
      return; // not written yet
    }
    if (size <= offset) return;
    const fd = openSync(sessionFile, "r");
    const chunk = Buffer.alloc(size - offset);
    try {
      readSync(fd, chunk, 0, chunk.length, offset);
    } finally {
      closeSync(fd);
    }
    offset = size;
    const lines = (partial + chunk.toString("utf8")).split("\n");
    partial = lines.pop() ?? "";
    const appended = parseSessionRows(lines.join("\n"), images, nextId);
    if (appended.length === 0) return;
    for (const row of appended) history.push(row);
    if (history.length > 500) history.splice(0, history.length - 500);
    link.send({ t: "messages", append: appended });
    const said = appended.findLast((row) => row.role === "assistant");
    if (said !== undefined) {
      lastActivity = firstLine(said.text);
      lastActivityAt = said.at;
      sendStatus();
    }
  };
  tailTimer = setInterval(tail, TAIL_MS);
  tailTimer.unref();

  const stopTail = (): void => {
    clearInterval(tailTimer ?? undefined);
    tailTimer = null;
    clearTimeout(tailStop ?? undefined);
    tailStop = null;
  };

  return {
    get running() {
      return state === "started";
    },
    lifecycle: (event) => {
      if (event.sessionFile !== undefined) sessionFile = event.sessionFile;
      if (event.description !== undefined) description = event.description;
      state = event.status;
      lastActivityAt = Date.now();
      if (state !== "started") {
        tail();
        clearTimeout(tailStop ?? undefined);
        tailStop = setTimeout(stopTail, TAIL_AFTER_END_MS);
        tailStop.unref();
      }
      sendStatus();
    },
    progress: (event) => {
      if (event.sessionFile !== undefined) sessionFile = event.sessionFile;
      const progress = event.progress;
      if (progress.description !== undefined) description = progress.description;
      const next = progress.currentTool ?? progress.lastIntent ?? description;
      if (next === detail) return;
      detail = next;
      sendStatus();
    },
    close: () => {
      stopTail();
      link.close();
    },
  };
}

export default function relayBridge(pi: ExtensionAPI): void {
  let ctx: ExtensionContext | null = null;
  let socket: Socket | null = null;
  let reconnectTimer: ReturnType<typeof setTimeout> | null = null;
  let stopped = false;
  let initialPromptSent = false;
  let buffer = "";
  let seq = 0;
  let status: Status = "idle";
  let lastActivity = "";
  let lastActivityAt = Date.now();
  let statusDetail: string | undefined;
  /** Stops the session-name subscription of the current context (auto titles, /rename, replan refresh). */
  let unwatchName: (() => void) | null = null;
  const history: InboxMessage[] = [];
  /** Insertion-ordered so the oldest entry is the first key; capped at MAX_IMAGES. */
  const images = new Map<string, Image>();
  // omp's `ask` tool blocks in the TUI on a dialog: ctx.ui.formDialog (its HTML form) or
  // ctx.ui.askDialog (the question list extensions can still open). Each in-flight one keeps here,
  // keyed by the ask.request id, how a device's answer (undefined: cancelled) resolves it and how
  // Isaac's own typed turn interrupts it. Cleared when a session ends or switches.
  const pendingAsks = new Map<
    string,
    {
      answer: (results: AgentAskAnswer[] | undefined) => void;
      interrupt: () => void;
    }
  >();
  // Up to omp 19.4, omp asks for a tool approval with ctx.ui.select("Allow tool: <name>\n<detail lines>",
  // ["Approve", "Deny"]). The requested events (tool name, call id, reason) wait here for that prompt
  // to arrive; each in-flight prompt keeps the host's answer callback keyed by the call id. omp 19.5+
  // docks the prompt above the composer instead and takes an extension's answer by approvalId
  // (tool_approval_requested, ctx.resolveToolApproval): those go straight to pendingApprovals.
  const requestedApprovals: { id: string; toolName: string; reason?: string }[] = [];
  /** In-flight approvals by call id: the request frame (resent when the host reconnects) and the callback that answers it. */
  const pendingApprovals = new Map<
    string,
    { frame: Outbound; decide: (allow: boolean) => boolean | void }
  >();
  // omp 19.5+ answers approvals by approvalId (ctx.resolveToolApproval): the ids mirrored to the
  // host, until omp's tool_approval_resolved, whoever answered.
  const answerableApprovals = new Set<string>();
  /** The select wrapper installed on omp's UI, so a session_switch does not wrap it a second time. */
  let installedSelect: unknown = null;
  /** The formDialog wrapper installed on omp's UI, for the same reason. */
  let installedFormDialog: unknown = null;
  // The async jobs this session left running (`bg_N` bash, eval cells), read from its messages.
  const backgroundJobs = new BackgroundJobs();
  // Set while a /handoff or a compaction summarizes the session; cleared when the compaction lands.
  let handingOff = false;
  let handoffTimer: ReturnType<typeof setTimeout> | null = null;
  // omp's goal while active or paused: seeded from the session's branch, then kept by goal_updated.
  let goal: Goal | undefined;

  const activity = (): Activity => {
    const jobs = backgroundJobs.list(Date.now());
    return {
      ...(jobs.length === 0 ? {} : { backgroundJobs: jobs }),
      ...(handingOff ? { handingOff: true as const } : {}),
      ...(goal === undefined ? {} : { goal }),
    };
  };

  /** The goal the session's branch leaves it with (a resumed session, a session switch). */
  const seedGoal = (context: ExtensionContext): void => {
    goal = goalFromEntries(context.sessionManager.getBranch());
  };

  const settings = (): Settings => {
    const cwd = ctx?.sessionManager.getCwd() ?? "";
    const fallbackTitle = JOB === undefined ? basename(cwd) : `${JOB.name} · ${JOB_START}`;
    const base: Settings =
      ASSISTANT !== null
        ? { title: ASSISTANT.title, kind: "assistant", assistant: ASSISTANT.id }
        : {
            title: pi.getSessionName() ?? fallbackTitle,
            kind: JOB === undefined ? "manual" : "job",
          };
    if (ASSISTANT === null && JOB !== undefined) base.job = JOB;
    if (ASSISTANT === null && OWNER !== undefined) base.owner = OWNER;
    // Like the name subscription below: the read-only context type hides the file getter the real manager has.
    const sessionFile =
      ctx === null ? undefined : (ctx.sessionManager as SessionManager).getSessionFile();
    if (typeof sessionFile === "string" && sessionFile.length > 0) base.sessionFile = sessionFile;
    const model = ctx?.model;
    if (model !== undefined) {
      base.model = model.name;
      base.modelVendor = model.identity.class;
    }
    const level = pi.getThinkingLevel();
    if (level !== undefined) base.thinkingLevel = level;
    const usage = ctx?.getContextUsage();
    if (usage !== undefined && Number.isFinite(usage.percent))
      base.contextUsed = Math.min(1, Math.max(0, usage.percent / 100));
    base.account = account;
    return base;
  };

  const info = (): SessionInfo | null => {
    if (ctx === null) return null;
    const base: SessionInfo = {
      ...settings(),
      ...activity(),
      sessionId: ctx.sessionManager.getSessionId(),
      provider: "omp",
      projectPath: ctx.sessionManager.getCwd(),
      status,
      lastActivity,
      lastActivityAt,
      canRespond: true,
    };
    if (statusDetail !== undefined) base.statusDetail = statusDetail;
    return base;
  };

  const send = (frame: Outbound): void => {
    if (socket === null || socket.destroyed || !socket.writable) return;
    socket.write(`${JSON.stringify(frame)}\n`);
  };

  const sendStatus = (): void => {
    const frame: Outbound = {
      t: "status",
      status,
      lastActivity,
      lastActivityAt,
      ...settings(),
      ...activity(),
    };
    if (statusDetail !== undefined) frame.statusDetail = statusDetail;
    send(frame);
  };

  /** Shows or clears the handoff state; a handoff that never compacts (refused, failed) clears itself after HANDOFF_TIMEOUT_MS. */
  const setHandingOff = (on: boolean): void => {
    clearTimeout(handoffTimer ?? undefined);
    handoffTimer = null;
    if (on) {
      handoffTimer = setTimeout(() => {
        setHandingOff(false);
      }, HANDOFF_TIMEOUT_MS);
      handoffTimer.unref();
    }
    if (handingOff === on) return;
    handingOff = on;
    sendStatus();
  };

  // The habit gate is read from its CLI every GATE_POLL_MS and reported to the host whenever it
  // changed. The countdown is left out of the comparison: the phone ticks it from `endsAt`.
  let gateKey: string | null = null;
  let gateReading = false;
  let gateTimer: ReturnType<typeof setInterval> | null = null;
  const reportGate = (gate: unknown): void => {
    const key = JSON.stringify(gate, (field, value: unknown) =>
      field === "remainingSeconds" ? undefined : value,
    );
    if (key === gateKey) return;
    gateKey = key;
    send({ t: "gate.status", gate });
  };
  const pollGate = (): void => {
    if (gateReading || socket === null) return;
    if (!existsSync(GATE_CLI)) {
      // Never installed here: say nothing. Removed after reporting: tell the host it is gone.
      if (gateKey !== null) reportGate(null);
      return;
    }
    gateReading = true;
    runGateCli(["status"])
      .then(reportGate, () => {
        reportGate(null);
      })
      .finally(() => {
        gateReading = false;
      });
  };

  const nextId = (): string => {
    seq += 1;
    return `${Date.now()}-${seq}`;
  };

  const record = (message: InboxMessage): void => {
    history.push(message);
    if (history.length > 500) history.splice(0, history.length - 500);
  };

  /** A system row in the transcript (a compaction landed, a phone command omp refused). */
  const notice = (text: string): void => {
    const row: InboxMessage = { id: nextId(), role: "system", text, at: Date.now() };
    record(row);
    send({ t: "messages", append: [row] });
  };

  /**
   * A turn omp refused before it started (no API key, no model selected, a dropped prompt): the
   * terminal shows the error, the phone and Relay get a failed-turn row, and the session file keeps
   * it as a `relay-turn-error` entry (never sent to the model), since omp writes no message for it.
   */
  const turnFailed = (error: unknown, prompt: string): void => {
    if (ctx === null) return;
    // Esc or a closing session cancels a turn on purpose: not a failure.
    if (error instanceof Error && error.name === "AbortError") return;
    const text = oneLine(error instanceof Error ? error.message : String(error), MAX_ERROR_TEXT);
    // A turn that started and then threw already left its error row (message_end): one row per failure.
    const last = history.at(-1);
    if (last?.error !== undefined && last.text === text) return;
    const failure = turnErrorOf(text, ctx.model?.provider, prompt);
    const row: InboxMessage = {
      id: nextId(),
      role: "system",
      text,
      at: Date.now(),
      error: failure,
    };
    try {
      pi.appendEntry(TURN_ERROR_TYPE, { text, ...failure });
    } catch {
      // The live row below still tells the phone; only a later resume would miss it.
    }
    record(row);
    send({ t: "messages", append: [row] });
  };

  /** Takes omp's latest goal; a changed one is reported at once. */
  const setGoal = (next: Goal | undefined): void => {
    if (sameGoal(goal, next)) return;
    goal = next;
    sendStatus();
  };

  /**
   * Answers omp's "Drop goal?" confirm for a drop sent from the phone: Enter takes its default
   * "Yes". Fed again while the goal is still there (the dialog may open a moment after the
   * command), then `done` once it is gone, the tries run out, or the session changed.
   */
  const confirmGoalDrop = (context: ExtensionContext, tries: number, done: () => void): void => {
    if (ctx !== context || goal === undefined || tries === 0) {
      done();
      return;
    }
    process.stdin.push("\r");
    setTimeout(() => {
      confirmGoalDrop(context, tries - 1, done);
    }, GOAL_DROP_CONFIRM_MS).unref();
  };

  const handleInbound = async (frame: Inbound): Promise<void> => {
    try {
      send({ t: "result", id: frame.id, ok: true, value: await perform(frame) });
    } catch (error) {
      send({
        t: "result",
        id: frame.id,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      });
    }
  };

  const perform = async (frame: Inbound): Promise<unknown> => {
    if (ctx === null) throw new Error("session has no UI");
    switch (frame.t) {
      case "conversation":
        return history;
      case "reply": {
        const existing = ctx.ui.getEditorText();
        // A turn sent while an ask blocks the session would only queue behind the blocked `ask` tool
        // call (the steer lands once the tool returns), so from the sender's side nothing went
        // through, and omp drops an ask that has messages queued behind it. Isaac's own send is his
        // answer: the ask is interrupted first (a form ask: the tool returns and the turn goes on
        // to his message), which also dismisses the terminal dialog and every device's card. A
        // background line (job report, heartbeat) is not his answer: it is
        // held and replayed once no ask is open (see AskGate).
        const sendsTurn = frame.submit || (frame.images !== undefined && frame.images.length > 0);
        const proceed = await askGate.admit(frame.text, sendsTurn, () => {
          perform(frame).catch(() => undefined);
        });
        if (!proceed) return undefined;
        if (frame.images !== undefined && frame.images.length > 0) {
          // Images only ever go out as a user turn (the host rejects them without `submit`). A
          // slash command with images is sent the same way: sendUserMessage skips command dispatch,
          // so the model sees the literal text next to the pictures rather than the command running.
          const parts: (TextContent | ImageContent)[] = frame.images.map((image) => ({
            type: "image",
            data: image.data,
            mimeType: image.mimeType,
          }));
          if (frame.text.length > 0) parts.unshift({ type: "text", text: frame.text });
          // Fire and forget (it settles when the turn ends), but a refused turn becomes a row, never silence.
          Promise.resolve(pi.sendUserMessage(parts)).catch((error: unknown) => {
            turnFailed(error, frame.text);
          });
        } else if (!frame.submit) {
          // Released without the flick: leave it in the editor for the keyboard to finish.
          ctx.ui.setEditorText(existing.length === 0 ? frame.text : `${existing} ${frame.text}`);
        } else {
          // Submitted. A dictated transcript that already starts with "/" is a typed command; anything
          // else is offered to Jev, which rewrites it to `/command …` when the speaker named one and
          // otherwise hands it back unchanged (see routeVoiceCommand). Routing never blocks the reply.
          // An assistant thread is conversation, not a command line: what Isaac says there goes in as said.
          const routed =
            frame.text.startsWith("/") || ASSISTANT !== null
              ? frame.text
              : ((await routeVoiceCommand(pi.getCommands(), frame.text)) ?? frame.text);
          // `/goal` goes in the form the terminal runs without asking anything back (see phoneGoalCommand).
          const text = phoneGoalCommand(routed) ?? routed;
          if (HANDOFF_COMMAND.test(text) && !ctx.isIdle()) {
            // omp refuses a handoff mid-turn and says so only in the terminal: tell the phone instead.
            notice(HANDOFF_BUSY_NOTICE);
            return undefined;
          }
          // An assistant's title is fixed, so its turns never need the editor path's auto title; keeping them
          // off the editor also means a turn arriving while the prime is still being typed in
          // (see the initial prompt below) steers in behind it instead of replacing it.
          if (text.startsWith("/") || (pi.getSessionName() === undefined && ASSISTANT === null)) {
            // A slash command only runs through the editor's own submit path (sendUserMessage skips
            // command handling), so it goes in as if typed and Enter is fed to the terminal reader.
            // The same path is the only one that starts omp's auto title (maybeStartTitleGeneration
            // hangs off the TUI submit, not off sendUserMessage), so until the session has a name
            // every phone prompt goes in that way too. Whatever draft was there comes back once the
            // text has been taken (and a goal drop's confirm answered, so its Enter never sends the
            // draft), and the settings are re-reported since commands like /rename and /switch
            // change them without an event.
            const context = ctx;
            const confirmDrop = text === "/goal drop" && goal !== undefined;
            ctx.ui.setEditorText(text);
            process.stdin.push("\r");
            const settle = (): void => {
              if (existing.length > 0 && ctx === context) context.ui.setEditorText(existing);
              sendStatus();
            };
            setTimeout(() => {
              if (confirmDrop) confirmGoalDrop(context, GOAL_DROP_CONFIRM_TRIES, settle);
              else settle();
            }, SUBMIT_SETTLE_MS).unref();
          } else {
            // Same semantics as typing in the TUI and pressing Enter: prompt when idle, steer while streaming.
            Promise.resolve(pi.sendUserMessage(text)).catch((error: unknown) => {
              turnFailed(error, text);
            });
          }
        }
        return undefined;
      }
      case "note":
        // `nextTurn` without `triggerTurn`: idle, it joins the context without starting a turn; mid-turn,
        // it waits for the next one. `true` tells the host this bridge knows notes (older ones answer
        // unknown requests with an empty ok).
        pi.sendMessage(
          { customType: "relay-reactions", content: frame.text, display: false },
          { deliverAs: "nextTurn" },
        );
        return true;
      case "canvas": {
        // Shown in the chat and written to the session file, never a turn of its own. Idle, omp appends
        // it at once. Mid-turn, the Join card goes in as an aside to the running turn (the one that ran
        // `canvas start`): it lands as soon as that tool call returns, without interrupting the call the
        // way a steer does (a steer backgrounds a running bash). Turn and wrap-up rows wait for the next
        // turn rather than prolong this one. The phone gets the row now either way.
        const message = {
          customType: CANVAS_MESSAGE_TYPE,
          content: frame.content,
          display: true,
          details: frame.details,
        };
        if (ctx.isIdle()) pi.sendMessage(message);
        else
          pi.sendMessage(message, {
            deliverAs: frame.details.kind === "start" ? "aside" : "nextTurn",
          });
        const row: InboxMessage = {
          id: nextId(),
          role: "system",
          text: frame.content,
          at: Date.now(),
          canvas: frame.details,
        };
        record(row);
        send({ t: "messages", append: [row] });
        return true;
      }
      case "guest": {
        // Shown in the chat and written to the session file, never a turn of its own. Idle, omp
        // appends it at once (the host holds a finished work card until this session is idle).
        // Mid-turn the row goes in as an aside to the running turn (the one whose `assistant
        // consult` call brought the guest in): it lands when that tool call returns. The phone
        // gets the row now either way.
        const message = {
          customType: GUEST_MESSAGE_TYPE,
          content: frame.content,
          display: true,
          details: frame.details,
        };
        if (ctx.isIdle()) pi.sendMessage(message);
        else pi.sendMessage(message, { deliverAs: "aside" });
        const row: InboxMessage = {
          id: nextId(),
          role: "system",
          text: frame.content,
          at: Date.now(),
          guest: frame.details,
        };
        record(row);
        send({ t: "messages", append: [row] });
        return true;
      }
      case "image":
        return images.get(frame.imageId) ?? null;
      case "options":
        return {
          models: listModelOptions(ctx.modelRegistry.getAvailable().filter(offered)),
          skills: listSkillOptions(pi.getCommands()),
        };
      case "configure": {
        if (frame.title !== undefined) await pi.setSessionName(frame.title);
        if (frame.model !== undefined) {
          const model = ctx.modelRegistry.find(frame.model.provider, frame.model.id);
          if (model === undefined)
            throw new Error(`unknown model ${frame.model.provider}/${frame.model.id}`);
          if (!offered(model)) throw new Error(`${model.name} is not offered in Relay`);
          if (!(await pi.setModel(model))) throw new Error(`no API key for ${model.name}`);
        }
        if (frame.thinkingLevel !== undefined) {
          const requested = frame.thinkingLevel;
          const level =
            ctx.model === undefined
              ? undefined
              : thinkingLevelsFor(ctx.model).find((candidate) => candidate === requested);
          if (level === undefined)
            throw new Error(
              `${requested} is not a thinking level ${ctx.model?.name ?? "this model"} supports`,
            );
          pi.setThinkingLevel(level);
        }
        sendStatus();
        return undefined;
      }
      case "abort":
        ctx.abort();
        return undefined;
      case "end":
        // `ctx.shutdown()` only flags a request the TUI checks after its next submission, so the
        // exit goes in as the user's own `/exit` on the next turn, once the ack has left.
        setTimeout(() => {
          if (ctx === null) return;
          ctx.ui.setEditorText("/exit");
          process.stdin.push("\r");
        }, 0).unref();
        return undefined;
      case "ask": {
        // A device answered a pending ask, or cancelled it (no results). A missing entry means the
        // ask already closed elsewhere: ack ok:false.
        const pending = pendingAsks.get(frame.askId);
        if (pending === undefined) throw new Error(`ask ${frame.askId} already resolved`);
        pendingAsks.delete(frame.askId);
        pending.answer(frame.cancel === true ? undefined : (frame.results ?? []));
        return undefined;
      }
      case "approval": {
        // A device decided the pending tool approval. A missing entry, or omp refusing the answer
        // (omp 19.5+: answered in the terminal or aborted meanwhile), means it already settled elsewhere.
        const pending = pendingApprovals.get(frame.approvalId);
        if (pending === undefined) throw new Error(`approval ${frame.approvalId} already settled`);
        pendingApprovals.delete(frame.approvalId);
        if (pending.decide(frame.allow) === false)
          throw new Error(`approval ${frame.approvalId} already settled`);
        return undefined;
      }
      case "gate": {
        const gate = await performGate(frame);
        reportGate(gate);
        return gate;
      }
    }
  };

  // The object that owns omp's dialog method `key`: the Proxy over omp's real UI. Its own method
  // reads the real one late and assigning through it replaces the real one. Up to omp 19.4.7 ctx.ui
  // is that Proxy; since 19.4.8 each extension gets its own ui object with the Proxy as prototype,
  // where an assignment only shadows the method for this extension and the tools never see it.
  const dialogHost = (
    ui: ExtensionContext["ui"],
    key: "formDialog" | "select",
  ): ExtensionContext["ui"] | null => {
    let host: object | null = ui;
    while (host !== null && Object.getOwnPropertyDescriptor(host, key) === undefined)
      host = Object.getPrototypeOf(host) as object | null;
    return host as ExtensionContext["ui"] | null;
  };

  // Wrap ctx.ui.askDialog so omp's `ask` tool reaches both surfaces: the questions go out to the
  // phone as an ask.request while the ORIGINAL dialog still opens in the TUI. Whichever answers
  // first wins the race; if the phone won, ESC is fed to stdin to dismiss the still-open terminal
  // dialog (freeing its reader). No-op when the surface has no dialog (guarded by the caller too).
  const wrapAskDialog = (context: ExtensionContext): void => {
    const ui = context.ui;
    if (ui.askDialog === undefined) return;
    const original = ui.askDialog.bind(ui);
    ui.askDialog = (questions, dialogOptions) => {
      const askId = nextId();
      // A blocking ask is the one moment a session truly waits on Isaac; it drives the push.
      setStatus("waiting", questions[0]?.question);
      send({ t: "ask.request", id: askId, questions });
      const phone = new Promise<ExtensionAskDialogResult | undefined>((resolve) => {
        // An answer is rebuilt into omp's dialog result from these questions (they carry the
        // labels/multi omp's ExtensionAskDialogResultItem wants); a cancel resolves it as no answer.
        const answer = (answers: AgentAskAnswer[] | undefined): void => {
          if (answers === undefined) {
            resolve(undefined);
            return;
          }
          const results = answers.map((reply) => {
            const question = questions.find((candidate) => candidate.id === reply.id);
            const item: ExtensionAskDialogResultItem = {
              id: reply.id,
              question: question?.question ?? "",
              options: question?.options.map((option) => option.label) ?? [],
              multi: question?.multi ?? false,
              selectedOptions: reply.selectedOptions,
            };
            if (reply.customInput !== undefined) item.customInput = reply.customInput;
            if (reply.note !== undefined) item.note = reply.note;
            return item;
          });
          resolve({ kind: "submit", results });
        };
        pendingAsks.set(askId, { answer, interrupt: () => answer(undefined) });
      });
      const terminal = original(questions, dialogOptions).then((result) => ({
        who: "tui" as const,
        result,
      }));
      const answered = phone.then((result) => ({ who: "phone" as const, result }));
      return Promise.race([terminal, answered]).then(({ who, result }) => {
        pendingAsks.delete(askId);
        askGate.closed();
        send({ t: "ask.resolved", id: askId, answered: result !== undefined });
        if (status === "waiting") setStatus("working");
        if (who === "phone") process.stdin.push("\x1b");
        return result;
      });
    };
  };

  // Wrap ctx.ui.formDialog the same way for omp's `ask` tool, which opens one HTML <form> there
  // (omp 18.18.3+; it no longer calls askDialog). The form's fields go out as the card's questions
  // (ask-form.ts) while the terminal form stays open. A device's answer resolves the form with the
  // data the same answers submit in the terminal, and closes the terminal form through its abort
  // signal; a device's cancel resolves it unanswered, as Escape there does. Isaac's own typed turn
  // interrupts it with an AbortError: the tool reports the ask cut short and the turn goes on to
  // his message instead of being cancelled. Read off the target like select (see wrapApprovalDialog).
  type FormDialog = NonNullable<ExtensionContext["ui"]["formDialog"]>;
  const wrapFormDialog = (context: ExtensionContext): void => {
    const ui = dialogHost(context.ui, "formDialog");
    if (ui === null || HTML_FORM === null) return;
    const original = Object.getOwnPropertyDescriptor(ui, "formDialog")?.value as
      FormDialog | undefined;
    if (typeof original !== "function" || original === installedFormDialog) return;
    const mirrored: FormDialog = async (html, dialogOptions) => {
      const form = HTML_FORM.parseHtmlForm(html);
      const ask = formAsk(form, HTML_FORM);
      if (ask.questions.length === 0) return original(html, dialogOptions);
      const askId = nextId();
      // A blocking ask is the one moment a session truly waits on Isaac; it drives the push.
      setStatus("waiting", ask.summary);
      send({ t: "ask.request", id: askId, questions: ask.questions });
      // omp names no type for the form's result; it is whatever its formDialog resolves with.
      type FormResult = Awaited<ReturnType<FormDialog>>;
      const device = Promise.withResolvers<FormResult>();
      pendingAsks.set(askId, {
        answer: (answers) => {
          device.resolve(answers === undefined ? undefined : { data: ask.data(answers) });
        },
        interrupt: () => {
          device.reject(new DOMException("Isaac sent a message instead", "AbortError"));
        },
      });
      const closeTerminal = new AbortController();
      const signal =
        dialogOptions?.signal === undefined
          ? closeTerminal.signal
          : AbortSignal.any([dialogOptions.signal, closeTerminal.signal]);
      const terminal = original(html, { ...dialogOptions, signal });
      // Once a device has answered, how the closed terminal form settles no longer matters.
      terminal.catch(() => undefined);
      let result: FormResult = undefined;
      try {
        result = await Promise.race([terminal, device.promise]);
        return result;
      } finally {
        pendingAsks.delete(askId);
        closeTerminal.abort();
        askGate.closed();
        send({ t: "ask.resolved", id: askId, answered: result !== undefined });
        if (status === "waiting") setStatus("working");
      }
    };
    ui.formDialog = installedFormDialog = mirrored;
  };

  /** Abandons every in-flight ask (session end or switch): resolve each as a cancel and drop it. */
  const abandonAsks = (): void => {
    for (const pending of pendingAsks.values()) pending.answer(undefined);
    pendingAsks.clear();
  };
  /** Isaac typed a turn while asks are open: each is interrupted (an askDialog one resolves unanswered). */
  const interruptAsks = (): void => {
    const open = [...pendingAsks.values()];
    pendingAsks.clear();
    for (const pending of open) pending.interrupt();
  };
  // What a turn sent while an ask is open does to it: Isaac's interrupts it, a background line waits.
  const askGate = new AskGate(
    { open: () => pendingAsks.size > 0, cancel: interruptAsks },
    ASK_DISMISS_SETTLE_MS,
  );

  // Wrap ctx.ui.select so omp's tool approval reaches both surfaces: the prompt goes to the host as
  // an approval.request while the ORIGINAL selector still opens in the TUI. Whichever answers first
  // wins; if a device won, the terminal selector is closed through its abort signal and omp is
  // handed "Approve" or "Deny" exactly as if it had been picked there. Every other select passes through.
  //
  // The function to wrap is read off the Proxy's target (the descriptor, see dialogHost), not
  // through the Proxy, or the Proxy's select would call the wrapper again forever.
  const wrapApprovalDialog = (context: ExtensionContext): void => {
    const ui = dialogHost(context.ui, "select");
    if (ui === null) return;
    const original = Object.getOwnPropertyDescriptor(ui, "select")?.value as
      ExtensionContext["ui"]["select"] | undefined;
    if (typeof original !== "function" || original === installedSelect) return;
    ui.select = installedSelect = (
      title: string,
      options: Parameters<typeof original>[1],
      dialogOptions?: Parameters<typeof original>[2],
    ) => {
      const head = "Allow tool: ";
      if (
        !title.startsWith(head) ||
        !Array.isArray(options) ||
        options.length !== 2 ||
        options[0] !== "Approve" ||
        options[1] !== "Deny"
      ) {
        return original(title, options, dialogOptions);
      }
      const [first = "", ...lines] = title.split("\n");
      const toolName = first.slice(head.length);
      const index = requestedApprovals.findIndex((requested) => requested.toolName === toolName);
      if (index < 0) return original(title, options, dialogOptions);
      const [requested] = requestedApprovals.splice(index, 1);
      if (requested === undefined) return original(title, options, dialogOptions);
      const frame: Outbound = {
        t: "approval.request",
        id: requested.id,
        toolName,
        command: approvalCommand(toolName, lines),
      };
      if (requested.reason !== undefined) frame.reason = requested.reason;
      send(frame);
      const device = new Promise<boolean>((resolve) => {
        pendingApprovals.set(requested.id, { frame, decide: resolve });
      });
      const closeTerminal = new AbortController();
      const signal =
        dialogOptions?.signal === undefined
          ? closeTerminal.signal
          : AbortSignal.any([dialogOptions.signal, closeTerminal.signal]);
      const terminal = original(title, options, { ...dialogOptions, signal });
      return Promise.race([
        terminal.then((choice) => ({ who: "terminal" as const, choice })),
        device.then((allow) => ({ who: "device" as const, choice: allow ? "Approve" : "Deny" })),
      ]).then(({ who, choice }) => {
        pendingApprovals.delete(requested.id);
        send({ t: "approval.resolved", id: requested.id });
        if (who === "device") closeTerminal.abort();
        return choice;
      });
    };
  };

  /** Abandons every in-flight approval (session end or switch): each resolves as a denial. */
  const abandonApprovals = (): void => {
    for (const pending of pendingApprovals.values()) pending.decide(false);
    pendingApprovals.clear();
    requestedApprovals.length = 0;
    answerableApprovals.clear();
  };
  // This session's subagents, each mirrored to the host as its own session (insertion-ordered, so
  // the oldest finished one is the first dropped once more than MAX_FINISHED_SUBAGENTS are done).
  // The task tool emits on the extension bus of the process that spawned them, which is this one.
  const subagents = new Map<string, SubagentMirror>();
  const closeSubagents = (): void => {
    for (const mirror of subagents.values()) mirror.close();
    subagents.clear();
  };
  const onSubagentLifecycle = (data: unknown): void => {
    const event = data as SubagentLifecycle;
    if (ctx === null || typeof event.id !== "string") return;
    const existing = subagents.get(event.id);
    if (existing !== undefined) {
      existing.lifecycle(event);
    } else if (event.status === "started") {
      subagents.set(
        event.id,
        mirrorSubagent(
          ctx.sessionManager.getSessionId(),
          ctx.sessionManager.getCwd(),
          event,
          () => {
            subagents.get(event.id)?.close();
            subagents.delete(event.id);
          },
        ),
      );
    }
    const finished = [...subagents.entries()].filter(([, mirror]) => !mirror.running);
    for (const [id, mirror] of finished.slice(
      0,
      Math.max(0, finished.length - MAX_FINISHED_SUBAGENTS),
    )) {
      mirror.close();
      subagents.delete(id);
    }
  };
  const onSubagentProgress = (data: unknown): void => {
    const event = data as SubagentProgress;
    subagents.get(event.progress?.id ?? "")?.progress(event);
  };
  let unsubscribeSubagents: (() => void) | null = null;

  const scheduleReconnect = (): void => {
    if (stopped || reconnectTimer !== null) return;
    reconnectTimer = setTimeout(() => {
      reconnectTimer = null;
      connect();
    }, RECONNECT_MS);
    reconnectTimer.unref();
  };

  const connect = (): void => {
    if (stopped || socket !== null) return;
    const current = info();
    if (current === null) return;
    const next = createConnection(socketPath());
    socket = next;
    buffer = "";
    next.setNoDelay(true);
    next.on("connect", () => {
      send({
        t: "hello",
        ...current,
        ...PROCESS,
        status,
        lastActivity,
        lastActivityAt,
        ...(LAUNCH_ID === undefined ? {} : { launchId: LAUNCH_ID }),
      });
      // A host that restarted while a tool waits for approval learns of it again.
      for (const pending of pendingApprovals.values()) send(pending.frame);
      // ctx.model is still unresolved during session_start; report the settings once it is.
      setTimeout(sendStatus, SETTINGS_SETTLE_MS).unref();
      // A fresh host connection knows nothing of the gate yet.
      gateKey = null;
      pollGate();
    });
    next.on("data", (chunk: Buffer) => {
      buffer += chunk.toString("utf8");
      let newline = buffer.indexOf("\n");
      while (newline !== -1) {
        const line = buffer.slice(0, newline);
        buffer = buffer.slice(newline + 1);
        if (line.trim().length > 0) {
          try {
            void handleInbound(JSON.parse(line) as Inbound);
          } catch {
            // A malformed host frame must never take the session down.
          }
        }
        newline = buffer.indexOf("\n");
      }
    });
    const drop = (): void => {
      if (socket === next) socket = null;
      next.destroy();
      scheduleReconnect();
    };
    next.on("error", drop);
    next.on("close", drop);
  };

  const setStatus = (nextStatus: Status, activity?: string, detail?: string): void => {
    status = nextStatus;
    statusDetail = detail;
    if (activity !== undefined && activity.length > 0) lastActivity = activity;
    lastActivityAt = Date.now();
    sendStatus();
  };

  // The title changes outside any extension event: omp generates one asynchronously after the
  // first turn (often after agent_end on a short turn), refreshes it on a todo replan, and /rename
  // in the TUI fires nothing. ctx.sessionManager is typed read-only but is the real manager, which
  // exposes the name-change subscription.
  const watchName = (context: ExtensionContext): void => {
    unwatchName?.();
    const manager = context.sessionManager as SessionManager;
    unwatchName = manager.onSessionNameChanged(() => {
      if (ctx !== context) return;
      const name = pi.getSessionName();
      if (name !== undefined && name.length > 0)
        renameInHerdr(ASSISTANT !== null ? ASSISTANT.title : name);
      sendStatus();
    });
  };

  // The phone can start a session with words already spoken: the host puts them in the pane's
  // env and this session types them in through the editor (so omp's auto title fires) as soon as
  // its TUI exists. The terminal reader is not always attached when session_start fires, so the
  // Enter is re-fed on a short interval until the editor has taken the text (it empties on
  // submit) or the agent has started. Read once and cleared, so a session switch never replays it.
  const initialPrompt = process.env["RELAY_INITIAL_PROMPT"];
  delete process.env["RELAY_INITIAL_PROMPT"];
  // The phone's default thinking level for sessions it starts. ctx.model is unresolved during
  // session_start, so it is applied with the settled settings report; a level the model lacks
  // is skipped, omp's own default stands. A settled model the Inbox policy excludes (`offered`)
  // that `--model` did not name moves to `defaultOffered` first.
  const initialThinkingLevel = process.env["RELAY_THINKING_LEVEL"];
  delete process.env["RELAY_THINKING_LEVEL"];
  const INITIAL_PROMPT_RETRY_MS = 300;
  const INITIAL_PROMPT_TRIES = 40;
  let initialPromptTimer: ReturnType<typeof setInterval> | null = null;
  const stopInitialPrompt = (): void => {
    clearInterval(initialPromptTimer ?? undefined);
    initialPromptTimer = null;
  };

  /**
   * A resumed assistant thread (`omp -r <file>`) has its past turns on disk only: read them into
   * the transcript so the phone's thread carries on where it left off instead of starting blank.
   * The file holds every entry ever written; an assistant thread is linear, so all of it is the thread.
   * The live `messages` stream appends behind these as the session goes on.
   */
  const seedHistory = (context: ExtensionContext): void => {
    const file = (context.sessionManager as SessionManager).getSessionFile();
    if (typeof file !== "string" || file.length === 0) return;
    let raw: string;
    try {
      raw = readFileSync(file, "utf8");
    } catch {
      return; // a new session has no file yet
    }
    for (const row of parseSessionRows(raw, images, nextId)) record(row);
  };

  pi.on("session_start", (_event, context) => {
    if (!context.hasUI) return; // headless, print, and subagent sessions are not inbox items
    ctx = context;
    stopped = false;
    watchName(context);
    wrapAskDialog(context);
    wrapFormDialog(context);
    wrapApprovalDialog(context);
    if (ASSISTANT !== null && history.length === 0) seedHistory(context);
    seedGoal(context);
    connect();
    // A hello sent before the email probe landed carries the profile alone; the email follows.
    void probedAccount().then(sendStatus);
    if (gateTimer === null) {
      gateTimer = setInterval(pollGate, GATE_POLL_MS);
      gateTimer.unref();
    }
    if (unsubscribeSubagents === null) {
      const offLifecycle = pi.events.on(SUBAGENT_LIFECYCLE, onSubagentLifecycle);
      const offProgress = pi.events.on(SUBAGENT_PROGRESS, onSubagentProgress);
      unsubscribeSubagents = () => {
        offLifecycle();
        offProgress();
      };
    }
    setTimeout(() => {
      void (async () => {
        if (ctx !== context || context.model === undefined) return;
        if (!EXPLICIT_MODEL && !offered(context.model)) {
          const fallback = defaultOffered(context);
          if (fallback !== undefined) await pi.setModel(fallback);
        }
        const model = context.model;
        const level =
          initialThinkingLevel === undefined || model === undefined
            ? undefined
            : thinkingLevelsFor(model).find((candidate) => candidate === initialThinkingLevel);
        if (level !== undefined) pi.setThinkingLevel(level);
        sendStatus();
      })();
    }, SETTINGS_SETTLE_MS).unref();
    if (initialPrompt === undefined || initialPrompt.trim().length === 0 || initialPromptSent)
      return;
    initialPromptSent = true;
    let tries = 0;
    initialPromptTimer = setInterval(() => {
      tries += 1;
      if (
        ctx !== context ||
        tries > INITIAL_PROMPT_TRIES ||
        (tries > 1 && context.ui.getEditorText() !== initialPrompt)
      ) {
        stopInitialPrompt();
        return;
      }
      context.ui.setEditorText(initialPrompt);
      process.stdin.push("\r");
    }, INITIAL_PROMPT_RETRY_MS);
    initialPromptTimer.unref();
  });

  pi.on("agent_start", () => {
    stopInitialPrompt();
  });

  pi.on("session_switch", (_event, context) => {
    if (ctx === null) return;
    abandonAsks(); // the old session's blocked asks do not carry over
    askGate.clear();
    abandonApprovals();
    closeSubagents(); // and its subagents belong to it, not to the session switched to
    ctx = context;
    watchName(context);
    wrapAskDialog(context);
    wrapFormDialog(context);
    wrapApprovalDialog(context);
    history.length = 0;
    images.clear();
    // Background jobs and a handoff belong to the session that started them; the goal is the new one's.
    backgroundJobs.clear();
    clearTimeout(handoffTimer ?? undefined);
    handoffTimer = null;
    handingOff = false;
    seedGoal(context);
    if (ASSISTANT !== null) seedHistory(context);
    const current = info();
    if (current !== null) send({ t: "hello", ...current, ...PROCESS });
  });

  pi.on("agent_start", () => {
    if (ctx === null) return;
    setStatus("working");
  });

  pi.on("agent_end", () => {
    if (ctx === null) return;
    setStatus("idle");
  });

  pi.on("tool_execution_start", (event) => {
    if (ctx === null) return;
    setStatus("working", undefined, event.toolName);
  });

  pi.on("tool_approval_requested", (event, context) => {
    if (ctx === null) return;
    const answerable = answerableApproval(event);
    if (answerable !== null) {
      // omp 19.5+: the prompt docks above the composer (no ui.select) and an extension answers it
      // by approvalId. Only a prompt omp lets an extension answer goes to devices.
      setStatus("needs_permission", undefined, event.toolName);
      const resolve = approvalResolver(context);
      if (!answerable.answerable || resolve === null) return;
      const id = answerable.approvalId;
      const [, ...lines] = answerable.prompt.split("\n");
      const frame: Outbound = {
        t: "approval.request",
        id,
        toolName: event.toolName,
        command: approvalCommand(event.toolName, lines),
      };
      if (event.reason !== undefined) frame.reason = event.reason;
      answerableApprovals.add(id);
      pendingApprovals.set(id, {
        frame,
        decide: (allow) => resolve(id, allow ? "once" : "deny"),
      });
      send(frame);
      return;
    }
    requestedApprovals.push({
      id: event.toolCallId,
      toolName: event.toolName,
      ...(event.reason === undefined ? {} : { reason: event.reason }),
    });
    setStatus("needs_permission", undefined, event.toolName);
  });

  pi.on("tool_approval_resolved", (event) => {
    if (ctx === null) return;
    const approvalId = "approvalId" in event ? event.approvalId : undefined;
    if (typeof approvalId === "string" && answerableApprovals.delete(approvalId)) {
      pendingApprovals.delete(approvalId);
      send({ t: "approval.resolved", id: approvalId });
      setStatus("working");
      return;
    }
    const index = requestedApprovals.findIndex((requested) => requested.id === event.toolCallId);
    if (index >= 0) requestedApprovals.splice(index, 1);
    setStatus("working");
  });

  // A `/handoff` summarizes the session into a document and compacts in place; the phone shows it
  // in progress until the compaction lands. `input` sees every editor submit, typed in the terminal
  // or fed from the phone. omp refuses a handoff while a turn streams, so only an idle one counts.
  pi.on("input", (event) => {
    if (ctx === null || !ctx.isIdle()) return;
    if (HANDOFF_COMMAND.test(event.text.trimStart())) setHandingOff(true);
  });

  // An assistant's thread while a meeting routed to its chat runs: each turn starts with what was
  // said since its previous turn, from the host (POST /meetings/context, meetings/route.ts), as a
  // hidden message no chat draws. A host that is down or older only means no transcript this turn.
  if (ASSISTANT !== null) {
    const agent = ASSISTANT.id;
    pi.on("before_agent_start", async () => {
      const context = await meetingContext(agent);
      if (context === null) return undefined;
      return {
        message: {
          customType: MEETING_CONTEXT_TYPE,
          content: context.text,
          display: false,
          details: { meeting: context.id },
        },
      };
    });
  }

  // omp compacting on its own (context full, or its own auto handoff). Watched here rather than
  // through session_before_compact: any handler of that event turns off omp's speculative compaction.
  pi.on("auto_compaction_start", () => {
    if (ctx === null) return;
    setHandingOff(true);
  });

  pi.on("auto_compaction_end", () => {
    if (ctx === null) return;
    setHandingOff(false);
  });

  // omp's goal mode: set, paused, resumed, its token count growing, met or dropped. The phone shows
  // it until it is met or dropped (goalOf drops anything but active and paused).
  pi.on("goal_updated", (event) => {
    if (ctx === null) return;
    setGoal(goalOf(event.goal));
  });

  // Every compaction that lands (a /handoff, /compact, or omp's own): the transcript says so, the
  // handoff is over, and the context reading is re-reported since the window just emptied.
  pi.on("session_compact", () => {
    if (ctx === null) return;
    notice(COMPACTION_NOTICE);
    clearTimeout(handoffTimer ?? undefined);
    handoffTimer = null;
    handingOff = false;
    sendStatus();
  });

  // Assistant text streams: one transcript row is appended empty at message_start, its text
  // grows through throttled updates, and message_end settles it and adds the tool rows.
  let streaming: InboxMessage | null = null;
  let streamTimer: ReturnType<typeof setTimeout> | null = null;
  const STREAM_INTERVAL_MS = 120;

  const flushStream = (final: boolean): void => {
    if (streamTimer !== null) {
      clearTimeout(streamTimer);
      streamTimer = null;
    }
    if (streaming === null) return;
    send({ t: "message.update", id: streaming.id, text: streaming.text, streaming: !final });
  };

  pi.on("message_start", (event) => {
    if (ctx === null || event.message.role !== "assistant") return;
    const at =
      "timestamp" in event.message && typeof event.message.timestamp === "number"
        ? event.message.timestamp
        : Date.now();
    streaming = { id: nextId(), role: "assistant", text: "", at, streaming: true };
    record(streaming);
    send({ t: "messages", append: [streaming] });
  });

  pi.on("message_update", (event) => {
    if (ctx === null || streaming === null || event.message.role !== "assistant") return;
    streaming.text = textOf(event.message.content);
    if (streamTimer === null) {
      streamTimer = setTimeout(() => {
        streamTimer = null;
        flushStream(false);
      }, STREAM_INTERVAL_MS);
    }
  });

  pi.on("message_end", (event) => {
    if (ctx === null) return;
    const message = event.message;
    const at =
      "timestamp" in message && typeof message.timestamp === "number"
        ? message.timestamp
        : Date.now();
    const appended: InboxMessage[] = [];
    if (message.role === "user") {
      const text = textOf(message.content);
      const refs = imageRefsOf(images, message.content);
      if (text.length > 0 || refs.length > 0) {
        const item: InboxMessage = {
          id: nextId(),
          role: message.synthetic === true ? "system" : "user",
          text,
          at,
        };
        if (refs.length > 0) item.images = refs;
        appended.push(item);
      }
    } else if (message.role === "custom") {
      // A `/skill:<name>` the user invoked: the transcript shows the command, not the skill's body.
      const command = skillCommandOf(message);
      if (command !== null) appended.push({ id: nextId(), role: "user", text: command, at });
    } else if (message.role === "toolResult") {
      // Only a result that carries pictures (a rendered page, a screenshot) is worth a transcript entry.
      const refs = imageRefsOf(images, message.content);
      if (refs.length > 0)
        appended.push({
          id: nextId(),
          role: "tool",
          text: "",
          at,
          tool: { name: message.toolName, summary: "" },
          images: refs,
        });
    } else if (message.role === "assistant") {
      const text = textOf(message.content);
      if (streaming !== null) {
        streaming.text = text;
        delete streaming.streaming;
        flushStream(true);
        if (text.length === 0) {
          // A tool-only turn: drop the empty row from history; the phone's update leaves it blank.
          const index = history.indexOf(streaming);
          if (index !== -1) history.splice(index, 1);
        }
        streaming = null;
      } else if (text.length > 0) {
        appended.push({ id: nextId(), role: "assistant", text, at });
      }
      for (const part of message.content) {
        if (part.type === "toolCall") {
          const tool = toolCallOf(part.name, part.arguments);
          appended.push({ id: nextId(), role: "tool", text: tool.summary, at, tool });
          // Its result may start a background job, labelled with what the call runs.
          backgroundJobs.noteToolCall(part.id, part.arguments);
        }
      }
      if (text.length > 0) {
        lastActivity = firstLine(text);
        lastActivityAt = at;
        sendStatus();
      }
      // The model or provider ended the turn with an error: a failed-turn row, as the transcript
      // reader makes of the same message on a resume (the host hides one a later reply in the same turn answered).
      if (message.stopReason === "error" && (message.errorMessage ?? "").length > 0) {
        const failure = oneLine(message.errorMessage ?? "", MAX_ERROR_TEXT);
        appended.push({
          id: nextId(),
          role: "system",
          text: failure,
          at,
          error: turnErrorOf(failure, message.provider),
        });
      }
    }
    // A tool result can start a background job; it, a `wait`, a proc:// kill or omp's async-result
    // delivery (a custom message) can end one. An ended job lingers, then drops off with a fresh report.
    if (message.role !== "assistant" && "details" in message) {
      const toolCallId = "toolCallId" in message ? message.toolCallId : undefined;
      if (backgroundJobs.apply({ toolCallId, details: message.details }, at)) {
        sendStatus();
        setTimeout(sendStatus, ENDED_JOB_LINGER_MS).unref();
      }
    }
    if (appended.length === 0) return;
    for (const item of appended) record(item);
    send({ t: "messages", append: appended });
  });

  pi.on("session_shutdown", () => {
    if (ctx === null) return;
    setStatus("ended");
    stopped = true;
    unwatchName?.();
    unwatchName = null;
    abandonAsks();
    askGate.clear();
    abandonApprovals();
    closeSubagents();
    unsubscribeSubagents?.();
    unsubscribeSubagents = null;
    clearTimeout(reconnectTimer ?? undefined);
    clearTimeout(handoffTimer ?? undefined);
    handoffTimer = null;
    clearInterval(gateTimer ?? undefined);
    gateTimer = null;
    socket?.end();
    socket = null;
    ctx = null;
  });
}
