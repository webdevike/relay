/**
 * A user-typed `host:port` (or `https://host[:port]` for a server behind HTTPS) that replaces
 * Bonjour discovery. Macs advertise themselves and need none of this; a Linux host on another
 * network segment (or reached over Tailscale, where mDNS does not cross) is entered here, and a
 * managed Relay server is entered as its https address. Pure so it is unit-testable without the driver.
 */
import type { DiscoveredService } from "./candidate";

export const MANUAL_HOST_PLACEHOLDER = "100.64.0.1:7817";

/** `host:port`; host is anything without whitespace or a colon, IPv6 must be bracketed. */
const PATTERN = /^\s*(\[[0-9a-f:]+\]|[^\s:[\]/]+):(\d{1,5})\s*$/i;
/** `https://host[:port][/]`; the port defaults to 443. */
const SECURE_PATTERN = /^\s*https:\/\/(\[[0-9a-f:]+\]|[^\s:[\]/]+)(?::(\d{1,5}))?\/?\s*$/i;

/** `null` when `value` is empty or not a usable `host:port` or `https://host[:port]`. */
export function parseManualHost(value: string): DiscoveredService | null {
  const secure = SECURE_PATTERN.exec(value);
  const match = secure ?? PATTERN.exec(value);
  if (match === null) return null;
  const rawHost = match[1] ?? "";
  const port = match[2] === undefined ? 443 : Number.parseInt(match[2], 10);
  if (port < 1 || port > 65535) return null;
  const host = rawHost.startsWith("[") ? rawHost.slice(1, -1) : rawHost;
  const bare = host.includes(":") ? `[${host}]` : host;
  if (secure === null) return { name: `${host}:${port}`, host, port, txt: { v: "1" } };
  return { name: `https://${bare}${port === 443 ? "" : `:${port}`}`, host, port, secure: true, txt: { v: "1" } };
}

/** `host:port` with IPv6 bracketed: what URL builders put after the scheme. */
export function authorityOf(host: string, port: number): string {
  return `${host.includes(":") ? `[${host}]` : host}:${port}`;
}

/** `ws` or `wss` for a host that is (or is not) behind HTTPS. */
export function wsBase(authority: string, secure: boolean): string {
  return `${secure ? "wss" : "ws"}://${authority}`;
}

/** `http` or `https` base URL of a host. */
export function httpBase(authority: string, secure: boolean): string {
  return `${secure ? "https" : "http"}://${authority}`;
}
