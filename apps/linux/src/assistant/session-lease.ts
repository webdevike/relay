// Who holds an omp session's write lease, for the flip's positive owner check (Sol B3 / Astra 2).
// omp://session.md: every omp process that writes a session holds a lease keyed by the session id;
// on macOS it is a flock on `<session-owners>/<session-id>.lock` (`~/.omp/run/session-owners`, or
// `$XDG_STATE_HOME/omp/run/session-owners`), shared across profiles, dropped by the kernel when the
// process exits. A flock is held through an open fd, so the processes that have that file open
// (`lsof -t`) include its holder: none means no live omp (with this home) writes the transcript.
// Anything this cannot tell (lsof missing, slow or failing) rejects: the flip then refuses.

import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The longest one `lsof` may run. */
export const LEASE_CHECK_MS = 10_000;

export function sessionOwnersDir(env: NodeJS.ProcessEnv = process.env): string {
  const state = env["XDG_STATE_HOME"];
  return state !== undefined && state !== "" ? join(state, "omp", "run", "session-owners") : join(homedir(), ".omp", "run", "session-owners");
}

/**
 * Pids that have session `sessionId`'s lease file open (its holder among them); `[]` when the file
 * does not exist or nothing has it open. Rejects when it cannot tell. `lsof` is a test seam.
 */
export function sessionLeaseHolders(
  sessionId: string,
  dir: string = sessionOwnersDir(),
  timeoutMs = LEASE_CHECK_MS,
  lsof = "/usr/sbin/lsof",
): Promise<number[]> {
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(sessionId)) return Promise.reject(new Error(`session id ${JSON.stringify(sessionId)} is not one omp writes`));
  const file = join(dir, `${sessionId}.lock`);
  if (!existsSync(file)) return Promise.resolve([]);
  const { promise, resolve, reject } = Promise.withResolvers<number[]>();
  execFile(lsof, ["-t", "--", file], { timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
    const pids = stdout
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line !== "")
      .map((line) => Number.parseInt(line, 10));
    if (pids.some((pid) => !Number.isInteger(pid) || pid <= 0)) {
      reject(new Error(`lsof answered ${JSON.stringify(stdout.slice(0, 120))}`));
      return;
    }
    // lsof exits 1 with nothing on either stream when no process has the file open.
    if (error === null || (error.code === 1 && pids.length === 0 && stderr.trim() === "")) {
      resolve(pids);
      return;
    }
    reject(new Error(`lsof on ${file} failed (${error.killed ? `no answer in ${String(timeoutMs)} ms` : stderr.trim().slice(0, 200) || error.message})`));
  });
  return promise;
}
