// An own `omp --mode rpc-ui` child's blocking dialogs (`extension_ui_request`) as Relay's existing
// ask and approval cards. Head-only per kind: the next request of a kind becomes the card only after
// the head settles. Answers are validated before anything is written to omp; the only lines this
// writes are `extension_ui_response` frames for an exact request id (omp ignores stale ids, F18).

import type {
  AgentApproval,
  AgentAsk,
  AgentAskAnswer,
  AgentAskOption,
  ApprovalConfirmation,
} from "@relay/protocol";
import { z } from "zod";
import { AckFailure } from "../seams";
import { LEAVE_BLANK } from "./ask-form";
import { destructivePattern } from "./destructive";

/** Open requests per child, the exposed heads included; a newcomer past this is cancelled on omp. */
export const MAX_OPEN_REQUESTS = 16;

/** Longest option label a preset shows as; the same rule as ask-form.ts's text fields. */
const MAX_PRESET_LABEL = 200;

/** Methods omp emits without waiting for an answer (rpc-types.ts:837-872). */
const NON_BLOCKING = new Set(["notify", "setStatus", "setWidget", "setTitle", "set_editor_text", "open_url"]);

const APPROVE = "Approve";
const DENY = "Deny";
const YES = "Yes";
const NO = "No";

const Id = z.string().min(1);
const Select = z.object({
  id: Id,
  title: z.string(),
  options: z.array(z.string().min(1)).min(1),
  selectionMarker: z.enum(["radio", "checkbox"]).optional(),
});
const Confirm = z.object({ id: Id, title: z.string(), message: z.string() });
const Input = z.object({
  id: Id,
  title: z.string(),
  placeholder: z.string().optional(),
  secret: z.boolean().optional(),
});
const Editor = z.object({ id: Id, title: z.string(), prefill: z.string().optional() });
/** omp's whole `ask` form in one request (rpc-types.ts `RpcAskDialogQuestion`), emitted after the host sends `set_ask_dialog`. */
const AskDialog = z.object({
  id: Id,
  questions: z
    .array(
      z.object({
        id: Id,
        question: z.string().min(1),
        header: z.string().optional(),
        options: z.array(z.object({ label: z.string().min(1), description: z.string().optional(), preview: z.string().optional() })).min(1),
        multi: z.boolean().optional(),
        recommended: z.number().int().nonnegative().optional(),
      }),
    )
    .min(1),
});

export type OmpDialogChange =
  | { kind: "ask"; ask: AgentAsk }
  | { kind: "ask.resolved"; id: string; answered: boolean }
  | { kind: "approval"; approval: AgentApproval }
  | { kind: "approval.resolved"; id: string };

export interface OmpDialogsDeps {
  /** One `extension_ui_response` frame to the child's stdin; throws when stdin is gone (EPIPE). */
  write(frame: Record<string, unknown>): void;
  changed(change: OmpDialogChange): void;
  /** A visible status row in the thread. */
  row(text: string): void;
  log(line: string): void;
  /** The assistant's display name, for rows. */
  title: string;
}

interface OpenRequest {
  readonly id: string;
  readonly kind: "ask" | "approval";
  /** The card shown once this request is the head of its kind. */
  readonly card: AgentAsk | AgentApproval;
  /** Answer frame body for an ask, after validating `results`; throws AckFailure. */
  readonly encode?: (results: readonly AgentAskAnswer[]) => Record<string, unknown>;
}

const invalid = (message: string): AckFailure => new AckFailure({ code: "invalid_command", message });
const cannotRespond = (message: string): AckFailure => new AckFailure({ code: "agent_cannot_respond", message });

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();

/** The label of a text request's one preset option (ask-form.ts `textSlot`). */
function presetLabel(preset: string): string {
  const line = oneLine(preset);
  if (line === "") return LEAVE_BLANK;
  return line.length > MAX_PRESET_LABEL ? `${line.slice(0, MAX_PRESET_LABEL - 1)}…` : line;
}

/** `Allow tool: <tool>\nCommand: <text>` exactly; the command is everything after `Command: `, verbatim. */
function parseApprovalTitle(title: string): { tool: string; command: string } | null {
  const match = /^Allow tool: ([^\s\n]+)\nCommand: ([\s\S]*)$/.exec(title);
  return match === null ? null : { tool: match[1] as string, command: match[2] as string };
}

function single(results: readonly AgentAskAnswer[], questionId: string): AgentAskAnswer {
  const [answer] = results;
  if (results.length !== 1 || answer === undefined) throw invalid("this question takes exactly one answer");
  if (answer.id !== questionId) throw invalid(`unknown question ${answer.id}`);
  return answer;
}

function chosen(answer: AgentAskAnswer, labels: readonly string[]): string {
  const [label] = answer.selectedOptions;
  if (answer.selectedOptions.length !== 1 || label === undefined || !labels.includes(label))
    throw invalid("the answer must be exactly one of the offered options");
  return label;
}

export class OmpDialogs {
  /** Open requests in arrival order. */
  private readonly open: OpenRequest[] = [];
  /** The id currently exposed as the card, per kind. */
  private readonly exposed: { ask: string | null; approval: string | null } = { ask: null, approval: null };

  constructor(private readonly deps: OmpDialogsDeps) {}

  openCount(): number {
    return this.open.length;
  }

  pendingAsk(): AgentAsk | null {
    const request = this.exposedRequest("ask");
    return request === undefined ? null : (request.card as AgentAsk);
  }

  pendingApproval(): AgentApproval | null {
    const request = this.exposedRequest("approval");
    return request === undefined ? null : (request.card as AgentApproval);
  }

  /** An `extension_ui_request` frame from the child. */
  onRequest(frame: Record<string, unknown>): void {
    const method = frame["method"];
    if (typeof method !== "string") {
      this.deps.log("ui request without a method ignored");
      return;
    }
    if (method === "cancel") {
      if (typeof frame["targetId"] === "string") this.onCancel(frame["targetId"]);
      return;
    }
    if (NON_BLOCKING.has(method)) return;
    const id = frame["id"];
    if (typeof id !== "string" || id === "") {
      this.deps.log(`ui ${method} request without an id ignored`);
      return;
    }
    if (this.open.some((request) => request.id === id)) {
      this.deps.log(`ui request ${id} is already open; duplicate ignored`);
      return;
    }
    if (this.open.length >= MAX_OPEN_REQUESTS) {
      this.deps.row(`${this.deps.title} has too many open questions; cancelled the newest`);
      this.cancelOnOmp(id);
      return;
    }
    switch (method) {
      case "select":
        this.onSelect(frame);
        return;
      case "confirm":
        this.onConfirm(frame);
        return;
      case "input":
        this.onText(frame, "input");
        return;
      case "editor":
        this.onText(frame, "editor");
        return;
      case "ask":
        this.onAskDialog(frame);
        return;
      default:
        this.refuse(id, `${this.deps.title} asked something Relay can't show; cancelled`);
    }
  }

  /** omp's `cancel` frame: the request `targetId` is no longer open on omp's side. Nothing is written. */
  onCancel(targetId: string): void {
    const request = this.open.find((candidate) => candidate.id === targetId);
    if (request !== undefined) this.settle(request, false);
  }

  answerAsk(askId: string, results: readonly AgentAskAnswer[]): void {
    const request = this.requireHead("ask", askId);
    // Validation first: a rejected answer writes nothing and leaves the card open.
    const body = (request.encode as NonNullable<OpenRequest["encode"]>)(results);
    this.writeAnswer(request, body);
    this.settle(request, true);
  }

  cancelAsk(askId: string): void {
    const request = this.requireHead("ask", askId);
    this.writeAnswer(request, { cancelled: true });
    this.settle(request, false);
  }

  decideApproval(id: string, allow: boolean, confirmed?: ApprovalConfirmation): void {
    const request = this.requireHead("approval", id);
    // Every managed approval needs a confirmation: a rendered prompt is not known to be complete.
    if (allow && confirmed === undefined)
      throw new AckFailure({
        code: "biometric_required",
        message: "approving needs Face ID or the desktop",
      });
    this.writeAnswer(request, { value: allow ? APPROVE : DENY });
    this.settle(request, true);
  }

  /** Cancel every open request on omp (Isaac's typed turn interrupts a dialog, F17) and resolve every card. */
  cancelAll(): void {
    const all = this.open.splice(0);
    for (const request of all) {
      try {
        this.deps.write({ type: "extension_ui_response", id: request.id, cancelled: true });
      } catch (error) {
        this.deps.log(`cancel of ui request ${request.id} failed: ${String(error)}`);
      }
    }
    this.resolveCards(all);
  }

  /** The child is gone: resolve every card, write nothing. */
  dismissAll(reason: string): void {
    const all = this.open.splice(0);
    if (all.length === 0) return;
    this.deps.row(reason);
    this.resolveCards(all);
  }

  private exposedRequest(kind: "ask" | "approval"): OpenRequest | undefined {
    const id = this.exposed[kind];
    return id === null ? undefined : this.open.find((request) => request.id === id);
  }

  /** The exposed head of `kind` when it is `id`; any other id (settled, queued, unknown) cannot be answered. */
  private requireHead(kind: "ask" | "approval", id: string): OpenRequest {
    const request = this.exposedRequest(kind);
    if (request === undefined || request.id !== id) throw cannotRespond(`${kind} ${id} already settled`);
    return request;
  }

  private onSelect(frame: Record<string, unknown>): void {
    const parsed = Select.safeParse(frame);
    const id = frame["id"] as string;
    const approvalLike = typeof frame["title"] === "string" && frame["title"].startsWith("Allow tool:");
    if (!parsed.success) {
      if (approvalLike) this.denyUnreadable(id);
      else this.refuse(id, `${this.deps.title} asked something Relay can't show; cancelled`);
      return;
    }
    const { title, options, selectionMarker } = parsed.data;
    if (approvalLike) {
      const approval = parseApprovalTitle(title);
      if (approval === null || !options.includes(APPROVE) || !options.includes(DENY)) {
        this.denyUnreadable(id);
        return;
      }
      const destructive = destructivePattern(approval.command);
      this.enqueue({
        id,
        kind: "approval",
        card: {
          id,
          toolName: approval.tool,
          command: approval.command,
          ...(destructive === null ? {} : { destructive }),
          requiresBiometric: true,
        },
      });
      return;
    }
    if (selectionMarker === "checkbox") {
      this.refuse(id, `${this.deps.title} asked something Relay can't show; cancelled`);
      return;
    }
    this.enqueue({
      id,
      kind: "ask",
      card: {
        id,
        questions: [
          {
            id,
            question: title === "" ? "Choose one" : title,
            options: options.map((label): AgentAskOption => ({ label })),
          },
        ],
      },
      encode: (results) => ({ value: chosen(this.plain(results, id), options) }),
    });
  }

  /**
   * omp's whole ask form as one card (Relay's ask card already holds several questions). The answer
   * goes back as `{answers}` in omp's question order; every label is checked against the offered ones
   * first, so a bad answer writes nothing and the card stays open.
   */
  private onAskDialog(frame: Record<string, unknown>): void {
    const parsed = AskDialog.safeParse(frame);
    const id = frame["id"] as string;
    if (!parsed.success) {
      this.refuse(id, `${this.deps.title} asked something Relay can't show; cancelled`);
      return;
    }
    const { questions } = parsed.data;
    this.enqueue({
      id,
      kind: "ask",
      card: { id, questions },
      encode: (results) => {
        if (results.length !== questions.length) throw invalid(`answer all ${String(questions.length)} questions`);
        return {
          answers: questions.map((question) => {
            const answer = results.find((result) => result.id === question.id);
            if (answer === undefined) throw invalid(`question ${question.id} has no answer`);
            const labels = question.options.map((option) => option.label);
            if (answer.selectedOptions.some((label) => !labels.includes(label)) || new Set(answer.selectedOptions).size !== answer.selectedOptions.length)
              throw invalid(`question ${question.id}: answers must be offered options, each once`);
            if (question.multi !== true && answer.selectedOptions.length > 1) throw invalid(`question ${question.id} takes one option`);
            const custom = answer.customInput?.trim();
            if (answer.selectedOptions.length === 0 && (custom === undefined || custom === ""))
              throw invalid(`question ${question.id} needs an option or a written answer`);
            return { id: question.id, selectedOptions: answer.selectedOptions, ...(custom === undefined || custom === "" ? {} : { customInput: custom }) };
          }),
        };
      },
    });
  }

  private onConfirm(frame: Record<string, unknown>): void {
    const parsed = Confirm.safeParse(frame);
    const id = frame["id"] as string;
    if (!parsed.success) {
      this.refuse(id, `${this.deps.title} asked something Relay can't show; cancelled`);
      return;
    }
    const { title, message } = parsed.data;
    const question = title !== "" ? title : message !== "" ? message : "Confirm";
    this.enqueue({
      id,
      kind: "ask",
      card: {
        id,
        questions: [
          {
            id,
            question,
            ...(title !== "" && message !== "" ? { header: message } : {}),
            options: [{ label: YES }, { label: NO }],
          },
        ],
      },
      encode: (results) => ({ confirmed: chosen(this.plain(results, id), [YES, NO]) === YES }),
    });
  }

  /** `input` (nothing preset; the placeholder is only a hint) and `editor` (the prefill is the preset). */
  private onText(frame: Record<string, unknown>, method: "input" | "editor"): void {
    const parsed = (method === "input" ? Input : Editor).safeParse(frame);
    const id = frame["id"] as string;
    if (!parsed.success || ("secret" in parsed.data && parsed.data.secret === true)) {
      // A secret would pass through the card as plain text.
      this.refuse(id, `${this.deps.title} asked something Relay can't show; cancelled`);
      return;
    }
    const data = parsed.data;
    const preset = "prefill" in data ? (data.prefill ?? "") : "";
    const hint = "placeholder" in data ? data.placeholder : undefined;
    const label = presetLabel(preset);
    this.enqueue({
      id,
      kind: "ask",
      card: {
        id,
        questions: [
          {
            id,
            question: data.title === "" ? (method === "editor" ? "Edit" : "Answer") : data.title,
            ...(hint === undefined || hint === "" ? {} : { header: hint }),
            options: [{ label }],
            ...(preset === "" ? {} : { recommended: 0 }),
          },
        ],
      },
      encode: (results) => {
        const answer = single(results, id);
        if (answer.customInput !== undefined && answer.customInput !== "") return { value: answer.customInput };
        return { value: chosen(answer, [label]) === label ? preset : "" };
      },
    });
  }

  /** A choice answer: one option label, no typed text (omp's select only returns an option). */
  private plain(results: readonly AgentAskAnswer[], questionId: string): AgentAskAnswer {
    const answer = single(results, questionId);
    if (answer.customInput !== undefined && answer.customInput !== "")
      throw invalid("this question only takes one of its options");
    return answer;
  }

  private enqueue(request: OpenRequest): void {
    this.open.push(request);
    this.promote(request.kind);
  }

  /** Expose the first open request of `kind` when no card of that kind is exposed. */
  private promote(kind: "ask" | "approval"): void {
    if (this.exposed[kind] !== null) return;
    const head = this.open.find((request) => request.kind === kind);
    if (head === undefined) return;
    this.exposed[kind] = head.id;
    if (kind === "ask") this.deps.changed({ kind: "ask", ask: head.card as AgentAsk });
    else this.deps.changed({ kind: "approval", approval: head.card as AgentApproval });
  }

  private settle(request: OpenRequest, answered: boolean): void {
    const index = this.open.indexOf(request);
    if (index === -1) return;
    this.open.splice(index, 1);
    if (this.exposed[request.kind] === request.id) {
      this.exposed[request.kind] = null;
      this.resolved(request, answered);
    }
    this.promote(request.kind);
  }

  private resolveCards(all: readonly OpenRequest[]): void {
    const shown = [this.exposed.ask, this.exposed.approval];
    this.exposed.ask = null;
    this.exposed.approval = null;
    // Only exposed heads had a card; queued ones never reached a device.
    for (const request of all) if (shown.includes(request.id)) this.resolved(request, false);
  }

  private resolved(request: OpenRequest, answered: boolean): void {
    if (request.kind === "ask") this.deps.changed({ kind: "ask.resolved", id: request.id, answered });
    else this.deps.changed({ kind: "approval.resolved", id: request.id });
  }

  /** Write an answer for an exposed request; a dead stdin dismisses everything with "<Name> stopped". */
  private writeAnswer(request: OpenRequest, body: Record<string, unknown>): void {
    try {
      this.deps.write({ type: "extension_ui_response", id: request.id, ...body });
    } catch (error) {
      this.deps.log(`write for ui request ${request.id} failed: ${String(error)}`);
      this.dismissAll(`${this.deps.title} stopped`);
      throw cannotRespond(`${this.deps.title} stopped`);
    }
  }

  private cancelOnOmp(id: string): void {
    try {
      this.deps.write({ type: "extension_ui_response", id, cancelled: true });
    } catch (error) {
      this.deps.log(`cancel of ui request ${id} failed: ${String(error)}`);
      this.dismissAll(`${this.deps.title} stopped`);
    }
  }

  private refuse(id: string, row: string): void {
    this.deps.row(row);
    this.cancelOnOmp(id);
  }

  private denyUnreadable(id: string): void {
    this.deps.row(`${this.deps.title} asked for an approval Relay couldn't read; denied`);
    try {
      this.deps.write({ type: "extension_ui_response", id, value: DENY });
    } catch (error) {
      this.deps.log(`deny of ui request ${id} failed: ${String(error)}`);
      this.dismissAll(`${this.deps.title} stopped`);
    }
  }
}
