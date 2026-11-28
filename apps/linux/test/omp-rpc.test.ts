import { closeSync, existsSync, mkdtempSync, openSync, readFileSync, rmSync, statSync, writeFileSync } from "node:fs";
import { createHash } from "node:crypto";
import { spawn, spawnSync } from "node:child_process";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  childArgv,
  composeEnv,
  OmpChild,
  parseChildEnv,
  MAX_INPUT_FRAME_BYTES,
  preflight,
  preflightLane,
  sha256File,
  STDERR_MAX_BYTES,
  type ChildEnvConfig,
  type PreflightDeps,
  Unanswered,
} from "../src/agents/omp-rpc";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);
const SHA_C = "c".repeat(64);
const SHA_D = "d".repeat(64);
const SHA_E = "e".repeat(64);

function baseConfig(over: Partial<ChildEnvConfig> = {}): ChildEnvConfig {
  return {
    v: 1,
    omp: "/opt/omp/bin/omp",
    ompSha256: SHA_A,
    bridge: "/opt/omp/relay-bridge.ts",
    bridgeSha256: SHA_B,
    config: "/Users/x/.omp/assistant/config.yml",
    configSha256: SHA_C,
    path: ["/opt/omp/bin", "/usr/bin"],
    set: { FOO: "bar" },
    fromSecrets: ["API_KEY"],
    secretsFile: "/Users/x/.omp/assistant/secrets.env",
    seed: ["/opt/bun/bin/bun", "/eva/recap.ts"],
    seedSha256: { "/opt/bun/bin/bun": SHA_D, "/eva/recap.ts": SHA_E },
    lanes: ["polaris"],
    ...over,
  };
}

const rawConfig = (over: Record<string, unknown> = {}) => ({ ...baseConfig(), ...over });

describe("parseChildEnv", () => {
  it("accepts a valid config", () => {
    const r = parseChildEnv(rawConfig());
    expect(r.ok).toBe(true);
  });

  it("refuses relative paths, bad hashes, unknown keys and wrong version", () => {
    for (const bad of [
      { omp: "omp" },
      { bridge: "./b.ts" },
      { config: "c.yml" },
      { secretsFile: "s.env" },
      { path: ["bin"] },
      { ompSha256: "abc" },
      { v: 2 },
      { extra: 1 },
    ]) {
      expect(parseChildEnv(rawConfig(bad)).ok, JSON.stringify(bad)).toBe(false);
    }
    expect(parseChildEnv("nope").ok).toBe(false);
    expect(parseChildEnv(null).ok).toBe(false);
  });

  it("Sol B4 / Astra 9: refuses a seed that is not pinned by sha256 (executable and script)", () => {
    expect(parseChildEnv(rawConfig({ seed: ["bun", "/eva/recap.ts"], seedSha256: { "/eva/recap.ts": SHA_E } })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ seed: ["/opt/bun/bin/bun"], seedSha256: { "/opt/bun/bin/bun": SHA_D } })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ seedSha256: { "/opt/bun/bin/bun": SHA_D } })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ seedSha256: { "/opt/bun/bin/bun": SHA_D, "/eva/recap.ts": SHA_E, "/other": SHA_A } })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ seedSha256: { "/opt/bun/bin/bun": SHA_D, "/eva/recap.ts": "nothex" } })).ok).toBe(false);
    const withoutPins: Record<string, unknown> = rawConfig();
    delete withoutPins["seedSha256"];
    expect(parseChildEnv(withoutPins).ok).toBe(false);
  });

  it("Sol B4 / Astra 9: refuses a config without a configSha256 pin and an empty PATH", () => {
    const withoutPin: Record<string, unknown> = rawConfig();
    delete withoutPin["configSha256"];
    expect(parseChildEnv(withoutPin).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ path: [] })).ok).toBe(false);
  });

  it("refuses a config that does not name its lanes, or names a non-id (managed lanes are off unless listed)", () => {
    const withoutLanes: Record<string, unknown> = rawConfig();
    delete withoutLanes["lanes"];
    expect(parseChildEnv(withoutLanes).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ lanes: ["Polaris"] })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ lanes: [] })).ok).toBe(true);
  });

  it("refuses reserved names in set and fromSecrets", () => {
    const reserved = ["HOME", "PATH", "TMPDIR", "USER", "LOGNAME", "SHELL", "XDG_CONFIG_HOME", "PI_X", "OMP_Y", "RELAY_HOST_TOKEN", "HINDSIGHT_URL", "HERDR_SOCKET", "CMUX_A", "NODE_OPTIONS", "BUN_OPTIONS", "DYLD_INSERT_LIBRARIES", "path"];
    for (const name of reserved) {
      const inSet = parseChildEnv(rawConfig({ set: { [name]: "v" }, fromSecrets: [] }));
      expect(inSet.ok, `set ${name}`).toBe(false);
      const inSecrets = parseChildEnv(rawConfig({ set: {}, fromSecrets: [name] }));
      expect(inSecrets.ok, `secrets ${name}`).toBe(false);
    }
  });

  it("refuses ambiguous values, bad names and duplicates", () => {
    for (const value of ["", "a$b", "a`b", "a\nb"]) {
      expect(parseChildEnv(rawConfig({ set: { FOO: value } })).ok, JSON.stringify(value)).toBe(false);
    }
    expect(parseChildEnv(rawConfig({ set: { "A-B": "x" } })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ fromSecrets: ["1X"] })).ok).toBe(false);
    expect(parseChildEnv(rawConfig({ set: { API_KEY: "x" }, fromSecrets: ["API_KEY"] })).ok).toBe(false);
  });
});

describe("composeEnv", () => {
  const host = { HOME: "/Users/x", USER: "x", LOGNAME: "x", SHELL: "/bin/zsh", TMPDIR: "/tmp/x/", LANG: "en_US.UTF-8" };
  const owned = {
    RELAY_ASSISTANT: "polaris",
    RELAY_ASSISTANT_TITLE: "Polaris",
    RELAY_LAUNCH_ID: "L1",
    RELAY_AGENTS_SOCKET: "/run/agents.sock",
    RELAY_HOST_URL: "http://127.0.0.1:1",
    RELAY_HOST_TOKEN: "tok",
  };

  it("builds from nothing: allowlist, PATH, set, secrets, owned", () => {
    const secrets = "# comment\nexport API_KEY='sek ret'\nOTHER=nope\n";
    const env = composeEnv(baseConfig(), host, owned, () => secrets);
    expect(env).toEqual({ ...host, PATH: "/opt/omp/bin:/usr/bin", FOO: "bar", API_KEY: "sek ret", ...owned });
  });

  it("inherits nothing from the host process", () => {
    process.env["SOME_AMBIENT_VAR"] = "leak";
    try {
      const env = composeEnv(baseConfig({ fromSecrets: [] }), { ...host, LANG: undefined }, {}, () => "");
      expect(Object.keys(env).sort()).toEqual(["FOO", "HOME", "LOGNAME", "PATH", "SHELL", "TMPDIR", "USER"]);
    } finally {
      delete process.env["SOME_AMBIENT_VAR"];
    }
  });

  it("parses secrets: quotes stripped, no expansion, later wins, only named", () => {
    const cfg = baseConfig({ set: {}, fromSecrets: ["A", "B", "C", "D"] });
    const text = ['A="dq value"', "B='sq value'", "export C=plain=with=equals", "D=1", "D=2", "E=ignored"].join("\n");
    const env = composeEnv(cfg, host, {}, () => text);
    expect(env["A"]).toBe("dq value");
    expect(env["B"]).toBe("sq value");
    expect(env["C"]).toBe("plain=with=equals");
    expect(env["D"]).toBe("2");
    expect(env["E"]).toBeUndefined();
  });

  it("names a missing secret but never a value", () => {
    const cfg = baseConfig({ set: {}, fromSecrets: ["API_KEY", "OTHER_KEY"] });
    expect(() => composeEnv(cfg, host, {}, () => "API_KEY=topsecret123")).toThrow(/OTHER_KEY/);
    try {
      composeEnv(cfg, host, {}, () => "API_KEY=topsecret123");
    } catch (e) {
      expect(String(e)).not.toContain("topsecret123");
    }
  });

  it("refuses ambiguous secret values by name only and unreadable files", () => {
    expect(() => composeEnv(baseConfig({ set: {} }), host, {}, () => "API_KEY=a$b")).toThrow(/API_KEY/);
    expect(() =>
      composeEnv(baseConfig({ set: {} }), host, {}, () => {
        throw new Error("EACCES leaks");
      }),
    ).toThrow(/unreadable/);
  });

  it("refuses owned names outside the six", () => {
    expect(() => composeEnv(baseConfig({ fromSecrets: [] }), host, { PATH: "/evil" }, () => "")).toThrow(/not a host-owned/);
  });
});

describe("childArgv", () => {
  const cfg = baseConfig();
  const pinned = ["--no-extensions", "--extension", cfg.bridge];
  it("Sol B4 / Astra 9: unprofiled still loads exactly the pinned bridge, discovery off", () => {
    expect(childArgv(cfg, { sessionDir: "/s/L1" })).toEqual([cfg.omp, "--mode", "rpc-ui", "--session-dir", "/s/L1", "--config", cfg.config, ...pinned]);
  });
  it("profiled with model", () => {
    expect(childArgv(cfg, { sessionDir: "/s/L1", profile: "polaris", model: "m1" })).toEqual([
      cfg.omp, "--mode", "rpc-ui", "--session-dir", "/s/L1", "--config", cfg.config, ...pinned, "--profile", "polaris", "--model", "m1",
    ]);
  });
  it("Sol B4 / Astra 9: exactly one --extension, never --hook or a discovery-enabling flag", () => {
    const argv = childArgv(cfg, { sessionDir: "/s/L1", profile: "p", model: "m" });
    expect(argv.filter((a) => a === "--extension" || a === "-e" || a === "--hook" || a === "--trusted-extension")).toEqual(["--extension"]);
    expect(argv.includes("--no-extensions")).toBe(true);
  });
  it("never carries resume flags and needs an absolute session dir", () => {
    const argv = childArgv(cfg, { sessionDir: "/s/L1", profile: "p", model: "m" });
    expect(argv.some((a) => /resume|restore|continue/.test(a))).toBe(false);
    expect(() => childArgv(cfg, { sessionDir: "rel" })).toThrow();
  });
});

describe("preflight", () => {
  const real: Record<string, string> = { "/opt/omp/bin/omp": "/real/omp", "/opt/omp/relay-bridge.ts": "/real/bridge" };
  const hashes: Record<string, string> = {
    "/real/omp": SHA_A,
    "/real/bridge": SHA_B,
    "/Users/x/.omp/assistant/config.yml": SHA_C,
    "/opt/bun/bin/bun": SHA_D,
    "/eva/recap.ts": SHA_E,
  };
  const flip = (path: string) => (p: string) => Promise.resolve(p === path ? "f".repeat(64) : (hashes[p] ?? "0".repeat(64)));
  const good: PreflightDeps = {
    sha256: (p) => Promise.resolve(hashes[p] ?? "0".repeat(64)),
    realpath: (p) => real[p] ?? p,
    exists: (p) => p !== "/Users/x/.local/state/omp",
    isDir0700: () => true,
    which: (name) => `/usr/bin/${name}`,
    home: "/Users/x",
  };
  const secrets = () => "API_KEY=v";
  const cfg = baseConfig();
  const absent = (path: string) => (p: string) => p !== path && p !== "/Users/x/.local/state/omp";

  const reason = async (deps: Partial<PreflightDeps>, c = cfg, s: (f: string) => string = secrets): Promise<string> => {
    const r = await preflight(c, { ...good, ...deps }, s);
    return r.ok ? "" : r.reason;
  };

  it("passes with everything in place", async () => {
    expect(await preflight(cfg, good, secrets)).toEqual({ ok: true });
  });
  const refusals: [string, Partial<PreflightDeps>, RegExp, ChildEnvConfig?][] = [
    ["omp hash", { sha256: flip("/real/omp") }, /omp sha256/],
    ["bridge hash", { sha256: flip("/real/bridge") }, /bridge sha256/],
    ["Sol B4 / Astra 9: config hash mismatch refuses", { sha256: flip(cfg.config) }, /config sha256/],
    ["Sol B4 / Astra 9: seed executable hash mismatch refuses", { sha256: flip("/opt/bun/bin/bun") }, /seed executable sha256/],
    ["Sol B4 / Astra 9: seed script hash mismatch refuses", { sha256: flip("/eva/recap.ts") }, /seed script sha256/],
    ["Sol B4 / Astra 9: seed script missing refuses", { exists: absent("/eva/recap.ts") }, /seed script \/eva\/recap.ts missing/],
    ["config missing", { exists: absent(cfg.config) }, /config .* missing/],
    ["path dir missing", { exists: absent("/usr/bin") }, /path directory \/usr\/bin missing/],
    ["Sol B4 / Astra 9: a relative PATH entry refuses even if the config skipped parsing", {}, /path directory bin is not absolute/, baseConfig({ path: ["/usr/bin", "bin"] })],
    ["bun unresolved", { which: () => null }, /bun/],
    ["secret missing, by name", {}, /NOPE/, baseConfig({ fromSecrets: ["API_KEY", "NOPE"] })],
    ["omp state dir present", { exists: () => true }, /local\/state\/omp/],
    ["session-owners not 0700", { isDir0700: () => false }, /session-owners/],
    [
      "a throwing dep is a refusal, not a crash",
      {
        realpath: () => {
          throw new Error("ENOENT");
        },
      },
      /omp .* unreadable \(ENOENT\)/,
    ],
    ["a rejected hash (timeout, EACCES) is a refusal", { sha256: () => Promise.reject(new Error("hashing took longer")) }, /unreadable \(hashing took longer\)/],
  ];
  for (const [title, deps, want, c] of refusals) {
    it(title, async () => {
      expect(await reason(deps, c)).toMatch(want);
    });
  }
  it("secrets file unreadable", async () => {
    expect(
      await reason({}, cfg, () => {
        throw new Error("boom");
      }),
    ).toMatch(/unreadable/);
  });

  it("Sol SF failure-bound / Astra SF clock: an abort during a hash (deadline or cancelled launch) refuses at once, naming why; later pins are never hashed", async () => {
    const hashed: string[] = [];
    const stop = new AbortController();
    // A dep that never answers and ignores its signal is still cut off by preflight itself.
    const hanging: Partial<PreflightDeps> = {
      sha256: (p) => {
        hashed.push(p);
        return new Promise<string>(() => undefined);
      },
    };
    const out = preflight(cfg, { ...good, ...hanging }, secrets, stop.signal);
    expect(hashed).toEqual(["/real/omp"]);
    stop.abort(new Error("it ran out of time checking its runtime"));
    expect(await out).toEqual({ ok: false, reason: "it ran out of time checking its runtime" });
    expect(hashed).toEqual(["/real/omp"]);
    // Already aborted: nothing is hashed at all.
    const none: string[] = [];
    const aborted = AbortSignal.abort(new Error("the launch was cancelled"));
    expect(await preflight(cfg, { ...good, sha256: (p) => (none.push(p), Promise.resolve(SHA_A)) }, secrets, aborted)).toEqual({ ok: false, reason: "the launch was cancelled" });
    expect(none).toEqual([]);
  });

  describe("preflightLane (before a flip closes the pane)", () => {
    const files: Record<string, string> = { "/home/prime.md": "You are Polaris.\n" };
    const text = (f: string) => {
      const content = files[f];
      if (content === undefined) throw new Error("ENOENT");
      return content;
    };
    const readAll = (f: string) => (f === cfg.secretsFile ? secrets() : text(f));
    it("passes with a nonempty prime and a good runtime", async () => {
      expect(await preflightLane(cfg, "polaris", "/home/prime.md", good, readAll)).toEqual({ ok: true });
    });
    it("Sol B4 / Astra 9: refuses a missing prime", async () => {
      expect(await preflightLane(cfg, "polaris", "/home/none.md", good, readAll)).toEqual({ ok: false, reason: "prime /home/none.md missing or unreadable" });
    });
    it("Sol B4 / Astra 9: refuses an empty (whitespace-only) prime", async () => {
      files["/home/blank.md"] = " \n\t\n";
      expect(await preflightLane(cfg, "polaris", "/home/blank.md", good, readAll)).toEqual({ ok: false, reason: "prime /home/blank.md is empty" });
    });
    it("refuses an id not in lanes", async () => {
      const r = await preflightLane(cfg, "nova", "/home/prime.md", good, readAll);
      expect(r.ok ? "" : r.reason).toMatch(/nova is not enabled/);
    });
    it("Sol B4 / Astra 9: a runtime pin mismatch refuses even with a good prime", async () => {
      expect(await preflightLane(cfg, "polaris", "/home/prime.md", { ...good, sha256: flip("/eva/recap.ts") }, readAll)).toMatchObject({ ok: false });
    });
  });
});

describe("sha256File", () => {
  it("Astra 9: hashes a large file without stalling the event loop", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-hash-"));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const file = join(dir, "big.bin");
    const big = Buffer.alloc(192 * 1024 * 1024, 7);
    writeFileSync(file, big);
    const want = createHash("sha256").update(big).digest("hex");
    let last = performance.now();
    let worst = 0;
    let ticks = 0;
    const timer = setInterval(() => {
      const now = performance.now();
      worst = Math.max(worst, now - last);
      last = now;
      ticks += 1;
    }, 5);
    const started = performance.now();
    const got = await sha256File(file);
    const took = performance.now() - started;
    clearInterval(timer);
    expect(got).toBe(want);
    // Real timers on purpose: this measures the real loop. A synchronous hash blocks it for the whole hash
    // (worst gap ≈ took; measured 64 ms of a 64 ms hash here); streamed, no gap comes near a quarter of it.
    expect(ticks).toBeGreaterThan(took / 50);
    expect(worst).toBeLessThan(Math.max(25, took / 4));
  }, 30_000);

  it("Astra 9: bounded: a read that does not finish in time rejects", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-hash-"));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const fifo = join(dir, "never");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    await expect(sha256File(fifo, 200)).rejects.toThrow(/took longer than 200 ms/);
  });

  it("rejects a missing file", async () => {
    await expect(sha256File("/nonexistent/omp-hash-test")).rejects.toThrow(/ENOENT/);
  });

  it("Sol SF failure-bound: aborting its signal stops a hash at once and closes the stream", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-hash-"));
    onTestFinished(() => {
      rmSync(dir, { recursive: true, force: true });
    });
    const fifo = join(dir, "never");
    expect(spawnSync("mkfifo", [fifo]).status).toBe(0);
    const stop = new AbortController();
    const hashing = sha256File(fifo, 60_000, stop.signal);
    stop.abort(new Error("cancelled"));
    await expect(hashing).rejects.toThrow("cancelled");
    await expect(sha256File(fifo, 60_000, AbortSignal.abort(new Error("already")))).rejects.toThrow("already");
  });
});

// ---------------------------------------------------------------------------------------------
// OmpChild against a fake omp
// ---------------------------------------------------------------------------------------------

const FAKE = join(__dirname, "fixtures/fake-omp-rpc.ts");
/** r14 Astra 1's fixture: a daemon in the child's group serving another client (`fixtures/group-daemon.ts`). */
const GROUP_DAEMON = join(__dirname, "fixtures/group-daemon.ts");
const children: OmpChild[] = [];
const dirs: string[] = [];

afterEach(() => {
  for (const c of children.splice(0)) {
    try {
      process.kill(-c.identity.pgid, "SIGKILL");
    } catch {
      // already gone
    }
  }
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

interface Started {
  child: OmpChild;
  logs: string[];
  frames: Record<string, unknown>[];
  errors: string[];
  stderrPath: string;
}

function start(flags: string[] = [], o: Partial<Parameters<typeof OmpChild.spawn>[0]> = {}): Started {
  const dir = mkdtempSync(join(tmpdir(), "omp-rpc-"));
  dirs.push(dir);
  const logs: string[] = [];
  const stderrPath = join(dir, "stderr.log");
  const child = OmpChild.spawn({
    argv: ["bun", FAKE, ...flags],
    env: { PATH: process.env["PATH"] ?? "/usr/bin:/bin" },
    cwd: dir,
    launchId: "L-test",
    stderrPath,
    log: (l) => logs.push(l),
    timings: { eofMs: 400, termMs: 400, killMs: 400 },
    ...o,
  });
  children.push(child);
  const frames: Record<string, unknown>[] = [];
  const errors: string[] = [];
  child.onFrame = (f) => frames.push(f);
  child.onProtocolError = (r) => errors.push(r);
  return { child, logs, frames, errors, stderrPath };
}

const until = async (cond: () => boolean, ms = 5000) => {
  const t0 = Date.now();
  while (!cond()) {
    if (Date.now() - t0 > ms) throw new Error("timed out waiting");
    await new Promise((r) => setTimeout(r, 10));
  }
};

const isAlive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

describe("OmpChild requests", () => {
  it("records identity with its own process group", async () => {
    const { child } = start();
    expect(child.identity.pgid).toBe(child.identity.pid);
    expect(child.identity.launchId).toBe("L-test");
    expect((await child.close("quiet")).outcome).toBe("clean");
  });

  it("r8 C2: the lane's record tag (holdFd) is the child's fd 3, so lsof names the child (and only it) as its holder", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-rpc-tag-"));
    dirs.push(dir);
    const tag = join(dir, "polaris.L-test.child.tag");
    const fd = openSync(tag, "w");
    const { child } = start([], { holdFd: fd });
    closeSync(fd);
    const holders = spawnSync("/usr/sbin/lsof", ["-t", "--", tag], { encoding: "utf8" }).stdout.trim().split("\n");
    expect(holders).toEqual([String(child.identity.pid)]);
    expect(spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(child.identity.pid)], { encoding: "utf8" }).stdout.trim()).toBe(String(child.identity.pid));
    expect((await child.close("quiet")).outcome).toBe("clean");
  });

  it("correlates responses by id with interleaved frames and out-of-order replies", async () => {
    const { child, frames } = start(["--hello"]);
    const slow = child.request({ type: "prompt", message: "a", delayMs: 150 }, 3000);
    const fast = child.request({ type: "abort", delayMs: 0 }, 3000);
    const withFrames = child.request(
      { type: "fake_frames", frames: [{ type: "message_update", n: 1 }, { type: "response", id: "someone-else", command: "x", success: true }] },
      3000,
    );
    const [s, f, w] = await Promise.all([slow, fast, withFrames]);
    expect(s["command"]).toBe("prompt");
    expect(f["command"]).toBe("abort");
    expect(w["command"]).toBe("fake_frames");
    expect(new Set([s["id"], f["id"], w["id"]]).size).toBe(3);
    await until(() => frames.length >= 3);
    expect(frames.map((x) => x["type"])).toEqual(["ready", "message_update", "response"]);
  });

  it("resolves failure responses too", async () => {
    const { child } = start();
    const r = await child.request({ type: "set_model" }, 3000);
    expect(r["success"]).toBe(true);
  });

  it("getState returns data; null on timeout", async () => {
    const { child } = start(['--state={"isStreaming":true,"model":"m"}']);
    expect(await child.getState()).toMatchObject({ isStreaming: true, model: "m", sessionId: "fake-session" });
    const slow = start(["--delay=500"]);
    expect(await slow.child.getState(50)).toBeNull();
  });

  it("rejects on timeout", async () => {
    const { child } = start();
    const timedOut = await child.request({ type: "fake_silent" }, 100).catch((e: unknown) => e);
    // Written, never answered: the caller cannot tell whether omp acted on it.
    expect(timedOut).toBeInstanceOf(Unanswered);
    expect(timedOut).toMatchObject({ why: "timeout" });
    // the child is still usable
    expect((await child.request({ type: "abort" }, 3000))["success"]).toBe(true);
  });

  it("routes extension_ui_request to onFrame and send() writes a line", async () => {
    const { child, frames } = start(["--emit-ui"]);
    await until(() => frames.length === 1);
    expect(frames[0]).toMatchObject({ type: "extension_ui_request", id: "ui-1" });
    child.send({ type: "extension_ui_response", id: "ui-1", confirmed: true });
    expect((await child.request({ type: "abort" }, 3000))["success"]).toBe(true);
  });

  it("rejects pending requests and refuses new ones after exit (EPIPE)", async () => {
    const { child } = start();
    const pending = child.request({ type: "fake_silent" }, 5000);
    child.send({ type: "fake_exit", code: 7 });
    await expect(pending).rejects.toMatchObject({ why: "exited" });
    expect(await child.exited).toMatchObject({ code: 7 });
    expect(child.alive()).toBe(false);
    expect(() => child.send({ type: "abort" })).toThrow(/closed/);
    // Never written: a plain error, not `Unanswered`.
    const unwritten = await child.request({ type: "abort" }, 1000).catch((e: unknown) => e);
    expect(unwritten).not.toBeInstanceOf(Unanswered);
    expect(String(unwritten)).toMatch(/closed/);
  });

  it("Astra 3c: a success, a late error and the result coalesced in one read are handled in order: the caller's onAnswer runs before the next frame", async () => {
    const { child, frames } = start();
    const order: string[] = [];
    child.onFrame = (f) => {
      frames.push(f);
      if (f["id"] === "p1") order.push(`frame ${String(f["type"])} ${String(f["success"] ?? f["status"] ?? "")}`);
    };
    const answered = child.request({ type: "fake_silent", id: "p1" }, 3000, (f) => order.push(`answer ${String(f["success"])}`));
    const lines = [
      { id: "p1", type: "response", command: "prompt", success: true },
      { id: "p1", type: "response", command: "prompt", success: false, error: "failed after admission" },
      { type: "prompt_result", id: "p1", agentInvoked: true, status: "error" },
    ];
    child.send({ type: "fake_raw", raw: lines.map((l) => `${JSON.stringify(l)}\n`).join("") });
    const first = await answered;
    order.push("caller resumed");
    expect(first["success"]).toBe(true);
    expect(order).toEqual(["answer true", "frame response false", "frame prompt_result error", "caller resumed"]);
  });

  it("Sol B5: a line longer than MAX_INPUT_FRAME_BYTES is refused before anything is written (a plain error, not Unanswered)", async () => {
    const { child } = start();
    const huge = "x".repeat(MAX_INPUT_FRAME_BYTES);
    const refused = await child.request({ type: "prompt", message: huge }, 1000).catch((e: unknown) => e);
    expect(refused).not.toBeInstanceOf(Unanswered);
    expect(String(refused)).toMatch(/too large for omp/);
    // The phone's largest turn (4 photos at the protocol's cap) still fits.
    expect(MAX_INPUT_FRAME_BYTES).toBeGreaterThanOrEqual(4 * 6 * 1024 * 1024 + 64 * 1024);
    expect((await child.request({ type: "abort" }, 3000))["success"]).toBe(true);
  });
});

describe("OmpChild stdout limits", () => {
  it("fires once for a line over the cap before its newline, then stops parsing", async () => {
    const { child, frames, errors } = start([], { maxFrameBytes: 1024 });
    // no newline in the first 4 KiB: the cap trips mid-line
    child.send({ type: "fake_raw", raw: `${"y".repeat(4096)}` });
    await until(() => errors.length === 1);
    child.send({ type: "fake_raw", raw: `\n{"type":"after"}\n` });
    await new Promise((r) => setTimeout(r, 200));
    expect(errors).toHaveLength(1);
    expect(errors[0]).toMatch(/exceeds 1024/);
    expect(frames.find((f) => f["type"] === "after")).toBeUndefined();
  });

  it("fires for an oversized line emitted at start, later frames dropped", async () => {
    const { frames, errors } = start(["--emit-oversized=5000"], { maxFrameBytes: 1000 });
    await until(() => errors.length === 1);
    expect(errors).toHaveLength(1);
    expect(frames).toHaveLength(0);
  });

  it("accepts a frame at the cap and rejects one byte over", async () => {
    const small = start([], { maxFrameBytes: 400 });
    const pad = (n: number) => ({ type: "response", id: "nobody", pad: "z".repeat(n) });
    const base = JSON.stringify(pad(0)).length;
    small.child.send({ type: "fake_frames", frames: [pad(400 - base)] });
    await until(() => small.frames.some((f) => f["id"] === "nobody"));
    expect(small.errors).toHaveLength(0);
    small.child.send({ type: "fake_frames", frames: [pad(401 - base)] });
    await until(() => small.errors.length === 1);
  });

  it("reports a garbage line and keeps reading", async () => {
    const { child, frames, errors } = start(["--emit-garbage"]);
    await until(() => errors.length === 1);
    expect(errors[0]).toMatch(/not JSON/);
    expect(errors[0]).not.toContain("this is not json");
    child.send({ type: "fake_frames", frames: [{ type: "still_ok" }] });
    await until(() => frames.some((f) => f["type"] === "still_ok"));
  });

  it("keeps stderr in a bounded file", async () => {
    const { child, stderrPath } = start();
    child.send({ type: "fake_exit", code: 0 });
    await child.exited;
    expect(statSync(stderrPath).size).toBeLessThanOrEqual(STDERR_MAX_BYTES);
  });

  it("captures stderr from the child", async () => {
    const { child, stderrPath } = start(["--hello"], { argv: ["bun", "-e", "console.error('boom-line'); setTimeout(()=>{}, 50)"] });
    await child.exited;
    expect(readFileSync(stderrPath, "utf8")).toContain("boom-line");
  });
});

describe("OmpChild close ladder", () => {
  it("clean: EOF, exit 0", async () => {
    const { child } = start();
    const r = await child.close("quiet");
    expect(r).toMatchObject({ outcome: "clean", code: 0, signal: null });
    expect(child.alive()).toBe(false);
  });

  it("exit_error: nonzero exit on EOF", async () => {
    const { child } = start(["--exit-on-eof=3"]);
    expect(await child.close("operator")).toMatchObject({ outcome: "exit_error", code: 3 });
  });

  it("forced: ignores EOF, dies on SIGTERM", async () => {
    const { child, logs } = start(["--ignore-eof"]);
    const r = await child.close("quiet");
    expect(r.outcome).toBe("forced");
    expect(r.signal).toBe("SIGTERM");
    expect(logs.some((l) => l.includes("SIGTERM to it sent"))).toBe(true);
    expect(logs.some((l) => l.includes("SIGKILL to it sent"))).toBe(false);
  });

  it("forced via SIGKILL when SIGTERM is ignored", async () => {
    const { child } = start(["--ignore-eof", "--ignore-term"]);
    const r = await child.close("quiet");
    expect(r).toMatchObject({ outcome: "forced", signal: "SIGKILL" });
  });

  it("force mode skips the EOF wait", async () => {
    const { child } = start(["--ignore-eof"], { timings: { eofMs: 30_000, termMs: 2000, killMs: 2000 } });
    const t0 = Date.now();
    const r = await child.close("force");
    expect(r.outcome).toBe("forced");
    expect(Date.now() - t0).toBeLessThan(3000);
  });

  it("a force call joining a running quiet close skips the remaining EOF wait", async () => {
    const { child } = start(["--ignore-eof"], { timings: { eofMs: 30_000, termMs: 2000, killMs: 2000 } });
    const first = child.close("quiet");
    await new Promise((r) => setTimeout(r, 50));
    const second = child.close("force");
    expect(second).toBe(first);
    expect((await first).outcome).toBe("forced");
  });

  it("concurrent and repeated closes share one result", async () => {
    const { child } = start();
    const [a, b] = await Promise.all([child.close("quiet"), child.close("operator")]);
    expect(a).toBe(b);
    expect(await child.close("force")).toBe(a);
  });

  it("closing an already exited child reports its exit", async () => {
    const { child } = start();
    child.send({ type: "fake_exit", code: 4 });
    await child.exited;
    expect(await child.close("quiet")).toMatchObject({ outcome: "exit_error", code: 4 });
  });

  it("r13, r14: the ladder signals the child alone (never its group: r14 Astra 1) while its spawn handle has not reaped it, and nothing else; a stuck ladder is not cached: the next close runs again and reports the observed exit", async () => {
    // The first SIGKILL to the child is swallowed: to the ladder that is exactly a child that outlived SIGKILL.
    let swallowKill = true;
    let target = 0;
    const targets: number[] = [];
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal !== 0 && signal !== undefined) targets.push(pid);
      if (pid === target && signal === "SIGKILL" && swallowKill) return true;
      return realKill(pid, signal);
    });
    onTestFinished(() => kill.mockRestore());
    const { child } = start(["--ignore-eof", "--ignore-term"], { timings: { eofMs: 50, termMs: 50, killMs: 100 } });
    target = child.identity.pid;
    // Its SIGTERM handler is installed once it answers; a SIGTERM before that would end it as `forced`.
    expect(await child.getState()).not.toBeNull();
    const first = await child.close("operator");
    expect(first.outcome).toBe("stuck");
    expect(isAlive(child.identity.pid)).toBe(true);
    swallowKill = false;
    const second = await child.close("operator");
    expect(second.outcome).toBe("forced");
    expect(second.signal).toBe("SIGKILL");
    expect(isAlive(child.identity.pid)).toBe(false);
    expect(targets).toEqual([target, target, target, target]);
  });

  it("r14 Astra 1 (a daemon in the child's group serving another client, real processes): the live child started a server in its own group; an independent client in another session asks it for work, and the server's worker (empty environment) runs in the child's group. A force close sends SIGTERM to the child alone: the server and the worker are never signalled, the worker finishes and the other client gets its answer", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omp-rpc-group-"));
    dirs.push(dir);
    const targets: string[] = [];
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (signal !== 0 && signal !== undefined) targets.push(`${String(signal)} ${String(pid)}`);
      return realKill(pid, signal);
    });
    onTestFinished(() => kill.mockRestore());
    const { child } = start([], { argv: ["bun", GROUP_DAEMON, "leader", dir, "stay"], timings: { eofMs: 30_000, termMs: 2000, killMs: 2000 } });
    const leader = child.identity.pid;
    await until(() => existsSync(join(dir, "server.pid")));
    const server = Number(readFileSync(join(dir, "server.pid"), "utf8"));
    const client = spawn("bun", [GROUP_DAEMON, "client", dir], { detached: true, stdio: ["ignore", "pipe", "ignore"] });
    let answer = "";
    client.stdout?.on("data", (chunk: Buffer) => (answer += chunk.toString()));
    const clientExit = Promise.withResolvers<number | null>();
    client.once("close", clientExit.resolve);
    await until(() => existsSync(join(dir, "worker.pid")) && readFileSync(join(dir, "worker.pid"), "utf8").endsWith("\n"));
    const worker = Number(readFileSync(join(dir, "worker.pid"), "utf8"));
    onTestFinished(() => {
      for (const pid of [server, worker])
        try {
          realKill(pid, "SIGKILL");
        } catch {
          // already gone
        }
    });
    // The worker is in the live child's group; the client is not (its own session).
    const pgid = (pid: number): number => Number(spawnSync("/bin/ps", ["-o", "pgid=", "-p", String(pid)], { encoding: "utf8" }).stdout.trim());
    expect([pgid(server), pgid(worker)]).toEqual([leader, leader]);
    expect(pgid(client.pid as number)).not.toBe(leader);
    const closed = await child.close("force");
    expect(closed).toMatchObject({ outcome: "forced", signal: "SIGTERM" });
    expect(targets).toEqual([`SIGTERM ${String(leader)}`]);
    expect([isAlive(server), isAlive(worker)]).toEqual([true, true]);
    writeFileSync(join(dir, "release"), "go\n");
    expect(await clientExit.promise).toBe(0);
    expect(answer.trim()).toBe("done");
    expect(isAlive(server)).toBe(true);
  });

  it("never signals once the spawn handle reported the exit", async () => {
    const { child, logs } = start();
    child.send({ type: "fake_exit", code: 0 });
    await child.exited;
    expect((await child.close("force")).outcome).toBe("clean");
    expect(logs.some((l) => l.includes(" sent"))).toBe(false);
  });
});
