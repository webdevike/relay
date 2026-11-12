import { describe, expect, it, vi, type Mock } from "vitest";
import type { LoginFetch } from "./login";
import { interpretLogin, loginBody, loginUrl, parseServerAddress, signIn, type LoginInput } from "./login";

const SECRET = "ab".repeat(32);
const input: LoginInput = {
  server: "relay.example.com",
  username: " Mom ",
  password: "correct horse battery",
  deviceName: "Mom's iPhone",
  appVersion: "1.4.0",
};

function reply(status: number, body: unknown): Mock<LoginFetch> {
  return vi.fn<LoginFetch>(() => Promise.resolve(new Response(JSON.stringify(body), { status })));
}

describe("parseServerAddress", () => {
  it("treats a bare name and host:port as https and keeps https:// as typed", () => {
    expect(parseServerAddress("relay.example.com")).toMatchObject({ name: "https://relay.example.com", port: 443, secure: true });
    expect(parseServerAddress(" https://relay.example.com:8443/ ")).toMatchObject({ port: 8443, secure: true });
    expect(parseServerAddress("192.168.1.20:7817")).toMatchObject({ name: "https://192.168.1.20:7817", port: 7817, secure: true });
    expect(parseServerAddress("relay.example.com:8443")).toMatchObject({ host: "relay.example.com", port: 8443, secure: true });
  });

  it("rejects empty and unusable input", () => {
    for (const bad of ["", "  ", "http://relay.example.com", "a b", "https://"]) expect(parseServerAddress(bad), bad).toBeNull();
  });
});

describe("loginUrl and loginBody", () => {
  it("always posts to https, including for host:port and IPv6", () => {
    expect(loginUrl(parseServerAddress("relay.example.com") ?? never())).toBe("https://relay.example.com:443/auth/login");
    expect(loginUrl(parseServerAddress("10.0.0.5:7817") ?? never())).toBe("https://10.0.0.5:7817/auth/login");
    expect(loginUrl(parseServerAddress("[fd7a::1]:7817") ?? never())).toBe("https://[fd7a::1]:7817/auth/login");
  });

  it("sends the contract's body with platform ios and a lowercase username", () => {
    expect(JSON.parse(loginBody(input))).toEqual({
      username: "mom",
      password: "correct horse battery",
      deviceName: "Mom's iPhone",
      platform: "ios",
      appVersion: "1.4.0",
    });
    expect(JSON.parse(loginBody({ ...input, deviceName: " ", appVersion: undefined }))).toEqual({
      username: "mom",
      password: "correct horse battery",
      deviceName: "iPhone",
      platform: "ios",
    });
  });
});

describe("interpretLogin", () => {
  const service = parseServerAddress("relay.example.com") ?? never();

  it("turns a 200 into a saved secure host with the issued device id and secret", () => {
    expect(interpretLogin(service, 200, { deviceId: "acct-mom-0123456789abcdef", secretHex: SECRET, hostName: "Family Relay" })).toEqual({
      kind: "ok",
      host: {
        id: "https://relay.example.com",
        name: "Family Relay",
        address: "relay.example.com:443",
        secretHex: SECRET,
        deviceId: "acct-mom-0123456789abcdef",
        secure: true,
      },
    });
  });

  it("falls back to the address for a missing host name and refuses a malformed 200", () => {
    expect(interpretLogin(service, 200, { deviceId: "d", secretHex: SECRET })).toMatchObject({ kind: "ok", host: { name: "https://relay.example.com" } });
    for (const body of [null, {}, { deviceId: "d", secretHex: "short" }, { deviceId: "", secretHex: SECRET }]) {
      expect(interpretLogin(service, 200, body)).toMatchObject({ kind: "error", reason: "server" });
    }
  });

  it("says plainly what went wrong on 401, 429, 404, 400 and 5xx", () => {
    const wrong = interpretLogin(service, 401, { error: "invalid_credentials" });
    expect(wrong).toMatchObject({ kind: "error", reason: "credentials" });
    expect(wrong.kind === "error" ? wrong.message : "").toContain("not right");
    expect(interpretLogin(service, 429, { error: "rate_limited", retryAfterSec: 900 })).toMatchObject({ reason: "rate_limited", message: "Too many tries. Wait 15 minutes and try again." });
    expect(interpretLogin(service, 429, { error: "rate_limited", retryAfterSec: 30 })).toMatchObject({ message: "Too many tries. Wait a minute and try again." });
    expect(interpretLogin(service, 429, null)).toMatchObject({ message: "Too many tries. Wait a little while and try again." });
    expect(interpretLogin(service, 404, null)).toMatchObject({ reason: "unsupported" });
    expect(interpretLogin(service, 400, null)).toMatchObject({ reason: "credentials" });
    expect(interpretLogin(service, 503, null)).toMatchObject({ reason: "server" });
  });
});

describe("signIn", () => {
  it("posts the login and returns the host on 200, never echoing the password", async () => {
    const fetchImpl = reply(200, { deviceId: "acct-mom-0123456789abcdef", secretHex: SECRET, hostName: "Family Relay" });
    const outcome = await signIn(input, fetchImpl);
    expect(outcome).toMatchObject({ kind: "ok", host: { id: "https://relay.example.com", deviceId: "acct-mom-0123456789abcdef" } });
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(init?.body).toBeTypeOf("string");
    expect(url).toBe("https://relay.example.com:443/auth/login");
    expect(init?.method).toBe("POST");
    expect(JSON.stringify(outcome)).not.toContain(input.password);
  });

  it("maps a wrong password and a lockout to friendly errors", async () => {
    expect(await signIn(input, reply(401, { error: "invalid_credentials" }))).toMatchObject({ kind: "error", reason: "credentials" });
    expect(await signIn(input, reply(429, { error: "rate_limited", retryAfterSec: 900 }))).toMatchObject({ kind: "error", reason: "rate_limited" });
  });

  it("reports an unreachable server, a bad address and missing fields without calling the network", async () => {
    const down = vi.fn<LoginFetch>(() => Promise.reject(new TypeError("Network request failed")));
    expect(await signIn(input, down)).toMatchObject({ kind: "error", reason: "network" });
    const untouched = vi.fn<LoginFetch>();
    expect(await signIn({ ...input, server: "http://x" }, untouched)).toMatchObject({ reason: "address" });
    expect(await signIn({ ...input, server: "HTTP://relay.example.com:7817" }, untouched)).toMatchObject({ reason: "address", message: expect.stringContaining("http://") });
    expect(await signIn({ ...input, password: "" }, untouched)).toMatchObject({ reason: "credentials" });
    expect(untouched).not.toHaveBeenCalled();
  });

  it("survives a non-JSON error body", async () => {
    const html = vi.fn<LoginFetch>(() => Promise.resolve(new Response("<html>bad gateway</html>", { status: 502 })));
    expect(await signIn(input, html)).toMatchObject({ kind: "error", reason: "server" });
  });

  it("never sends the password over http: host:port goes to https and redirects are refused", async () => {
    const fetchImpl = reply(401, {});
    await signIn({ ...input, server: "10.0.0.5:7817" }, fetchImpl);
    const [url, init] = fetchImpl.mock.calls[0] ?? [];
    expect(url).toBe("https://10.0.0.5:7817/auth/login");
    expect(init?.redirect).toBe("error");
    const downgraded = vi.fn<LoginFetch>(() => {
      const response = new Response("{}", { status: 200 });
      Object.defineProperty(response, "url", { value: "http://evil.example/auth/login" });
      return Promise.resolve(response);
    });
    expect(await signIn(input, downgraded)).toMatchObject({ kind: "error", reason: "network" });
  });
});

function never(): never {
  throw new Error("unreachable");
}
