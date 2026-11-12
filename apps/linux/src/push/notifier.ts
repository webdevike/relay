// Pushes a notification to every registered phone when a session starts waiting on the user
// (`waiting`, i.e. a blocking ask, or `needs_permission`), then one reminder after REMINDER_MS if it
// is still waiting. A phone looking at that session right now is skipped; it has the live card.
// Delivery goes through Expo's push service, which holds the APNs key. Drops never push.

import { untagged, type AgentSession, type AgentStatus } from "@relay/protocol";
import type { SessionClock } from "../session";
import { splitThreadKey } from "../accounts/household";
import type { PushTokenSource } from "./token-store";

export const REMINDER_MS = 30 * 60_000;

/**
 * Tap routing on the phone: a session opens the inbox card, a drop opens the Drops list, an
 * inbox push carries what the phone needs to answer it (`InboxPushData`) or, for a withdraw, the id
 * of the notification to remove, an assistant reply opens that agent's thread, and a canvas invitation opens that board's room.
 */
export type PushData =
  | { readonly sessionId: string }
  | { readonly dropId: string }
  | { readonly id: string; readonly kind: string; readonly sessionId?: string }
  | { readonly withdraw: string }
  | { readonly assistant: true; readonly agent: string }
  | { readonly meeting: string }
  | { readonly canvas: string };

export interface PushMessage {
  readonly to: string;
  /** Absent on a silent push. */
  readonly title?: string;
  readonly body?: string;
  readonly data: PushData;
  /** iOS interruption level; `time-sensitive` breaks through Focus (needs the app's entitlement). */
  readonly interruptionLevel?: "passive" | "active" | "time-sensitive";
  /** The notification category whose actions the phone registered. */
  readonly categoryId?: string;
  /** iOS groups notifications with the same thread id into one stack (`aps.thread-id`). */
  readonly threadId?: string;
  /** Hands the notification to the app's Notification Service Extension first (`mutable-content`). */
  readonly mutableContent?: boolean;
  /** Wakes the app in the background (a silent push the app handles without showing). */
  readonly contentAvailable?: boolean;
  /** `null` for no sound; the sender defaults to the system sound. */
  readonly sound?: string | null;
}

export type PushOutcome =
  | { readonly ok: true }
  | { readonly ok: false; readonly error: string; readonly unregistered: boolean };

/** One HTTP round trip to the push service; outcomes line up with `messages`. */
export interface PushSender {
  send(messages: readonly PushMessage[]): Promise<readonly PushOutcome[]>;
}

export interface NotifierDeps {
  readonly tokens: PushTokenSource & { unregister(deviceId: string): void };
  readonly sender: PushSender;
  /** Whether `deviceId` has this session open on screen right now. */
  readonly isViewing: (deviceId: string, sessionId: string) => boolean;
  /** True while the escalation engine is connected and owns what reaches the phone. */
  readonly suppressed?: () => boolean;
  /** Whether device `deviceId` may hear of `session` (a household member's devices: only their own sessions); absent: every device. */
  readonly reaches?: (deviceId: string, session: AgentSession) => boolean;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
}

interface Tracked {
  session: AgentSession;
  cancelReminder: (() => void) | null;
}

function waitsOnUser(status: AgentStatus): boolean {
  return status === "waiting" || status === "needs_permission";
}

export class AttentionNotifier {
  private readonly tracked = new Map<string, Tracked>();

  constructor(private readonly deps: NotifierDeps) {}

  /** Baseline without notifying: sessions already waiting when the host starts are not news. */
  seed(sessions: readonly AgentSession[]): void {
    for (const session of sessions) this.tracked.set(session.id, { session, cancelReminder: null });
  }

  /** The current session list after any change; diffs against the last call. */
  observe(sessions: readonly AgentSession[]): void {
    const seen = new Set<string>();
    for (const session of sessions) {
      seen.add(session.id);
      const entry = this.tracked.get(session.id);
      const was = entry === undefined ? false : waitsOnUser(entry.session.status);
      const now = waitsOnUser(session.status);
      if (entry === undefined) {
        this.tracked.set(session.id, { session, cancelReminder: null });
      } else {
        entry.session = session;
      }
      if (now && !was) {
        this.notify(session.id, false);
      } else if (!now && was) {
        this.stopReminder(session.id);
      }
    }
    for (const id of this.tracked.keys()) {
      if (seen.has(id)) continue;
      this.stopReminder(id);
      this.tracked.delete(id);
    }
  }

  private notify(sessionId: string, reminder: boolean): void {
    const entry = this.tracked.get(sessionId);
    if (entry === undefined || !waitsOnUser(entry.session.status)) return;
    const session = entry.session;
    entry.cancelReminder?.();
    entry.cancelReminder = reminder
      ? null
      : this.deps.clock.after(REMINDER_MS, () => {
          this.notify(sessionId, true);
        });

    const name = reminder ? `${session.title} is still waiting` : session.title;
    // An assistant's own session is titled with its name; anything else says what kind of run it is.
    const title =
      session.kind === "assistant"
        ? name
        : `${session.kind === "job" ? "Job" : "Session"} · ${name}`;
    // The body is display: a session's activity line never shows a client's surface tag.
    const body =
      session.status === "needs_permission"
        ? `Needs permission${session.statusDetail === undefined ? "" : `: ${session.statusDetail}`}`
        : untagged(session.lastActivity);
    // Phones that muted the assistant this run belongs to (its own thread, or one it started) get nothing.
    this.send(
      { title, body, data: { sessionId: session.id }, threadId: `session:${session.id}` },
      (deviceId) => this.deps.isViewing(deviceId, session.id) || this.deps.reaches?.(deviceId, session) === false,
      session.assistant === undefined ? session.owner : splitThreadKey(session.assistant).agent,
    );
  }

  private send(message: Omit<PushMessage, "to">, skip: (deviceId: string) => boolean, assistant?: string): void {
    // EvaOS applies the away, 45 s, quiet hours, habit break and rate-limit rules and sends what passes
    // as `inbox.item`; pushing here too would ping Isaac while he sits at the Mac.
    if (this.deps.suppressed?.() === true) return;
    const recipients: { deviceId: string; token: string }[] = [];
    for (const [deviceId, token] of this.deps.tokens.tokens(assistant)) {
      if (skip(deviceId)) continue;
      recipients.push({ deviceId, token });
    }
    if (recipients.length === 0) return;
    const messages = recipients.map((recipient) => ({ ...message, to: recipient.token }));
    void this.deps.sender.send(messages).then(
      (outcomes) => {
        outcomes.forEach((outcome, index) => {
          if (outcome.ok) return;
          const recipient = recipients[index];
          if (recipient === undefined) return;
          this.deps.log(`push to ${recipient.deviceId} failed: ${outcome.error}`);
          if (outcome.unregistered) this.deps.tokens.unregister(recipient.deviceId);
        });
      },
      (error: unknown) => {
        this.deps.log(`push failed: ${error instanceof Error ? error.message : String(error)}`);
      },
    );
  }

  private stopReminder(sessionId: string): void {
    const entry = this.tracked.get(sessionId);
    if (entry === undefined) return;
    entry.cancelReminder?.();
    entry.cancelReminder = null;
  }
}
