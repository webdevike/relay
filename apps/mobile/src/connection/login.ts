/**
 * Signing in to a managed Relay server: `POST <server>/auth/login` with a username and password
 * answers a device id and secret (work/managed-relay/CONTRACT.md), which become a saved host that
 * connects like any paired one. Pure apart from the injected `fetch`, so the response handling is
 * unit-tested. The password and the secret are never logged or put in an error message.
 */
import type { DiscoveredService } from "./candidate";
import type { PairedHost } from "./hosts";
import { authorityOf, httpBase, parseManualHost } from "./manual-host";

export interface LoginInput {
  /** What the user typed: `https://relay.example.com`, `relay.example.com`, or `host:port`. */
  readonly server: string;
  readonly username: string;
  readonly password: string;
  readonly deviceName: string;
  readonly appVersion: string | undefined;
}

export type LoginOutcome =
  | { readonly kind: "ok"; readonly host: PairedHost }
  | { readonly kind: "error"; readonly reason: LoginFailure; readonly message: string };

export type LoginFailure = "address" | "credentials" | "rate_limited" | "unsupported" | "server" | "network";

/** The slice of `fetch` the login uses; tests pass their own. */
export type LoginFetch = (url: string, init: RequestInit) => Promise<Response>;

const SECRET_HEX = /^[0-9a-f]{64}$/i;
const LOGIN_TIMEOUT_MS = 15_000;

/**
 * Sign-in always uses https: a bare `relay.example.com` and `host:port` are both taken as https
 * (`host:port` keeps its port), and `https://host[:port]` as typed. An explicit `http://` is refused.
 */
export function parseServerAddress(raw: string): DiscoveredService | null {
  const value = raw.trim();
  if (value === "") return null;
  return parseManualHost(value.includes("://") ? value : `https://${value}`);
}

const HTTP_SCHEME = /^http:\/\//i;

/** `https://host[:port]/auth/login`, the login request's URL; the password never goes over plain http. */
export function loginUrl(service: DiscoveredService): string {
  return `${httpBase(authorityOf(service.host, service.port), true)}/auth/login`;
}

/** The JSON body of the login request; the platform is always the phone's. */
export function loginBody(input: LoginInput): string {
  return JSON.stringify({
    username: input.username.trim().toLowerCase(),
    password: input.password,
    deviceName: input.deviceName.trim() === "" ? "iPhone" : input.deviceName.trim(),
    platform: "ios",
    ...(input.appVersion === undefined ? {} : { appVersion: input.appVersion }),
  });
}

function failure(reason: LoginFailure, message: string): LoginOutcome {
  return { kind: "error", reason, message };
}

/** The outcome of an answered login request: the saved host on 200, otherwise a friendly message. */
export function interpretLogin(service: DiscoveredService, status: number, body: unknown): LoginOutcome {
  if (status === 200) {
    const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const { deviceId, secretHex, hostName } = record;
    if (typeof deviceId !== "string" || deviceId === "" || typeof secretHex !== "string" || !SECRET_HEX.test(secretHex)) {
      return failure("server", "That server answered in a way this app does not understand. Try again, or ask for help.");
    }
    const name = typeof hostName === "string" && hostName.trim() !== "" ? hostName.trim() : service.name;
    return {
      kind: "ok",
      host: {
        id: service.name,
        name,
        address: authorityOf(service.host, service.port),
        secretHex,
        deviceId,
        ...(service.secure === true ? { secure: true } : {}),
      },
    };
  }
  if (status === 401) return failure("credentials", "That username or password is not right. Check them and try again.");
  if (status === 429) {
    const record = typeof body === "object" && body !== null ? (body as Record<string, unknown>) : {};
    const seconds = typeof record["retryAfterSec"] === "number" && record["retryAfterSec"] > 0 ? record["retryAfterSec"] : null;
    const wait = seconds === null ? "a little while" : seconds < 90 ? "a minute" : `${String(Math.ceil(seconds / 60))} minutes`;
    return failure("rate_limited", `Too many tries. Wait ${wait} and try again.`);
  }
  if (status === 404) return failure("unsupported", "This server does not take sign-ins. Check the address.");
  if (status === 400) return failure("credentials", "Enter your username and password.");
  return failure("server", "The server had a problem. Try again in a moment.");
}

/** Sends the login request and interprets the answer. Network trouble and timeouts become a friendly message. */
export async function signIn(input: LoginInput, fetchImpl: LoginFetch = fetch): Promise<LoginOutcome> {
  if (HTTP_SCHEME.test(input.server.trim())) {
    return failure("address", "Signing in needs a secure address, so http:// is not allowed. Use https:// or just the server name, for example relay.example.com.");
  }
  const service = parseServerAddress(input.server);
  if (service === null) return failure("address", "Enter the server address, for example relay.example.com.");
  if (input.username.trim() === "" || input.password === "") return failure("credentials", "Enter your username and password.");
  const controller = new AbortController();
  const timer = setTimeout(() => {
    controller.abort();
  }, LOGIN_TIMEOUT_MS);
  try {
    // `redirect: "error"` stops the platform following any redirect with the password; the check
    // below also refuses a response that reports it came from a non-https URL.
    const response = await fetchImpl(loginUrl(service), {
      method: "POST",
      headers: { "content-type": "application/json" },
      body: loginBody(input),
      signal: controller.signal,
      redirect: "error",
    });
    if (response.url !== "" && !response.url.toLowerCase().startsWith("https://")) {
      return failure("network", "The server tried to move the sign-in to an insecure address, so it was stopped.");
    }
    const body: unknown = await response.json().catch(() => null);
    return interpretLogin(service, response.status, body);
  } catch {
    return failure("network", "Could not reach the server. Check the address and your connection.");
  } finally {
    clearTimeout(timer);
  }
}
