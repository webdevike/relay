// Who holds an omp session's write lease and who has its transcript open for writing, for the flip's
// positive owner check (Sol B3 / Astra 2; r8 §8 lease row). omp://session.md: every omp process that
// writes a session holds a lease keyed by the session id; on macOS it is a flock on
// `<session-owners>/<session-id>.lock` (`~/.omp/run/session-owners`, or
// `$XDG_STATE_HOME/omp/run/session-owners`), shared across profiles, dropped by the kernel when the
// process exits. A flock is held through an open fd, so the processes that have that file open
// (`lsof -t`) include its holder. omp also keeps the transcript open for appending while it writes, so
// the processes with the transcript open for writing (`lsof -F pa`, mode `w`/`u`) are its writers,
// whatever HOME or state dir they lease in. A file that is not there (ENOENT) has no opener; anything
// this cannot tell (a lease or transcript that cannot be inspected, lsof missing, slow or failing)
// rejects: the flip then refuses.

import { execFile } from "node:child_process";
import { lstatSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";

/** The longest one `lsof` may run. */
export const LEASE_CHECK_MS = 10_000;

/** A process that holds a session's lease (has its lease file open) or has its transcript open for writing. */
export interface SessionHolder {
  readonly pid: number;
  /** It has `<session-owners>/<session-id>.lock` open (the lease holder is among these). */
  readonly lease: boolean;
  /** It has the transcript open for writing. */
  readonly writer: boolean;
}

export function sessionOwnersDir(env: NodeJS.ProcessEnv = process.env): string {
  const state = env["XDG_STATE_HOME"];
  return state !== undefined && state !== "" ? join(state, "omp", "run", "session-owners") : join(homedir(), ".omp", "run", "session-owners");
}

/** Whether `path` exists (`stat` follows a link, `lstat` does not); false only on ENOENT, throws when it cannot be inspected. */
function present(path: string, what: string, follow: boolean): boolean {
  let regular: boolean;
  try {
    regular = (follow ? statSync(path) : lstatSync(path)).isFile();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return false;
    throw new Error(`${what} ${path} cannot be inspected (${error instanceof Error ? error.message : String(error)})`);
  }
  if (!regular) throw new Error(`${what} ${path} is not a regular file`);
  return true;
}

/** `lsof <args> -- <file>`'s stdout; `""` when no process has it open (exit 1, silent). Rejects when lsof cannot tell. */
function lsofOut(lsof: string, args: readonly string[], file: string, timeoutMs: number): Promise<string> {
  const { promise, resolve, reject } = Promise.withResolvers<string>();
  execFile(lsof, [...args, "--", file], { timeout: timeoutMs, killSignal: "SIGKILL" }, (error, stdout, stderr) => {
    // lsof exits 1 with nothing on either stream when no process has the file open.
    if (error === null || (error.code === 1 && stdout.trim() === "" && stderr.trim() === "")) {
      resolve(stdout);
      return;
    }
    reject(new Error(`lsof on ${file} failed (${error.killed ? `no answer in ${String(timeoutMs)} ms` : stderr.trim().slice(0, 200) || error.message})`));
  });
  return promise;
}

function pidOf(text: string, stdout: string): number {
  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 0) throw new Error(`lsof answered ${JSON.stringify(stdout.slice(0, 120))}`);
  return pid;
}

/**
 * Every process that has session `sessionId`'s lease file (in `dir`) open, or `transcript` open for
 * writing; `[]` when neither file exists or nothing has them open. Rejects when it cannot tell: a file
 * that cannot be inspected (not ENOENT), lsof failing, a session id omp does not name its lease after.
 * `lsof` is a test seam.
 */
export async function sessionHolders(
  sessionId: string,
  transcript: string,
  dir: string = sessionOwnersDir(),
  timeoutMs = LEASE_CHECK_MS,
  lsof = "/usr/sbin/lsof",
): Promise<SessionHolder[]> {
  // omp names the lease after an id of this shape and hashes any other (session-storage.ts `sessionLeasePath`).
  if (!/^[A-Za-z0-9_-]{1,128}$/.test(sessionId)) throw new Error(`session id ${JSON.stringify(sessionId)} is not one omp names its lease after`);
  const lock = join(dir, `${sessionId}.lock`);
  const holders = new Map<number, { lease: boolean; writer: boolean }>();
  const entry = (pid: number): { lease: boolean; writer: boolean } => {
    const found = holders.get(pid) ?? { lease: false, writer: false };
    holders.set(pid, found);
    return found;
  };
  if (present(lock, "session lease", false)) {
    const out = await lsofOut(lsof, ["-t"], lock, timeoutMs);
    for (const line of out.split("\n").map((l) => l.trim()).filter((l) => l !== "")) entry(pidOf(line, out)).lease = true;
  }
  if (present(transcript, "transcript", true)) {
    // `-F pa`: a `p<pid>` line, then per open file an `f<fd>` and an `a<mode>` line (`r`, `w`, `u`; blank when lsof cannot tell).
    const out = await lsofOut(lsof, ["-F", "pa"], transcript, timeoutMs);
    let pid: number | null = null;
    for (const line of out.split("\n")) {
      if (line.startsWith("p")) pid = pidOf(line.slice(1), out);
      else if (line.startsWith("a")) {
        if (pid === null) throw new Error(`lsof answered ${JSON.stringify(out.slice(0, 120))}`);
        if (line.slice(1) !== "r") entry(pid).writer = true;
      } else if (line !== "" && !line.startsWith("f")) throw new Error(`lsof answered ${JSON.stringify(out.slice(0, 120))}`);
    }
  }
  return [...holders].map(([pid, facts]) => ({ pid, ...facts }));
}
