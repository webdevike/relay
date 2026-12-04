// The activity list: one place where the host gathers what agents are running (helpers from the
// artifacts, sessions from the omp bridge, harnesses from `herdr agent list`, canvas rooms), merges
// it with what it said before (`mergeActivity`), attaches estimates (`eta`) and pushes
// `activity.snapshot` to every device when it changes. Every client draws this list, so the Mini and the MacBook always agree.
import { mergeActivity, type ActivityItem, type ActivityKind, type AgentSession, type Artifact, type CanvasRoomInfo, type ServerMessage } from "@relay/protocol";
import type { HerdrAgent, HerdrAgentList } from "../agents/herdr";
import type { AgentProviderChange } from "../seams";
import type { SessionClock } from "../session";
import { readRun, runFailure, runOfTranscript, type RunRecord } from "../callme/work";
import { canvasItems, harnessItems, helperItems, sessionItems } from "./sources";

/** Changes arriving together are read once. */
export const ACTIVITY_SETTLE_MS = 250;
/** herdr and the transcripts on disk have no events: they are looked at this often. */
export const ACTIVITY_POLL_MS = 10_000;
/** A worker transcript no run record named is looked up again after this long. */
const RUN_LOOKUP_MS = 60_000;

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
   * home. A run's worker sessions are then one item that ends with the run (`runFound`).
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
  /** Worker transcripts looked up in the run records: the run's id, or null (looked up again after RUN_LOOKUP_MS). */
  private runOf = new Map<string, { run: string | null; at: number }>();
  /** Agent-session runs on the list, by run id: the item of their live session, and those of the sessions they rotated away from. */
  private runs = new Map<string, { item: string; retired: string[] }>();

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
      const runs = this.runFound(found, sessions, at);
      this.items = this.runEnds(mergeActivity(this.items, runs.found, answered, at), runs.records);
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
   * An agent-session run is one item from its start to its end, whatever turns, checkpoints and
   * rotations it takes (Isaac, 2026-12-04: a run's chip read done with a fresh clock after its
   * checkpoint turn). The item is its live session's, started when the run started and titled as the
   * run; between turns, while the session is idle (a checkpoint, the gap before a rotation's fresh
   * session), it stays working; a session the run rotated away from leaves the list (`runEnds`).
   * Returns `found` with those items, and the records read for `runEnds`.
   */
  private runFound(found: readonly ActivityItem[], sessions: readonly AgentSession[], now: number): { found: readonly ActivityItem[]; records: Map<string, RunRecord> } {
    const records = new Map<string, RunRecord>();
    const dir = this.deps.runs;
    if (dir === undefined || dir === null) return { found, records };
    const listed = new Set(found.map((item) => item.id));
    const files = new Set<string>();
    for (const session of sessions) {
      if (session.owner === undefined || session.sessionFile === undefined) continue;
      files.add(session.sessionFile);
      const id = `session:${session.id}`;
      if (!listed.has(id)) continue;
      const run = this.runOfFile(dir, session.sessionFile, now);
      if (run === null) continue;
      const tracked = this.runs.get(run);
      if (tracked === undefined) this.runs.set(run, { item: id, retired: [] });
      else if (tracked.item !== id) this.runs.set(run, { item: id, retired: [...tracked.retired, tracked.item] });
    }
    for (const file of this.runOf.keys()) if (!files.has(file)) this.runOf.delete(file);
    if (this.runs.size === 0) return { found, records };
    const before = new Map(this.items.map((item) => [item.id, item]));
    const out = [...found];
    const index = new Map(out.map((item, at) => [item.id, { item, at }]));
    for (const [id, tracked] of this.runs) {
      const run = readRun(dir, id);
      if (run === null) {
        this.runs.delete(id);
        continue;
      }
      records.set(id, run);
      const started = Date.parse(run.startedAt ?? "");
      const own = { title: run.title, ...(Number.isNaN(started) ? {} : { startedAt: started }) };
      const listed = index.get(tracked.item);
      const was = before.get(tracked.item);
      const running = run.state === "running" || run.state === "starting";
      if (listed !== undefined) out[listed.at] = { ...listed.item, ...own };
      else if (running && (was?.status === "working" || was?.status === "waiting")) out.push({ ...was, ...own, status: "working" });
    }
    return { found: out, records };
  }

  /**
   * After the merge: a run's item ends once its record does, done, or failed with what the record
   * says when the run failed, timed out or was stopped; until then a record still running holds it.
   * The items of sessions a run rotated away from leave the list.
   */
  private runEnds(items: ActivityItem[], records: ReadonlyMap<string, RunRecord>): ActivityItem[] {
    if (this.runs.size === 0) return items;
    const retired = new Set<string>();
    const out = [...items];
    for (const [id, tracked] of this.runs) {
      for (const old of tracked.retired) retired.add(old);
      const run = records.get(id);
      const at = out.findIndex((item) => item.id === tracked.item);
      const item = out[at];
      if (run === undefined || item === undefined) {
        this.runs.delete(id);
        continue;
      }
      if (run.state === "running" || run.state === "starting" || item.status === "working" || item.status === "waiting") continue;
      this.runs.delete(id);
      const failure = runFailure(run);
      if (failure === null) continue;
      out[at] = { ...item, status: "failed", intent: failure };
      this.deps.log(`activity: ${tracked.item} ended failed (run ${id} ${run.state})`);
    }
    return retired.size === 0 ? out : out.filter((item) => !retired.has(item.id));
  }

  /** The run whose transcript `file` is: a run already listed first (a rotation's fresh session), else from the records. */
  private runOfFile(dir: string, file: string, now: number): string | null {
    const known = this.runOf.get(file);
    if (known !== undefined && known.run !== null) return known.run;
    for (const id of this.runs.keys()) {
      if (readRun(dir, id)?.sessionFile !== file) continue;
      this.runOf.set(file, { run: id, at: now });
      return id;
    }
    if (known !== undefined && now - known.at < RUN_LOOKUP_MS) return null;
    const run = runOfTranscript(dir, file)?.id ?? null;
    this.runOf.set(file, { run, at: now });
    return run;
  }
}
