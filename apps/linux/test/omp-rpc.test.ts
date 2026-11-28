import { mkdtempSync, readFileSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  childArgv,
  composeEnv,
  OmpChild,
  parseChildEnv,
  preflight,
  STDERR_MAX_BYTES,
  type ChildEnvConfig,
  type PreflightDeps,
  Unanswered,
} from "../src/agents/omp-rpc";

const SHA_A = "a".repeat(64);
const SHA_B = "b".repeat(64);

function baseConfig(over: Partial<ChildEnvConfig> = {}): ChildEnvConfig {
  return {
    v: 1,
    omp: "/opt/omp/bin/omp",
    ompSha256: SHA_A,
    bridge: "/opt/omp/relay-bridge.ts",
    bridgeSha256: SHA_B,
    config: "/Users/x/.omp/assistant/config.yml",
    path: ["/opt/omp/bin", "/usr/bin"],
    set: { FOO: "bar" },
    fromSecrets: ["API_KEY"],
    secretsFile: "/Users/x/.omp/assistant/secrets.env",
    seed: ["bun", "/eva/recap.ts"],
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
  it("unprofiled: no --profile/--extension", () => {
    expect(childArgv(cfg, { sessionDir: "/s/L1" })).toEqual([cfg.omp, "--mode", "rpc-ui", "--session-dir", "/s/L1", "--config", cfg.config]);
  });
  it("profiled with model", () => {
    expect(childArgv(cfg, { sessionDir: "/s/L1", profile: "polaris", model: "m1" })).toEqual([
      cfg.omp, "--mode", "rpc-ui", "--session-dir", "/s/L1", "--config", cfg.config, "--profile", "polaris", "--extension", cfg.bridge, "--model", "m1",
    ]);
  });
  it("never carries resume flags and needs an absolute session dir", () => {
    const argv = childArgv(cfg, { sessionDir: "/s/L1", profile: "p", model: "m" });
    expect(argv.some((a) => /resume|restore|continue/.test(a))).toBe(false);
    expect(() => childArgv(cfg, { sessionDir: "rel" })).toThrow();
  });
});

describe("preflight", () => {
  const good: PreflightDeps = {
    sha256: (p) => (p === "/real/omp" ? SHA_A : p === "/real/bridge" ? SHA_B : "0".repeat(64)),
    realpath: (p) => (p === "/opt/omp/bin/omp" ? "/real/omp" : p === "/opt/omp/relay-bridge.ts" ? "/real/bridge" : p),
    exists: (p) => p !== "/Users/x/.local/state/omp",
    isDir0700: () => true,
    which: (name) => `/usr/bin/${name}`,
    home: "/Users/x",
  };
  const secrets = () => "API_KEY=v";
  const cfg = baseConfig();

  const reason = (deps: Partial<PreflightDeps>, c = cfg, s: (f: string) => string = secrets): string => {
    const r = preflight(c, { ...good, ...deps }, s);
    return r.ok ? "" : r.reason;
  };

  it("passes with everything in place", () => {
    expect(preflight(cfg, good, secrets)).toEqual({ ok: true });
  });
  it("omp hash", () => expect(reason({ sha256: () => "f".repeat(64) })).toMatch(/omp sha256/));
  it("bridge hash", () => expect(reason({ sha256: (p) => (p === "/real/omp" ? SHA_A : "f".repeat(64)) })).toMatch(/bridge sha256/));
  it("config missing", () => expect(reason({ exists: (p) => p !== cfg.config && p !== "/Users/x/.local/state/omp" })).toMatch(/config .* not readable/));
  it("path dir missing", () => expect(reason({ exists: (p) => p !== "/usr/bin" && p !== "/Users/x/.local/state/omp" })).toMatch(/path directory \/usr\/bin/));
  it("bun unresolved", () => expect(reason({ which: () => null })).toMatch(/bun/));
  it("secret missing, by name", () => {
    expect(reason({}, baseConfig({ fromSecrets: ["API_KEY", "NOPE"] }))).toMatch(/NOPE/);
  });
  it("secrets file unreadable", () => {
    expect(
      reason({}, cfg, () => {
        throw new Error("boom");
      }),
    ).toMatch(/unreadable/);
  });
  it("omp state dir present", () => expect(reason({ exists: () => true })).toMatch(/local\/state\/omp/));
  it("session-owners not 0700", () => expect(reason({ isDir0700: () => false })).toMatch(/session-owners/));
  it("a throwing dep is a refusal, not a crash", () =>
    expect(
      reason({
        realpath: () => {
          throw new Error("ENOENT");
        },
      }),
    ).toMatch(/preflight error/));
});

// ---------------------------------------------------------------------------------------------
// OmpChild against a fake omp
// ---------------------------------------------------------------------------------------------

const FAKE = join(__dirname, "fixtures/fake-omp-rpc.ts");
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
    expect(logs.some((l) => l.includes("SIGTERM sent"))).toBe(true);
    expect(logs.some((l) => l.includes("SIGKILL sent"))).toBe(false);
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

  it("a stuck ladder is not cached: the next close runs again and reports the observed exit", async () => {
    // The first group SIGKILL is swallowed: to the ladder that is exactly a child that outlived SIGKILL.
    let swallowKill = true;
    const realKill = process.kill.bind(process);
    const kill = vi.spyOn(process, "kill").mockImplementation((pid, signal) => {
      if (pid < 0 && signal === "SIGKILL" && swallowKill) return true;
      return realKill(pid, signal);
    });
    onTestFinished(() => kill.mockRestore());
    const { child } = start(["--ignore-eof", "--ignore-term"], { timings: { eofMs: 50, termMs: 50, killMs: 100 } });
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
  });

  it("never signals once the spawn handle reported the exit", async () => {
    const { child, logs } = start();
    child.send({ type: "fake_exit", code: 0 });
    await child.exited;
    expect((await child.close("force")).outcome).toBe("clean");
    expect(logs.some((l) => l.includes("sent to group"))).toBe(false);
  });
});
