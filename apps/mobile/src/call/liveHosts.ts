/**
 * The hosts a live call may reach, preferred first, as the native engine stores them for calls
 * started with no JS (Action Button, lock screen). Pure, so the order is unit-tested: the
 * authority the app is connected through right now, then the active host's other known address
 * (a typed `host:port`), then every other paired host by its last address or typed id.
 */
import { WS_PATH } from "@relay/protocol";
import type { PairedHost } from "@/connection/hosts";
import { authorityOf, parseManualHost, wsBase } from "@/connection/manual-host";

/** Same shape as `LiveCallHost` in modules/live-call (kept free of native imports for tests). */
export interface LiveHostEntry {
  url: string;
  deviceId: string;
  deviceName: string;
  secretHex: string;
  name: string;
}

export interface LiveHostsInput {
  /** `host:port` of the socket that just authenticated (IPv6 bracketed), if any. */
  authority: string | null;
  /** Whether the connected authority is behind HTTPS (`wss`). */
  authoritySecure?: boolean;
  /** The saved host that authority belongs to. */
  activeId: string | null;
  hosts: readonly PairedHost[];
  deviceId: string;
  deviceName: string;
}

export function liveCallHosts({ authority, authoritySecure = false, activeId, hosts, deviceId, deviceName }: LiveHostsInput): LiveHostEntry[] {
  const out: LiveHostEntry[] = [];
  const add = (address: string | null, host: PairedHost, secure: boolean): void => {
    if (address === null || address === "" || host.secretHex === "") return;
    const url = `${wsBase(address, secure)}${WS_PATH}`;
    if (out.some((entry) => entry.url === url)) return;
    out.push({ url, deviceId: host.deviceId ?? deviceId, deviceName: deviceName.trim() === "" ? "iPhone" : deviceName, secretHex: host.secretHex, name: host.name });
  };
  const active = hosts.find((host) => host.id === activeId);
  const ordered = active === undefined ? hosts : [active, ...hosts.filter((host) => host !== active)];
  if (active !== undefined) add(authority, active, authoritySecure || active.secure === true);
  for (const host of ordered) {
    add(host.address, host, host.secure === true);
    const manual = manualAuthority(host.id);
    if (manual !== null) add(manual.authority, host, manual.secure || host.secure === true);
  }
  return out;
}

/** A typed `host:port` or `https://` id as an authority; null for a Bonjour service name. */
function manualAuthority(id: string): { authority: string; secure: boolean } | null {
  const manual = parseManualHost(id);
  if (manual === null) return null;
  return { authority: authorityOf(manual.host, manual.port), secure: manual.secure === true };
}
