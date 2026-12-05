import { describe, expect, it } from "vitest";
import { WORKER_LINGER_MS, type ActivityItem } from "@evaos/chat-core/activity";
import type { AgentSession } from "@relay/protocol";
import { runChips, type SessionLinks } from "./activity";

const NOW = 10 * 60 * 60_000;

const item = (id: string, over: Partial<ActivityItem> = {}): ActivityItem => ({
  id,
  kind: "session",
  owner: "assistant:nova",
  title: id,
  status: "working",
  intent: "",
  startedAt: 1,
  updatedAt: 1,
  open: { to: "chat", thread: `session:${id}`, session: id },
  ...over,
});

const owned = (id: string, status: AgentSession["status"], title = `${id} auto-work`): AgentSession => ({ id, status, title, lastActivity: "" }) as AgentSession;

const NO_LINKS: SessionLinks = { threadSession: null, sessions: {} };
const chips = (items: ActivityItem[], links: SessionLinks = NO_LINKS, sessions: AgentSession[] = []) => runChips(items, "assistant:nova", links, sessions, NOW);

describe("runChips", () => {
  it("is every run the thread owns, helpers too, oldest first, never another owner's or its own chat", () => {
    const shown = chips([
      item("session:w", { startedAt: 5 }),
      item("helper:/s/T/Scout.jsonl", { kind: "helper", startedAt: 2, open: { to: "subagent", file: "/s/T/Scout.jsonl", name: "Scout" } }),
      item("canvas:plan", { kind: "canvas", startedAt: 9, open: { to: "canvas", slug: "plan" } }),
      item("other", { owner: "assistant:astra" }),
      item("self", { open: { to: "chat", thread: "assistant:nova" } }),
    ]);
    expect(shown.map((chip) => chip.id)).toEqual(["helper:/s/T/Scout.jsonl", "session:w", "canvas:plan"]);
  });

  it("keeps an ended run a while with how long it took, red when it failed", () => {
    const shown = chips([
      item("done", { status: "done", startedAt: NOW - 120_000, updatedAt: NOW - 60_000 }),
      item("failed", { status: "failed", startedAt: NOW - 90_000, updatedAt: NOW - 30_000 }),
      item("gone", { status: "done", updatedAt: NOW - WORKER_LINGER_MS - 1 }),
    ]);
    expect(shown.map((chip) => [chip.id, chip.state, chip.endedAt])).toEqual([
      ["done", "done", NOW - 60_000],
      ["failed", "failed", NOW - 30_000],
    ]);
  });

  describe("what a helper's chip opens", () => {
    const helper = (name: string, dir = "/s/T") => item(`helper:${dir}/${name}.jsonl`, { kind: "helper", open: { to: "subagent", file: `${dir}/${name}.jsonl`, name } });
    const sub = (parent: string, name: string) => ({ id: `${parent}:${name}`, parentId: parent }) as AgentSession;
    const top = (id: string) => ({ id }) as AgentSession;
    const links = (threadSession: string | null, ...list: AgentSession[]): SessionLinks => ({ threadSession, sessions: Object.fromEntries(list.map((session) => [session.id, session])) });

    it("opens the subagent session mirrored under the thread's session", () => {
      expect(chips([helper("Scout")], links("T", sub("T", "Scout")))[0]?.sessionId).toBe("T:Scout");
    });

    it("opens the mirror listed under another session, preferring the one its path names", () => {
      const only = links("T", top("T"), top("O1"), sub("O1", "Lane"));
      expect(chips([helper("Lane", "/s/O1")], only)[0]?.sessionId).toBe("O1:Lane");
      expect(chips([helper("Lane", "/s/elsewhere")], only)[0]?.sessionId).toBe("O1:Lane");
      const two = links("T", top("O1"), top("O2"), sub("O1", "Lane"), sub("O2", "Lane"));
      expect(chips([helper("Lane", "/s/2026_O2")], two)[0]?.sessionId).toBe("O2:Lane");
    });

    it("opens the parent session when no transcript is mirrored: the one its path names, else the thread's", () => {
      expect(chips([helper("Lane", "/s/2026_O1")], links("T", top("T"), top("O1")))[0]?.sessionId).toBe("O1");
      expect(chips([helper("Lane")], links("T", top("T")))[0]?.sessionId).toBe("T");
      const ambiguous = links("T", top("O1"), top("O2"), sub("O1", "Lane"), sub("O2", "Lane"));
      expect(chips([helper("Lane", "/s/x")], ambiguous)[0]?.sessionId).toBe("T");
    });

    it("has no session only with no thread session and no parent at all", () => {
      expect(chips([helper("Lane")], links(null))[0]?.sessionId).toBeUndefined();
    });
  });

  it("carries the session id a session's chip opens, and none for a canvas room", () => {
    expect(chips([item("s1")])[0]?.sessionId).toBe("s1");
    expect(chips([item("canvas:plan", { kind: "canvas", open: { to: "canvas", slug: "plan" } })])[0]).not.toHaveProperty("sessionId");
  });

  it("adds owned sessions the list lacks only while they run, waiting ones as waiting, without the auto-work suffix", () => {
    const shown = chips([], NO_LINKS, [owned("a", "working"), owned("b", "waiting"), owned("c", "needs_permission"), owned("d", "idle", "Overnight: tidy"), owned("e", "ended")]);
    expect(shown.map((chip) => [chip.title, chip.state, chip.sessionId])).toEqual([
      ["a", "running", "a"],
      ["b", "waiting", "b"],
      ["c", "waiting", "c"],
    ]);
  });

  it("shows an owned session the activity list already has once, and takes its start from an item under another owner", () => {
    expect(chips([item("session:s1")], NO_LINKS, [owned("s1", "working")]).map((chip) => chip.id)).toEqual(["session:s1"]);
    expect(chips([item("session:o1", { owner: "assistant:astra", startedAt: 3 })], NO_LINKS, [owned("o1", "working")])[0]).toMatchObject({ id: "session:o1", startedAt: 3 });
  });
});
