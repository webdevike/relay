import { existsSync, mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { usageReportOf } from "../src/agents/usage-report";
import { OmpBridgeProvider } from "../src/agents/bridge";
import { AccountLogin, type PasswordHasher } from "../src/accounts/login";
import { FileAccountStore } from "../src/accounts/store";
import { FileDeviceStore } from "../src/device-store";
import { loadHostConfig, managedFeatures } from "../src/host-config";
import { installContentFreeConsole, MAX_LINE, scrubLogLine } from "../src/log-scrub";
import { managedHousehold, managedSurfaces } from "../src/managed";
import { metricsResponse } from "../src/metrics/http";
import { Counter, escapeLabel, Gauge, Histogram, Registry } from "../src/metrics/registry";
import { platformLabel, RelayMetrics, relayMetrics, versionLabel } from "../src/metrics/relay";
import { AckFailure } from "../src/seams";
import { loopbackWriteBody } from "../src/server";
import type { SessionClock } from "../src/session";
import { parseEvery, parseWatchers } from "../src/watchers/config";
import { FIRST_RUN_DELAY_MS, WatcherService } from "../src/watchers/service";

class FakeClock implements SessionClock {
  current = 1_000_000;
  private timers: { at: number; fn: () => void; cancelled: boolean }[] = [];
  now(): number {
    return this.current;
  }
  after(ms: number, fn: () => void): () => void {
    const timer = { at: this.current + ms, fn, cancelled: false };
    this.timers.push(timer);
    return () => {
      timer.cancelled = true;
    };
  }
  /** Moves time forward, firing due timers in order (and any they set that fall due too). */
  advance(ms: number): void {
    const end = this.current + ms;
    for (;;) {
      const next = this.timers.filter((t) => !t.cancelled && t.at <= end).sort((a, b) => a.at - b.at)[0];
      if (next === undefined) break;
      next.cancelled = true;
      this.current = next.at;
      next.fn();
    }
    this.current = end;
  }
}

describe("host.json managed block", () => {
  function config(json: unknown): ReturnType<typeof loadHostConfig> {
    const dir = mkdtempSync(join(tmpdir(), "relay-hostjson-"));
    writeFileSync(join(dir, "host.json"), JSON.stringify(json));
    return loadHostConfig(join(dir, "host.json"));
  }

  it("is absent without the block, and filled with defaults when present", () => {
    expect(config({ name: "Home" })?.managed).toBeUndefined();
    const managed = config({ managed: { pairing: "accounts", bonjour: false, profile: "consumer", metricsPort: 9464, trustProxy: ["172.30.0.0/24"] } })?.managed;
    expect(managed).toMatchObject({ pairing: "accounts", bonjour: false, profile: "consumer", allowAdvanced: false, metricsPort: 9464 });
    expect(managed?.trustProxy).toHaveLength(1);
    expect(config({ managed: {} })?.managed).toMatchObject({ pairing: "pin", bonjour: true, allowAdvanced: false, trustProxy: [] });
    expect(managedFeatures(managed)).toEqual(["profile.consumer"]);
    if (managed === undefined) throw new Error("expected a managed block");
    expect(managedFeatures({ ...managed, allowAdvanced: true })).toEqual(["profile.consumer", "profile.consumer.advanced"]);
    expect(managedFeatures(undefined)).toEqual([]);
  });

  it("refuses a bad trustProxy entry or unknown key", () => {
    expect(() => config({ managed: { trustProxy: ["not-a-cidr"] } })).toThrow(/trustProxy/);
    expect(() => config({ managed: { pairing: "magic" } })).toThrow(/not valid/);
    expect(() => config({ managed: { metricsPrt: 1 } })).toThrow(/not valid/);
  });
});

describe("metrics exposition", () => {
  it("renders counters, gauges and histograms in the Prometheus text format", () => {
    const registry = new Registry();
    const counter = registry.register(new Counter("t_total", "A counter.", ["kind"]));
    const gauge = registry.register(new Gauge("t_gauge", "A gauge."));
    const histogram = registry.register(new Histogram("t_seconds", "A histogram.", ["a"], [1, 5]));
    counter.inc({ kind: "x" });
    counter.inc({ kind: "x" }, 2);
    counter.inc({ kind: "x" }, -1); // counters never go down
    gauge.set({}, 7);
    histogram.observe({ a: "n" }, 0.5);
    histogram.observe({ a: "n" }, 3);
    histogram.observe({ a: "n" }, 9);
    expect(registry.render()).toBe(
      [
        "# HELP t_total A counter.",
        "# TYPE t_total counter",
        't_total{kind="x"} 3',
        "# HELP t_gauge A gauge.",
        "# TYPE t_gauge gauge",
        "t_gauge 7",
        "# HELP t_seconds A histogram.",
        "# TYPE t_seconds histogram",
        't_seconds_bucket{a="n",le="1"} 1',
        't_seconds_bucket{a="n",le="5"} 2',
        't_seconds_bucket{a="n",le="+Inf"} 3',
        't_seconds_sum{a="n"} 12.5',
        't_seconds_count{a="n"} 3',
        "",
      ].join("\n"),
    );
    expect(escapeLabel('a"b\\c\nd')).toBe('a\\"b\\\\c\\nd');
  });

  it("serves only GET /metrics", async () => {
    const render = (): string => "relay_up 1\n";
    const ok = metricsResponse(new Request("http://h:9464/metrics"), render);
    expect(ok.status).toBe(200);
    expect(ok.headers.get("content-type")).toContain("text/plain; version=0.0.4");
    expect(await ok.text()).toBe("relay_up 1\n");
    expect(metricsResponse(new Request("http://h:9464/auth/login", { method: "POST" }), render).status).toBe(404);
    expect(metricsResponse(new Request("http://h:9464/metrics", { method: "POST" }), render).status).toBe(405);
  });

  it("keeps every label inside its bounded set", () => {
    const metrics = new RelayMetrics(5_000);
    metrics.build("0.1.0");
    metrics.connections(() => ({
      sockets: 3,
      clients: [
        { platform: "ios", version: "1.4.2" },
        { platform: "ios", version: "1.4.2" },
        { platform: "desktop", version: "please buy milk" },
        { platform: "android phone", version: null },
        { platform: "ios", version: "2026.11.0+b3" },
      ],
    }));
    metrics.turn("meals");
    metrics.turn("Buy the cheap eggs");
    metrics.turn("grandmas-recipes");
    metrics.turnFinished("meals", 4.2);
    metrics.usage("meals", { input: 10, output: 5, cacheRead: 100, cacheWrite: 0, costUsd: 0.25 }, null);
    metrics.usage(undefined, { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.01 }, null);
    metrics.usage("meals~jane", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 }, "member");
    metrics.usage("janes-diary~jane", { input: 1, output: 1, cacheRead: 0, cacheWrite: 0, costUsd: 0.75 }, "member");
    metrics.watcherRun("bulk-deals", "failed", 60_000);
    metrics.watcherRun("Bad Watcher Name", "ok", 60_000);
    metrics.watcherRun("my-own-watch", "ok", 60_000);
    metrics.approval("requested");
    metrics.login("rate_limited");
    // @ts-expect-error a free-text error type is refused at the type level and at runtime
    metrics.error("the user's message");
    const text = metrics.render();
    expect(text).toContain("relay_up 1");
    expect(text).toContain("relay_start_time_seconds 5");
    expect(text).toContain('relay_build_info{version="0.1.0"} 1');
    expect(text).toContain("relay_ws_connections 3");
    expect(text).toContain('relay_clients{platform="ios",version="1.4.2"} 2');
    expect(text).toContain('relay_clients{platform="ios",version="other"} 1');
    expect(text).toContain('relay_clients{platform="desktop",version="other"} 1');
    expect(text).toContain('relay_clients{platform="other",version="other"} 1');
    expect(text).toContain('relay_assistant_turns_total{assistant="meals"} 1');
    expect(text).toContain('relay_assistant_turns_total{assistant="custom"} 2');
    expect(text).toContain('relay_assistant_turn_seconds_count{assistant="meals"} 1');
    expect(text).toContain('relay_assistant_tokens_total{assistant="meals",member="none",kind="cache_read"} 100');
    expect(text).toContain('relay_assistant_cost_usd_total{assistant="none",member="none"} 0.01');
    expect(text).toContain('relay_assistant_cost_usd_total{assistant="meals",member="member"} 0.5');
    expect(text).toContain('relay_assistant_cost_usd_total{assistant="custom",member="member"} 0.75');
    expect(text).toContain('relay_watcher_runs_total{watcher="bulk-deals",outcome="failed"} 1');
    expect(text).toContain('relay_watcher_runs_total{watcher="custom",outcome="ok"} 2');
    expect(text).toContain('relay_watcher_last_run_timestamp_seconds{watcher="bulk-deals"} 60');
    expect(text).toContain('relay_errors_total{type="watcher_failed"} 1');
    expect(text).toContain('relay_approvals_total{decision="requested"} 1');
    expect(text).toContain('relay_auth_logins_total{result="rate_limited"} 1');
    for (const free of ["milk", "cheap eggs", "user's message", "android", "Bad Watcher", "grandmas", "janes-diary", "jane", "my-own-watch", "2026.11"]) expect(text).not.toContain(free);
    // Every label value is a bounded token: no spaces, quotes or free text.
    for (const match of text.matchAll(/="([^"]*)"/g)) expect(match[1]).toMatch(/^[0-9A-Za-z.+_-]+$/);
    // Only the assistant and watcher ids the stack ships, the household roles and plain versions are label values.
    for (const [, name, value] of text.matchAll(/(assistant|watcher|member|version)="([^"]*)"/g)) {
      if (name === "version") expect(value).toMatch(/^(\d+\.\d+(\.\d+)?|other)$/);
      else if (name === "member") expect(["owner", "member", "none"]).toContain(value);
      else expect(["meals", "bulk-deals", "wish-list", "custom", "none"]).toContain(value);
    }
    expect(versionLabel("2026.11.0+b3")).toBe("other");
    expect(versionLabel("1.4")).toBe("1.4");
    expect(versionLabel("x".repeat(33))).toBe("other");
    expect(platformLabel("ios")).toBe("ios");
  });
});

describe("bridge usage reports", () => {
  it("reads pi-ai usage off an assistant message and nothing else", () => {
    const message = {
      role: "assistant",
      content: [{ type: "text", text: "secret dinner plans" }],
      usage: { input: 4, output: 86, cacheRead: 11443, cacheWrite: 28226, totalTokens: 39759, cost: { total: 0.2298 } },
    };
    expect(usageReportOf(message)).toEqual({ t: "usage", input: 4, output: 86, cacheRead: 11443, cacheWrite: 28226, costUsd: 0.2298 });
    expect(usageReportOf({ role: "assistant", usage: { input: 5, output: "x", cost: null } })).toEqual({ t: "usage", input: 5, output: 0, cacheRead: 0, cacheWrite: 0, costUsd: 0 });
    expect(usageReportOf({ role: "user", usage: { input: 5 } })).toBeNull();
    expect(usageReportOf({ role: "assistant" })).toBeNull();
    expect(usageReportOf({ role: "assistant", usage: { input: 0, output: -3 } })).toBeNull();
    expect(usageReportOf(null)).toBeNull();
  });

  /** A bridge connection fed straight into the provider, past the unix socket, with what the host wrote to it and logged. */
  function bridge(reportUsage: boolean) {
    const logs: string[] = [];
    const provider = new OmpBridgeProvider("/unused.sock", (line) => logs.push(line), null);
    provider.reportUsage = reportUsage;
    const written: Record<string, unknown>[] = [];
    const socket = {
      write: (bytes: Uint8Array) => {
        for (const line of Buffer.from(bytes).toString("utf8").split("\n")) if (line !== "") written.push(JSON.parse(line) as Record<string, unknown>);
        return bytes.length;
      },
      end: () => undefined,
    };
    const connection = { socket, buffer: "", outbound: null, session: null, sessionFile: null, pending: new Map(), gate: undefined, pid: null, herdrPane: null, retired: false, gone: Promise.withResolvers<undefined>() };
    const inner = provider as unknown as { connections: Set<unknown>; receive(connection: unknown, chunk: Uint8Array): void };
    inner.connections.add(connection);
    const send = (frame: object): void => {
      inner.receive(connection, Buffer.from(`${JSON.stringify(frame)}\n`));
    };
    send({ t: "hello", sessionId: "s1", provider: "omp", title: "Bulk Deals", projectPath: "/data/family", status: "idle", lastActivity: "", lastActivityAt: 1, canRespond: true, kind: "assistant", assistant: "bulk-deals" });
    // Answer the host's requests the way an extension does, so no request waits on its timeout.
    for (const frame of written) send({ t: "result", id: frame["id"], ok: true, value: true });
    return { send, written, logs };
  }
  const cost = (): number => Number(/relay_assistant_cost_usd_total\{assistant="bulk-deals",member="none"\} ([\d.]+)/.exec(relayMetrics.render())?.[1] ?? "0");

  it("asks a session for usage only with metrics on, and counts it under the session's assistant", () => {
    const on = bridge(true);
    expect(on.written).toEqual([{ t: "usage", id: expect.any(String) as string, on: true }]);
    const before = cost();
    on.send({ t: "usage", input: 10, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 });
    on.send({ t: "usage", input: -1, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 9 }); // malformed: dropped
    expect(cost()).toBeCloseTo(before + 0.5);
  });

  it("without metrics asks for nothing and quietly ignores a stray usage frame", () => {
    const off = bridge(false);
    expect(off.written).toEqual([]);
    const before = cost();
    const logged = off.logs.length;
    off.send({ t: "usage", input: 10, output: 20, cacheRead: 0, cacheWrite: 0, costUsd: 0.5 });
    expect(cost()).toBe(before);
    expect(off.logs).toHaveLength(logged);
  });
});

describe("watchers", () => {
  it("parses every as <n>m|<n>h|<n>d with a 5 minute floor", () => {
    expect(parseEvery("5m")).toBe(300_000);
    expect(parseEvery("6h")).toBe(21_600_000);
    expect(parseEvery("1d")).toBe(86_400_000);
    for (const bad of ["4m", "0h", "6", "h", "1w", "1.5h", "-1d", "01h"]) expect(parseEvery(bad)).toBeNull();
    expect(() => parseWatchers({ watchers: [{ id: "a", agent: "x", every: "1m", prompt: "p" }] })).toThrow(/every/);
    expect(() => parseWatchers({ watchers: [{ id: "a", agent: "x", every: "1h", prompt: "p" }, { id: "a", agent: "y", every: "1h", prompt: "q" }] })).toThrow(/twice/);
    expect(parseWatchers({ watchers: [{ id: "deals", agent: "bulk-deals", every: "6h", prompt: "check", enabled: false }] })[0]).toMatchObject({ everyMs: 21_600_000, enabled: false });
  });

  function setup(dir = mkdtempSync(join(tmpdir(), "relay-watchers-"))) {
    const home = join(dir, "home");
    mkdirSync(home, { recursive: true });
    const configPath = join(home, "watchers.json");
    writeFileSync(configPath, JSON.stringify({ watchers: [{ id: "deals", agent: "bulk-deals", every: "1h", prompt: "Watcher run: check deals" }] }));
    const clock = new FakeClock();
    const delivered: [string, string, number][] = [];
    const logs: string[] = [];
    let fail: Error | null = null;
    const service = new WatcherService({
      configPath,
      dir: join(dir, "state"),
      deliver: (agent, text) => {
        delivered.push([agent, text, clock.now()]);
        return fail === null ? Promise.resolve() : Promise.reject(fail);
      },
      clock,
      log: (line) => logs.push(line),
    });
    return { dir, clock, delivered, logs, service, failWith: (error: Error | null) => (fail = error) };
  }

  it("first runs 2 minutes after start, then every interval, as a background line", async () => {
    const w = setup();
    const start = w.clock.now();
    w.service.start();
    w.clock.advance(FIRST_RUN_DELAY_MS - 1);
    expect(w.delivered).toHaveLength(0);
    w.clock.advance(1);
    await w.service.settled();
    expect(w.delivered).toEqual([["bulk-deals", "[Watcher deals] Watcher run: check deals", start + FIRST_RUN_DELAY_MS]]);
    w.clock.advance(3_600_000);
    await w.service.settled();
    expect(w.delivered.map(([, , at]) => at)).toEqual([start + FIRST_RUN_DELAY_MS, start + FIRST_RUN_DELAY_MS + 3_600_000]);
    const runs = readFileSync(join(w.dir, "state", "runs.jsonl"), "utf8").trim().split("\n").map((line) => JSON.parse(line) as Record<string, unknown>);
    expect(runs).toHaveLength(2);
    expect(runs[0]).toEqual({ watcher: "deals", startedAt: start + FIRST_RUN_DELAY_MS, finishedAt: start + FIRST_RUN_DELAY_MS, outcome: "ok" });
    w.service.stop();
  });

  it("does not run early after a restart, and records failures by code only", async () => {
    const w = setup();
    w.service.start();
    w.clock.advance(FIRST_RUN_DELAY_MS);
    await w.service.settled();
    w.service.stop();
    const lastRun = w.delivered[0]?.[2] ?? 0;
    // The host restarts 10 minutes later: the next run is still an hour after the last one.
    const again = setup(w.dir);
    again.clock.current = lastRun + 10 * 60_000;
    const restarted = new WatcherService({
      configPath: join(w.dir, "home", "watchers.json"),
      dir: join(w.dir, "state"),
      deliver: (agent, text) => {
        again.delivered.push([agent, text, again.clock.now()]);
        return Promise.reject(new AckFailure({ code: "agent_launch_failed", message: "secret details about the household" }));
      },
      clock: again.clock,
      log: (line) => again.logs.push(line),
    });
    restarted.start();
    expect(restarted.list()[0]?.nextRun).toBe(lastRun + 3_600_000);
    again.clock.advance(3_600_000 - 10 * 60_000 - 1);
    expect(again.delivered).toHaveLength(0);
    again.clock.advance(1);
    await restarted.settled();
    expect(again.delivered).toHaveLength(1);
    const last = readFileSync(join(w.dir, "state", "runs.jsonl"), "utf8").trim().split("\n").at(-1) ?? "";
    expect(JSON.parse(last)).toMatchObject({ watcher: "deals", outcome: "failed", error: "agent_launch_failed" });
    expect(last).not.toContain("secret");
    expect(again.logs.join("\n")).not.toContain("secret");
    restarted.stop();
  });

  it("runs on demand, refuses unknown ids, and skips disabled watchers", async () => {
    const w = setup();
    writeFileSync(join(w.dir, "home", "watchers.json"), JSON.stringify({ watchers: [{ id: "deals", agent: "bulk-deals", every: "1h", prompt: "p", enabled: false }] }));
    w.service.start();
    w.clock.advance(10 * FIRST_RUN_DELAY_MS);
    await w.service.settled();
    expect(w.delivered).toHaveLength(0);
    expect(await w.service.run("deals")).toMatchObject({ watcher: "deals", outcome: "ok" });
    await expect(w.service.run("nope")).rejects.toThrow(/no watcher/);
    w.service.stop();
  });
});

describe("content-free logs (managed mode)", () => {
  const CANARY = "CANARY-123";

  it("scrubs quoted text, titles, keys and long lines, and drops transcript lines", () => {
    expect(scrubLogLine(`call c1: heard "${CANARY}"`)).toBeNull();
    expect(scrubLogLine(`voice [brain] ${CANARY}`)).toBeNull();
    expect(scrubLogLine(`asr: ${CANARY}`)).toBeNull();
    expect(scrubLogLine(`listening on ws://0.0.0.0:7817/relay as "${CANARY}"`)).toBe('listening on ws://0.0.0.0:7817/relay as "…"');
    expect(scrubLogLine(`agent session s1 (${CANARY}) idle on personal (jane@example.com)`)).toBe("agent session s1 (…) idle on personal (…)");
    expect(scrubLogLine(`assistant meals: start failed: ${CANARY} could not start`)).toBe("assistant meals: start failed: …");
    expect(scrubLogLine(`consult answer: ${CANARY}`)).toBe("consult answer …");
    expect(scrubLogLine(`reply [[signin:https://${CANARY}]] ok`)).toBe("reply …");
    expect(scrubLogLine(`note '${CANARY}' it's fine`)).toBe("note '…' it's fine");
    expect(scrubLogLine(`mail ${CANARY}@example.com`)).toBe("mail …@…");
    expect(scrubLogLine("watcher deals: failed (agent_launch_failed)")).toBe("watcher deals: failed (…)");
    expect(scrubLogLine("2026-11-12T10:00:00.000Z login ok jane acct-jane-0123456789abcdef")).toBe("2026-11-12T10:00:00.000Z login ok jane acct-jane-0123456789abcdef");
    expect(scrubLogLine(`TypeError: ${CANARY} is not a function`)).toBe("TypeError: …");
    expect(scrubLogLine(`at x: SomeException: ${CANARY}`)).toBe("at x: SomeException: …");
    expect(scrubLogLine("x".repeat(500))?.length).toBe(MAX_LINE);
  });

  it("never lets a canary reach the console log or /metrics from the managed log sites", async () => {
    const captured: string[] = [];
    const original = { log: console.log, error: console.error, warn: console.warn, info: console.info, debug: console.debug };
    console.log = (...args: unknown[]) => captured.push(args.join(" "));
    console.error = console.log;
    installContentFreeConsole();
    try {
      const log = (line: string): void => {
        console.log(`2026-11-12T10:00:00.000Z ${line}`);
      };
      // A sign-in with the canary as username and as device name.
      const dir = mkdtempSync(join(tmpdir(), "relay-canary-"));
      const hasher: PasswordHasher = { hash: (p) => Promise.resolve(`h:${p}`), verify: (p, h) => Promise.resolve(h === `h:${p}`) };
      const login = new AccountLogin({ accounts: new FileAccountStore(join(dir, "accounts.json")), devices: new FileDeviceStore(join(dir, "devices.json")), hasher, hostName: "h", trustProxy: [], now: Date.now, log });
      const post = (body: object): Request => new Request("http://h/auth/login", { method: "POST", body: JSON.stringify(body) });
      await login.handle(post({ username: CANARY, password: `${CANARY} password`, deviceName: CANARY, platform: "ios" }), "10.0.0.1");
      await login.handle(post({ username: "jane", password: "x", deviceName: CANARY, platform: CANARY }), "10.0.0.1");
      // A watcher run whose prompt and failure carry the canary.
      const watcherDir = mkdtempSync(join(tmpdir(), "relay-canary-watchers-"));
      writeFileSync(join(watcherDir, "watchers.json"), JSON.stringify({ watchers: [{ id: "deals", agent: "bulk-deals", every: "1h", prompt: `${CANARY} prompt` }] }));
      const service = new WatcherService({
        configPath: join(watcherDir, "watchers.json"),
        dir: join(watcherDir, "state"),
        deliver: () => Promise.reject(new AckFailure({ code: "agent_launch_failed", message: `${CANARY} turn failed` })),
        clock: new FakeClock(),
        log,
      });
      service.start();
      await service.run("deals");
      // The bridge registering a session titled with the canary (logged with its title and account email).
      const provider = new OmpBridgeProvider("/unused.sock", log, null);
      const connection = { socket: { write: (b: Uint8Array) => b.length, end: () => undefined }, buffer: "", outbound: null, session: null, sessionFile: null, pending: new Map(), gate: undefined, pid: null, herdrPane: null, retired: false, gone: Promise.withResolvers<undefined>() };
      const inner = provider as unknown as { connections: Set<unknown>; receive(connection: unknown, chunk: Uint8Array): void };
      inner.connections.add(connection);
      inner.receive(connection, Buffer.from(`${JSON.stringify({ t: "hello", sessionId: "s9", provider: "omp", title: CANARY, projectPath: "/p", status: "idle", lastActivity: CANARY, lastActivityAt: 1, canRespond: true, account: { profile: "personal", email: `${CANARY}@example.com` } })}\n`));
      // Lines other services write with content in them.
      log(`call c1: heard "${CANARY}"`);
      log(`assistant meals: turn to session s9 failed: ${CANARY}`);
      console.error(`voice [brain] ${CANARY}`);
      console.error(new Error(`${CANARY} crashed`));
      service.stop();
    } finally {
      Object.assign(console, original);
    }
    expect(captured.length).toBeGreaterThan(3);
    expect(captured.join("\n")).not.toContain(CANARY);
    expect(captured.join("\n").toLowerCase()).not.toContain(CANARY.toLowerCase());
    expect(relayMetrics.render().toLowerCase()).not.toContain(CANARY.toLowerCase());
  });
});

describe("a host without the managed block", () => {
  function surfaces(managed: Parameters<typeof managedSurfaces>[0]["managed"]) {
    const dir = mkdtempSync(join(tmpdir(), "relay-surfaces-"));
    const clock = new FakeClock();
    const household = managedHousehold(managed, dir, clock);
    const result = managedSurfaces({
      managed,
      hostName: "Home",
      devices: new FileDeviceStore(join(dir, "devices.json")),
      agentHome: dir,
      assistant: { thread: () => undefined },
      household,
      configDir: dir,
      clock,
      log: () => undefined,
    });
    return { dir, result, household };
  }

  it("exposes none of the new surfaces", () => {
    const { dir, result, household } = surfaces(undefined);
    expect(result).toEqual({ accountsOnly: false, accounts: null, login: null, watchers: null, extraFeatures: [], metricsPort: null, advertise: true, contentFreeLogs: false });
    expect(household).toBeNull();
    expect(existsSync(join(dir, "accounts.json"))).toBe(false);
    expect(existsSync(join(dir, "watchers"))).toBe(false);
    // No write guard claims the managed routes either: they stay plain 404s like any unknown path.
    for (const path of ["/auth/login", "/auth/revoke", "/watchers", "/watchers/run"]) expect(loopbackWriteBody(path)).toBeNull();
  });

  it("while a managed one in accounts mode has every one of them", () => {
    const { result } = surfaces({ pairing: "accounts", bonjour: false, profile: "consumer", allowAdvanced: false, metricsPort: 9464, trustProxy: [] });
    expect(result.accountsOnly).toBe(true);
    expect(result.login).not.toBeNull();
    expect(result.watchers).not.toBeNull();
    expect(result.extraFeatures).toEqual(["profile.consumer"]);
    expect(result.metricsPort).toBe(9464);
    expect(result.advertise).toBe(false);
    expect(result.contentFreeLogs).toBe(true);
  });
});
