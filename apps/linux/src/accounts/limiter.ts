// Failed sign-ins, counted per key (a username, a client address). A key with `limit` failures
// inside `windowMs` is locked for `lockMs`; while locked every attempt on it is refused before the
// password is even checked. Memory stays bounded: keys whose failures aged out are dropped, and
// past `maxKeys` the oldest are evicted.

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
}

export class FailureLimiter {
  private readonly keys = new Map<string, KeyState>();

  constructor(private readonly options: LimiterOptions) {}

  /** Milliseconds `key` stays locked; 0 when it is not. */
  lockedFor(key: string): number {
    const state = this.keys.get(key);
    if (state === undefined) return 0;
    return Math.max(0, state.lockedUntil - this.options.now());
  }

  /** Records a failure on `key`; locks it once it reaches the limit inside the window. */
  fail(key: string): void {
    const now = this.options.now();
    const state = this.keys.get(key) ?? { failures: [], lockedUntil: 0 };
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

  /** Forgets `key`'s failures (a successful sign-in); a running lock stays. */
  succeed(key: string): void {
    const state = this.keys.get(key);
    if (state === undefined) return;
    if (state.lockedUntil > this.options.now()) state.failures = [];
    else this.keys.delete(key);
  }

  private prune(now: number): void {
    const max = this.options.maxKeys ?? 10_000;
    for (const [key, state] of this.keys) {
      const live = state.lockedUntil > now || state.failures.some((at) => now - at < this.options.windowMs);
      if (!live || this.keys.size > max) this.keys.delete(key);
      else if (this.keys.size <= max) break;
    }
  }
}
