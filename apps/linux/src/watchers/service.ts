// Runs the watchers in watchers.json on their schedules. A run hands the watcher's assistant
// `[Watcher <id>] <prompt>` the way `POST /assistant/say` does (a line from its background jobs);
// the assistant records what it found with its own tools, the host only that a run happened.
//
// Schedule: a watcher that never ran runs `FIRST_RUN_DELAY_MS` after the host starts, then every
// `every` from the start of its last run. The last run is kept in `<configDir>/watchers/state.json`
// (written when a run starts), so a restart never runs a watcher early; one that came due while
// the host was down runs `FIRST_RUN_DELAY_MS` after the start. Each run appends one line to
// `<configDir>/watchers/runs.jsonl`: `{ watcher, startedAt, finishedAt, outcome, error? }`, no
// content.

import { appendFileSync, existsSync, mkdirSync, readFileSync, renameSync, statSync, unwatchFile, watchFile, writeFileSync } from "node:fs";
import { join } from "node:path";
import { z } from "zod";
import { relayMetrics } from "../metrics/relay";
import { AckFailure } from "../seams";
import type { SessionClock } from "../session";
import { loadWatchers, type WatcherConfig } from "./config";

/** How long after the host starts a watcher that is due (or never ran) runs: the assistants come up first. */
export const FIRST_RUN_DELAY_MS = 2 * 60_000;
/** The longest single timer: a far-off run is re-checked at least this often. */
const MAX_TIMER_MS = 60 * 60_000;
/** Past this size the run log keeps only its newest `KEEP_RUNS` lines. */
const MAX_RUNS_BYTES = 1024 * 1024;
const KEEP_RUNS = 2000;

const StateFile = z.record(z.string(), z.object({ lastRun: z.number().int().nonnegative() }));
type StateFile = z.infer<typeof StateFile>;

export interface WatcherRun {
  readonly watcher: string;
  readonly startedAt: number;
  readonly finishedAt: number;
  readonly outcome: "ok" | "failed";
  /** An error code (`agent_not_found`, `agent_launch_failed`...), never a message. */
  readonly error?: string;
}

export interface WatcherListing {
  readonly id: string;
  readonly agent: string;
  /** Whose thread of the assistant gets the line; absent: the owner's. */
  readonly member?: string;
  readonly every: string;
  readonly enabled: boolean;
  readonly running: boolean;
  readonly lastRun: number | null;
  /** When the next scheduled run is due; null while it runs or when it is disabled. */
  readonly nextRun: number | null;
}

export interface WatcherServiceDeps {
  /** watchers.json. */
  readonly configPath: string;
  /** `<configDir>/watchers`: state.json and runs.jsonl. */
  readonly dir: string;
  /** Hands `text` to assistant `agent` (household member `member`'s thread; null: the owner's) as a background-jobs line; rejects when it was not delivered. */
  readonly deliver: (agent: string, text: string, member: string | null) => Promise<void>;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
}

export class WatcherBusy extends Error {}
export class WatcherNotFound extends Error {}

export class WatcherService {
  private watchers: WatcherConfig[] = [];
  private state: StateFile = {};
  private readonly running = new Set<string>();
  /** Runs under way, so `settled` can wait for them. */
  private readonly inFlight = new Set<Promise<WatcherRun>>();
  private readonly startedAt: number;
  private cancel: (() => void) | null = null;
  private stopped = false;

  constructor(private readonly deps: WatcherServiceDeps) {
    this.startedAt = deps.clock.now();
  }

  /** Reads watchers.json and state.json and schedules every enabled watcher. */
  start(): void {
    this.state = this.readState();
    this.reload();
  }

  /** Re-reads watchers.json; an invalid file is logged and the watchers already loaded stay. */
  reload(): void {
    try {
      this.watchers = loadWatchers(this.deps.configPath);
    } catch (error) {
      this.deps.log(`watchers: ${error instanceof Error ? error.message : String(error)}; keeping the previous list`);
    }
    this.deps.log(`watchers: ${this.watchers.filter((watcher) => watcher.enabled).map((watcher) => `${watcher.id} every ${watcher.every}`).join(", ") || "none"}`);
    this.schedule();
  }

  /** Reloads whenever watchers.json changes (polled every few seconds); returns the stop function. */
  watch(): () => void {
    const listener = (): void => {
      this.reload();
    };
    watchFile(this.deps.configPath, { interval: 5000, persistent: false }, listener);
    return () => {
      unwatchFile(this.deps.configPath, listener);
    };
  }

  stop(): void {
    this.stopped = true;
    this.cancel?.();
    this.cancel = null;
  }

  list(): WatcherListing[] {
    return this.watchers.map((watcher) => ({
      id: watcher.id,
      agent: watcher.agent,
      ...(watcher.member === undefined ? {} : { member: watcher.member }),
      every: watcher.every,
      enabled: watcher.enabled,
      running: this.running.has(watcher.id),
      lastRun: this.state[watcher.id]?.lastRun ?? null,
      nextRun: watcher.enabled && !this.running.has(watcher.id) ? this.dueAt(watcher) : null,
    }));
  }

  /** Runs watcher `id` now, off schedule (its next run counts from this one). Throws `WatcherNotFound` or `WatcherBusy`. */
  run(id: string): Promise<WatcherRun> {
    const watcher = this.watchers.find((candidate) => candidate.id === id);
    if (watcher === undefined) return Promise.reject(new WatcherNotFound(`no watcher ${id}`));
    if (this.running.has(id)) return Promise.reject(new WatcherBusy(`watcher ${id} is already running`));
    return this.execute(watcher);
  }

  private dueAt(watcher: WatcherConfig): number {
    const first = this.startedAt + FIRST_RUN_DELAY_MS;
    const last = this.state[watcher.id]?.lastRun;
    return last === undefined ? first : Math.max(last + watcher.everyMs, first);
  }

  /** Resolves once every run under way has finished (shutdown, tests). */
  async settled(): Promise<void> {
    while (this.inFlight.size > 0) await Promise.all(this.inFlight);
  }

  /** Runs every watcher that is due and sets one timer for the next. */
  private schedule(): void {
    this.cancel?.();
    this.cancel = null;
    if (this.stopped) return;
    const now = this.deps.clock.now();
    let next = Infinity;
    for (const watcher of this.watchers) {
      if (!watcher.enabled || this.running.has(watcher.id)) continue;
      const due = this.dueAt(watcher);
      if (due <= now) void this.execute(watcher);
      else next = Math.min(next, due);
    }
    if (next === Infinity) return;
    this.cancel = this.deps.clock.after(Math.min(next - now, MAX_TIMER_MS), () => {
      this.cancel = null;
      this.schedule();
    });
  }

  private execute(watcher: WatcherConfig): Promise<WatcherRun> {
    const run = this.perform(watcher);
    this.inFlight.add(run);
    void run.finally(() => this.inFlight.delete(run));
    return run;
  }

  private async perform(watcher: WatcherConfig): Promise<WatcherRun> {
    const startedAt = this.deps.clock.now();
    this.running.add(watcher.id);
    this.state = { ...this.state, [watcher.id]: { lastRun: startedAt } };
    this.writeState();
    let error: string | undefined;
    try {
      await this.deps.deliver(watcher.agent, `[Watcher ${watcher.id}] ${watcher.prompt}`, watcher.member ?? null);
    } catch (failure) {
      error = failure instanceof AckFailure ? failure.error.code : "internal";
    }
    const run: WatcherRun = {
      watcher: watcher.id,
      startedAt,
      finishedAt: this.deps.clock.now(),
      outcome: error === undefined ? "ok" : "failed",
      ...(error === undefined ? {} : { error }),
    };
    this.running.delete(watcher.id);
    this.appendRun(run);
    relayMetrics.watcherRun(watcher.id, run.outcome, startedAt);
    this.deps.log(`watcher ${watcher.id}: ${run.outcome}${error === undefined ? "" : ` (${error})`}`);
    this.schedule();
    return run;
  }

  private readState(): StateFile {
    const path = join(this.deps.dir, "state.json");
    if (!existsSync(path)) return {};
    try {
      return StateFile.parse(JSON.parse(readFileSync(path, "utf8")));
    } catch (error) {
      this.deps.log(`watchers: ignoring ${path}: ${error instanceof Error ? error.message : String(error)}`);
      return {};
    }
  }

  private writeState(): void {
    try {
      mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
      const path = join(this.deps.dir, "state.json");
      writeFileSync(`${path}.tmp`, JSON.stringify(this.state, null, 2), { mode: 0o600 });
      renameSync(`${path}.tmp`, path);
    } catch (error) {
      this.deps.log(`watchers: state not saved: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private appendRun(run: WatcherRun): void {
    const path = join(this.deps.dir, "runs.jsonl");
    try {
      mkdirSync(this.deps.dir, { recursive: true, mode: 0o700 });
      appendFileSync(path, `${JSON.stringify(run)}\n`, { mode: 0o600 });
      if (statSync(path).size > MAX_RUNS_BYTES) {
        const lines = readFileSync(path, "utf8").split("\n").filter((line) => line !== "");
        writeFileSync(`${path}.tmp`, `${lines.slice(-KEEP_RUNS).join("\n")}\n`, { mode: 0o600 });
        renameSync(`${path}.tmp`, path);
      }
    } catch (error) {
      this.deps.log(`watchers: run not logged: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
}
