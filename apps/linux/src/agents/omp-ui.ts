// An own `omp --mode rpc-ui` child's blocking dialogs (`extension_ui_request`) as Relay's existing
// ask and approval cards. This is the only producer of cards for an own child: the managed provider
// drops the ask/approval mirrors its relay-bridge extension also sends (`managed-provider.ts`).
// Head-only per kind: the next request of a kind becomes the card only after the head settles.
// Answers are validated before anything is written; the only lines this writes are
// `extension_ui_response` frames for exact request ids.
//
// Sent, settled, unknown. omp has no reply receipt and ignores a reply to a dialog it already closed
// (timeout, abort), announcing that close with a `cancel` frame (`omp://rpc.md`, Extension UI
// Sub-Protocol). So an answer written to stdin is only *sent*: the card stays up (another device
// answering is refused) until an observable follow-up settles it. omp dispatches a reply the moment
// it reads the line, so the response to a later command (`deps.barrier`) proves it was read: no
// `cancel` for the dialog before that response means omp took the answer; a `cancel` first means it
// was ignored; no response (timeout, EPIPE, exit) leaves it unknown. Ignored and unknown answers,
// and dialogs the child stopped under, leave an error row the phone shows.
// Each answer call returns once its first line is written (sent) with a promise of how it settled:
// `observed` (omp read it before any cancel), `cancelled` (omp had closed that dialog), or `unknown`
// (no barrier answer, a lost walk, the child stopped). Every later step of a walk (a checkbox list
// toggled row by row) is written before that promise settles, so a caller holding the lanes' mutation
// gate until then keeps every step inside one admitted operation (Astra 7).
//
// What a phone can answer of omp's built-in `ask` tool. Over RPC the tool walks its HTML form one
// field at a time (pinned `tools/ask.ts:494-508`; `set_ask_dialog` only changes an extension's
// `ui.askDialog`), so each field is its own card, never the whole form at once:
// - radio group or `<select>`: one option, or (where the form offers "Other") typed text instead;
//   never both. omp's "Other" row is not an option on the card: typing is how it is chosen.
// - checkbox group or multi-select: any set of its options, the empty set included where the form
//   lets the field finish empty, and typed text where it offers "Other". The answer is the final
//   set: Relay toggles omp's checkbox list row by row (each re-sent list's `checkedIndices` must
//   match) and then picks its "Done selecting" row. The card's header names what is checked now.
// - text fields (`input`, `editor`): typed text, the prefill, or blank; omp re-asks with its own
//   validation message in the title when the text does not fit the field.
// It cannot: answer the form as one card, attach option notes or images (formDialog only), see a
// field's validation rule before answering, or enter secrets (a `secret` input is cancelled).
// The phone itself sends typed text instead of picks and does not submit an empty multi-select.
//
// Approvals. omp's RPC approval is a `select` titled `Allow tool: <tool>` (then `Origin:`, `Reason:`
// and the tool's own detail rows) with its real choices; the card shows the whole prompt. A device
// can approve this one call (omp's "Approve", or "Approve Once" beside grants) or deny it; every
// approval needs Face ID or the desktop. Session, directory, file and "always" grants are never
// written from a device. A prompt without a once choice and "Deny" is denied, never guessed.

import type {
  AgentApproval,
  AgentAsk,
  AgentAskAnswer,
  AgentAskOption,
  AgentAskQuestion,
  ApprovalConfirmation,
} from "@relay/protocol";
import { z } from "zod";
import { AckFailure } from "../seams";
import { LEAVE_BLANK } from "./ask-form";
import { destructivePattern } from "./destructive";

/** Open requests per child, the exposed heads included; a newcomer past this is cancelled on omp. */
export const MAX_OPEN_REQUESTS = 16;

/** How long a multi-step answer waits for omp's next prompt of the same field before it is unknown. */
export const WALK_STEP_MS = 10_000;

/** Longest option label a preset shows as; the same rule as ask-form.ts's text fields. */
const MAX_PRESET_LABEL = 200;

/** Methods omp emits without waiting for an answer (rpc-types.ts:837-872). */
const NON_BLOCKING = new Set(["notify", "setStatus", "setWidget", "setTitle", "set_editor_text", "open_url"]);

const APPROVE = "Approve";
const APPROVE_ONCE = "Approve Once";
const DENY = "Deny";
const YES = "Yes";
const NO = "No";
/** The `ask` tool's free-text row in a radio or checkbox list (`tools/ask.ts` `OTHER_ROW`). */
const OTHER_ROW = "Other (type your own)";
/** How the `ask` tool's checkbox finish row ends (`${theme.status.success} Done selecting`; the symbol is the theme's). */
const DONE_ROW = "Done selecting";
/** The count a checkbox list's question line starts with once anything is checked (`tools/ask.ts`). */
const SELECTED_PREFIX = /^\(\d+ selected\) /;

const Id = z.string().min(1);
const Select = z.object({
  id: Id,
  title: z.string(),
  options: z.array(z.string().min(1)).min(1),
  optionDetails: z.array(z.object({ description: z.string().optional() })).optional(),
  selectionMarker: z.enum(["radio", "checkbox"]).optional(),
  checkedIndices: z.array(z.number().int().nonnegative()).optional(),
  markableCount: z.number().int().nonnegative().optional(),
});
const Confirm = z.object({ id: Id, title: z.string(), message: z.string() });
const Input = z.object({
  id: Id,
  title: z.string(),
  placeholder: z.string().optional(),
  secret: z.boolean().optional(),
});
const Editor = z.object({ id: Id, title: z.string(), prefill: z.string().optional() });
/** An extension's `ui.askDialog` in one request (rpc-types.ts `RpcAskDialogQuestion`), emitted after the host sends `set_ask_dialog`. */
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
  | { kind: "ask.resolved"; id: string; answered: boolean; outcome?: AnswerOutcome }
  | { kind: "approval"; approval: AgentApproval }
  | { kind: "approval.resolved"; id: string; outcome?: AnswerOutcome };

export interface OmpDialogsDeps {
  /** One `extension_ui_response` frame to the child's stdin; throws when stdin is gone. */
  write(frame: Record<string, unknown>): void;
  /** Resolves once omp has answered a command written after every line so far; rejects when that is not observed. */
  barrier(): Promise<void>;
  changed(change: OmpDialogChange): void;
  /** A row in the thread: `error` rows are shown on the phone and pushed, `status` rows are not. */
  row(text: string, role: "status" | "error"): void;
  log(line: string): void;
  /** The assistant's display name, for rows. */
  title: string;
}

type Frame = Record<string, unknown>;

/**
 * One reply of an answer: its body for omp's prompt `frame`, or null when `frame` is not the prompt
 * it answers. The first step answers the card's own request; each later one omp's next prompt of the
 * same field.
 */
type Step = (frame: Frame) => Frame | null;

/** A device's answer on its way: written up to `steps[next - 1]`, not yet settled. */
interface Sending {
  readonly steps: readonly Step[];
  next: number;
  /** The request id the latest step was written to. */
  lastId: string;
  /** omp closed `lastId` (a `cancel` frame) after it was written: the reply was ignored. */
  ignored: boolean;
  /** A real answer, as opposed to a dismissal. */
  readonly answered: boolean;
  timer: NodeJS.Timeout | null;
  /** Resolves the caller's promise once the answer settled. */
  readonly settled: (outcome: AnswerOutcome) => void;
}

interface OpenRequest {
  readonly id: string;
  /** omp's request frame, which the answer's first step answers. */
  readonly frame: Frame;
  readonly kind: "ask" | "approval";
  /** The card shown once this request is the head of its kind. */
  readonly card: AgentAsk | AgentApproval;
  /** An ask's replies for a device's `results`, validated first; throws AckFailure. */
  readonly plan?: (results: readonly AgentAskAnswer[]) => Step[];
  /** An approval's approve-this-call-only choice, as omp offered it. */
  readonly approve?: string;
  sending: Sending | null;
}

type Outcome = "taken" | "ignored" | "unknown" | "lost";

/** How a sent answer settled, as its caller sees it (see the header). */
export type AnswerOutcome = "observed" | "cancelled" | "unknown";

const invalid = (message: string): AckFailure => new AckFailure({ code: "invalid_command", message });
const cannotRespond = (message: string): AckFailure => new AckFailure({ code: "agent_cannot_respond", message });

const oneLine = (text: string): string => text.replace(/\s+/g, " ").trim();
const value = (text: string): Step => () => ({ value: text });

/** The label of a text request's one preset option (ask-form.ts `textSlot`). */
function presetLabel(preset: string): string {
  const line = oneLine(preset);
  if (line === "") return LEAVE_BLANK;
  return line.length > MAX_PRESET_LABEL ? `${line.slice(0, MAX_PRESET_LABEL - 1)}…` : line;
}

/** An `ask` prompt title: the form's context, a blank line, then the field's question on the last line. */
function splitTitle(title: string): { context: string; question: string } {
  const at = title.lastIndexOf("\n");
  if (at === -1) return { context: "", question: title };
  return { context: title.slice(0, at).trim(), question: title.slice(at + 1) };
}

const joined = (...parts: (string | undefined)[]): string | undefined => {
  const text = parts.filter((part) => part !== undefined && part !== "").join("\n\n");
  return text === "" ? undefined : text;
};

/** omp's approval prompt (`tools/approval.ts` `requestApproval` over a select): header rows, then the tool's details. */
function parseApproval(title: string, options: readonly string[]): Omit<AgentApproval, "id" | "requiresBiometric" | "destructive"> & { approve: string } | null {
  const [first = "", ...rest] = title.split("\n");
  const toolName = /^Allow tool: (\S+)$/.exec(first)?.[1];
  if (toolName === undefined) return null;
  const approve = options.includes(APPROVE_ONCE) ? APPROVE_ONCE : options.includes(APPROVE) ? APPROVE : null;
  if (approve === null || !options.includes(DENY)) return null;
  const reasonAt = rest.findIndex((line) => line.startsWith("Reason: "));
  const reason = rest[reasonAt]?.slice("Reason: ".length);
  const details = rest.filter((_, index) => index !== reasonAt).join("\n");
  // bash shows its command as `Command: <cmd>`, the same as the bridge's card: the command itself is what is verbatim.
  const command = toolName === "bash" && details.startsWith("Command: ") ? details.slice("Command: ".length) : details;
  return { toolName, command, ...(reason === undefined || reason === "" ? {} : { reason }), approve };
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

function offered(answer: AgentAskAnswer, labels: readonly string[]): void {
  if (answer.selectedOptions.some((label) => !labels.includes(label)) || new Set(answer.selectedOptions).size !== answer.selectedOptions.length)
    throw invalid("answers must be offered options, each once");
}

const sameSet = (a: readonly number[], b: ReadonlySet<number>): boolean => a.length === b.size && a.every((index) => b.has(index));

export class OmpDialogs {
  /** Open requests in arrival order. */
  private readonly open: OpenRequest[] = [];
  /** The id currently exposed as the card, per kind. */
  private readonly exposed: { ask: string | null; approval: string | null } = { ask: null, approval: null };

  constructor(private readonly deps: OmpDialogsDeps) {}

  /** Open requests, answers still on their way included. */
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
  onRequest(frame: Frame): void {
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
    // omp's approval select carries no selection marker; the ask tool's always does.
    const approval = method === "select" && typeof frame["title"] === "string" && frame["title"].startsWith("Allow tool:") && frame["selectionMarker"] === undefined;
    if (!approval && this.continueWalk(frame, id)) return;
    if (this.open.length >= MAX_OPEN_REQUESTS) {
      this.deps.row(`${this.deps.title} has too many open questions; cancelled the newest`, "status");
      this.cancelOnOmp(id);
      return;
    }
    if (approval) {
      this.onApproval(frame, id);
      return;
    }
    switch (method) {
      case "select":
        this.onSelect(frame, id);
        return;
      case "confirm":
        this.onConfirm(frame, id);
        return;
      case "input":
        this.onText(frame, id, "input");
        return;
      case "editor":
        this.onText(frame, id, "editor");
        return;
      case "ask":
        this.onAskDialog(frame, id);
        return;
      default:
        this.refuse(id);
    }
  }

  /**
   * omp's `cancel` frame: request `targetId` is closed on omp's side (timeout, abort). An open card
   * closes; an answer written to it was ignored. Nothing is written.
   */
  onCancel(targetId: string): void {
    const request = this.open.find((candidate) => candidate.id === targetId || candidate.sending?.lastId === targetId);
    if (request === undefined) return;
    const sending = request.sending;
    if (sending === null) {
      this.settle(request, false);
      return;
    }
    if (sending.lastId !== targetId) return;
    sending.ignored = true;
    // Mid-walk, nothing more will come for this answer; at its last step the barrier settles it.
    if (sending.next < sending.steps.length) this.finish(request, "ignored");
  }

  /** A device's answer: written (sent) now, settled once omp is seen to have read it (the promise). */
  answerAsk(askId: string, results: readonly AgentAskAnswer[]): Promise<AnswerOutcome> {
    const request = this.answerable("ask", askId);
    if (request.plan === undefined) throw cannotRespond(`ask ${askId} takes no answer`);
    // Validation first: a rejected answer writes nothing and leaves the card open.
    return this.send(request, request.plan(results), true);
  }

  cancelAsk(askId: string): Promise<AnswerOutcome> {
    const request = this.answerable("ask", askId);
    return this.send(request, [() => ({ cancelled: true })], false);
  }

  decideApproval(id: string, allow: boolean, confirmed?: ApprovalConfirmation): Promise<AnswerOutcome> {
    const request = this.answerable("approval", id);
    if (request.approve === undefined) throw cannotRespond(`approval ${id} takes no decision`);
    // Every managed approval needs a confirmation: a rendered prompt is not known to be complete.
    if (allow && confirmed === undefined)
      throw new AckFailure({
        code: "biometric_required",
        message: "approving needs Face ID or the desktop",
      });
    return this.send(request, [value(allow ? request.approve : DENY)], true);
  }

  /** The child is gone: resolve every card, write nothing. */
  dismissAll(reason: string): void {
    const all = this.open.splice(0);
    if (all.length === 0) return;
    for (const request of all) {
      clearTimeout(request.sending?.timer ?? undefined);
      request.sending?.settled("unknown");
    }
    const unconfirmed = all.some((request) => request.sending !== null);
    this.deps.row(unconfirmed ? `${reason} before it confirmed your answer; it may not have been used. Check the thread.` : `${reason}; its open question was closed.`, "error");
    const shown = [this.exposed.ask, this.exposed.approval];
    this.exposed.ask = null;
    this.exposed.approval = null;
    // Only exposed heads had a card; queued ones never reached a device.
    for (const request of all) if (shown.includes(request.id)) this.resolved(request, false, request.sending === null ? undefined : "unknown");
  }

  private exposedRequest(kind: "ask" | "approval"): OpenRequest | undefined {
    const id = this.exposed[kind];
    return id === null ? undefined : this.open.find((request) => request.id === id);
  }

  /** The exposed head of `kind` when it is `id` and nobody has answered it yet. */
  private answerable(kind: "ask" | "approval", id: string): OpenRequest {
    const request = this.exposedRequest(kind);
    if (request?.id !== id) throw cannotRespond(`${kind} ${id} already settled`);
    if (request.sending !== null)
      throw cannotRespond(`already answered from another device; waiting for ${this.deps.title} to take it`);
    return request;
  }

  private send(request: OpenRequest, steps: Step[], answered: boolean): Promise<AnswerOutcome> {
    const body = steps[0]?.(request.frame) ?? null;
    if (body === null) throw invalid("nothing to send");
    if (!this.writeOrStop({ type: "extension_ui_response", id: request.id, ...body }, request.id)) throw cannotRespond(`${this.deps.title} stopped`);
    const { promise, resolve } = Promise.withResolvers<AnswerOutcome>();
    const sending: Sending = { steps, next: 1, lastId: request.id, ignored: false, answered, timer: null, settled: resolve };
    request.sending = sending;
    this.advance(request, sending);
    return promise;
  }

  /** After a step is written: wait for omp's next prompt of the walk, or confirm the last one. */
  private advance(request: OpenRequest, sending: Sending): void {
    if (sending.next < sending.steps.length) {
      sending.timer = setTimeout(() => {
        if (request.sending === sending) this.finish(request, "unknown");
      }, WALK_STEP_MS);
      sending.timer.unref();
      return;
    }
    void this.deps.barrier().then(
      (): Outcome => "taken",
      (error: unknown): Outcome => {
        this.deps.log(`ui request ${sending.lastId}: omp's read of the answer was not observed: ${String(error)}`);
        return "unknown";
      },
    ).then((outcome) => {
      if (request.sending !== sending || !this.open.includes(request)) return;
      this.finish(request, sending.ignored ? "ignored" : outcome);
    });
  }

  /** omp's next prompt while an answer walks a field: the walk's next step when it is that prompt. */
  private continueWalk(frame: Frame, id: string): boolean {
    const walking = this.open.find((request) => request.sending !== null && request.sending.next < request.sending.steps.length);
    const sending = walking?.sending;
    const step = sending?.steps[sending.next];
    if (walking === undefined || sending === null || sending === undefined || step === undefined) return false;
    const body = step(frame);
    if (body === null) {
      this.finish(walking, "lost");
      return false;
    }
    clearTimeout(sending.timer ?? undefined);
    sending.timer = null;
    if (!this.writeOrStop({ type: "extension_ui_response", id, ...body }, id)) return true;
    sending.lastId = id;
    sending.next += 1;
    this.advance(walking, sending);
    return true;
  }

  private finish(request: OpenRequest, outcome: Outcome): void {
    const sending = request.sending;
    clearTimeout(sending?.timer ?? undefined);
    const settled: AnswerOutcome = outcome === "taken" ? "observed" : outcome === "ignored" ? "cancelled" : "unknown";
    sending?.settled(settled);
    const what = request.kind === "approval" ? "approval" : "question";
    const title = this.deps.title;
    if (outcome === "ignored")
      this.deps.row(`${title} had already stopped waiting on that ${what}; your answer was not used.${request.kind === "approval" ? " The tool did not run." : ""}`, "error");
    else if (outcome === "unknown") this.deps.row(`${title} did not confirm it took your answer to its ${what}; check the thread before answering again.`, "error");
    else if (outcome === "lost") this.deps.row(`Relay lost track of ${title}'s question while entering your answer; answer what it asks next.`, "error");
    this.settle(request, outcome === "taken" && sending?.answered === true, sending === null ? undefined : settled);
  }

  private onApproval(frame: Frame, id: string): void {
    const parsed = Select.safeParse(frame);
    const approval = parsed.success ? parseApproval(parsed.data.title, parsed.data.options) : null;
    if (approval === null) {
      this.deps.row(`${this.deps.title} asked for an approval Relay couldn't read; denied`, "status");
      this.writeOrStop({ type: "extension_ui_response", id, value: DENY }, id);
      return;
    }
    const { approve, ...shown } = approval;
    const destructive = destructivePattern(approval.command);
    this.enqueue({
      id,
      kind: "approval",
      card: { id, ...shown, ...(destructive === null ? {} : { destructive }), requiresBiometric: true },
      approve,
      frame,
      sending: null,
    });
  }

  private onSelect(frame: Frame, id: string): void {
    const parsed = Select.safeParse(frame);
    if (!parsed.success) {
      this.refuse(id);
      return;
    }
    const { title, options, optionDetails, selectionMarker, checkedIndices, markableCount } = parsed.data;
    const { context, question: line } = splitTitle(title);
    const question = line.replace(SELECTED_PREFIX, "");
    const markable = selectionMarker === undefined ? options.length : Math.min(markableCount ?? options.length, options.length);
    const rows = options.slice(0, markable);
    const actions = options.slice(markable);
    // The ask tool's "Other" row is the last marked row; a plain select has none.
    const other = selectionMarker !== undefined && rows.at(-1) === OTHER_ROW ? rows.length - 1 : -1;
    const choices = rows.flatMap((label, index) => (index === other ? [] : [{ index, label }]));
    const option = ({ index, label }: { index: number; label: string }): AgentAskOption => {
      const description = optionDetails?.[index]?.description;
      return description === undefined || description === "" ? { label } : { label, description };
    };
    const labels = choices.map((choice) => choice.label);
    /** omp's re-sent list for this same field (same context, question and rows), parsed; null for anything else. */
    const samePrompt = (candidate: Frame): z.infer<typeof Select> | null => {
      const next = Select.safeParse(candidate);
      if (candidate["method"] !== "select" || !next.success) return null;
      const text = splitTitle(next.data.title);
      const same =
        text.context === context &&
        text.question.replace(SELECTED_PREFIX, "") === question &&
        next.data.selectionMarker === selectionMarker &&
        rows.every((row, index) => next.data.options[index] === row);
      return same ? next.data : null;
    };
    /** "Other" picked: omp asks for the text with an `input` titled like the field. */
    const otherText =
      (text: string): Step =>
      (candidate) => {
        const next = Input.safeParse(candidate);
        if (candidate["method"] !== "input" || !next.success) return null;
        const title = splitTitle(next.data.title);
        return title.context === context && title.question === question ? { value: text } : null;
      };
    const typed = (answer: AgentAskAnswer): string => {
      const text = answer.customInput?.trim() ?? "";
      if (text !== "" && other === -1) throw invalid("this question only takes one of its options");
      return text;
    };

    if (selectionMarker === "checkbox") {
      const [action] = actions;
      const done = action === undefined ? null : actions.length === 1 && action.endsWith(DONE_ROW) ? action : undefined;
      if (done === undefined) {
        this.refuse(id);
        return;
      }
      const checked = new Set((checkedIndices ?? []).filter((index) => index < rows.length));
      const named = choices.filter((choice) => checked.has(choice.index)).map((choice) => choice.label);
      const note = checked.size === 0 ? undefined : `Checked now: ${[...named, ...(checked.has(other) ? ["your own answer"] : [])].join(", ")}`;
      const header = joined(context, note);
      this.enqueue({
        id,
        frame,
        kind: "ask",
        card: { id, questions: [{ id, question: question === "" ? "Choose any" : question, ...(header === undefined ? {} : { header }), options: choices.map(option), multi: true }] },
        sending: null,
        plan: (results) => {
          const answer = single(results, id);
          offered(answer, labels);
          const text = typed(answer);
          const target = new Set(choices.filter((choice) => answer.selectedOptions.includes(choice.label)).map((choice) => choice.index));
          // Each reply toggles one row; omp re-sends the list, whose checked rows must be the ones expected by then.
          const state = new Set(checked);
          const steps: Step[] = [];
          const toggle = (row: number, label: string): void => {
            const before = new Set(state);
            steps.push(
              steps.length === 0
                ? value(label)
                : (frame) => {
                    const next = samePrompt(frame);
                    return next !== null && sameSet(next.checkedIndices ?? [], before) ? { value: label } : null;
                  },
            );
            if (state.has(row)) state.delete(row);
            else state.add(row);
          };
          for (const choice of choices) if (checked.has(choice.index) !== target.has(choice.index)) toggle(choice.index, choice.label);
          if (other !== -1 && checked.has(other)) toggle(other, OTHER_ROW); // a checked "Other" is cleared: its old text is unknown here
          if (text !== "") {
            toggle(other, OTHER_ROW);
            steps.push(otherText(text));
          }
          const final = new Set(state);
          if (steps.length === 0) {
            // Nothing to change: finish now, where omp offers its finish row (a required field with nothing checked has none).
            if (done === null) throw invalid("this question needs at least one choice");
            return [value(done)];
          }
          // The finish row follows the marked rows.
          steps.push((frame) => {
            const next = samePrompt(frame);
            const row = next?.options[rows.length];
            return next !== null && sameSet(next.checkedIndices ?? [], final) && row?.endsWith(DONE_ROW) === true ? { value: row } : null;
          });
          return steps;
        },
      });
      return;
    }

    if (actions.length > 0 || choices.length === 0) {
      this.refuse(id);
      return;
    }
    const header = context === "" ? undefined : context;
    this.enqueue({
      id,
      frame,
      kind: "ask",
      card: { id, questions: [{ id, question: question === "" ? "Choose one" : question, ...(header === undefined ? {} : { header }), options: choices.map(option) }] },
      sending: null,
      plan: (results) => {
        const answer = single(results, id);
        const text = typed(answer);
        // A single choice is one option or typed text, never both (omp's select returns one row).
        if (text !== "") {
          if (answer.selectedOptions.length > 0) throw invalid("this question takes one option or a typed answer, not both");
          return [value(OTHER_ROW), otherText(text)];
        }
        return [value(chosen(answer, labels))];
      },
    });
  }

  /**
   * An extension's whole `ui.askDialog` as one card. The answer goes back as `{answers}` in omp's
   * question order, held to omp's own rules (`omp://rpc.md`): offered labels without duplicates, a
   * multi-select may be empty, a single-select takes at most one option and never an option and
   * typed text together. A bad answer writes nothing and the card stays open.
   */
  private onAskDialog(frame: Frame, id: string): void {
    const parsed = AskDialog.safeParse(frame);
    if (!parsed.success) {
      this.refuse(id);
      return;
    }
    const questions: AgentAskQuestion[] = parsed.data.questions;
    this.enqueue({
      id,
      frame,
      kind: "ask",
      card: { id, questions },
      sending: null,
      plan: (results) => {
        if (results.length !== questions.length) throw invalid(`answer all ${String(questions.length)} questions`);
        const answers = questions.map((question) => {
          const answer = results.find((result) => result.id === question.id);
          if (answer === undefined) throw invalid(`question ${question.id} has no answer`);
          offered(answer, question.options.map((option) => option.label));
          const custom = answer.customInput?.trim() ?? "";
          if (question.multi !== true && (answer.selectedOptions.length > 1 || (answer.selectedOptions.length > 0 && custom !== "")))
            throw invalid(`question ${question.id} takes one option or a typed answer, not both`);
          return { id: question.id, selectedOptions: answer.selectedOptions, ...(custom === "" ? {} : { customInput: custom }) };
        });
        return [() => ({ answers })];
      },
    });
  }

  private onConfirm(frame: Frame, id: string): void {
    const parsed = Confirm.safeParse(frame);
    if (!parsed.success) {
      this.refuse(id);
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
      frame,
      sending: null,
      plan: (results) => {
        const confirmed = chosen(this.plain(results, id), [YES, NO]) === YES;
        return [() => ({ confirmed })];
      },
    });
  }

  /** `input` (nothing preset; the placeholder is only a hint) and `editor` (the prefill is the preset). */
  private onText(frame: Frame, id: string, method: "input" | "editor"): void {
    const parsed = (method === "input" ? Input : Editor).safeParse(frame);
    if (!parsed.success || ("secret" in parsed.data && parsed.data.secret === true)) {
      // A secret would pass through the card as plain text.
      this.refuse(id);
      return;
    }
    const data = parsed.data;
    const preset = "prefill" in data ? (data.prefill ?? "") : "";
    const hint = "placeholder" in data ? data.placeholder : undefined;
    const label = presetLabel(preset);
    const { context, question } = splitTitle(data.title);
    const header = joined(context, hint);
    this.enqueue({
      id,
      kind: "ask",
      card: {
        id,
        questions: [
          {
            id,
            question: question === "" ? (method === "editor" ? "Edit" : "Answer") : question,
            ...(header === undefined ? {} : { header }),
            options: [{ label }],
            ...(preset === "" ? {} : { recommended: 0 }),
          },
        ],
      },
      frame,
      sending: null,
      plan: (results) => {
        const answer = single(results, id);
        if (answer.customInput !== undefined && answer.customInput !== "") return [value(answer.customInput)];
        return [value(chosen(answer, [label]) === label ? preset : "")];
      },
    });
  }

  /** A choice answer: one option label, no typed text (omp's confirm only returns yes or no). */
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

  /** `outcome`: how omp handled the answer a device wrote to it; absent when none was written. */
  private settle(request: OpenRequest, answered: boolean, outcome?: AnswerOutcome): void {
    const index = this.open.indexOf(request);
    if (index === -1) return;
    this.open.splice(index, 1);
    if (this.exposed[request.kind] === request.id) {
      this.exposed[request.kind] = null;
      this.resolved(request, answered, outcome);
    }
    this.promote(request.kind);
  }

  private resolved(request: OpenRequest, answered: boolean, outcome?: AnswerOutcome): void {
    const told = outcome === undefined ? {} : { outcome };
    if (request.kind === "ask") this.deps.changed({ kind: "ask.resolved", id: request.id, answered, ...told });
    else this.deps.changed({ kind: "approval.resolved", id: request.id, ...told });
  }

  /** Writes `frame`; a dead stdin dismisses everything with "<Name> stopped". False when nothing was written. */
  private writeOrStop(frame: Frame, id: string): boolean {
    try {
      this.deps.write(frame);
      return true;
    } catch (error) {
      this.deps.log(`write for ui request ${id} failed: ${String(error)}`);
      this.dismissAll(`${this.deps.title} stopped`);
      return false;
    }
  }

  private cancelOnOmp(id: string): void {
    this.writeOrStop({ type: "extension_ui_response", id, cancelled: true }, id);
  }

  private refuse(id: string): void {
    this.deps.row(`${this.deps.title} asked something Relay can't show; cancelled`, "status");
    this.cancelOnOmp(id);
  }
}
