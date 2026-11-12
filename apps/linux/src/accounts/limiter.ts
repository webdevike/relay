// Failed sign-ins, counted per key (a username, a client address). A key with `limit` failures
// inside `windowMs` is locked for `lockMs`; while locked every attempt on it is refused before the
// password is even checked. Attempts still being verified count against the limit too (`begin` /
// `end`), so a burst of concurrent guesses cannot all slip in before the first one fails. Memory
// stays bounded: keys whose failures aged out are dropped, and past `maxKeys` the oldest are evicted.

export interface LimiterOptions {
  readonly limit: number;
  readonly windowMs: number;
  readonly lockMs: number;
  readonly now: () => number;
  readonly maxKeys?: number;
}

interface KeyState {
  /** Failure times inside the window, oldest first. */
  failures: number[];
  lockedUntil: number;
  /** Attempts begun and not yet ended. */
  pending: number;
}

/** How long a key saturated only by attempts still in flight is refused: they settle within a second or so. */
export const IN_FLIGHT_RETRY_MS = 1000;

export class FailureLimiter {
  private readonly keys = new Map<string, KeyState>();

  constructor(private readonly options: LimiterOptions) {}

  /** Milliseconds `key` stays refused; 0 when it is not. */
  lockedFor(key: string): number {
    const state = this.keys.get(key);
    if (state === undefined) return 0;
    const now = this.options.now();
    if (state.lockedUntil > now) return state.lockedUntil - now;
    const recent = state.failures.filter((at) => now - at < this.options.windowMs).length;
    return recent + state.pending >= this.options.limit ? IN_FLIGHT_RETRY_MS : 0;
  }

  /** An attempt on `key` starts; it counts against the limit until `end`. */
  begin(key: string): void {
    const state = this.keys.get(key) ?? { failures: [], lockedUntil: 0, pending: 0 };
    state.pending += 1;
    this.keys.set(key, state);
  }

  /** The attempt `begin` started on `key` finished; a failed one is recorded with `fail`. */
  end(key: string, failed: boolean): void {
    const state = this.keys.get(key);
    if (state !== undefined) state.pending = Math.max(0, state.pending - 1);
    if (failed) this.fail(key);
  }

  /** Records a failure on `key`; locks it once it reaches the limit inside the window. */
  fail(key: string): void {
    const now = this.options.now();
    const state = this.keys.get(key) ?? { failures: [], lockedUntil: 0, pending: 0 };
    this.keys.delete(key); // re-inserted below: Map order is least recently failed first
    state.failures = state.failures.filter((at) => now - at < this.options.windowMs);
    state.failures.push(now);
    if (state.failures.length >= this.options.limit) {
      state.lockedUntil = now + this.options.lockMs;
      state.failures = [];
    }
    this.keys.set(key, state);
    this.prune(now);
  }

  /** Forgets `key`'s failures (a successful sign-in); a running lock and attempts in flight stay. */
  succeed(key: string): void {
    const state = this.keys.get(key);
    if (state === undefined) return;
    if (state.lockedUntil > this.options.now() || state.pending > 0) state.failures = [];
    else this.keys.delete(key);
  }

  private prune(now: number): void {
    const max = this.options.maxKeys ?? 10_000;
    for (const [key, state] of this.keys) {
      const live = state.pending > 0 || state.lockedUntil > now || state.failures.some((at) => now - at < this.options.windowMs);
      if (!live || this.keys.size > max) this.keys.delete(key);
      else if (this.keys.size <= max) break;
    }
  }
}
