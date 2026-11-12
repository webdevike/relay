// Household members of a managed host in accounts mode (managed stack docs/household.md): several
// accounts share one host and its assistants, and every (assistant, account) pair has a private
// thread. The owner's thread keeps the plain registry id (`meals`), so a household of one and every
// host without accounts run exactly the threads they always did; another member's is `meals~jane`
// (`~` is legal in neither registry ids nor usernames). The thread key is what `RELAY_ASSISTANT`,
// `assistants/<key>.json`, the asks file and the bridge's `assistant` field carry; clients only
// ever see the plain id, which the host maps to their own thread.
//
// A device belongs to the account in its id (`acct-<user>-<hex>`); a device paired another way acts
// as the owner. A member sees only their own threads' sessions; the owner sees theirs and every
// session that belongs to no member. The omp transcripts on disk go the same way (`transcriptOwner`):
// a member reads only their threads' transcripts, the owner every one no member's thread holds.
// Spend: each thread's model cost counts to its account, per calendar month (UTC), in
// `<configDir>/household-usage.json`; a turn into the thread of an account at or over its
// `monthlyLimitUsd` is refused.

import { chmodSync, existsSync, mkdirSync, readdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { basename, dirname, join } from "node:path";
import type { AgentSession, HouseholdUsage } from "@relay/protocol";
import { z } from "zod";
import { relayMetrics, type MemberRole } from "../metrics/relay";
import { AckFailure } from "../seams";
import { FileAssistantStore } from "../assistant/store";
import { accountOfDevice, householdOwner, type FileAccountStore } from "./store";

/** A thread key as the bridge reports it: a registry id, then `~<username>` for a member's thread. */
export const THREAD_KEY = /^[a-z][a-z0-9-]*(~[a-z0-9][a-z0-9._-]{1,31})?$/;

/** Agent `agent`'s thread of `member` (null: the owner's, which keeps the plain id). */
export function threadKey(agent: string, member: string | null): string {
  return member === null ? agent : `${agent}~${member}`;
}

/** A thread key's registry id and member (null for a plain id). */
export function splitThreadKey(key: string): { readonly agent: string; readonly member: string | null } {
  const at = key.indexOf("~");
  return at < 0 ? { agent: key, member: null } : { agent: key.slice(0, at), member: key.slice(at + 1) };
}

/** Whose thread of an assistant an `AssistantService` runs. */
export interface ThreadSeat {
  /** The plain registry id for the owner's thread, `<id>~<user>` for another member's. */
  readonly key: string;
  /** null for the owner's thread (and every thread of a host without a household). */
  readonly member: string | null;
  /** The account the thread serves (`RELAY_MEMBER`); null on a host without accounts. */
  readonly user: string | null;
}

/** The one thread of `agent` a host without a household runs. */
export function plainSeat(agent: { readonly id: string }): ThreadSeat {
  return { key: agent.id, member: null, user: null };
}

/**
 * The member a session belongs to: its assistant thread's (a subagent: its parent's), null for the
 * owner's threads and for sessions that belong to no member (helpers, watcher work, a parent gone).
 */
export function sessionMember(session: AgentSession, sessions: readonly AgentSession[]): string | null {
  let current: AgentSession | undefined = session;
  for (let hops = 0; current !== undefined && hops < 8; hops++) {
    if (current.assistant !== undefined) return splitThreadKey(current.assistant).member;
    const parent: string | undefined = current.parentId;
    current = parent === undefined ? undefined : sessions.find((candidate) => candidate.id === parent);
  }
  return null;
}

/** `sessions` as `member`'s devices see them: only their own, each assistant thread named by its plain id. */
export function memberSessions(sessions: readonly AgentSession[], member: string | null, all: readonly AgentSession[] = sessions): AgentSession[] {
  return sessions.filter((session) => sessionMember(session, all) === member).map((session) => (session.assistant?.includes("~") === true ? { ...session, assistant: splitThreadKey(session.assistant).agent } : session));
}

/** The omp session id a transcript's file name carries: the end of `<stamp>_<id>.jsonl`. */
export function transcriptSessionId(name: string): string {
  const stem = name.endsWith(".jsonl") ? name.slice(0, -".jsonl".length) : name;
  return stem.slice(stem.lastIndexOf("_") + 1);
}

const MONTH = /^\d{4}-\d{2}$/;
const UsageFile = z.record(z.string().regex(MONTH), z.record(z.string(), z.number().finite().nonnegative()));
type UsageFile = z.infer<typeof UsageFile>;

export interface HouseholdDeps {
  readonly accounts: FileAccountStore;
  /** `<configDir>/household-usage.json`. */
  readonly usagePath: string;
  /** host.json `managed.household.capUsd`: the cap the gateway enforces, reported to the owner. */
  readonly capUsd?: number;
  /** `<configDir>/assistants`: the thread stores (`assistant/store.ts`) whose transcripts say whose a file is; absent: none. */
  readonly threadsDir?: string;
  readonly now: () => number;
}

export class Household {
  constructor(private readonly deps: HouseholdDeps) {}

  get accounts(): FileAccountStore {
    return this.deps.accounts;
  }

  /** The member whose threads device `deviceId` reaches: null (the owner's) for the owner's devices and every device paired another way. */
  memberOf(deviceId: string): string | null {
    const user = accountOfDevice(deviceId);
    return user === null || user === householdOwner(this.deps.accounts.records()) ? null : user;
  }

  /**
   * Agent `agent`'s threads: one for each account it serves (every account, or only its registry
   * `members`), the owner's first; the plain id alone while the household has no accounts.
   */
  seats(agent: { readonly id: string; readonly members?: readonly string[] }): ThreadSeat[] {
    const users = this.deps.accounts.records();
    const owner = householdOwner(users);
    if (owner === null) return [plainSeat(agent)];
    return Object.keys(users)
      .filter((user) => agent.members === undefined || agent.members.includes(user))
      .sort((a, b) => Number(b === owner) - Number(a === owner) || a.localeCompare(b))
      .map((user) => {
        const member = user === owner ? null : user;
        return { key: threadKey(agent.id, member), member, user };
      });
  }

  /**
   * The account a thread's spend counts to, with its role: the key's member, else the owner
   * (sessions of no thread too); null for an unknown member or a household without accounts.
   */
  spender(key: string | undefined): { readonly user: string; readonly role: MemberRole } | null {
    const users = this.deps.accounts.records();
    const member = key === undefined ? null : splitThreadKey(key).member;
    if (member !== null) return users[member] === undefined ? null : { user: member, role: "member" };
    const owner = householdOwner(users);
    return owner === null ? null : { user: owner, role: "owner" };
  }

  /** Adds `costUsd` to `user`'s spend this month. */
  record(user: string, costUsd: number): void {
    if (costUsd <= 0) return;
    const all = this.load();
    const month = this.month();
    const spent = { ...all[month] };
    spent[user] = (spent[user] ?? 0) + costUsd;
    this.persist({ ...all, [month]: spent });
  }

  /** `member_limit_reached` when `user` has spent their monthly limit or more this month; null while they may spend. */
  limitReached(user: string): AckFailure | null {
    const limit = this.deps.accounts.get(user)?.monthlyLimitUsd;
    if (limit === undefined || (this.load()[this.month()]?.[user] ?? 0) < limit) return null;
    relayMetrics.error("member_limit_reached");
    return new AckFailure({ code: "member_limit_reached", message: `You have reached your monthly limit of $${limit.toFixed(2)}. It resets on the 1st, or the household owner can raise it.` });
  }

  /** This month's spend per account with its role and limit, and the household cap: the owner's `household.usage`. */
  usage(): HouseholdUsage {
    const users = this.deps.accounts.records();
    const owner = householdOwner(users);
    const month = this.month();
    const spent = this.load()[month] ?? {};
    return {
      month,
      ...(this.deps.capUsd === undefined ? {} : { capUsd: this.deps.capUsd }),
      members: Object.keys(users)
        .sort()
        .map((user) => {
          const limit = users[user]?.monthlyLimitUsd;
          return { user, role: user === owner ? "owner" : "member", costUsd: spent[user] ?? 0, ...(limit === undefined ? {} : { limitUsd: limit }) };
        }),
    };
  }

  /**
   * Whose omp transcript top-level file `name` (`<stamp>_<id>.jsonl`) is, as `transcriptOwner`
   * returns it for the live `sessions`: the member whose thread store names it (its live file or an
   * earlier context's, so a thread retired since still counts), else the member of the live session
   * it records; null (the owner's) for every other transcript.
   */
  transcriptOwner(sessions: readonly AgentSession[]): (name: string) => string | null {
    const recorded = this.memberTranscripts();
    const live = new Map(sessions.map((session) => [session.id, session]));
    return (name) => {
      const member = recorded.get(name);
      if (member !== undefined) return member;
      const session = live.get(transcriptSessionId(name));
      return session === undefined ? null : sessionMember(session, sessions);
    };
  }

  /** Every transcript file name a member's thread store (`<threadsDir>/<agent>~<user>.json`) holds, with that member. */
  private memberTranscripts(): Map<string, string> {
    const out = new Map<string, string>();
    const dir = this.deps.threadsDir;
    if (dir === undefined || !existsSync(dir)) return out;
    for (const file of readdirSync(dir)) {
      if (!file.endsWith(".json")) continue;
      const member = splitThreadKey(file.slice(0, -".json".length)).member;
      if (member === null) continue;
      const record = new FileAssistantStore(join(dir, file)).load();
      if (record === null) continue;
      for (const path of [...record.history, ...(record.sessionFile === undefined ? [] : [record.sessionFile])]) out.set(basename(path), member);
    }
    return out;
  }

  private month(): string {
    return new Date(this.deps.now()).toISOString().slice(0, 7);
  }

  /** A damaged usage file counts from zero rather than stopping every turn; the next report rewrites it. */
  private load(): UsageFile {
    if (!existsSync(this.deps.usagePath)) return {};
    try {
      const parsed = UsageFile.safeParse(JSON.parse(readFileSync(this.deps.usagePath, "utf8")));
      return parsed.success ? parsed.data : {};
    } catch {
      return {};
    }
  }

  private persist(all: UsageFile): void {
    const path = this.deps.usagePath;
    mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
    const tmp = `${path}.tmp`;
    writeFileSync(tmp, JSON.stringify(all, null, 2), { mode: 0o600 });
    chmodSync(tmp, 0o600);
    renameSync(tmp, path);
  }
}
