// The Relay Host's counters for the operator of a managed host (host.json `managed.metricsPort`):
// health, usage and cost, never content. Every label comes from a small fixed set: protocol error
// codes, a few platforms, plain `x.y[.z]` app versions, the assistant and watcher ids the managed
// stack ships (any other is `custom`), the household role a cost counts to. No message text,
// prompt, title, username or user-chosen id ever becomes a label.
//
// One process-wide instance (`relayMetrics`) records whether or not a metrics listener runs: a
// counter bump is a map update, and the services that count need no extra wiring.

import { ErrorCode } from "@relay/protocol";
import type { UsageReport } from "../agents/usage-report";
import { Counter, Gauge, Histogram, Registry } from "./registry";

export const HOST_ERROR_TYPES = ["assistant_turn_failed", "agent_launch_failed", "watcher_failed", "http_5xx"] as const;
export type ErrorType = ErrorCode | (typeof HOST_ERROR_TYPES)[number];
export type LoginResult = "ok" | "invalid" | "rate_limited" | "bad_request";
export type ApprovalDecision = "requested" | "allowed" | "denied";
export type MetricsPlatform = "desktop" | "ios" | "other";
/** The household role a cost counts to (`Household.spender`'s role). */
export type MemberRole = "owner" | "member";

const VERSION = /^\d+\.\d+(\.\d+)?$/;
const ERROR_TYPES: ReadonlySet<string> = new Set<string>([...ErrorCode.options, ...HOST_ERROR_TYPES]);
/** The assistants the managed stack's agent home ships; an assistant a household made itself counts as `custom`. */
const TEMPLATE_ASSISTANTS: Readonly<Record<string, true>> = { meals: true, "bulk-deals": true, "wish-list": true };
/** The watchers the managed stack's watchers.json ships; any other counts as `custom`. */
const TEMPLATE_WATCHERS: Readonly<Record<string, true>> = { "bulk-deals": true, "wish-list": true };

/** An app version as a label: `1.4` or `1.4.2`; anything else is `other`. */
export function versionLabel(version: string | null | undefined): string {
  return version !== null && version !== undefined && VERSION.test(version) ? version : "other";
}

/** An assistant as a label: a template id, `custom` for any other, `none` for no assistant. A thread key counts under its registry id. */
export function assistantLabel(id: string | null | undefined): string {
  if (id === null || id === undefined) return "none";
  const agent = id.split("~")[0] ?? "";
  return TEMPLATE_ASSISTANTS[agent] === true ? agent : "custom";
}

export function platformLabel(platform: string | null | undefined): MetricsPlatform {
  return platform === "desktop" || platform === "ios" ? platform : "other";
}

/** One authenticated connection, as the clients gauge counts it. */
export interface ClientSample {
  readonly platform: string | null;
  readonly version: string | null;
}

/** Seconds buckets for one assistant turn, accepted to reply finished. */
const TURN_BUCKETS = [1, 2, 5, 10, 20, 30, 60, 120, 300, 600];

export class RelayMetrics {
  readonly registry = new Registry();
  private readonly up = this.registry.register(new Gauge("relay_up", "1 while the Relay Host runs."));
  private readonly startTime = this.registry.register(new Gauge("relay_start_time_seconds", "When the Relay Host started, Unix seconds."));
  private readonly buildInfo = this.registry.register(new Gauge("relay_build_info", "The Relay Host build; always 1.", ["version"]));
  readonly wsConnections = this.registry.register(new Gauge("relay_ws_connections", "Open Relay protocol WebSocket connections."));
  readonly clients = this.registry.register(new Gauge("relay_clients", "Authenticated connections by app platform and version.", ["platform", "version"]));
  private readonly logins = this.registry.register(new Counter("relay_auth_logins_total", "Account sign-ins by result.", ["result"]));
  private readonly errors = this.registry.register(new Counter("relay_errors_total", "Errors by type.", ["type"]));
  private readonly turns = this.registry.register(new Counter("relay_assistant_turns_total", "Turns handed to an assistant.", ["assistant"]));
  private readonly turnSeconds = this.registry.register(
    new Histogram("relay_assistant_turn_seconds", "Seconds from a turn being accepted to the assistant's reply finishing.", ["assistant"], TURN_BUCKETS),
  );
  private readonly tokens = this.registry.register(new Counter("relay_assistant_tokens_total", "Model tokens used by assistant, household member and kind.", ["assistant", "member", "kind"]));
  private readonly cost = this.registry.register(new Counter("relay_assistant_cost_usd_total", "Model cost in US dollars by assistant and household member.", ["assistant", "member"]));
  private readonly watcherRuns = this.registry.register(new Counter("relay_watcher_runs_total", "Watcher runs by outcome.", ["watcher", "outcome"]));
  private readonly watcherLastRun = this.registry.register(new Gauge("relay_watcher_last_run_timestamp_seconds", "When each watcher last ran, Unix seconds.", ["watcher"]));
  private readonly approvals = this.registry.register(new Counter("relay_approvals_total", "Tool approvals requested, allowed and denied.", ["decision"]));

  constructor(now: number = Date.now()) {
    this.up.set({}, 1);
    this.startTime.set({}, Math.floor(now / 1000));
  }

  build(version: string): void {
    this.buildInfo.set({ version: versionLabel(version) }, 1);
  }

  /** Counts from the live server at scrape time: open sockets and the authenticated clients among them. */
  connections(source: () => { readonly sockets: number; readonly clients: readonly ClientSample[] }): void {
    this.wsConnections.collect = () => [[{}, source().sockets]];
    this.clients.collect = () => {
      const counts = new Map<string, { platform: string; version: string; n: number }>();
      for (const client of source().clients) {
        const platform = platformLabel(client.platform);
        const version = versionLabel(client.version);
        const key = `${platform} ${version}`;
        const entry = counts.get(key) ?? { platform, version, n: 0 };
        entry.n += 1;
        counts.set(key, entry);
      }
      return [...counts.values()].map(({ platform, version, n }) => [{ platform, version }, n] as const);
    };
  }

  login(result: LoginResult): void {
    this.logins.inc({ result });
  }

  /** `type` outside the known error types is dropped rather than becoming a label. */
  error(type: ErrorType): void {
    if (ERROR_TYPES.has(type)) this.errors.inc({ type });
  }

  turn(assistant: string): void {
    this.turns.inc({ assistant: assistantLabel(assistant) });
  }

  turnFinished(assistant: string, seconds: number): void {
    this.turnSeconds.observe({ assistant: assistantLabel(assistant) }, seconds);
  }

  /**
   * One model response's counts. `assistant` is the session's thread key (`meals`, `meals~jane`),
   * absent for a session of no assistant; `member` the household role of the account it counts
   * to, null (`none`) without a household.
   */
  usage(assistant: string | null | undefined, report: UsageReport, member: MemberRole | null): void {
    const labels = { assistant: assistantLabel(assistant), member: member ?? "none" };
    this.tokens.inc({ ...labels, kind: "input" }, report.input);
    this.tokens.inc({ ...labels, kind: "output" }, report.output);
    this.tokens.inc({ ...labels, kind: "cache_read" }, report.cacheRead);
    this.tokens.inc({ ...labels, kind: "cache_write" }, report.cacheWrite);
    this.cost.inc(labels, report.costUsd);
  }

  watcherRun(watcher: string, outcome: "ok" | "failed", at: number): void {
    const label = TEMPLATE_WATCHERS[watcher] === true ? watcher : "custom";
    this.watcherRuns.inc({ watcher: label, outcome });
    this.watcherLastRun.set({ watcher: label }, Math.floor(at / 1000));
    if (outcome === "failed") this.error("watcher_failed");
  }

  approval(decision: ApprovalDecision): void {
    this.approvals.inc({ decision });
  }

  render(): string {
    return this.registry.render();
  }
}

export const relayMetrics = new RelayMetrics();
