import { describe, expect, it } from "vitest";
import { authorityOf, httpBase, parseManualHost, wsBase } from "./manual-host";
import { pickCandidate } from "./candidate";

describe("parseManualHost", () => {
  it("accepts host:port forms and yields a service the candidate policy accepts", () => {
    const ipv4 = parseManualHost(" 100.66.193.57:7817 ");
    expect(ipv4).toEqual({ name: "100.66.193.57:7817", host: "100.66.193.57", port: 7817, txt: { v: "1" } });
    expect(parseManualHost("omarchy-2.local:7817")?.host).toBe("omarchy-2.local");
    expect(parseManualHost("[fd7a:115c:a1e0::1]:7817")).toMatchObject({ host: "fd7a:115c:a1e0::1", port: 7817 });
    if (ipv4 === null) throw new Error("unreachable");
    expect(pickCandidate([ipv4], null)).toBe(ipv4);
    expect(pickCandidate([ipv4], ipv4.name)).toBe(ipv4);
  });

  it("rejects empty, port-less, out-of-range and unbracketed IPv6 input", () => {
    for (const bad of ["", "   ", "omarchy", "omarchy:", ":7817", "host:0", "host:65536", "host:7817:1", "fd7a::1:7817", "a b:80"]) {
      expect(parseManualHost(bad), bad).toBeNull();
    }
  });

  it("accepts https://host[:port] as a secure host, port 443 by default", () => {
    expect(parseManualHost(" https://relay.example.com/ ")).toEqual({
      name: "https://relay.example.com",
      host: "relay.example.com",
      port: 443,
      secure: true,
      txt: { v: "1" },
    });
    expect(parseManualHost("https://relay.example.com:8443")).toMatchObject({ name: "https://relay.example.com:8443", port: 8443, secure: true });
    expect(parseManualHost("HTTPS://[fd7a::1]:8443")).toMatchObject({ name: "https://[fd7a::1]:8443", host: "fd7a::1", secure: true });
    expect(parseManualHost("100.66.193.57:7817")?.secure).toBeUndefined();
  });

  it("rejects other schemes, paths and bad ports on https hosts", () => {
    for (const bad of ["http://host:7817", "https://", "https://host:0", "https://host:65536", "https://host/path", "https://host:80:1", "ftp://host:21"]) {
      expect(parseManualHost(bad), bad).toBeNull();
    }
  });
});

describe("scheme-aware bases", () => {
  it("builds ws/http for plain hosts and wss/https for secure ones", () => {
    expect(authorityOf("fd7a::1", 7817)).toBe("[fd7a::1]:7817");
    expect(authorityOf("relay.example.com", 443)).toBe("relay.example.com:443");
    expect(wsBase("h:1", false)).toBe("ws://h:1");
    expect(wsBase("h:443", true)).toBe("wss://h:443");
    expect(httpBase("h:1", false)).toBe("http://h:1");
    expect(httpBase("h:443", true)).toBe("https://h:443");
  });
});
