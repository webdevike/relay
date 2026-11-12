// Which address a request comes from when the host sits behind a reverse proxy (host.json
// `managed.trustProxy`). Only a direct peer inside a trusted CIDR is believed about
// `X-Forwarded-For`, and only its right-most hop: that is the one the proxy itself appended, so a
// client cannot forge it by sending its own header.

/** An IPv4 or IPv6 network: `base` is the address as an integer, `bits` the prefix length. */
export interface Cidr {
  readonly v6: boolean;
  readonly base: bigint;
  readonly bits: number;
}

interface Ip {
  readonly v6: boolean;
  readonly value: bigint;
}

function parseV4(text: string): bigint | null {
  const parts = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(text);
  if (parts === null) return null;
  let value = 0n;
  for (const part of parts.slice(1)) {
    const octet = Number(part);
    if (octet > 255) return null;
    value = (value << 8n) | BigInt(octet);
  }
  return value;
}

function parseV6(text: string): bigint | null {
  let rest = text;
  // An embedded IPv4 tail (`::ffff:10.0.0.1`) is two groups.
  let tail: bigint[] = [];
  const v4 = /^(.*:)(\d{1,3}(?:\.\d{1,3}){3})$/.exec(rest);
  if (v4 !== null) {
    const value = parseV4(v4[2] ?? "");
    if (value === null) return null;
    tail = [value >> 16n, value & 0xffffn];
    rest = (v4[1] ?? "").endsWith("::") ? (v4[1] ?? "") : (v4[1] ?? "").slice(0, -1);
  }
  const halves = rest.split("::");
  if (halves.length > 2) return null;
  const groups = (half: string | undefined): bigint[] | null => {
    if (half === undefined || half === "") return [];
    const out: bigint[] = [];
    for (const group of half.split(":")) {
      if (!/^[0-9a-f]{1,4}$/i.test(group)) return null;
      out.push(BigInt(`0x${group}`));
    }
    return out;
  };
  const head = groups(halves[0]);
  const back = groups(halves[1]);
  if (head === null || back === null) return null;
  const known = head.length + back.length + tail.length;
  if (halves.length === 1 ? known !== 8 : known > 7) return null;
  const all = [...head, ...Array<bigint>(8 - known).fill(0n), ...back, ...tail];
  return all.reduce((value, group) => (value << 16n) | group, 0n);
}

const MAPPED_V4 = 0xffffn << 32n;

/** An address as an integer; an IPv4-mapped IPv6 address (`::ffff:a.b.c.d`) is its IPv4 address. Null when it is not one. */
function parseIp(text: string): Ip | null {
  const v4 = parseV4(text);
  if (v4 !== null) return { v6: false, value: v4 };
  const bracketless = text.replace(/^\[(.*)\]$/, "$1").replace(/%.*$/, "");
  const v6 = parseV6(bracketless);
  if (v6 === null) return null;
  if (v6 >> 32n === MAPPED_V4 >> 32n) return { v6: false, value: v6 & 0xffffffffn };
  return { v6: true, value: v6 };
}

/** `10.0.0.0/8`, `fd00::/8` or a bare address (a /32 or /128); null when it is none of those. */
export function parseCidr(text: string): Cidr | null {
  const [address, prefix, extra] = text.trim().split("/");
  if (address === undefined || extra !== undefined) return null;
  const ip = parseIp(address);
  if (ip === null) return null;
  const max = ip.v6 ? 128 : 32;
  const bits = prefix === undefined ? max : /^\d{1,3}$/.test(prefix) ? Number(prefix) : -1;
  if (bits < 0 || bits > max) return null;
  const shift = BigInt(max - bits);
  return { v6: ip.v6, base: (ip.value >> shift) << shift, bits };
}

/** Whether `address` lies inside `cidr`. */
export function cidrContains(cidr: Cidr, address: string): boolean {
  const ip = parseIp(address);
  if (ip === null) return false;
  if (ip.v6 !== cidr.v6) return false;
  const shift = BigInt((cidr.v6 ? 128 : 32) - cidr.bits);
  return (ip.value >> shift) << shift === cidr.base;
}

/** `address` in its plain form: an IPv4-mapped IPv6 address becomes the IPv4 address. */
function plain(address: string): string {
  return address.replace(/^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i, "$1");
}

/**
 * The client address for rate limits: the right-most `X-Forwarded-For` hop when the direct peer
 * `remote` is inside one of `trusted`, else `remote` (also when that hop is not an address).
 */
export function clientAddress(remote: string, forwardedFor: string | null, trusted: readonly Cidr[]): string {
  if (forwardedFor === null || !trusted.some((cidr) => cidrContains(cidr, remote))) return plain(remote);
  const hop = forwardedFor.split(",").map((part) => part.trim()).filter((part) => part !== "").at(-1);
  if (hop === undefined || parseIp(hop) === null) return plain(remote);
  return plain(hop.replace(/^\[(.*)\]$/, "$1"));
}
