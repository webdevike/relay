// The agent provider every client-facing path uses: the omp bridge, except that a session run by a
// managed lane's own child (`lane.ts`) takes its input and control over omp RPC through the lane:
// replies (slash commands included) as `prompt`, abort, model and thinking changes, ask and
// approval answers, `end` as a lane close. Every write to an assistant's session, own child or herdr
// pane, first passes the lanes' one mutation gate (`Lanes.admit`): refused with nothing sent while
// that assistant is flipped, backed out, closed, rolled over or sealed, and counted until it settles
// so a flip never closes a pane under a write already sent. Everything that only reads (sessions,
// conversation, images, gate) goes to the bridge unchanged.

import type {
  AgentApproval,
  AgentAsk,
  AgentAskAnswer,
  AgentImage,
  AgentMessage,
  AgentOptions,
  AgentSession,
  ApprovalConfirmation,
  CanvasEntry,
  GateStatus,
  GuestEntry,
} from "@relay/protocol";
import type { AnswerOutcome } from "../agents/omp-ui";
import { AckFailure, type AgentConfigChange, type AgentProvider, type AgentProviderChange, type GateCommand } from "../seams";
import type { Lanes } from "./lane";

const DIALOG_KINDS: ReadonlySet<AgentProviderChange["kind"]> = new Set(["ask", "ask.resolved", "approval", "approval.resolved"]);

/** What the host's bridge offers beyond `AgentProvider`: non-triggering chat rows and transcript lookups. */
export interface BridgeProvider extends AgentProvider {
  guest(sessionId: string, content: string, details: GuestEntry): Promise<boolean>;
  canvas(sessionId: string, content: string, details: CanvasEntry): Promise<boolean>;
  sessionFile(sessionId: string): string | null;
  sessionForFile(file: string): AgentSession | null;
}

export class ManagedProvider implements AgentProvider {
  private listener: ((change: AgentProviderChange) => void) | null = null;

  constructor(
    private readonly bridge: BridgeProvider,
    private readonly lanes: Lanes,
    private readonly log: (line: string) => void = () => undefined,
  ) {
    bridge.onChange = (change) => {
      // A lane's failure to follow its own files is that lane's (`Lanes.observe` contains it); the transport hears every change regardless.
      try {
        this.lanes.observe(change);
      } catch (error) {
        this.log(`managed lanes: a bridge change was not observed: ${error instanceof Error ? error.message : String(error)}`);
      }
      // An own child's dialogs have one producer, its lane (`omp-ui.ts`): the ask/approval mirrors its
      // relay-bridge extension also sends carry other ids no answer can reach, so they never become cards.
      if (DIALOG_KINDS.has(change.kind) && "sessionId" in change && this.lanes.owns(change.sessionId)) return;
      this.listener?.(change);
    };
  }

  /**
   * Lanes' own changes (dialog cards of an own child) reach the transport the same way the bridge's do.
   * A dialog card opening or closing also changes the session's status (`sessions`), so the push for
   * an off-screen phone fires on a managed dialog exactly as on a herdr one (`push/notifier.ts`).
   */
  emit(change: AgentProviderChange): void {
    this.listener?.(change);
    if (DIALOG_KINDS.has(change.kind)) this.listener?.({ kind: "sessions" });
  }

  get id(): string {
    return this.bridge.id;
  }
  get isAvailable(): boolean {
    return this.bridge.isAvailable;
  }
  /** The bridge's sessions; an own child's session blocked on its lane's dialog reads `needs_permission` or `waiting`, as a herdr one does. */
  get sessions(): readonly AgentSession[] {
    return this.bridge.sessions.map((session) => {
      if (!this.lanes.owns(session.id)) return session;
      const approval = this.lanes.pendingApproval(session.id);
      if (approval !== null) return { ...session, status: "needs_permission", statusDetail: approval.toolName };
      const ask = this.lanes.pendingAsk(session.id);
      if (ask !== null) return { ...session, status: "waiting", lastActivity: ask.questions[0]?.question ?? session.lastActivity };
      return session;
    });
  }
  get gate(): GateStatus | null {
    return this.bridge.gate;
  }
  get onChange(): ((change: AgentProviderChange) => void) | null {
    return this.listener;
  }
  set onChange(listener: ((change: AgentProviderChange) => void) | null) {
    this.listener = listener;
  }

  start(): void {
    this.bridge.start();
  }

  conversation(sessionId: string): Promise<AgentMessage[] | null> {
    return this.bridge.conversation(sessionId);
  }

  sessionFile(sessionId: string): string | null {
    return this.bridge.sessionFile(sessionId);
  }

  sessionForFile(file: string): AgentSession | null {
    return this.bridge.sessionForFile(file);
  }

  /** One write through the lanes' mutation gate: admitted (or refused with nothing sent), counted until it settles. */
  private async gated<T>(sessionId: string, what: string, write: () => Promise<T> | T): Promise<T> {
    const release = this.lanes.admit(sessionId, what);
    try {
      return await write();
    } finally {
      release();
    }
  }

  /**
   * An own child's dialog answer through the gate (Astra 7). The caller hears back once its first line
   * is written (sent); the admission is held until omp's handling of it settled (`AnswerOutcome`: every
   * later step of a checkbox walk and the read barrier), so a close, rollover or backout cannot fence
   * the lane between the steps of one answer. A refused answer writes nothing and releases at once.
   */
  private answering(sessionId: string, what: string, write: () => Promise<AnswerOutcome>): void {
    const release = this.lanes.admit(sessionId, what);
    let settled: Promise<AnswerOutcome>;
    try {
      settled = write();
    } catch (error) {
      release();
      throw error;
    }
    void settled.then((outcome) => {
      release();
      if (outcome !== "observed") this.log(`managed lanes: ${what} on ${sessionId} settled ${outcome}`);
    }, release);
  }

  async reply(sessionId: string, text: string, submit: boolean, images?: readonly AgentImage[]): Promise<void> {
    if (!this.lanes.owns(sessionId)) return this.gated(sessionId, "a message", () => this.bridge.reply(sessionId, text, submit, images));
    if (!submit) throw new AckFailure({ code: "invalid_command", message: "this assistant has no terminal editor; send the message instead" });
    // The lane's own input path: its actor admits and accounts for it (and refuses it while the lane is fenced).
    return this.lanes.submitTo(sessionId, text, images);
  }

  /** A quiet note: never a model turn, own child or not (the bridge extension inside the child writes it). */
  async note(sessionId: string, text: string): Promise<boolean> {
    return this.gated(sessionId, "a note", () => this.bridge.note(sessionId, text));
  }

  /** Another assistant's row in this chat (`relay-guest`); never a model turn. */
  async guest(sessionId: string, content: string, details: GuestEntry): Promise<boolean> {
    return this.gated(sessionId, "a guest row", () => this.bridge.guest(sessionId, content, details));
  }

  /** A live canvas row (`relay-canvas`); never a model turn. */
  async canvas(sessionId: string, content: string, details: CanvasEntry): Promise<boolean> {
    return this.gated(sessionId, "a canvas row", () => this.bridge.canvas(sessionId, content, details));
  }

  launch(
    prompt?: string,
    thinkingLevel?: string,
    profile?: "personal" | "work",
    resume?: string,
  ): Promise<{ readonly joined: Promise<string> }> {
    return this.bridge.launch(prompt, thinkingLevel, profile, resume);
  }

  /** An own child's command menu is what its slash input really does (`Lanes.skillsOf`), not the extension's TUI command list. */
  async options(sessionId: string): Promise<AgentOptions | null> {
    const options = await this.bridge.options(sessionId);
    const skills = this.lanes.skillsOf(sessionId);
    if (skills === null) return options;
    return { models: options?.models ?? [], skills };
  }

  image(sessionId: string, id: string): Promise<AgentImage | null> {
    return this.bridge.image(sessionId, id);
  }

  async configure(change: AgentConfigChange): Promise<void> {
    const sessionId = change.sessionId;
    return this.gated(sessionId, "a settings change", async () => {
      if (change.model !== undefined) this.lanes.assertModelBoundary(sessionId);
      if (!this.lanes.owns(sessionId)) return this.bridge.configure(change);
      // Model first: no await between the ownership check and the owner write.
      if (change.model !== undefined) await this.lanes.rpcTo(sessionId, { type: "set_model", provider: change.model.provider, modelId: change.model.id });
      if (change.title !== undefined) await this.lanes.rpcTo(sessionId, { type: "set_session_name", name: change.title });
      if (change.thinkingLevel !== undefined) await this.lanes.rpcTo(sessionId, { type: "set_thinking_level", level: change.thinkingLevel });
    });
  }

  async abort(sessionId: string): Promise<void> {
    return this.gated(sessionId, "a stop", async () => {
      if (!this.lanes.owns(sessionId)) return this.bridge.abort(sessionId);
      await this.lanes.rpcTo(sessionId, { type: "abort" });
    });
  }

  async end(sessionId: string): Promise<void> {
    // An own child's end is the lane's close, which fences the lane itself (and waits for admitted writes).
    if (this.lanes.owns(sessionId)) return this.lanes.closeSession(sessionId);
    return this.gated(sessionId, "an end", () => this.bridge.end(sessionId));
  }

  async answerAsk(sessionId: string, askId: string, results: readonly AgentAskAnswer[]): Promise<void> {
    if (!this.lanes.owns(sessionId)) return this.gated(sessionId, "an answer", () => this.bridge.answerAsk(sessionId, askId, results));
    this.answering(sessionId, "an answer", () => this.lanes.answerAsk(sessionId, askId, results));
  }

  async cancelAsk(sessionId: string, askId: string): Promise<void> {
    if (!this.lanes.owns(sessionId)) return this.gated(sessionId, "a cancel", () => this.bridge.cancelAsk(sessionId, askId));
    this.answering(sessionId, "a cancel", () => this.lanes.cancelAsk(sessionId, askId));
  }

  pendingAsk(sessionId: string): AgentAsk | null {
    return this.lanes.owns(sessionId) ? this.lanes.pendingAsk(sessionId) : this.bridge.pendingAsk(sessionId);
  }

  async decideApproval(sessionId: string, approvalId: string, allow: boolean, confirmed?: ApprovalConfirmation): Promise<void> {
    if (!this.lanes.owns(sessionId)) return this.gated(sessionId, "an approval", () => this.bridge.decideApproval(sessionId, approvalId, allow, confirmed));
    this.answering(sessionId, "an approval", () => this.lanes.decideApproval(sessionId, approvalId, allow, confirmed));
  }

  pendingApproval(sessionId: string): AgentApproval | null {
    return this.lanes.owns(sessionId) ? this.lanes.pendingApproval(sessionId) : this.bridge.pendingApproval(sessionId);
  }

  runGate(cmd: GateCommand): Promise<void> {
    return this.bridge.runGate(cmd);
  }
}
