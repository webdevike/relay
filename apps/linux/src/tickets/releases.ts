// eCard's platform releases for the Board Timeline (`tickets.req {kind:"releases"}`), so every Mac
// plans on the same facts: the days of successful `Production Deployment` runs on main of
// eCardSystems/node-client-api-service (the reports app ships the same minute), read with the host's
// gh and kept 10 minutes, plus the release cadence from host.json `releases` (default: release
// Wednesday, regression Tuesday). A failed read is not kept; the cadence still answers.

import { MAX_RELEASE_DAYS, type ReleaseWeekday, type TicketReleases } from "@relay/protocol";
import { z } from "zod";
import { WEEKDAYS, type HostConfig } from "../host-config";

export const RELEASE_REPO = "eCardSystems/node-client-api-service";
export const RELEASE_WORKFLOW = "Production Deployment";
const TTL_MS = 10 * 60_000;
const RUNS = 60;

export interface ReleaseCadence {
  readonly releaseDay: ReleaseWeekday;
  readonly regressionDay: ReleaseWeekday;
}

/** host.json `releases`, else Wednesday release and Tuesday regression. */
export function releaseCadence(config: HostConfig | null): ReleaseCadence {
  const r = config?.releases;
  return {
    releaseDay: WEEKDAYS.indexOf(r?.day ?? "wednesday"),
    regressionDay: WEEKDAYS.indexOf(r?.regression ?? "tuesday"),
  };
}

/** `gh run list` arguments for the release workflow's successful runs on main. */
export const RELEASE_RUNS_ARGS: readonly string[] = [
  "run",
  "list",
  "-R",
  RELEASE_REPO,
  "--workflow",
  RELEASE_WORKFLOW,
  "--branch",
  "main",
  "--status",
  "success",
  "--limit",
  String(RUNS),
  "--json",
  "createdAt",
];

const Runs = z.array(z.object({ createdAt: z.string() }));
const pad = (n: number): string => String(n).padStart(2, "0");

/** Run times as this machine's local days, deduped, newest first. */
export function releaseDays(stdout: string): string[] {
  const days = Runs.parse(JSON.parse(stdout)).flatMap(({ createdAt }) => {
    const d = new Date(createdAt);
    return Number.isNaN(d.getTime())
      ? []
      : [`${String(d.getFullYear())}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`];
  });
  return [...new Set(days)].sort().reverse().slice(0, MAX_RELEASE_DAYS);
}

export interface ReleaseFactsDeps {
  /** `gh` with `RELEASE_RUNS_ARGS`; its stdout. */
  readonly runs: () => Promise<string>;
  readonly cadence: ReleaseCadence;
  readonly now: () => number;
}

export class ReleaseFacts {
  private cached: { at: number; facts: Promise<TicketReleases> } | null = null;

  constructor(private readonly deps: ReleaseFactsDeps) {}

  /** Never rejects: an unreadable history is `days: null` with its `error`. */
  get(): Promise<TicketReleases> {
    const now = this.deps.now();
    if (this.cached !== null && now - this.cached.at < TTL_MS) return this.cached.facts;
    const facts = this.read(now);
    const entry = { at: now, facts };
    this.cached = entry;
    void facts.then((f) => {
      if (f.days === null && this.cached === entry) this.cached = null;
    });
    return facts;
  }

  private async read(at: number): Promise<TicketReleases> {
    const base = { repo: RELEASE_REPO, workflow: RELEASE_WORKFLOW, ...this.deps.cadence, at };
    try {
      return { ...base, days: releaseDays(await this.deps.runs()) };
    } catch (error) {
      return {
        ...base,
        days: null,
        error:
          `GitHub release history unavailable: ${error instanceof Error ? error.message : String(error)}`.slice(
            0,
            2000,
          ),
      };
    }
  }
}
