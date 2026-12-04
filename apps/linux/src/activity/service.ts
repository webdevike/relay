// The activity list: one place where the host gathers what agents are running (helpers from the
// artifacts, sessions from the omp bridge, harnesses from `herdr agent list`, canvas rooms), merges
// it with what it said before (`mergeActivity`), attaches estimates (`eta`) and pushes
// `activity.snapshot` to every device when it changes. Every client draws this list, so the Mini and the MacBook always agree.
import { mergeActivity, type ActivityItem, type ActivityKind, type AgentSession, type Artifact, type CanvasRoomInfo, type ServerMessage } from "@relay/protocol";
import type { HerdrAgent, HerdrAgentList } from "../agents/herdr";
import type { AgentProviderChange } from "../seams";
import type { SessionClock } from "../session";
import { readRun, runFailure, runOfTranscript } from "../callme/work";
import { canvasItems, harnessItems, helperItems, sessionItems } from "./sources";

/** Changes arriving together are read once. */
export const ACTIVITY_SETTLE_MS = 250;
/** herdr and the transcripts on disk have no events: they are looked at this often. */
export const ACTIVITY_POLL_MS = 10_000;

export interface ActivityServiceDeps {
  readonly sessions: () => readonly AgentSession[];
  /** What a session blocked on Isaac asks him (its pending ask or approval); null when there is none. */
  readonly question: (sessionId: string) => string | null;
  readonly helpers: () => { thread: string; item: Artifact }[];
  /** `herdr agent list`; rejects when herdr is missing or down. */
  readonly harnesses: () => Promise<HerdrAgentList>;
  readonly rooms: () => CanvasRoomInfo[];
  /** What a live room's agent has spent, in dollars. */
  readonly roomCost: (slug: string) => number | undefined;
  readonly broadcast: (message: ServerMessage) => void;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
  /** Attaches how long each working session and helper has left (`EtaService.annotate`). */
  readonly eta?: (items: readonly ActivityItem[]) => Promise<ActivityItem[]>;
  /**
   * Eva's agent-session run records (`callme/work.ts` `runsDir`); null or absent without an agent
   * home. A worker session whose run failed, timed out or was stopped then ends "failed", not "done".
   */
  readonly runs?: string | null;
}

/** What a client session and the server need of the activity list. */
export interface ActivityRelaying {
  /** Pushes the current list to every device. */
  get(): void;
  /** Something a source reports may have changed: read it soon. */
  poke(): void;
  observe(change: AgentProviderChange): void;
}

export class ActivityService implements ActivityRelaying {
  private items: ActivityItem[] = [];
  private pushed = "";
  private settle: (() => void) | null = null;
  private tick: (() => void) | null = null;
  private reading = false;
  private again = false;
  private harnesses: HerdrAgent[] | null = null;
  private harnessesAt = 0;
  /** Panes without an agent already logged, so each is logged once and not on every poll. */
  private skippedPanes = new Set<string>();
  /** The last herdr failure logged; the same failure again is not logged. */
  private herdrFailure = "";
  /** Worker sessions (`RELAY_OWNER`) seen working, by item id: the transcript their run record names. */
  private workers = new Map<string, string>();
  /** Ended worker items whose run record still said running, by item id: run id and transcript, read again each pass. */
  private unsettled = new Map<string, { run: string; file: string }>();

  constructor(private readonly deps: ActivityServiceDeps) {}

  /** Starts the poll that notices what has no event: harness panes and helper transcripts. */
  start(): void {
    if (this.tick !== null) return;
    const loop = (): void => {
      this.tick = this.deps.clock.after(ACTIVITY_POLL_MS, () => {
        this.tick = null;
        this.poke();
        loop();
      });
    };
    loop();
    this.poke();
  }

  stop(): void {
    this.tick?.();
    this.tick = null;
    this.settle?.();
    this.settle = null;
  }

  get(): void {
    void this.read(true);
  }

  poke(): void {
    if (this.settle !== null) return;
    this.settle = this.deps.clock.after(ACTIVITY_SETTLE_MS, () => {
      this.settle = null;
      void this.read(false);
    });
  }

  observe(change: AgentProviderChange): void {
    if (change.kind === "sessions" || change.kind === "ask" || change.kind === "ask.resolved" || change.kind === "approval" || change.kind === "approval.resolved") this.poke();
  }

  /** The list as last built (tests, and a device that joins). */
  snapshot(): readonly ActivityItem[] {
    return this.items;
  }

  private async read(force: boolean): Promise<void> {
    if (this.reading) {
      this.again = true;
      return;
    }
    this.reading = true;
    try {
      const now = this.deps.clock.now();
      const answered = new Set<ActivityKind>(["helper", "session", "canvas"]);
      if (this.harnesses === null || now - this.harnessesAt >= ACTIVITY_POLL_MS / 2) {
        try {
          const list = await this.deps.harnesses();
          this.harnesses = list.agents;
          this.harnessesAt = this.deps.clock.now();
          this.herdrFailure = "";
          const fresh = list.skipped.filter((pane) => !this.skippedPanes.has(pane));
          this.skippedPanes = new Set(list.skipped);
          if (fresh.length > 0) this.deps.log(`activity: herdr panes with no agent left out: ${fresh.join(", ")}`);
        } catch (error) {
          this.harnesses = null;
          const failure = error instanceof Error ? error.message : String(error);
          if (failure !== this.herdrFailure) this.deps.log(`activity: herdr agent list failed: ${failure}`);
          this.herdrFailure = failure;
        }
      }
      if (this.harnesses !== null) answered.add("harness");
      const at = this.deps.clock.now();
      const sessions = this.deps.sessions();
      const sourced = [
        ...helperItems(this.deps.helpers(), at),
        ...sessionItems(sessions, this.deps.question),
        ...harnessItems(this.harnesses ?? [], at),
        ...canvasItems(this.deps.rooms(), this.deps.roomCost),
      ];
      const found = this.deps.eta === undefined ? sourced : await this.deps.eta(sourced);
      this.items = this.runEnds(mergeActivity(this.items, found, answered, at), sessions);
      const key = JSON.stringify(this.items);
      if (force || key !== this.pushed) {
        this.pushed = key;
        this.deps.broadcast({ t: "activity.snapshot", items: this.items });
      }
    } finally {
      this.reading = false;
      if (this.again) {
        this.again = false;
        this.poke();
      }
    }
  }

  /**
   * The merge ends a worker session's item "done" once the session stops working. When that session
   * was an agent-session run's current transcript and the run failed, timed out or was stopped, the
   * item ends "failed" with what the record says. A record still running when the session stopped
   * (the supervisor writes it just after) is read again on later passes until it settles; a run
   * that moved on to another transcript (a rotation) leaves the old item done.
   */
  private runEnds(items: ActivityItem[], sessions: readonly AgentSession[]): ActivityItem[] {
    const dir = this.deps.runs;
    if (dir === undefined || dir === null) return items;
    const byId = new Map(items.map((item, index) => [item.id, index]));
    for (const [id, file] of this.workers) {
      const index = byId.get(id);
      const status = index === undefined ? undefined : items[index]!.status;
      if (status === "working" || status === "waiting") continue;
      this.workers.delete(id);
      const run = index === undefined ? null : runOfTranscript(dir, file);
      if (run !== null) this.unsettled.set(id, { run: run.id, file });
    }
    for (const session of sessions) {
      const id = `session:${session.id}`;
      const index = byId.get(id);
      const status = index === undefined ? undefined : items[index]!.status;
      if (session.owner === undefined || session.sessionFile === undefined || (status !== "working" && status !== "waiting")) continue;
      this.workers.set(id, session.sessionFile);
      this.unsettled.delete(id);
    }
    if (this.unsettled.size === 0) return items;
    const out = [...items];
    for (const [id, { run: runId, file }] of this.unsettled) {
      const index = byId.get(id);
      const run = index === undefined || out[index]!.status !== "done" ? null : readRun(dir, runId);
      if (run !== null && run.sessionFile === file && (run.state === "running" || run.state === "starting")) continue;
      this.unsettled.delete(id);
      const failure = run === null || run.sessionFile !== file ? null : runFailure(run);
      if (failure === null) continue;
      out[index!] = { ...out[index!]!, status: "failed", intent: failure };
      this.deps.log(`activity: ${id} ended failed (run ${runId} ${run!.state})`);
    }
    return out;
  }
}
