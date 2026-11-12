// `POST /auth/login` of a managed host (host.json `managed.pairing: "accounts"`): a household
// member signs in with username and password and the host issues their app a device, exactly as a
// PIN pairing would have (a 32-byte secret in devices.json). From then on the app speaks the
// unchanged protocol: `hello {deviceId}`, `challenge`, `auth` HMAC with the secret.
//
// A wrong password and an unknown user answer the same 401 after the same work (an unknown user
// is verified against a dummy hash). Five failures for a username, or twenty from one client
// address, inside 15 minutes lock that key for 15 minutes; attempts still being verified count
// toward those limits, and at most `MAX_VERIFYING` passwords are verified at once, so a burst of
// concurrent guesses gets 429s rather than extra tries or unbounded argon2 work. A device is only
// issued if the account still has the hash that was verified (a password change or removal that
// lands mid-verify wins). The password and the secret are never logged.

import { randomBytes } from "node:crypto";
import { z } from "zod";
import { relayMetrics } from "../metrics/relay";
import type { DeviceStore } from "../seams";
import { FailureLimiter } from "./limiter";
import { clientAddress, type Cidr } from "./proxy";
import { ClientPlatform, MAX_PASSWORD, newAccountDeviceId, USERNAME, type FileAccountStore } from "./store";

export const LOGIN_PATH = "/auth/login";
const MAX_BODY_BYTES = 8 * 1024;
const WINDOW_MS = 15 * 60_000;
/** Password verifications running at once across all sign-ins; past it a sign-in is asked to retry. */
export const MAX_VERIFYING = 4;

/** Bun.password in the host; a cheap stand-in in tests (vitest runs under Node). */
export interface PasswordHasher {
  hash(password: string): Promise<string>;
  verify(password: string, hash: string): Promise<boolean>;
}

export const argon2Hasher: PasswordHasher = {
  hash: (password) => Bun.password.hash(password, { algorithm: "argon2id" }),
  verify: (password, hash) => Bun.password.verify(password, hash),
};

const LoginBody = z.object({
  username: z.string().min(1).max(64),
  password: z.string().min(1).max(MAX_PASSWORD),
  deviceName: z.string().trim().min(1).max(100),
  platform: ClientPlatform,
  appVersion: z.string().max(64).optional(),
});

export interface AccountLoginDeps {
  readonly accounts: Pick<FileAccountStore, "get" | "noteDevice">;
  readonly devices: Pick<DeviceStore, "save">;
  readonly hasher: PasswordHasher;
  readonly hostName: string;
  readonly trustProxy: readonly Cidr[];
  readonly now: () => number;
  readonly log: (line: string) => void;
}

const answer = (status: number, body: object, headers?: Record<string, string>): Response =>
  Response.json(body, { status, ...(headers === undefined ? {} : { headers }) });

/** The body as text when it fits in `max` bytes; null when it is larger. */
async function boundedText(request: Request, max: number): Promise<string | null> {
  const declared = Number(request.headers.get("content-length") ?? "0");
  if (declared > max) return null;
  const body = request.body;
  if (body === null) return "";
  const chunks: Uint8Array[] = [];
  let size = 0;
  // Both Bun's and Node's web streams are async iterables of byte chunks.
  const stream: AsyncIterable<unknown> = body;
  for await (const chunk of stream) {
    if (!(chunk instanceof Uint8Array)) return null;
    size += chunk.byteLength;
    if (size > max) return null;
    chunks.push(chunk);
  }
  return Buffer.concat(chunks).toString("utf8");
}

export class AccountLogin {
  private readonly byUser: FailureLimiter;
  private readonly byAddress: FailureLimiter;
  private dummyHash: Promise<string> | null = null;
  private verifying = 0;

  constructor(private readonly deps: AccountLoginDeps) {
    this.byUser = new FailureLimiter({ limit: 5, windowMs: WINDOW_MS, lockMs: WINDOW_MS, now: deps.now });
    this.byAddress = new FailureLimiter({ limit: 20, windowMs: WINDOW_MS, lockMs: WINDOW_MS, now: deps.now });
  }

  /** Answers `POST /auth/login`; `remote` is the direct peer's address. */
  async handle(request: Request, remote: string): Promise<Response> {
    if (request.method !== "POST") return answer(405, { error: "method_not_allowed" });
    const text = await boundedText(request, MAX_BODY_BYTES);
    let json: unknown = undefined;
    try {
      json = text === null ? undefined : JSON.parse(text);
    } catch {
      // stays undefined: a bad request below
    }
    const parsed = LoginBody.safeParse(json);
    if (!parsed.success) {
      relayMetrics.login("bad_request");
      this.deps.log("login failed bad_request");
      return answer(400, { error: "bad_request" });
    }
    const body = parsed.data;
    const user = body.username.trim().toLowerCase();
    const address = clientAddress(remote, request.headers.get("x-forwarded-for"), this.deps.trustProxy);
    const userKey = `user:${user}`;
    const addressKey = `ip:${address}`;
    const locked = Math.max(this.byUser.lockedFor(userKey), this.byAddress.lockedFor(addressKey), this.verifying >= MAX_VERIFYING ? 1000 : 0);
    if (locked > 0) {
      const retryAfterSec = Math.ceil(locked / 1000);
      relayMetrics.login("rate_limited");
      this.deps.log("login failed rate_limited");
      return answer(429, { error: "rate_limited", retryAfterSec }, { "retry-after": String(retryAfterSec) });
    }
    const record = USERNAME.test(user) ? this.deps.accounts.get(user) : undefined;
    this.byUser.begin(userKey);
    this.byAddress.begin(addressKey);
    this.verifying += 1;
    let verified = false;
    try {
      // An unknown user costs the same argon2 verify as a known one.
      verified = await this.deps.hasher.verify(body.password, record?.hash ?? (await this.dummy()));
    } finally {
      this.verifying -= 1;
    }
    // The account as it is now: removed or re-passworded while the verify ran means no device.
    const ok = record !== undefined && verified && this.deps.accounts.get(user)?.hash === record.hash;
    this.byUser.end(userKey, !ok);
    this.byAddress.end(addressKey, !ok);
    if (!ok) {
      relayMetrics.login("invalid");
      this.deps.log("login failed invalid_credentials");
      return answer(401, { error: "invalid_credentials" });
    }
    this.byUser.succeed(userKey);
    const deviceId = newAccountDeviceId(user);
    const secret = randomBytes(32);
    this.deps.devices.save(secret, deviceId, `${body.deviceName} (${user})`);
    this.deps.accounts.noteDevice(deviceId, user, body.platform, this.deps.now());
    relayMetrics.login("ok");
    this.deps.log(`login ok ${user} ${deviceId}`);
    return answer(200, { deviceId, secretHex: secret.toString("hex"), hostName: this.deps.hostName });
  }

  private dummy(): Promise<string> {
    this.dummyHash ??= this.deps.hasher.hash(randomBytes(16).toString("hex"));
    return this.dummyHash;
  }
}
