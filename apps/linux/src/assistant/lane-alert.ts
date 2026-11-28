// The managed lanes' operator alert (contract 7): one call that the canary monitor can watch. It
// (a) appends a JSON line to `<assistantsDir>/../omp-lanes/alerts.jsonl` (Nova tails it), (b) puts
// an `error` row into the lane's thread (shown on the phone and pushed; never for `stray_marker`,
// whose assistant is not a managed lane and keeps its thread as it was), (c) logs. One (id, kind,
// detail) alerts at most once per `ALERT_DEDUP_MS`, so a fault repeating on every bridge change or
// lookup is one signal. It never throws: it is raised exactly when something else already failed
// (a lane file that cannot be written, a child that will not stop), so each step runs on its own and
// a failed step is only logged.

import { appendFileSync, mkdirSync } from "node:fs";
import { dirname, join } from "node:path";
import type { AssistantMessage } from "@relay/protocol";

export type LaneAlertKind =
  | "held"
  | "forced"
  | "exit_error"
  | "late"
  | "stuck"
  | "quarantine"
  | "persist_failed"
  | "marker_restored"
  | "rollover_failed"
  | "rollover_pending"
  /** A lane file or launch dir for an assistant a valid child-env.json does not enable: ignored, the lane stays herdr. */
  | "stray_marker"
  /** A flip closed the herdr pane, then could not write the lane file: the lane stays herdr (its next turn opens a fresh pane). */
  | "publication_failed"
  /** A host-owned lane child-env.json `lanes` no longer names: held (nothing sent or launched) until it is switched back. */
  | "config_withdrawn"
  /** A process the host started for the lane (a child, a seed) could not be proven gone (C2): held, nothing launched, returned or released. */
  | "orphan_unverified";

/** How long one identical alert (same id, kind and detail) stays quiet after it was raised. */
export const ALERT_DEDUP_MS = 10 * 60_000;

export interface LaneAlertDeps {
  /** The host's resolved assistants dir; alerts go to `<assistantsDir>/../omp-lanes/alerts.jsonl`. */
  readonly assistantsDir: string;
  readonly row: (id: string, row: AssistantMessage) => void;
  readonly log: (line: string) => void;
  readonly now: () => number;
  /** The assistant's display title (the id when it has none). */
  readonly title: (id: string) => string;
  /** Alerts raised recently (`<id> <kind> <detail>` → ms), for the dedup; kept by the caller across calls. */
  readonly recent?: Map<string, number>;
}

export function alertsPath(assistantsDir: string): string {
  return join(dirname(assistantsDir), "omp-lanes", "alerts.jsonl");
}

/** Raises the operator alert for lane `id` unless the identical alert was raised within `ALERT_DEDUP_MS`; never throws. */
export function laneAlert(deps: LaneAlertDeps, id: string, kind: LaneAlertKind, detail: string): void {
  const at = deps.now();
  if (deps.recent !== undefined) {
    const key = `${id}\u0000${kind}\u0000${detail}`;
    const last = deps.recent.get(key);
    if (last !== undefined && at - last < ALERT_DEDUP_MS) return;
    for (const [seen, when] of deps.recent) if (at - when >= ALERT_DEDUP_MS) deps.recent.delete(seen);
    deps.recent.set(key, at);
  }
  const step = (what: string, run: () => void): void => {
    try {
      run();
    } catch (error) {
      try {
        deps.log(`assistant ${id}: alert ${kind}: ${what} failed: ${error instanceof Error ? error.message : String(error)}`);
      } catch {
        // nothing left to report through
      }
    }
  };
  step("log", () => {
    deps.log(`assistant ${id}: ALERT ${kind}: ${detail}`);
  });
  step("alerts.jsonl", () => {
    const path = alertsPath(deps.assistantsDir);
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    appendFileSync(path, `${JSON.stringify({ at: new Date(at).toISOString(), agent: id, kind, detail, hostPid: process.pid })}\n`, { mode: 0o600 });
  });
  if (kind !== "stray_marker")
    step("thread row", () => {
      const title = deps.title(id);
      deps.row(id, {
        id: `lane-alert-${id}-${String(at)}-${Math.random().toString(36).slice(2, 6)}`,
        role: "error",
        text: `${title}: ${detail}`,
        at,
        title: `${title} needs attention`,
      });
    });
}
