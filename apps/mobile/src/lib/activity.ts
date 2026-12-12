/**
 * Pure rules for what runs in an assistant thread, as the sideways chip row in the thread's header
 * (`agents/RunningChips`; Isaac, 2026-12-03 and 2026-12-04: no running cards, the composer's card
 * stack holds only what waits on him): everything the host's activity list says the thread runs
 * (worker sessions, helpers and theirs, canvas rooms; chat-core `chipRuns`) plus the sessions the
 * assistant started for its own work that the list lacks, each once, and the transcript a tap
 * opens. The detail lives in the Artifacts sheet's Working group (`artifacts/format.ts` `taskGroups`).
 */
import { chipRuns, inProgressFirst, isActive, workerState, type ActivityItem, type WorkerState } from "@evaos/chat-core/activity";
import { harnessLabel } from "@evaos/chat-core/harness";
import type { AgentSession } from "@relay/protocol";

/** One run of the thread (a worker session, a helper, a canvas room) as its chip shows it. */
export interface RunChip {
  /** The host's activity id (`session:<id>`, `helper:<transcript>`, `canvas:<slug>`). */
  id: string;
  title: string;
  state: WorkerState;
  /** For its clock; absent when nothing says (an owned session an older host lists no item for). */
  startedAt?: number;
  /** When it ended, once it did: the clock then says how long it took. */
  endedAt?: number;
  /** The omp session a tap opens; absent: the Artifacts sheet's Working group. */
  sessionId?: string;
  /** "Codex" or "Claude Code" when another harness runs the session; absent for omp. */
  harness?: string;
}

const chipTitle = (title: string): string => title.replace(/ auto-work$/, "");

/** The thread's omp session and the sessions the phone lists: how a helper's chip finds its transcript. */
export interface SessionLinks {
  threadSession: string | null;
  sessions: Readonly<Record<string, AgentSession>>;
}

/** A transcript file's name without its folders or `.jsonl`: the helper's name in `<parent id>:<name>`. */
function stemOf(path: string): string {
  return path.slice(path.lastIndexOf("/") + 1).replace(/\.jsonl$/, "");
}

/** Whether `id` names one of the folders (or the file) of a transcript path: how a helper's file points at its parent session. */
function pathNames(file: string, id: string): boolean {
  return file
    .split("/")
    .map((part) => part.replace(/\.jsonl$/, ""))
    .some((part) => part === id || part.endsWith(`_${id}`));
}

/**
 * The session a chip opens. A session item opens its own. A helper opens its own transcript, the
 * session the bridge mirrors as `<parent id>:<name>`: under the thread's session first, then under
 * whichever session lists it (a helper of an owned session or of another helper). With no mirror it
 * opens the parent its transcript path names, else the thread's session. Anything else opens none.
 */
function sessionOf(item: ActivityItem, links: SessionLinks): string | undefined {
  if (item.kind === "session") return item.open.to === "chat" ? item.open.session : undefined;
  if (item.kind !== "helper" || item.open.to !== "subagent") return undefined;
  const file = item.open.file;
  const name = stemOf(file);
  const mirrored = (parent: string): string | undefined => {
    const id = `${parent}:${name}`;
    return links.sessions[id]?.parentId === parent ? id : undefined;
  };
  const underThread = links.threadSession === null ? undefined : mirrored(links.threadSession);
  if (underThread !== undefined) return underThread;
  const elsewhere = Object.values(links.sessions).filter((session) => session.parentId !== undefined && session.id === `${session.parentId}:${name}`);
  const named = elsewhere.filter((session) => session.parentId !== undefined && pathNames(file, session.parentId));
  const found = named.length > 0 ? named : elsewhere.length === 1 ? elsewhere : [];
  if (found[0] !== undefined) return found[0].id;
  const parent = Object.values(links.sessions).find((session) => session.parentId === undefined && pathNames(file, session.id));
  return parent?.id ?? links.threadSession ?? undefined;
}

/**
 * The chips of `thread` at `now`: its activity items while they run and for a while once they
 * ended unless Clear done cleared them (chat-core `chipRuns`; `cleared` is the host's dismissed set),
 * oldest first, then the `owned` sessions working or waiting that the activity list has no item for;
 * the ones in progress before the finished ones (Isaac, 2026-12-09).
 */
export function runChips(items: readonly ActivityItem[], thread: string, links: SessionLinks, owned: readonly AgentSession[], now: number, cleared: readonly string[] = []): RunChip[] {
  const out: RunChip[] = chipRuns(items, thread, now, cleared).map((item) => {
    const sessionId = sessionOf(item, links);
    const harness = item.kind === "session" && sessionId !== undefined ? harnessLabel(links.sessions[sessionId]?.provider) : null;
    return {
      id: item.id,
      title: chipTitle(item.title),
      state: workerState(item),
      startedAt: item.startedAt,
      ...(isActive(item) ? {} : { endedAt: item.updatedAt }),
      ...(sessionId === undefined ? {} : { sessionId }),
      ...(harness === null ? {} : { harness }),
    };
  });
  for (const session of owned) {
    if (session.status !== "working" && session.status !== "waiting" && session.status !== "needs_permission") continue;
    const id = `session:${session.id}`;
    if (out.some((chip) => chip.id === id)) continue;
    // Listed under another owner, its item still knows when it started.
    const listed = items.find((item) => item.id === id);
    const harness = harnessLabel(session.provider);
    out.push({
      id,
      title: chipTitle(session.title),
      state: session.status === "working" ? "running" : "waiting",
      sessionId: session.id,
      ...(harness === null ? {} : { harness }),
      ...(listed === undefined ? {} : { startedAt: listed.startedAt }),
    });
  }
  return inProgressFirst(out, (chip) => chip.endedAt === undefined);
}
