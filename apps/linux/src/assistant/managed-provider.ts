// The agent provider every client-facing path uses: the omp bridge, except that a session run by a
// managed lane's own child (`lane.ts`) takes its input and control over omp RPC through the lane:
// replies (slash commands included) as `prompt`, abort, model and thinking changes, ask and
// approval answers, `end` as a lane close. A herdr pane whose assistant is being flipped takes no
// input or control at all until the flip ends. Every other session, and everything that only reads
// (sessions, conversation, images, gate), goes to the bridge unchanged.

import type {
  AgentApproval,
  AgentAsk,
  AgentAskAnswer,
  AgentImage,
  AgentMessage,
  AgentOptions,
  AgentSession,
  ApprovalConfirmation,
  GateStatus,
} from "@relay/protocol";
import { AckFailure, type AgentConfigChange, type AgentProvider, type AgentProviderChange, type GateCommand } from "../seams";
import type { Lanes } from "./lane";

export class ManagedProvider implements AgentProvider {
  private listener: ((change: AgentProviderChange) => void) | null = null;

  constructor(
    private readonly bridge: AgentProvider,
    private readonly lanes: Lanes,
  ) {
    bridge.onChange = (change) => {
      this.lanes.observe(change);
      this.listener?.(change);
    };
  }

  /** Lanes' own changes (dialog cards of an own child) reach the transport the same way the bridge's do. */
  emit(change: AgentProviderChange): void {
    this.listener?.(change);
  }

  get id(): string {
    return this.bridge.id;
  }
  get isAvailable(): boolean {
    return this.bridge.isAvailable;
  }
  get sessions(): readonly AgentSession[] {
    return this.bridge.sessions;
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

  /** The flip of this pane's assistant is closing it: nothing may reach it meanwhile (`Lanes.sealedSession`). */
  private sealed(sessionId: string): void {
    if (this.lanes.sealedSession(sessionId))
      throw new AckFailure({ code: "agent_cannot_respond", message: "this assistant is switching over; nothing was sent. Try again in a minute." });
  }

  async reply(sessionId: string, text: string, submit: boolean, images?: readonly AgentImage[]): Promise<void> {
    this.sealed(sessionId);
    if (!this.lanes.owns(sessionId)) return this.bridge.reply(sessionId, text, submit, images);
    if (!submit) throw new AckFailure({ code: "invalid_command", message: "this assistant has no terminal editor; send the message instead" });
    return this.lanes.submitTo(sessionId, text, images);
  }

  async note(sessionId: string, text: string): Promise<boolean> {
    this.sealed(sessionId);
    return this.bridge.note(sessionId, text);
  }

  launch(
    prompt?: string,
    thinkingLevel?: string,
    profile?: "personal" | "work",
    resume?: string,
  ): Promise<{ readonly joined: Promise<string> }> {
    return this.bridge.launch(prompt, thinkingLevel, profile, resume);
  }

  async options(sessionId: string): Promise<AgentOptions | null> {
    return this.bridge.options(sessionId);
  }

  image(sessionId: string, id: string): Promise<AgentImage | null> {
    return this.bridge.image(sessionId, id);
  }

  async configure(change: AgentConfigChange): Promise<void> {
    this.sealed(change.sessionId);
    if (!this.lanes.owns(change.sessionId)) return this.bridge.configure(change);
    if (change.title !== undefined) await this.lanes.rpcTo(change.sessionId, { type: "set_session_name", name: change.title });
    if (change.model !== undefined)
      await this.lanes.rpcTo(change.sessionId, { type: "set_model", provider: change.model.provider, modelId: change.model.id });
    if (change.thinkingLevel !== undefined) await this.lanes.rpcTo(change.sessionId, { type: "set_thinking_level", level: change.thinkingLevel });
  }

  async abort(sessionId: string): Promise<void> {
    this.sealed(sessionId);
    if (!this.lanes.owns(sessionId)) return this.bridge.abort(sessionId);
    await this.lanes.rpcTo(sessionId, { type: "abort" });
  }

  async end(sessionId: string): Promise<void> {
    this.sealed(sessionId);
    if (!this.lanes.owns(sessionId)) return this.bridge.end(sessionId);
    return this.lanes.closeSession(sessionId);
  }

  async answerAsk(sessionId: string, askId: string, results: readonly AgentAskAnswer[]): Promise<void> {
    this.sealed(sessionId);
    if (!this.lanes.owns(sessionId)) return this.bridge.answerAsk(sessionId, askId, results);
    this.lanes.answerAsk(sessionId, askId, results);
  }

  async cancelAsk(sessionId: string, askId: string): Promise<void> {
    this.sealed(sessionId);
    if (!this.lanes.owns(sessionId)) return this.bridge.cancelAsk(sessionId, askId);
    this.lanes.cancelAsk(sessionId, askId);
  }

  pendingAsk(sessionId: string): AgentAsk | null {
    return this.lanes.owns(sessionId) ? this.lanes.pendingAsk(sessionId) : this.bridge.pendingAsk(sessionId);
  }

  async decideApproval(sessionId: string, approvalId: string, allow: boolean, confirmed?: ApprovalConfirmation): Promise<void> {
    this.sealed(sessionId);
    if (!this.lanes.owns(sessionId)) return this.bridge.decideApproval(sessionId, approvalId, allow, confirmed);
    this.lanes.decideApproval(sessionId, approvalId, allow, confirmed);
  }

  pendingApproval(sessionId: string): AgentApproval | null {
    return this.lanes.owns(sessionId) ? this.lanes.pendingApproval(sessionId) : this.bridge.pendingApproval(sessionId);
  }

  runGate(cmd: GateCommand): Promise<void> {
    return this.bridge.runGate(cmd);
  }
}
