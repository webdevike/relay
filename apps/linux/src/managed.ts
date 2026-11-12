// What a managed host (host.json `managed` present) adds on top of a plain Relay Host, decided in
// one place: account sign-in instead of PIN pairing, the consumer profile features, the metrics
// listener, the watchers, no Bonjour when asked, content-free logs. Without the block every one of
// these is off and the host behaves exactly as it always has.

import type { AssistantRelaying } from "./seams";
import { AckFailure } from "./seams";
import { AccountLogin, argon2Hasher, type PasswordHasher } from "./accounts/login";
import { FileAccountStore } from "./accounts/store";
import type { FileDeviceStore } from "./device-store";
import { managedFeatures, type ManagedConfig } from "./host-config";
import type { SessionClock } from "./session";
import { watchersPath } from "./watchers/config";
import { WatcherService } from "./watchers/service";
import { join } from "node:path";

export interface ManagedSurfacesDeps {
  readonly managed: ManagedConfig | undefined;
  readonly hostName: string;
  readonly devices: FileDeviceStore;
  readonly agentHome: string | null;
  readonly assistant: Pick<AssistantRelaying, "thread"> | null;
  /** `$XDG_CONFIG_HOME/relay`: accounts.json and watchers/ live here. */
  readonly configDir: string;
  readonly clock: SessionClock;
  readonly log: (line: string) => void;
  readonly hasher?: PasswordHasher;
}

export interface ManagedSurfaces {
  /** Accounts mode: devices only from `POST /auth/login`, `pair.request` refused. */
  readonly accountsOnly: boolean;
  readonly accounts: FileAccountStore | null;
  readonly login: AccountLogin | null;
  readonly watchers: WatcherService | null;
  readonly extraFeatures: string[];
  /** The metrics listener's port; null: no listener (and the bridge asks for no usage reports). */
  readonly metricsPort: number | null;
  /** Whether to advertise over mDNS (Bonjour) as every host did before. */
  readonly advertise: boolean;
  /** Logs go through log-scrub.ts and name devices by id. */
  readonly contentFreeLogs: boolean;
}

export function managedSurfaces(deps: ManagedSurfacesDeps): ManagedSurfaces {
  const managed = deps.managed;
  if (managed === undefined)
    return { accountsOnly: false, accounts: null, login: null, watchers: null, extraFeatures: [], metricsPort: null, advertise: true, contentFreeLogs: false };
  const accounts = managed.pairing === "accounts" ? new FileAccountStore(join(deps.configDir, "accounts.json")) : null;
  const login =
    accounts === null
      ? null
      : new AccountLogin({ accounts, devices: deps.devices, hasher: deps.hasher ?? argon2Hasher, hostName: deps.hostName, trustProxy: managed.trustProxy, now: () => deps.clock.now(), log: deps.log });
  const assistant = deps.assistant;
  const watchers =
    deps.agentHome === null || assistant === null
      ? null
      : new WatcherService({
          configPath: watchersPath(deps.agentHome),
          dir: join(deps.configDir, "watchers"),
          // The same path as `POST /assistant/say`: a line from the assistant's background jobs.
          deliver: async (agent, text) => {
            const thread = assistant.thread(agent);
            if (thread === undefined) throw new AckFailure({ code: "agent_not_found", message: `no assistant ${agent}` });
            await thread.say(text);
          },
          clock: deps.clock,
          log: deps.log,
        });
  return {
    accountsOnly: accounts !== null,
    accounts,
    login,
    watchers,
    extraFeatures: managedFeatures(managed),
    metricsPort: managed.metricsPort ?? null,
    advertise: managed.bonjour,
    contentFreeLogs: true,
  };
}
