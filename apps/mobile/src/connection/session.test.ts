import { webcrypto } from "node:crypto";
import { describe, expect, it } from "vitest";
import { authProof, type MacState, type Sha256 } from "@relay/protocol";
import { SessionMachine, type Effect } from "./session";
import type { DiscoveredService } from "./discovery";

const sha256: Sha256 = (data) => webcrypto.subtle.digest("SHA-256", data);
const noJitter = (): number => 0.5; // (0.5 * 2 - 1) === 0 -> backoffDelay returns the exact base

const service: DiscoveredService = { name: "Isaacs-Mac", host: "192.168.1.5", port: 8443, txt: { v: "1" } };
const mac: MacState = { name: "Isaac's Mac", version: "1.0.0", accessibilityGranted: true, agentsAvailable: false };

function machine(): SessionMachine {
  return new SessionMachine({
    sha256,
    deviceId: "device-1",
    getDeviceName: () => "iPhone",
    random: noJitter,
  });
}

describe("SessionMachine full pairing path", () => {
  it("produces the exact handshake -> pairing -> connected effect sequence in order", async () => {
    const m = machine();
    const effects: Effect[] = [];
    const step = async (input: Parameters<SessionMachine["handle"]>[0], now: number): Promise<void> => {
      effects.push(...(await m.handle(input, now)));
    };

    await step({ type: "appActive" }, 0);
    await step({ type: "serviceFound", service, pairedSecretHex: null }, 10);
    await step({ type: "socketOpen" }, 20);
    await step({ type: "server", message: { t: "unpaired" } }, 30);
    await step({ type: "server", message: { t: "pair.pending" } }, 50);
    await step({ type: "pinEntered", pin: "123456" }, 60);
    await step({ type: "server", message: { t: "pair.ok", secret: "aabbcc" } }, 70);
    await step({ type: "server", message: { t: "welcome", state: { mac, agents: { rev: 0, sessions: [] } } } }, 80);

    expect(effects).toEqual([
      { type: "storeUpdate", partial: { status: "discovering" } },
      { type: "startDiscovery" },
      { type: "stopDiscovery" },
      { type: "storeUpdate", partial: { status: "connecting", macName: "Isaacs-Mac" } },
      { type: "connect", host: "192.168.1.5", port: 8443 },
      { type: "send", message: { t: "hello", v: 1, deviceId: "device-1", deviceName: "iPhone", platform: "ios" } },
      { type: "send", message: { t: "pair.request" } },
      { type: "storeUpdate", partial: { status: "pairing", pairing: { pinRequired: false, failure: null } } },
      { type: "storeUpdate", partial: { status: "pairing", pairing: { pinRequired: true, failure: null } } },
      { type: "send", message: { t: "pair.confirm", pin: "123456" } },
      { type: "storeSecret", hex: "aabbcc" },
      {
        type: "storeUpdate",
        partial: { status: "connected", mac, macName: mac.name, lastError: null, pairing: { pinRequired: false, failure: null } },
      },
      { type: "scheduleRetry", ms: 5000 },
    ]);
    expect(m.currentState).toBe("connected");
  });
});

describe("SessionMachine known-device auth", () => {
  it("answers a challenge with a real HMAC proof computed from the paired secret", async () => {
    const secretHex = "00112233445566778899aabbccddeeff00112233445566778899aabbccddee";
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: secretHex }, 0);
    await m.handle({ type: "socketOpen" }, 0);

    const effects = await m.handle({ type: "server", message: { t: "challenge", nonce: "nonce-xyz" } }, 0);

    const expectedProof = await authProof(secretHex, "nonce-xyz", sha256);
    expect(effects).toEqual([{ type: "send", message: { t: "auth", proof: expectedProof } }]);
    expect(m.currentState).toBe("authenticating");
  });
});

describe("SessionMachine unknown_device error", () => {
  it("lands in and stays in the pairing-wait state until the user taps Pair, then re-pairs", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "some-secret-hex" }, 0);
    await m.handle({ type: "socketOpen" }, 0);

    const effects = await m.handle(
      { type: "server", message: { t: "error", code: "unknown_device", message: "no longer registered" } },
      0,
    );
    expect(effects).toEqual([
      { type: "forgetSecret" },
      { type: "storeUpdate", partial: { status: "pairing", pairing: { pinRequired: false, failure: null }, mac: null, macName: null } },
    ]);
    expect(m.currentState).toBe("needs_pairing");

    // The Mac always closes the socket right after an error frame; this must not auto-reconnect.
    const closedEffects = await m.handle({ type: "socketClosed" }, 0);
    expect(closedEffects).toEqual([]);
    expect(m.currentState).toBe("needs_pairing");

    // Only the user tapping "Pair" reconnects, and it must hello -> unpaired -> pair.request
    // automatically, without waiting for a second tap.
    const pairEffects = await m.handle({ type: "startPairing" }, 0);
    expect(pairEffects).toEqual([
      { type: "storeUpdate", partial: { status: "connecting" } },
      { type: "connect", host: "192.168.1.5", port: 8443 },
    ]);
    expect(m.currentState).toBe("connecting");

    await m.handle({ type: "socketOpen" }, 0);
    const unpairedEffects = await m.handle({ type: "server", message: { t: "unpaired" } }, 0);
    expect(unpairedEffects).toEqual([
      { type: "send", message: { t: "pair.request" } },
      { type: "storeUpdate", partial: { status: "pairing", pairing: { pinRequired: false, failure: null } } },
    ]);
    expect(m.currentState).toBe("pairing_request");
  });
});

describe("SessionMachine stale host credential", () => {
  it("forgets only the selected credential and offers pairing after authentication fails", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "deadbeef" }, 0);
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "server", message: { t: "challenge", nonce: "n" } }, 0);

    const effects = await m.handle(
      { type: "server", message: { t: "error", code: "auth_failed", message: "invalid proof" } },
      0,
    );

    expect(effects).toEqual([
      { type: "forgetSecret" },
      { type: "storeUpdate", partial: { status: "pairing", pairing: { pinRequired: false, failure: null }, mac: null, macName: null } },
    ]);
    expect(m.currentState).toBe("needs_pairing");
  });
});

describe("SessionMachine busy error", () => {
  it("does not double-count the backoff attempt when the guaranteed socketClosed follows", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "startPairing" }, 0); // pairing_request: where the Mac can reply "busy"

    const busyEffects = await m.handle(
      { type: "server", message: { t: "error", code: "busy", message: "pairing in progress" } },
      0,
    );
    const firstRetry = busyEffects.find((e): e is Extract<Effect, { type: "scheduleRetry" }> => e.type === "scheduleRetry");
    expect(firstRetry?.ms).toBe(500); // attempt 1

    // The Mac always closes the socket right after any error frame.
    const closedEffects = await m.handle({ type: "socketClosed" }, 0);
    const secondRetry = closedEffects.find((e): e is Extract<Effect, { type: "scheduleRetry" }> => e.type === "scheduleRetry");
    expect(secondRetry?.ms).toBe(500); // still attempt 1 (1000ms would mean it double-counted)
    expect(m.currentState).toBe("backoff");
  });
});

describe("SessionMachine backoff", () => {
  it("escalates 0.5s/1s/2s/4s/5s capped, then resets to 0.5s after reconnecting", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);

    const scheduledDelays: number[] = [];
    for (let i = 0; i < 6; i++) {
      const closedEffects = await m.handle({ type: "socketClosed" }, 0);
      expect(m.currentState).toBe("backoff");
      const retry = closedEffects.find((e): e is Extract<Effect, { type: "scheduleRetry" }> => e.type === "scheduleRetry");
      scheduledDelays.push(retry?.ms ?? -1);
      await m.handle({ type: "timer" }, 0); // fires the retry -> back to "connecting"
      expect(m.currentState).toBe("connecting");
    }
    expect(scheduledDelays).toEqual([500, 1000, 2000, 4000, 5000, 5000]);

    // A real connect resets the backoff counter.
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "server", message: { t: "challenge", nonce: "n" } }, 0);
    await m.handle({ type: "server", message: { t: "welcome", state: { mac, agents: { rev: 0, sessions: [] } } } }, 0);
    expect(m.currentState).toBe("connected");

    const afterReset = await m.handle({ type: "socketClosed" }, 0);
    const retry = afterReset.find((e): e is Extract<Effect, { type: "scheduleRetry" }> => e.type === "scheduleRetry");
    expect(retry?.ms).toBe(500);
  });
});

describe("SessionMachine app lifecycle", () => {
  it("suppresses retries while backgrounded and reconnects immediately on resume", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "socketClosed" }, 0); // now in backoff, a retry timer is conceptually pending
    expect(m.currentState).toBe("backoff");

    // The socket closes with the app in the background: the store must stop saying it is up.
    const backgroundEffects = await m.handle({ type: "appBackground" }, 0);
    expect(backgroundEffects).toEqual([{ type: "storeUpdate", partial: { status: "offline" } }]);
    expect(m.currentState).toBe("offline");

    // The driver's close that follows (now reported for local closes too) changes nothing more.
    expect(await m.handle({ type: "socketClosed" }, 0)).toEqual([]);

    // Even if the driver's stale backoff timer still fires, the machine must not act on it.
    const staleTimerEffects = await m.handle({ type: "timer" }, 100);
    expect(staleTimerEffects).toEqual([]);

    const resumeEffects = await m.handle({ type: "appActive" }, 200);
    expect(resumeEffects).toEqual([
      { type: "storeUpdate", partial: { status: "connecting" } },
      { type: "connect", host: "192.168.1.5", port: 8443 },
    ]);
    expect(m.currentState).toBe("connecting");
  });

  it("rediscovers on resume when no candidate was ever found", async () => {
    const m = machine();
    await m.handle({ type: "appBackground" }, 0);
    const resumeEffects = await m.handle({ type: "appActive" }, 0);
    expect(resumeEffects).toEqual([{ type: "storeUpdate", partial: { status: "discovering" } }, { type: "startDiscovery" }]);
  });

  it("a connected app going to the background reports offline, never a stale connected", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "server", message: { t: "challenge", nonce: "n" } }, 0);
    await m.handle({ type: "server", message: { t: "welcome", state: { mac, agents: { rev: 0, sessions: [] } } } }, 0);
    expect(m.currentState).toBe("connected");

    expect(await m.handle({ type: "appBackground" }, 0)).toEqual([{ type: "storeUpdate", partial: { status: "offline" } }]);
    expect(await m.handle({ type: "socketClosed" }, 0)).toEqual([]);
    expect(m.currentState).toBe("offline");
  });

  it("a socket of a background reconnect closing moves to offline and says so", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "appBackground" }, 0);
    // A busy host while backgrounded still backs off and reconnects (unchanged behaviour) ...
    await m.handle({ type: "server", message: { t: "error", code: "busy", message: "busy" } }, 0);
    await m.handle({ type: "timer" }, 0);
    expect(m.currentState).toBe("connecting");
    // ... and when that socket goes, the machine lands offline and tells the store.
    expect(await m.handle({ type: "socketClosed" }, 0)).toEqual([{ type: "storeUpdate", partial: { status: "offline" } }]);
    expect(m.currentState).toBe("offline");
  });
});

describe("SessionMachine heartbeat", () => {
  it("treats two consecutive missed pongs as a closed connection", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "server", message: { t: "challenge", nonce: "n" } }, 0);
    await m.handle({ type: "server", message: { t: "welcome", state: { mac, agents: { rev: 0, sessions: [] } } } }, 0);
    expect(m.currentState).toBe("connected");

    const ping1 = await m.handle({ type: "timer" }, 1000); // first ping sent, nothing missed yet
    expect(ping1).toEqual([
      { type: "send", message: { t: "ping", ts: 1000 } },
      { type: "scheduleRetry", ms: 5000 },
    ]);
    expect(m.currentState).toBe("connected");

    const ping2 = await m.handle({ type: "timer" }, 6000); // no pong arrived for ping1 -> one missed
    expect(ping2).toEqual([
      { type: "send", message: { t: "ping", ts: 6000 } },
      { type: "scheduleRetry", ms: 5000 },
    ]);
    expect(m.currentState).toBe("connected");

    const closed = await m.handle({ type: "timer" }, 11000); // no pong arrived for ping2 either -> two missed
    expect(m.currentState).toBe("backoff");
    expect(closed.some((e) => e.type === "scheduleRetry")).toBe(true);
  });

  it("resets the missed-pong count when a pong arrives", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "server", message: { t: "challenge", nonce: "n" } }, 0);
    await m.handle({ type: "server", message: { t: "welcome", state: { mac, agents: { rev: 0, sessions: [] } } } }, 0);

    await m.handle({ type: "timer" }, 1000); // ping sent
    await m.handle({ type: "server", message: { t: "pong", ts: 1000, serverTs: 1000 } }, 1050);
    expect(m.rttMs).toBe(50);

    // A fresh ping cycle with no prior miss must not be treated as already-missed.
    const ping = await m.handle({ type: "timer" }, 6000);
    expect(ping).toEqual([
      { type: "send", message: { t: "ping", ts: 6000 } },
      { type: "scheduleRetry", ms: 5000 },
    ]);
    expect(m.currentState).toBe("connected");
  });

  it("ignores a stale pong that doesn't match the most recently sent ping", async () => {
    const m = machine();
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: "aabbccdd" }, 0);
    await m.handle({ type: "socketOpen" }, 0);
    await m.handle({ type: "server", message: { t: "challenge", nonce: "n" } }, 0);
    await m.handle({ type: "server", message: { t: "welcome", state: { mac, agents: { rev: 0, sessions: [] } } } }, 0);

    await m.handle({ type: "timer" }, 1000); // ping #1 sent, ts=1000
    await m.handle({ type: "timer" }, 6000); // ping #1 missed, ping #2 sent, ts=6000

    // A stale pong answering ping #1 arrives late; it must not erase the miss recorded above.
    const staleEffects = await m.handle({ type: "server", message: { t: "pong", ts: 1000, serverTs: 1000 } }, 6050);
    expect(staleEffects).toEqual([]);
    expect(m.currentState).toBe("connected");

    // One more missed ping (for ping #2) must close the connection, proving the stale pong above
    // did not reset the earlier miss.
    await m.handle({ type: "timer" }, 11000);
    expect(m.currentState).toBe("backoff");
  });
});

describe("SessionMachine managed (https) host", () => {
  it("connects secure, says hello with the device id the host issued and the app version", async () => {
    const m = new SessionMachine({ sha256, deviceId: "device-1", getDeviceName: () => "iPhone", random: noJitter, appVersion: "1.4.0" });
    const secure: DiscoveredService = { name: "https://relay.example.com", host: "relay.example.com", port: 443, secure: true, txt: { v: "1" } };
    await m.handle({ type: "appActive" }, 0);
    const found = await m.handle(
      { type: "serviceFound", service: secure, pairedSecretHex: "aa", pairedDeviceId: "acct-mom-0123456789abcdef" },
      10,
    );
    expect(found).toContainEqual({ type: "connect", host: "relay.example.com", port: 443, secure: true });
    const opened = await m.handle({ type: "socketOpen" }, 20);
    expect(opened).toEqual([
      {
        type: "send",
        message: { t: "hello", v: 1, deviceId: "acct-mom-0123456789abcdef", deviceName: "iPhone", platform: "ios", appVersion: "1.4.0" },
      },
    ]);
  });

  it("a reconnect keeps connecting secure", async () => {
    const m = machine();
    const secure: DiscoveredService = { name: "https://relay.example.com", host: "relay.example.com", port: 443, secure: true, txt: { v: "1" } };
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service: secure, pairedSecretHex: "aa", pairedDeviceId: "acct-x" }, 10);
    await m.handle({ type: "socketOpen" }, 20);
    await m.handle({ type: "socketClosed" }, 30);
    const retry = await m.handle({ type: "timer" }, 600);
    expect(retry).toContainEqual({ type: "connect", host: "relay.example.com", port: 443, secure: true });
  });
});

describe("SessionMachine legacy host hello", () => {
  it("sends exactly today's hello (no appVersion) to a plain host:port host", async () => {
    const m = new SessionMachine({ sha256, deviceId: "device-1", getDeviceName: () => "iPhone", random: noJitter, appVersion: "1.4.0" });
    await m.handle({ type: "appActive" }, 0);
    await m.handle({ type: "serviceFound", service, pairedSecretHex: null }, 10);
    const opened = await m.handle({ type: "socketOpen" }, 20);
    expect(opened).toEqual([{ type: "send", message: { t: "hello", v: 1, deviceId: "device-1", deviceName: "iPhone", platform: "ios" } }]);
  });
});
