import { mkdtempSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { accountCommand, type AccountCliDeps } from "../src/accounts/cli";
import { FailureLimiter } from "../src/accounts/limiter";
import { AccountLogin, type PasswordHasher } from "../src/accounts/login";
import { cidrContains, clientAddress, parseCidr } from "../src/accounts/proxy";
import { accountOfDevice, FileAccountStore, householdOwner } from "../src/accounts/store";
import { FileDeviceStore } from "../src/device-store";
import { relayMetrics } from "../src/metrics/relay";

/** Bun.password is not there under vitest (Node); the login logic does not care how hashes look. */
class FakeHasher implements PasswordHasher {
  verified: string[] = [];
  hash(password: string): Promise<string> {
    return Promise.resolve(`hash:${password}`);
  }
  verify(password: string, hash: string): Promise<boolean> {
    this.verified.push(hash);
    return Promise.resolve(hash === `hash:${password}`);
  }
}

function setup(options: { trustProxy?: string[] } = {}) {
  const dir = mkdtempSync(join(tmpdir(), "relay-accounts-"));
  const accounts = new FileAccountStore(join(dir, "accounts.json"));
  const devices = new FileDeviceStore(join(dir, "devices.json"));
  const hasher = new FakeHasher();
  const logs: string[] = [];
  let now = 1_000_000;
  accounts.put("jane", "hash:correct horse battery");
  const login = new AccountLogin({
    accounts,
    devices,
    hasher,
    hostName: "Family Server",
    trustProxy: (options.trustProxy ?? []).map((cidr) => parseCidr(cidr) ?? { v6: false, base: 0n, bits: 32 }),
    now: () => now,
    log: (line) => logs.push(line),
  });
  return {
    dir,
    accounts,
    devices,
    hasher,
    logs,
    login,
    advance: (ms: number) => {
      now += ms;
    },
  };
}

function post(body: unknown, headers: Record<string, string> = {}): Request {
  return new Request("http://relay.example/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: typeof body === "string" ? body : JSON.stringify(body),
  });
}

const good = { username: "jane", password: "correct horse battery", deviceName: "Jane's iPhone", platform: "ios", appVersion: "1.4.2" };

describe("POST /auth/login", () => {
  it("issues a device for the right password and saves its secret", async () => {
    const h = setup();
    const before = relayMetrics.render();
    const response = await h.login.handle(post(good), "172.30.0.5");
    expect(response.status).toBe(200);
    const body = (await response.json()) as { deviceId: string; secretHex: string; hostName: string };
    expect(body.deviceId).toMatch(/^acct-jane-[0-9a-f]{16}$/);
    expect(body.secretHex).toMatch(/^[0-9a-f]{64}$/);
    expect(body.hostName).toBe("Family Server");
    expect(Buffer.from(h.devices.secret(body.deviceId) ?? []).toString("hex")).toBe(body.secretHex);
    expect(h.devices.pairedDevices().find((d) => d.id === body.deviceId)?.name).toBe("Jane's iPhone (jane)");
    expect(h.accounts.platformOf(body.deviceId)).toBe("ios");
    expect(accountOfDevice(body.deviceId)).toBe("jane");
    expect(h.logs).toEqual([`login ok jane ${body.deviceId}`]);
    expect(h.logs.join("\n")).not.toContain(body.secretHex);
    expect(h.logs.join("\n")).not.toContain("correct horse");
    expect(relayMetrics.render()).not.toBe(before);
    expect(relayMetrics.render()).toMatch(/relay_auth_logins_total\{result="ok"\} \d+/);
  });

  it("lowercases and trims the username a phone keyboard capitalized", async () => {
    const h = setup();
    const response = await h.login.handle(post({ ...good, username: " Jane " }), "10.0.0.1");
    expect(response.status).toBe(200);
  });

  it("answers the same 401 for a wrong password and an unknown user, verifying a hash for both", async () => {
    const h = setup();
    const wrong = await h.login.handle(post({ ...good, password: "wrong password!" }), "10.0.0.1");
    const unknown = await h.login.handle(post({ ...good, username: "bob" }), "10.0.0.1");
    expect(wrong.status).toBe(401);
    expect(unknown.status).toBe(401);
    expect(await wrong.json()).toEqual({ error: "invalid_credentials" });
    expect(await unknown.json()).toEqual({ error: "invalid_credentials" });
    expect(h.hasher.verified).toHaveLength(2);
    expect(h.hasher.verified[1]).toMatch(/^hash:[0-9a-f]{32}$/); // the dummy hash
    expect(h.devices.pairedDevices()).toEqual([]);
    expect(h.logs).toEqual(["login failed invalid_credentials", "login failed invalid_credentials"]);
  });

  it("answers 400 bad_request for malformed or oversized bodies", async () => {
    const h = setup();
    for (const body of ["not json", { username: "jane" }, { ...good, platform: "android" }, { ...good, password: "x".repeat(2000) }, "x".repeat(20_000)]) {
      const response = await h.login.handle(post(body), "10.0.0.1");
      expect(response.status).toBe(400);
      expect(await response.json()).toEqual({ error: "bad_request" });
    }
  });

  it("locks a username after 5 failures for 15 minutes, even for the right password", async () => {
    const h = setup();
    for (let i = 0; i < 5; i += 1) {
      const response = await h.login.handle(post({ ...good, password: `wrong ${String(i)} guess` }), `10.0.0.${String(i + 1)}`);
      expect(response.status).toBe(401);
    }
    const locked = await h.login.handle(post(good), "10.0.0.99");
    expect(locked.status).toBe(429);
    const body = (await locked.json()) as { error: string; retryAfterSec: number };
    expect(body.error).toBe("rate_limited");
    expect(body.retryAfterSec).toBe(900);
    h.advance(15 * 60_000);
    expect((await h.login.handle(post(good), "10.0.0.99")).status).toBe(200);
  });

  it("locks a client address after 20 failures across usernames", async () => {
    const h = setup();
    for (let i = 0; i < 20; i += 1) {
      expect((await h.login.handle(post({ ...good, username: `user${String(i)}` }), "203.0.113.7")).status).toBe(401);
    }
    expect((await h.login.handle(post(good), "203.0.113.7")).status).toBe(429);
    expect((await h.login.handle(post(good), "203.0.113.8")).status).toBe(200);
  });

  it("believes X-Forwarded-For only from a trusted proxy, and only its right-most hop", async () => {
    const h = setup({ trustProxy: ["172.30.0.0/24"] });
    // Behind the trusted proxy: the client in the right-most hop is limited, not the proxy.
    for (let i = 0; i < 20; i += 1) {
      await h.login.handle(post({ ...good, username: `u${String(i)}` }, { "x-forwarded-for": "6.6.6.6, 198.51.100.4" }), "172.30.0.2");
    }
    expect((await h.login.handle(post(good), "172.30.0.2")).status).toBe(200);
    expect((await h.login.handle(post(good, { "x-forwarded-for": "198.51.100.4" }), "172.30.0.2")).status).toBe(429);
    // A client forging the header from outside the proxy range is limited by its own address.
    const direct = setup({ trustProxy: ["172.30.0.0/24"] });
    for (let i = 0; i < 20; i += 1) {
      await direct.login.handle(post({ ...good, username: `u${String(i)}` }, { "x-forwarded-for": `9.9.9.${String(i)}` }), "203.0.113.50");
    }
    expect((await direct.login.handle(post(good, { "x-forwarded-for": "1.2.3.4" }), "203.0.113.50")).status).toBe(429);
  });

  /** One turn of the event loop: lets the sign-ins started so far reach their verify. */
  const tick = (): Promise<void> => {
    const { promise, resolve } = Promise.withResolvers<void>();
    setImmediate(resolve);
    return promise;
  };

  /** A verify that waits until `release`, like a request landing inside one slow argon2 call. */
  function heldVerify(hasher: FakeHasher): (() => void)[] {
    const releases: (() => void)[] = [];
    hasher.verify = (password, hash) => {
      const { promise, resolve } = Promise.withResolvers<boolean>();
      releases.push(() => resolve(hash === `hash:${password}`));
      return promise;
    };
    return releases;
  }

  it("counts guesses still being verified, so a concurrent burst gets at most 5 tries on a username", async () => {
    const h = setup();
    const releases = heldVerify(h.hasher);
    const pending: Promise<Response>[] = [];
    for (let i = 0; i < 30; i += 1) {
      pending.push(h.login.handle(post({ ...good, password: `wrong ${String(i)} guess` }), `10.1.0.${String(i + 1)}`));
      await tick();
    }
    for (let release = releases.shift(); release !== undefined; release = releases.shift()) {
      release();
      await tick();
    }
    const statuses = await Promise.all(pending.map(async (response) => (await response).status));
    expect(statuses.filter((status) => status === 401).length).toBeLessThanOrEqual(5);
    expect(statuses.filter((status) => status === 429).length).toBeGreaterThanOrEqual(25);
    expect(h.devices.pairedDevices()).toEqual([]);
  });

  it("issues no device when the account is removed or re-passworded while its password is verified", async () => {
    for (const change of ["remove", "passwd"] as const) {
      const h = setup();
      const releases = heldVerify(h.hasher);
      const pending = h.login.handle(post(good), "10.0.0.1");
      await tick();
      if (change === "remove") h.accounts.remove("jane");
      else h.accounts.put("jane", "hash:a brand new password");
      releases.shift()?.();
      expect((await pending).status).toBe(401);
      expect(h.devices.pairedDevices()).toEqual([]);
    }
  });
});

describe("trustProxy", () => {
  it("parses IPv4 and IPv6 CIDRs and matches mapped addresses", () => {
    const v4 = parseCidr("172.30.0.0/24");
    if (v4 === null) throw new Error("no cidr");
    expect(cidrContains(v4, "172.30.0.10")).toBe(true);
    expect(cidrContains(v4, "::ffff:172.30.0.10")).toBe(true);
    expect(cidrContains(v4, "172.30.1.10")).toBe(false);
    const v6 = parseCidr("fd00::/8");
    if (v6 === null) throw new Error("no cidr");
    expect(cidrContains(v6, "fd12:3456::1")).toBe(true);
    expect(cidrContains(v6, "fe80::1")).toBe(false);
    expect(parseCidr("10.0.0.1")?.bits).toBe(32);
    for (const bad of ["300.1.1.1/8", "10.0.0.0/33", "nope", "1::2::3/64", "10.0.0.0/8/1"]) expect(parseCidr(bad)).toBeNull();
  });

  it("takes the right-most hop from a trusted peer and the peer otherwise", () => {
    const trusted = [parseCidr("10.0.0.0/8")].filter((c) => c !== null);
    expect(clientAddress("10.1.2.3", "1.1.1.1, 2.2.2.2", trusted)).toBe("2.2.2.2");
    expect(clientAddress("::ffff:10.1.2.3", "2.2.2.2", trusted)).toBe("2.2.2.2");
    expect(clientAddress("10.1.2.3", "garbage", trusted)).toBe("10.1.2.3");
    expect(clientAddress("8.8.8.8", "2.2.2.2", trusted)).toBe("8.8.8.8");
    expect(clientAddress("8.8.8.8", null, [])).toBe("8.8.8.8");
  });
});

describe("FailureLimiter", () => {
  it("counts attempts in flight toward the limit until they end", () => {
    const limiter = new FailureLimiter({ limit: 3, windowMs: 1000, lockMs: 5000, now: () => 0 });
    limiter.fail("k");
    limiter.begin("k");
    expect(limiter.lockedFor("k")).toBe(0);
    limiter.begin("k");
    expect(limiter.lockedFor("k")).toBeGreaterThan(0); // 1 failure + 2 in flight reaches 3
    limiter.end("k", false);
    expect(limiter.lockedFor("k")).toBe(0);
    limiter.end("k", true);
    expect(limiter.lockedFor("k")).toBe(0); // 2 failures, none in flight
    limiter.fail("k");
    expect(limiter.lockedFor("k")).toBe(5000);
  });

  it("locks at the limit inside the window and forgets failures outside it", () => {
    let now = 0;
    const limiter = new FailureLimiter({ limit: 3, windowMs: 1000, lockMs: 5000, now: () => now });
    limiter.fail("k");
    limiter.fail("k");
    now = 1500; // the first two aged out
    limiter.fail("k");
    expect(limiter.lockedFor("k")).toBe(0);
    limiter.fail("k");
    limiter.fail("k");
    expect(limiter.lockedFor("k")).toBe(5000);
    now += 5000;
    expect(limiter.lockedFor("k")).toBe(0);
  });
});

describe("relay-linux account", () => {
  function cli(password = "a long enough password") {
    const dir = mkdtempSync(join(tmpdir(), "relay-account-cli-"));
    const printed: string[] = [];
    const signedOut: string[][] = [];
    const unregistered: string[] = [];
    const threads = { started: false };
    const deps: AccountCliDeps = {
      accounts: new FileAccountStore(join(dir, "accounts.json")),
      devices: new FileDeviceStore(join(dir, "devices.json")),
      pushTokens: { unregister: (id) => unregistered.push(id) },
      hasher: new FakeHasher(),
      readPassword: () => Promise.resolve(password),
      signOut: (ids) => {
        signedOut.push(ids);
        return Promise.resolve(true);
      },
      print: (line) => printed.push(line),
      ownerThreadsStarted: () => threads.started,
    };
    return { dir, deps, printed, signedOut, unregistered, threads };
  }

  it("adds an account with a 0600 file and refuses short passwords and bad names", async () => {
    const c = cli();
    await accountCommand("add", ["jane"], c.deps);
    expect(c.deps.accounts.get("jane")?.hash).toBe("hash:a long enough password");
    expect(statSync(join(c.dir, "accounts.json")).mode & 0o777).toBe(0o600);
    await expect(accountCommand("add", ["jane"], c.deps)).rejects.toThrow(/already exists/);
    await expect(accountCommand("add", ["Jane!"], c.deps)).rejects.toThrow(/username/);
    await expect(accountCommand("add", ["bob"], cli("short").deps)).rejects.toThrow(/at least 10/);
  });

  it("passwd and remove sign out exactly that account's devices", async () => {
    const c = cli();
    await accountCommand("add", ["jane"], c.deps);
    await accountCommand("add", ["jane-x"], c.deps);
    const secret = new Uint8Array(32);
    c.deps.devices.save(secret, "acct-jane-0123456789abcdef", "iPhone (jane)");
    c.deps.devices.save(secret, "acct-jane-x-0123456789abcdef", "iPad (jane-x)");
    c.deps.devices.save(secret, "relay-desktop", "Relay Desktop");
    await accountCommand("list", [], c.deps);
    expect(c.printed.slice(-2)).toEqual(["jane  owner  no limit  1 device(s)", "jane-x  member  no limit  1 device(s)"]);
    await accountCommand("passwd", ["jane"], c.deps);
    expect(c.signedOut).toEqual([["acct-jane-0123456789abcdef"]]);
    expect(c.unregistered).toEqual(["acct-jane-0123456789abcdef"]);
    expect(c.deps.devices.pairedDevices().map((d) => d.id).sort()).toEqual(["acct-jane-x-0123456789abcdef", "relay-desktop"]);
    await accountCommand("remove", ["jane-x"], c.deps);
    expect(c.deps.accounts.users()).toEqual(["jane"]);
    expect(c.deps.devices.pairedDevices().map((d) => d.id)).toEqual(["relay-desktop"]);
    expect(c.printed.join("\n")).not.toContain("a long enough password");
  });

  it("makes the first account the owner, takes roles and limits, and keeps both across a password change", async () => {
    const c = cli();
    await accountCommand("add", ["dan"], c.deps);
    await accountCommand("add", ["jane", "--limit", "25"], c.deps);
    expect(c.printed.slice(-2)).toEqual([expect.stringMatching(/^added dan as the owner/) as string, expect.stringMatching(/^added jane as a member/) as string]);
    expect(c.deps.accounts.get("jane")?.monthlyLimitUsd).toBe(25);
    await accountCommand("limit", ["dan", "40.5"], c.deps);
    await accountCommand("passwd", ["dan"], c.deps);
    expect(c.deps.accounts.get("dan")).toMatchObject({ monthlyLimitUsd: 40.5 });
    await accountCommand("limit", ["jane", "none"], c.deps);
    expect(c.deps.accounts.get("jane")?.monthlyLimitUsd).toBeUndefined();
    await expect(accountCommand("limit", ["jane", "lots"], c.deps)).rejects.toThrow(/US dollars/);
    await expect(accountCommand("add", ["bob", "--admin"], c.deps)).rejects.toThrow(/account add <user>/);
    await expect(accountCommand("role", ["jane", "boss"], c.deps)).rejects.toThrow(/owner. or .member/);
    await accountCommand("list", [], c.deps);
    expect(c.printed.slice(-2)).toEqual(["dan  owner  limit $40.50/month  0 device(s)", "jane  member  no limit  0 device(s)"]);
    // Before any thread exists the owner may still change hands; dan, an owner by age only, then follows jane.
    await accountCommand("role", ["jane", "owner"], c.deps);
    expect(householdOwner(c.deps.accounts.records())).toBe("jane");
    await accountCommand("role", ["dan", "owner"], c.deps);
    expect(c.deps.accounts.get("jane")?.role).toBe("member");
    expect(householdOwner(c.deps.accounts.records())).toBe("dan");
  });

  it("never moves the owner once the owner's threads exist (that would hand over their chats)", async () => {
    const c = cli();
    await accountCommand("add", ["dan"], c.deps);
    await accountCommand("add", ["jane"], c.deps);
    c.threads.started = true;
    await expect(accountCommand("role", ["jane", "owner"], c.deps)).rejects.toThrow(/owner cannot change/);
    await expect(accountCommand("role", ["dan", "member"], c.deps)).rejects.toThrow(/make another account the owner/);
    await expect(accountCommand("add", ["bob", "--owner"], c.deps)).rejects.toThrow(/owner cannot change/);
    await expect(accountCommand("remove", ["dan"], c.deps)).rejects.toThrow(/owner cannot change/);
    expect(c.deps.accounts.users()).toEqual(["dan", "jane"]);
    // Pinning the owner it already is, or removing a member, is fine.
    await accountCommand("role", ["dan", "owner"], c.deps);
    await accountCommand("remove", ["jane"], c.deps);
    expect(c.deps.accounts.records()).toEqual({ dan: expect.objectContaining({ role: "owner" }) as unknown });
  });
});
