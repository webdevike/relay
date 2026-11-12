// What a managed host (host.json `managed` present) adds on top of a plain Relay Host, decided in
// one place: account sign-in instead of PIN pairing, the household of those accounts, the
// consumer profile features, the metrics listener, the watchers, no Bonjour when asked,
// content-free logs. Without the block every one of these is off and the host behaves exactly as
// it always has.

import type { AssistantRelaying } from "./seams";
import { AckFailure } from "./seams";
import { Household, threadKey } from "./accounts/household";
import { AccountLogin, argon2Hasher, type PasswordHasher } from "./accounts/login";
import { FileAccountStore, householdOwner } from "./accounts/store";
import type { FileDeviceStore } from "./device-store";
import { managedFeatures, type ManagedConfig } from "./host-config";
import type { SessionClock } from "./session";
import { watchersPath } from "./watchers/config";
import { WatcherService } from "./watchers/service";
import { join } from "node:path";

/**
 * The household of a managed host in accounts mode (`accounts/household.ts`): its accounts.json
 * and household-usage.json under `configDir`, and the thread stores in `assistants/` (where
 * `defaultAssistantPath` keeps them) that say whose transcripts are whose; null for any other
 * host. Built before the assistant threads, which take their seats from it.
 */
export function managedHousehold(managed: ManagedConfig | undefined, configDir: string, clock: SessionClock): Household | null {
  if (managed?.pairing !== "accounts") return null;
  const capUsd = managed.household?.capUsd;
  return new Household({
    accounts: new FileAccountStore(join(configDir, "accounts.json")),
    usagePath: join(configDir, "household-usage.json"),
    threadsDir: join(configDir, "assistants"),
    ...(capUsd === undefined ? {} : { capUsd }),
    now: () => clock.now(),
  });
}

export interface ManagedSurfacesDeps {
  readonly managed: ManagedConfig | undefined;
  readonly hostName: string;
  readonly devices: FileDeviceStore;
  readonly agentHome: string | null;
  readonly assistant: Pick<AssistantRelaying, "thread"> | null;
  /** `managedHousehold(...)`: its accounts sign devices in, its members' threads get watcher lines. */
  readonly household: Household | null;
  /** `$XDG_CONFIG_HOME/relay`: watchers/ lives here. */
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
  const accounts = deps.household?.accounts ?? null;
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
          // The same path as `POST /assistant/say`: a line from the assistant's background jobs, into the member's thread.
          deliver: async (agent, text, member) => {
            const owner = accounts === null ? null : householdOwner(accounts.records());
            const thread = assistant.thread(threadKey(agent, member === owner ? null : member));
            if (thread === undefined) throw new AckFailure({ code: "agent_not_found", message: `no assistant ${agent}${member === null ? "" : ` for ${member}`}` });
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
