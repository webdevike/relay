// Household accounts of a managed host (host.json `managed.pairing: "accounts"`):
// `$XDG_CONFIG_HOME/relay/accounts.json` (dir 0700, file 0600, written tmp+rename like
// devices.json). Passwords are only ever stored as Bun.password argon2id hashes. `devices` notes
// which account and app each signed-in device belongs to (its secret stays in devices.json), so
// the metrics can tell a desktop from a phone and `account devices` can list them.

import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join } from "node:path";
import { z } from "zod";
import { relayConfigDir } from "../host-config";

export const USERNAME = /^[a-z0-9][a-z0-9._-]{1,31}$/;
export const MIN_PASSWORD = 10;
/** Longer than any real password; caps the hashing work one request can ask for. */
export const MAX_PASSWORD = 1024;

export const ClientPlatform = z.enum(["desktop", "ios", "other"]);
export type ClientPlatform = z.infer<typeof ClientPlatform>;

const UserRecord = z.object({ hash: z.string().min(1), createdAt: z.number().int().nonnegative() });
const DeviceNote = z.object({ user: z.string().min(1), platform: ClientPlatform, createdAt: z.number().int().nonnegative() });
const AccountsFile = z.object({
  users: z.record(z.string(), UserRecord),
  devices: z.record(z.string(), DeviceNote).optional(),
});
type AccountsFile = z.infer<typeof AccountsFile>;
export type UserRecord = z.infer<typeof UserRecord>;

export function defaultAccountsPath(): string {
  return join(relayConfigDir(), "accounts.json");
}

/** Why a username or password is refused; null when it is fine. */
export function usernameProblem(user: string): string | null {
  return USERNAME.test(user) ? null : "a username is 2 to 32 characters: lowercase letters, digits, dot, dash or underscore, starting with a letter or digit";
}

export function passwordProblem(password: string): string | null {
  if (password.length < MIN_PASSWORD) return `a password needs at least ${String(MIN_PASSWORD)} characters`;
  if (password.length > MAX_PASSWORD) return `a password has at most ${String(MAX_PASSWORD)} characters`;
  return null;
}

const ACCOUNT_DEVICE = /^acct-([a-z0-9][a-z0-9._-]{1,31})-([0-9a-f]{16})$/;

/** A new device id for `user`: `acct-<user>-<16 hex>`. */
export function newAccountDeviceId(user: string): string {
  return `acct-${user}-${randomBytes(8).toString("hex")}`;
}

/** The account a device id was issued to; null for a device paired some other way. */
export function accountOfDevice(deviceId: string): string | null {
  return ACCOUNT_DEVICE.exec(deviceId)?.[1] ?? null;
}

export class FileAccountStore {
  constructor(private readonly path: string = defaultAccountsPath()) {}

  get(user: string): UserRecord | undefined {
    return this.load().users[user];
  }

  users(): string[] {
    return Object.keys(this.load().users).sort();
  }

  /** Creates `user` or replaces its hash (a password change keeps `createdAt`). */
  put(user: string, hash: string, now: number = Date.now()): void {
    const all = this.load();
    all.users[user] = { hash, createdAt: all.users[user]?.createdAt ?? now };
    this.persist(all);
  }

  /** False when there was no such user. Its device notes go too. */
  remove(user: string): boolean {
    const all = this.load();
    if (all.users[user] === undefined) return false;
    this.persist({
      users: Object.fromEntries(Object.entries(all.users).filter(([name]) => name !== user)),
      devices: Object.fromEntries(Object.entries(all.devices ?? {}).filter(([, note]) => note.user !== user)),
    });
    return true;
  }

  noteDevice(deviceId: string, user: string, platform: ClientPlatform, now: number = Date.now()): void {
    const all = this.load();
    all.devices = { ...all.devices, [deviceId]: { user, platform, createdAt: now } };
    this.persist(all);
  }

  forgetDevices(deviceIds: readonly string[]): void {
    const all = this.load();
    const devices = all.devices ?? {};
    if (!deviceIds.some((id) => devices[id] !== undefined)) return;
    this.persist({ ...all, devices: Object.fromEntries(Object.entries(devices).filter(([id]) => !deviceIds.includes(id))) });
  }

  /** The app a signed-in device said it was at sign-in; null for one this store never issued. */
  platformOf(deviceId: string): ClientPlatform | null {
    return this.load().devices?.[deviceId]?.platform ?? null;
  }

  private load(): AccountsFile {
    if (!existsSync(this.path)) return { users: {} };
    const parsed = AccountsFile.safeParse(JSON.parse(readFileSync(this.path, "utf8")));
    if (!parsed.success) throw new Error(`${this.path}: ${parsed.error.issues.map((issue) => `${issue.path.join(".")} ${issue.message}`).join("; ")}`);
    return parsed.data;
  }

  private persist(all: AccountsFile): void {
    mkdirSync(dirname(this.path), { recursive: true, mode: 0o700 });
    const tmp = `${this.path}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, this.path);
  }
}
