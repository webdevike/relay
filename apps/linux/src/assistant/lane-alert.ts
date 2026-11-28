// The managed lanes' operator alert (contract C6): one call that the canary monitor can watch. It
// (a) appends a JSON line to `<assistantsDir>/../omp-lanes/alerts.jsonl` (Nova tails it), (b) puts
// an `error` row into the lane's thread (shown on the phone and pushed), (c) logs. It never throws:
// it is raised exactly when something else already failed (a lane file that cannot be written, a
// child that will not stop), so each step runs on its own and a failed step is only logged.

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
  | "rollover_pending";

export interface LaneAlertDeps {
  /** The host's resolved assistants dir; alerts go to `<assistantsDir>/../omp-lanes/alerts.jsonl`. */
  readonly assistantsDir: string;
  readonly row: (id: string, row: AssistantMessage) => void;
  readonly log: (line: string) => void;
  readonly now: () => number;
  /** The assistant's display title (the id when it has none). */
  readonly title: (id: string) => string;
}

export function alertsPath(assistantsDir: string): string {
  return join(dirname(assistantsDir), "omp-lanes", "alerts.jsonl");
}

/** Raises the operator alert for lane `id`; never throws. */
export function laneAlert(deps: LaneAlertDeps, id: string, kind: LaneAlertKind, detail: string): void {
  const at = deps.now();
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
