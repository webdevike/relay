// Every signal this test process sends (r13): `process.kill` with a signal (not the existence probe, 0), wherever
// in the host's code it is called, recorded as `<SIGNAL> <target>` (a negative target is a process group). Only a
// target `deliver` accepts is actually signalled; any other request is recorded and dropped, so a request that
// would hit a bystander is visible and harmless.
import { vi } from "vitest";

export interface Signals {
  readonly sent: string[];
  /** Requests whose target (pid or group) is one of `pids` (either sign). */
  readonly to: (pids: readonly number[]) => string[];
  /** The real `process.kill`, for the test's own hand (the operator stopping a process); never recorded. */
  readonly kill: (pid: number, signal: NodeJS.Signals) => void;
  readonly restore: () => void;
}

export function recordSignals(deliver: (target: number) => boolean = () => false): Signals {
  const real = process.kill.bind(process);
  const sent: string[] = [];
  const spy = vi.spyOn(process, "kill").mockImplementation((target: number, signal?: string | number) => {
    if (signal === 0) return real(target, 0);
    const name = typeof signal === "number" ? String(signal) : (signal ?? "SIGTERM");
    sent.push(`${name} ${String(target)}`);
    return deliver(target) ? real(target, signal) : true;
  });
  return {
    sent,
    to: (pids) => sent.filter((line) => pids.includes(Math.abs(Number(line.split(" ")[1])))),
    kill: (pid, signal) => void real(pid, signal),
    restore: () => spy.mockRestore(),
  };
}
