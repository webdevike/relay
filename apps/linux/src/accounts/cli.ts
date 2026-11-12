// `relay-linux account add|passwd|remove|role|limit|list|devices|revoke`: the operator's household
// accounts on a managed host. Passwords come from stdin, never from the command line (where `ps`
// and shell history would keep them). Changing a password or removing an account signs out every
// device of that account: their secrets leave devices.json and the running host ends their
// connections. A household has one owner (`householdOwner`); the owner's threads keep the plain
// assistant ids, so once they exist the owner cannot change hands: that would give another member
// the owner's chats.

import type { FileDeviceStore } from "../device-store";
import { relayConfigDir } from "../host-config";
import type { PasswordHasher } from "./login";
import { accountOfDevice, householdOwner, passwordProblem, usernameProblem, type AccountRole, type FileAccountStore, type UserRecord } from "./store";

export interface AccountCliDeps {
  readonly accounts: FileAccountStore;
  readonly devices: FileDeviceStore;
  readonly pushTokens: { unregister(deviceId: string): void };
  readonly hasher: PasswordHasher;
  /** The password from stdin (one line). */
  readonly readPassword: () => Promise<string>;
  /** Tells the running host to end these devices' connections; false when no host is running. */
  readonly signOut: (deviceIds: string[]) => Promise<boolean>;
  readonly print: (line: string) => void;
  /** Whether the owner's assistant threads exist (`assistants/<id>.json` with a plain id): from then on the owner is fixed. */
  readonly ownerThreadsStarted: () => boolean;
}

const USAGE =
  "account: try `account add <user> [--owner] [--limit <usd>]`, `passwd <user>`, `remove <user>`, `role <user> owner|member`, `limit <user> <usd>|none`, `list`, `devices [<user>]` or `revoke <deviceId>`";

export async function accountCommand(verb: string | undefined, args: readonly string[], deps: AccountCliDeps): Promise<void> {
  switch (verb) {
    case "add": {
      const user = requireUser(args[0]);
      let owner = false;
      let limit: number | undefined;
      for (let at = 1; at < args.length; at++) {
        if (args[at] === "--owner") owner = true;
        else if (args[at] === "--limit") limit = parseLimit(args[(at += 1)]);
        else throw new Error(USAGE);
      }
      if (deps.accounts.get(user) !== undefined) throw new Error(`account ${user} already exists; use \`account passwd ${user}\` to change its password`);
      const records = deps.accounts.records();
      // The newest account: it becomes the owner only when it is the first or says --owner.
      const newest = Math.max(Date.now(), ...Object.values(records).map((record) => record.createdAt + 1));
      guardOwner(deps, withRole({ ...records, [user]: { hash: "-", createdAt: newest } }, user, owner ? "owner" : undefined));
      deps.accounts.put(user, await newHash(deps), newest);
      if (owner || limit !== undefined) deps.accounts.update(user, { ...(owner ? { role: "owner" as const } : {}), ...(limit === undefined ? {} : { monthlyLimitUsd: limit }) });
      deps.print(`added ${user} as ${householdOwner(deps.accounts.records()) === user ? "the owner" : "a member"} (${relayConfigDir()}/accounts.json)`);
      return;
    }
    case "passwd": {
      const user = requireExisting(deps, args[0]);
      deps.accounts.put(user, await newHash(deps));
      deps.print(`changed the password of ${user}`);
      await revoke(deps, devicesOf(deps, user));
      return;
    }
    case "remove": {
      const user = requireExisting(deps, args[0]);
      guardOwner(deps, Object.fromEntries(Object.entries(deps.accounts.records()).filter(([name]) => name !== user)));
      await revoke(deps, devicesOf(deps, user));
      deps.accounts.remove(user);
      deps.print(`removed ${user}`);
      return;
    }
    case "role": {
      const user = requireExisting(deps, args[0]);
      const role = args[1];
      if (role !== "owner" && role !== "member") throw new Error("account role: say `owner` or `member`");
      if (role === "member" && householdOwner(deps.accounts.records()) === user) throw new Error(`account: ${user} is the owner; make another account the owner instead`);
      guardOwner(deps, withRole(deps.accounts.records(), user, role));
      deps.accounts.update(user, { role });
      deps.print(`${user} is ${role === "owner" ? "the owner" : "a member"}; the owner is ${householdOwner(deps.accounts.records()) ?? "nobody"}`);
      return;
    }
    case "limit": {
      const user = requireExisting(deps, args[0]);
      const limit = args[1] === "none" ? null : parseLimit(args[1]);
      deps.accounts.update(user, { monthlyLimitUsd: limit });
      deps.print(limit === null ? `${user} has no monthly limit` : `${user} may spend $${limit.toFixed(2)} a month`);
      return;
    }
    case "list": {
      const records = deps.accounts.records();
      const users = Object.keys(records).sort();
      if (users.length === 0) {
        deps.print("no accounts");
        return;
      }
      const owner = householdOwner(records);
      for (const user of users) {
        const limit = records[user]?.monthlyLimitUsd;
        deps.print(`${user}  ${user === owner ? "owner" : "member"}  ${limit === undefined ? "no limit" : `limit $${limit.toFixed(2)}/month`}  ${String(devicesOf(deps, user).length)} device(s)`);
      }
      return;
    }
    case "devices": {
      const only = args[0] === undefined ? null : requireExisting(deps, args[0]);
      const rows = deps.devices.pairedDevices().filter((device) => {
        const user = accountOfDevice(device.id);
        return user !== null && (only === null || user === only);
      });
      if (rows.length === 0) {
        deps.print("no signed-in devices");
        return;
      }
      for (const device of rows) deps.print(`${device.id}  ${device.name}  ${deps.accounts.platformOf(device.id) ?? "other"}  signed in ${new Date(device.pairedAt).toISOString()}`);
      return;
    }
    case "revoke": {
      const id = args[0];
      if (id === undefined) throw new Error("account revoke: missing deviceId");
      if (!deps.devices.pairedDevices().some((device) => device.id === id)) throw new Error(`no device ${id}`);
      await revoke(deps, [id]);
      return;
    }
    case undefined:
    default:
      throw new Error(USAGE);
  }
}

function requireUser(user: string | undefined): string {
  if (user === undefined) throw new Error("account: missing username");
  const problem = usernameProblem(user);
  if (problem !== null) throw new Error(`account: ${problem}`);
  return user;
}

function requireExisting(deps: AccountCliDeps, user: string | undefined): string {
  const name = requireUser(user);
  if (deps.accounts.get(name) === undefined) throw new Error(`no account ${name}`);
  return name;
}

/** `records` with `user`'s role set the way `FileAccountStore.update` sets it (an owner demotes any other); unchanged without a role. */
function withRole(records: Readonly<Record<string, UserRecord>>, user: string, role: AccountRole | undefined): Record<string, UserRecord> {
  if (role === undefined) return { ...records };
  return Object.fromEntries(
    Object.entries(records).map(([name, record]) => [name, name === user ? { ...record, role } : role === "owner" && record.role === "owner" ? { ...record, role: "member" as const } : record]),
  );
}

/** Refuses a change that would move the household owner once the owner's threads exist. */
function guardOwner(deps: AccountCliDeps, next: Readonly<Record<string, UserRecord>>): void {
  const owner = householdOwner(deps.accounts.records());
  const after = householdOwner(next);
  if (owner === null || after === null || owner === after || !deps.ownerThreadsStarted()) return;
  throw new Error(`account: ${owner} is the household owner and the assistants' first threads are theirs; the owner cannot change once those threads exist`);
}

/** A monthly limit in US dollars: a non-negative number. */
function parseLimit(text: string | undefined): number {
  const limit = Number(text);
  if (text === undefined || text.trim() === "" || !Number.isFinite(limit) || limit < 0) throw new Error("account: a limit is a number of US dollars, e.g. 25, or `none`");
  return limit;
}

function devicesOf(deps: AccountCliDeps, user: string): string[] {
  return deps.devices.pairedDevices().filter((device) => accountOfDevice(device.id) === user).map((device) => device.id);
}

async function newHash(deps: AccountCliDeps): Promise<string> {
  const password = await deps.readPassword();
  const problem = passwordProblem(password);
  if (problem !== null) throw new Error(`account: ${problem}`);
  return deps.hasher.hash(password);
}

/** Signs `ids` out: secrets and push tokens gone, live connections ended when the host runs. */
async function revoke(deps: AccountCliDeps, ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  for (const id of ids) {
    deps.devices.forget(id);
    deps.pushTokens.unregister(id);
  }
  deps.accounts.forgetDevices(ids);
  const live = await deps.signOut(ids);
  deps.print(`signed out ${String(ids.length)} device(s)${live ? "" : " (the host is not running; they cannot reconnect)"}`);
}
