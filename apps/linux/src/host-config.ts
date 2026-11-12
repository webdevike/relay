// `~/.config/relay/host.json` (`$XDG_CONFIG_HOME/relay/host.json`): what the setup wizard writes for
// a host that is not Isaac's. `serve` flags win over it; without the file the host behaves as it
// always did (agent home from --agent-home or $HOME, every Eva feature on).
//
//   { "agentHome": "/Users/jane/Relay", "name": "Jane's Mac Studio", "port": 7817,
//     "human": "Jane",                       // optional; else the owner in `name`, else the macOS full name
//     "features": { "reviews": false, "voiceLocal": false, "catchup": false, "studio": false },
//     "bind": "0.0.0.0",                     // optional; the address the listeners bind
//     "managed": { "pairing": "accounts", "bonjour": false, "profile": "consumer",
//                  "allowAdvanced": false, "metricsPort": 9464, "trustProxy": ["172.30.0.0/24"],
//                  "household": { "capUsd": 60 } } }
//
// Without `managed` the host is unmanaged and behaves exactly as before.

import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { CONSUMER_ADVANCED_FEATURE, CONSUMER_PROFILE_FEATURE } from "@relay/protocol";
import { z } from "zod";
import { parseCidr, type Cidr } from "./accounts/proxy";

/** host.json's `managed` block: a customer's server the operator runs (apps/linux README, Managed mode). */
const ManagedFile = z
  .object({
    /** `accounts`: devices only come from `POST /auth/login`; `pin` (the default): today's pairing. */
    pairing: z.enum(["accounts", "pin"]).default("pin"),
    /** false: no mDNS advertising at all (and no failure when avahi/dns-sd is missing). */
    bonjour: z.boolean().default(true),
    profile: z.literal("consumer").optional(),
    allowAdvanced: z.boolean().default(false),
    /** Prometheus text on `GET /metrics` of a second listener on this port; absent: no listener. */
    metricsPort: z.number().int().min(1).max(65535).optional(),
    trustProxy: z.array(z.string().min(1)).default([]),
    /** The household's monthly model spend cap the gateway enforces; the host only reports it to the owner (`household.usage`). */
    household: z.object({ capUsd: z.number().finite().nonnegative().optional() }).strict().optional(),
  })
  .strict();

const HostConfigFile = z.object({
  agentHome: z.string().min(1).optional(),
  name: z.string().min(1).optional(),
  port: z.number().int().min(0).max(65535).optional(),
  /** The address the main and metrics listeners bind (default 0.0.0.0); `--bind` wins. */
  bind: z.string().min(1).optional(),
  human: z.string().min(1).optional(),
  features: z.record(z.string(), z.unknown()).optional(),
  managed: ManagedFile.optional(),
});

/** host.json's `managed` block with its defaults filled in: a customer's server run by the operator. */
export interface ManagedConfig {
  readonly pairing: "accounts" | "pin";
  readonly bonjour: boolean;
  readonly profile?: "consumer";
  readonly allowAdvanced: boolean;
  readonly metricsPort?: number;
  readonly trustProxy: readonly Cidr[];
  readonly household?: { readonly capUsd?: number };
}

export interface HostConfig {
  readonly agentHome?: string;
  readonly name?: string;
  readonly port?: number;
  readonly bind?: string;
  readonly human?: string;
  /** Only the explicit booleans of `features`. */
  readonly features: Readonly<Record<string, boolean>>;
  /** Absent: the host behaves exactly as an unmanaged one. */
  readonly managed?: ManagedConfig;
}

export function relayConfigDir(): string {
  return join(process.env["XDG_CONFIG_HOME"] ?? join(homedir(), ".config"), "relay");
}

export function hostConfigPath(): string {
  return join(relayConfigDir(), "host.json");
}

function expandHome(path: string): string {
  return path === "~" ? homedir() : path.startsWith("~/") ? join(homedir(), path.slice(2)) : path;
}

/** The parsed host.json; null when absent. Throws a readable error when it exists but is invalid. */
export function loadHostConfig(path: string = hostConfigPath()): HostConfig | null {
  if (!existsSync(path)) return null;
  let parsed: z.infer<typeof HostConfigFile>;
  try {
    parsed = HostConfigFile.parse(JSON.parse(readFileSync(path, "utf8")));
  } catch (error) {
    throw new Error(`${path} is not valid: ${error instanceof Error ? error.message : String(error)}`);
  }
  const features: Record<string, boolean> = {};
  for (const [key, value] of Object.entries(parsed.features ?? {})) if (typeof value === "boolean") features[key] = value;
  return {
    ...(parsed.agentHome === undefined ? {} : { agentHome: expandHome(parsed.agentHome) }),
    ...(parsed.name === undefined ? {} : { name: parsed.name }),
    ...(parsed.port === undefined ? {} : { port: parsed.port }),
    ...(parsed.bind === undefined ? {} : { bind: parsed.bind }),
    ...(parsed.human === undefined ? {} : { human: parsed.human }),
    features,
    ...(parsed.managed === undefined ? {} : { managed: managedConfig(parsed.managed, path) }),
  };
}

function managedConfig(file: z.infer<typeof ManagedFile>, path: string): ManagedConfig {
  const trustProxy = file.trustProxy.map((entry) => {
    const cidr = parseCidr(entry);
    if (cidr === null) throw new Error(`${path} is not valid: managed.trustProxy entry ${JSON.stringify(entry)} is not a CIDR`);
    return cidr;
  });
  return {
    pairing: file.pairing,
    bonjour: file.bonjour,
    ...(file.profile === undefined ? {} : { profile: file.profile }),
    allowAdvanced: file.allowAdvanced,
    ...(file.metricsPort === undefined ? {} : { metricsPort: file.metricsPort }),
    trustProxy,
    ...(file.household === undefined ? {} : { household: file.household.capUsd === undefined ? {} : { capUsd: file.household.capUsd } }),
  };
}

/** `welcome.features` a managed host adds: the consumer profile, and its advanced pages when allowed. */
export function managedFeatures(managed: ManagedConfig | undefined): string[] {
  if (managed?.profile !== "consumer") return [];
  return managed.allowAdvanced ? [CONSUMER_PROFILE_FEATURE, CONSUMER_ADVANCED_FEATURE] : [CONSUMER_PROFILE_FEATURE];
}

/**
 * The agent home the Relay Host app passes `serve` (apps/mac-host/RelayHost.swift): host.json's,
 * else `~/Eva` when it exists, else the home folder. CLI commands that read what the running host
 * reads use it so they see the same tasks.
 */
export function appAgentHome(config: HostConfig | null = loadHostConfig()): string {
  if (config?.agentHome !== undefined) return config.agentHome;
  const eva = join(homedir(), "Eva");
  return existsSync(eva) ? eva : homedir();
}

/**
 * Whether Isaac-specific feature `key` runs: an explicit `features.<key>` boolean wins; without a
 * host.json it is on (today's behavior); with one, it is on only when its resource is present.
 */
export function featureOn(config: HostConfig | null, key: string, resourcePresent: boolean): boolean {
  const explicit = config?.features[key];
  if (explicit !== undefined) return explicit;
  return config === null ? true : resourcePresent;
}

/** `Jane` from "Jane's Mac Studio" / "Jane’s MacBook"; null for a name without an owner. */
export function ownerOf(hostName: string): string | null {
  const match = /^(.+?)['’]s\s/.exec(hostName);
  return match?.[1]?.trim() || null;
}

/** The macOS account's full name (`id -F`), or null. */
function macFullName(): string | null {
  if (process.platform !== "darwin") return null;
  try {
    const out = Bun.spawnSync(["/usr/bin/id", "-F"], { stdout: "pipe", stderr: "ignore" });
    const name = out.exitCode === 0 ? out.stdout.toString().trim() : "";
    return name === "" ? null : name;
  } catch {
    return null;
  }
}

/**
 * The person the assistants talk to. Without a host.json it is "Isaac" (this host's original
 * owner); with one: `human`, else the owner in the host name, else the macOS full name's first
 * name, else "the user".
 */
export function resolveHuman(config: HostConfig | null, hostName: string): string {
  if (config === null) return "Isaac";
  if (config.human !== undefined) return config.human;
  const owner = ownerOf(config.name ?? hostName);
  if (owner !== null) return owner;
  const full = macFullName();
  return full === null ? "the user" : (full.split(/\s+/)[0] ?? full);
}

let humanName = "Isaac";
/** Set once at `serve` start. */
export function setHuman(name: string): void {
  humanName = name;
}
/** The human's display name, for prompts and messages that name them. */
export function human(): string {
  return humanName;
}

/** PATH dirs a host started by launchd/the app (no login shell) must search for herdr, omp and bun. */
export function toolDirs(): string[] {
  const home = homedir();
  return [join(home, ".local", "bin"), join(home, ".bun", "bin"), "/opt/homebrew/bin", "/usr/local/bin", "/usr/bin", "/bin"];
}

/** `PATH` with `toolDirs()` appended where missing. */
export function toolPath(base: string | undefined = process.env["PATH"]): string {
  const parts = (base ?? "").split(":").filter((p) => p !== "");
  for (const dir of toolDirs()) if (!parts.includes(dir)) parts.push(dir);
  return parts.join(":");
}

/** Absolute path of `name` on PATH plus `toolDirs()`; null when not found. */
export function resolveTool(name: string): string | null {
  return Bun.which(name, { PATH: toolPath() });
}
