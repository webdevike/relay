// `relay-linux account add|passwd|remove|list|devices|revoke`: the operator's household accounts
// on a managed host. Passwords come from stdin, never from the command line (where `ps` and shell
// history would keep them). Changing a password or removing an account signs out every device of
// that account: their secrets leave devices.json and the running host ends their connections.

import type { FileDeviceStore } from "../device-store";
import { relayConfigDir } from "../host-config";
import type { PasswordHasher } from "./login";
import { accountOfDevice, passwordProblem, usernameProblem, type FileAccountStore } from "./store";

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
}

const USAGE = "account: try `account add <user>`, `passwd <user>`, `remove <user>`, `list`, `devices [<user>]` or `revoke <deviceId>`";

export async function accountCommand(verb: string | undefined, args: readonly string[], deps: AccountCliDeps): Promise<void> {
  switch (verb) {
    case "add": {
      const user = requireUser(args[0]);
      if (deps.accounts.get(user) !== undefined) throw new Error(`account ${user} already exists; use \`account passwd ${user}\` to change its password`);
      deps.accounts.put(user, await newHash(deps));
      deps.print(`added ${user} (${relayConfigDir()}/accounts.json)`);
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
      await revoke(deps, devicesOf(deps, user));
      deps.accounts.remove(user);
      deps.print(`removed ${user}`);
      return;
    }
    case "list": {
      const users = deps.accounts.users();
      if (users.length === 0) {
        deps.print("no accounts");
        return;
      }
      for (const user of users) deps.print(`${user}  ${String(devicesOf(deps, user).length)} device(s)`);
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
