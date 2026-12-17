// One Board card's timeline (`tickets.req {kind:"timeline", key}`), read-only and kept a minute per
// key: the Linear issue with its history and comments, the GitHub PRs linked on it (timeline,
// reviews, merge, checks), the release it shipped in (`releases.ts`), and Astra's own work from
// Eva's records on this Mac (the ledger work/ecard/<key>/<key>.md or work/items/<key>.md, auto-work state and job.log, her
// registered sessions, self-review reports). Every Mac asks here, so a thin client sees the same.
//
// The agent acts on Linear and GitHub with Isaac's credentials, so an Isaac-credited action counts
// as Astra's when it falls inside one of her session windows on the ticket, is a commit the ledger
// names, or is a comment the auto-work state lists as its own.

import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join } from "node:path";
import type { CardTimeline, CardTimelineEvent, CardTimelinePr, CardTimelineRelease, TicketReleases, TicketStateType } from "@relay/protocol";
import { ledgerFile } from "../ledgers";
import type { GhGraphql } from "../reviews/github";
import type { LinearGql } from "../reviews/linear";
import type { HostIdentity } from "./identity";

const TTL_MS = 60_000;
const MAX_CACHED = 50;
const NAMES_TTL_MS = 60 * 60_000;
const ASTRA = "Astra";
const H = 36e5;
const MIN = 6e4;
const DAY = 864e5;
/** PRs per ticket read from GitHub (the newest linked). */
const MAX_PRS = 5;

// ---- Raw provider shapes (only the fields the queries ask for)
interface Named {
  name?: string | null;
}
interface RawIssue {
  identifier: string;
  title: string;
  url: string;
  createdAt: string;
  creator: Named | null;
  assignee: Named | null;
  state: { name: string; type: string; color: string };
  history: {
    nodes: {
      createdAt: string;
      actor: Named | null;
      botActor: Named | null;
      fromState: Named | null;
      toState: Named | null;
      fromAssignee: Named | null;
      toAssignee: Named | null;
    }[];
  };
  comments: { nodes: { id: string; createdAt: string; body: string | null; user: Named | null; botActor: Named | null }[] };
  attachments: { nodes: { url: string }[] };
}
interface Login {
  login?: string;
  name?: string | null;
}
interface RawTimelineItem {
  __typename: string;
  createdAt?: string;
  submittedAt?: string;
  state?: string;
  actor?: Login | null;
  author?: Login | null;
  requestedReviewer?: Login | null;
}
interface RawPr {
  number: number;
  title: string;
  url: string;
  state: "OPEN" | "CLOSED" | "MERGED";
  isDraft: boolean;
  createdAt: string;
  mergedAt: string | null;
  baseRefName: string;
  headRefName: string;
  author: Login | null;
  reviewRequests: { nodes: { requestedReviewer: Login | null }[] };
  commits: { nodes: { commit: { statusCheckRollup: { state: string } | null } }[] };
  allCommits: { nodes: { commit: { oid: string; committedDate: string } }[] };
  prComments: { nodes: ({ databaseId: number; createdAt: string; body: string; author: Login | null } | null)[] };
  timelineItems: { nodes: RawTimelineItem[] };
}

const ISSUE = `query($id: String!) { issue(id: $id) { identifier title url createdAt
  creator { name } assignee { name } state { name type color }
  history(first: 100) { nodes { createdAt actor { name } botActor { name } fromState { name } toState { name } fromAssignee { name } toAssignee { name } } }
  comments(first: 100) { nodes { id createdAt body user { name } botActor { name } } }
  attachments(first: 100) { nodes { url } } } }`;
const PR_FIELDS = `number title url state isDraft createdAt mergedAt baseRefName headRefName author { login }
  reviewRequests(first: 10) { nodes { requestedReviewer { ... on User { login name } ... on Team { name } } } }
  commits(last: 1) { nodes { commit { statusCheckRollup { state } } } }
  allCommits: commits(last: 100) { nodes { commit { oid committedDate } } }
  prComments: timelineItems(last: 50, itemTypes: [ISSUE_COMMENT]) { nodes { ... on IssueComment { databaseId createdAt body author { login } } } }
  timelineItems(first: 80, itemTypes: [READY_FOR_REVIEW_EVENT, REVIEW_REQUESTED_EVENT, PULL_REQUEST_REVIEW, MERGED_EVENT, CLOSED_EVENT, CONVERT_TO_DRAFT_EVENT]) { nodes { __typename
    ... on ReadyForReviewEvent { createdAt actor { login } } ... on ReviewRequestedEvent { createdAt actor { login } requestedReviewer { ... on User { login name } } }
    ... on PullRequestReview { submittedAt state author { login } } ... on MergedEvent { createdAt actor { login } }
    ... on ClosedEvent { createdAt actor { login } } ... on ConvertToDraftEvent { createdAt actor { login } } } }`;
const GH_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,99}$/;

// ---- Small helpers
const day = (iso: string): string => iso.slice(0, 10);
const addDays = (d: string, n: number): string => new Date(Date.parse(`${d}T00:00:00Z`) + n * DAY).toISOString().slice(0, 10);
const clip = (s: string, n = 90): string => {
  const t = s
    .replace(/!\[[^\]]*\]\([^)]*\)/g, "[image]")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/[#*`>_]/g, "")
    .replace(/\s+/g, " ")
    .trim();
  return t.length > n ? `${t.slice(0, n - 1)}…` : t;
};
/** `node-client-api-service#12` → `api#12`, `react-client-reports-app#253` → `reports#253`. */
const tagOf = (repo: string, n: number | string): string => `${repo.replace(/^(node|react)-(client-)?/, "").replace(/-(service|app)$/, "")}#${String(n)}`;
const tagOfUrl = (url: string): string => {
  const m = /github\.com\/[^/]+\/([^/]+)\/pull\/(\d+)/.exec(url);
  return m?.[1] && m[2] ? tagOf(m[1], m[2]) : "the PR";
};
/** `noahchampoux-ecardsystems` → `noahchampoux`: the person, not the org suffix. */
const shortLogin = (login: string): string => login.split("-")[0] || login;
const letters = (s: string): string => s.toLowerCase().replace(/[^a-z]/g, "");
const isBot = (login?: string): boolean => !login || /\[bot\]|copilot|coderabbit/i.test(login);
const STATE_TYPES: readonly TicketStateType[] = ["triage", "backlog", "unstarted", "started", "completed", "canceled"];

// ---- Eva's records (the agent's side)
interface Ledger {
  move: string | null;
  next: string | null;
  stages: { at: string; text: string }[];
  open: { at: string; text: string }[];
  notes: { at: string; text: string }[];
  shas: string[];
}
interface JobLine {
  at: string;
  text: string;
}
interface Window {
  title: string;
  start: number;
  end: number;
}

/** A file read once per change (mtime and size). */
class FileCache<T> {
  private entry: { stamp: string; value: T } | null = null;
  constructor(private readonly parse: (text: string) => T) {}
  read(path: string): T | null {
    if (!existsSync(path)) return null;
    const s = statSync(path);
    const stamp = `${String(s.mtimeMs)}:${String(s.size)}`;
    if (this.entry?.stamp !== stamp) this.entry = { stamp, value: this.parse(readFileSync(path, "utf8")) };
    return this.entry.value;
  }
}

/** job.log: `[ts] script ok: KEY: text`, continuation lines `KEY: text` belong to the same tick. Repeats dropped. */
export function parseJobLog(text: string): Map<string, JobLine[]> {
  const out = new Map<string, JobLine[]>();
  const seen = new Set<string>();
  let at = "";
  for (const line of text.split("\n")) {
    const m = /^\[([^\]]+)\] (?:script ok: )?(.*)$/.exec(line);
    if (m?.[1]) at = m[1];
    const k = /^([A-Z][A-Z0-9]*-\d+): (.*)$/.exec(m ? (m[2] ?? "") : line);
    if (!k?.[1] || k[2] === undefined || !at || seen.has(k[1] + k[2])) continue;
    seen.add(k[1] + k[2]);
    const list = out.get(k[1]) ?? [];
    list.push({ at, text: k[2] });
    out.set(k[1], list);
  }
  return out;
}

export function parseLedger(txt: string): Ledger {
  // `[ \t]*`, not `\s*`: an empty `next:` must not take the following line as its value.
  const fm = Object.fromEntries([...(/^---\n([\s\S]*?)\n---/.exec(txt)?.[1] ?? "").matchAll(/^(\w+):[ \t]*(.*)$/gm)].map((m) => [m[1] ?? "", m[2] ?? ""]));
  const section = (h: string): string[] =>
    (new RegExp(`^## ${h}\\n([\\s\\S]*?)(?=^## |$(?![\\s\\S]))`, "m").exec(txt)?.[1] ?? "").split("\n").filter((l) => l.startsWith("- "));
  const pairs = (lines: string[], re: RegExp): { at: string; text: string }[] =>
    lines.flatMap((l) => {
      const m = re.exec(l);
      return m?.[1] && m[2] ? [{ at: m[1], text: m[2] }] : [];
    });
  const stages = pairs(section("Log"), /^- (\d{4}-\d\d-\d\d) · (.+)$/);
  const notes = pairs(section("Log"), /^- (\d{4}-\d\d-\d\d): (.+)$/);
  const open = pairs(section("Open"), /^- (\d{4}-\d\d-\d\d): (.+)$/);
  // Commits the ledger names (short SHAs in log notes) were pushed by the agent.
  const shas = [...new Set(notes.flatMap((n) => n.text.match(/\b(?=[0-9a-f]*\d)[0-9a-f]{7,40}\b/g) ?? []))];
  return { move: fm["move"] || null, next: fm["next"] || null, stages, open, notes, shas };
}

const AutoWork = (text: string): Record<string, { own?: string[] }> => {
  try {
    const j = JSON.parse(text) as { tickets?: Record<string, { own?: string[] }> };
    return j.tickets ?? {};
  } catch {
    return {};
  }
};
const SessionList = (text: string): Window[] => {
  try {
    const list = JSON.parse(text) as { title?: string; startedAt?: string; closedAt?: string }[];
    return list.flatMap((s) => {
      const a = Date.parse(s.startedAt ?? "");
      if (!s.title || Number.isNaN(a)) return [];
      const closed = s.closedAt ? Date.parse(s.closedAt) : Infinity;
      return [{ title: s.title, start: a - MIN, end: Math.min(closed, a + 4 * H) }];
    });
  } catch {
    return [];
  }
};

export class EvaRecords {
  private readonly jobLog = new FileCache(parseJobLog);
  private readonly autoWork = new FileCache(AutoWork);
  private readonly astraSessions = new FileCache(SessionList);
  /** Eva agent-session files by name: their title and start never change. */
  private readonly evaSessions = new Map<string, Window | null>();

  constructor(private readonly root: string) {}

  ledger(key: string): Ledger | null {
    const f = ledgerFile(this.root, key);
    return f === null ? null : parseLedger(readFileSync(f, "utf8"));
  }

  jobLines(key: string): JobLine[] {
    return this.jobLog.read(join(this.root, "jobs", ".runs", "astra-auto-work", "job.log"))?.get(key) ?? [];
  }

  /** Comment ids the auto-work state lists as its own (`linear:<id>`, `gh-comment:<id>`). */
  own(key: string): Set<string> {
    return new Set(this.autoWork.read(join(this.root, "work", "eva", "agents", "astra", "auto-work.json"))?.[key]?.own ?? []);
  }

  /** Astra's `<key> auto-work` sessions and Eva agent sessions titled with the key, 4 h each at most. */
  windows(key: string): [number, number][] {
    const out: [number, number][] = [];
    for (const s of this.astraSessions.read(join(this.root, "work", "eva", "agents", "astra", "sessions.json")) ?? [])
      if (s.title === `${key} auto-work`) out.push([s.start, s.end]);
    const dir = join(this.root, "work", "eva", "agent-sessions");
    if (existsSync(dir)) {
      const word = new RegExp(`\\b${key}\\b`);
      for (const f of readdirSync(dir)) {
        if (!f.endsWith(".json")) continue;
        let w = this.evaSessions.get(f);
        if (w === undefined) {
          try {
            const j = JSON.parse(readFileSync(join(dir, f), "utf8")) as { title?: string; createdAt?: string; startedAt?: string };
            const a = Date.parse(j.createdAt ?? j.startedAt ?? "");
            w = j.title && !Number.isNaN(a) ? { title: j.title, start: a - MIN, end: a + 4 * H } : null;
          } catch {
            w = null;
          }
          this.evaSessions.set(f, w);
        }
        if (w && word.test(w.title)) out.push([w.start, w.end]);
      }
    }
    return out;
  }

  /** work/self-review/<repo>-<n>-<sha>.md: when, and how many blocking and should-fix findings. */
  selfReviews(repo: string, n: number): { at: string; blocking: number; should: number }[] {
    const dir = join(this.root, "work", "self-review");
    if (!existsSync(dir)) return [];
    const prefix = `${repo}-${String(n)}-`;
    return readdirSync(dir)
      .filter((f) => f.startsWith(prefix) && /^[0-9a-f]{7,}\.md$/.test(f.slice(prefix.length)))
      .map((f) => {
        const txt = readFileSync(join(dir, f), "utf8");
        const stamp = /^Reviewer:.*?(\d{4}-\d\d-\d\dT\d\d:\d\dZ)/m.exec(txt)?.[1];
        return {
          at: stamp ? stamp.replace("Z", ":00Z") : statSync(join(dir, f)).mtime.toISOString(),
          blocking: (txt.match(/^### B\d+/gm) ?? []).length,
          should: (txt.match(/^### S\d+/gm) ?? []).length,
        };
      });
  }
}

// ---- What job.log and ledger lines say the agent did
type AgentEv = { kind: "agent" | "agent-wait"; text: string; cat: string; url?: string; detail?: string; action?: boolean };

function jobEvent(t: string): AgentEv | undefined {
  let m: RegExpExecArray | null;
  if (/^kicked off/.test(t)) return { kind: "agent", cat: "pickup", text: "Picked up the ticket" };
  if ((m = /^Auto-work \S+ phase: (.+?) → (\S+)\. (?:Draft )?(https:\S+?):? /.exec(t)) && m[3]) {
    if (m[2] === "pre-review") return { kind: "agent-wait", cat: "wait", text: `Draft ${tagOfUrl(m[3])} up, waiting on Isaac's review`, url: m[3] };
    if (m[2] === "in-review") return { kind: "agent", cat: "review", text: `Handed ${tagOfUrl(m[3])} to review`, url: m[3], action: true };
    return undefined;
  }
  if ((m = /^self-review found nothing blocking; marked (\S+) ready/.exec(t)) && m[1]) return { kind: "agent", cat: "review", text: `Self review clean, marked ${tagOfUrl(m[1])} ready`, url: m[1], action: true };
  if (/^self-review stopped: .*self-QA/.test(t)) return { kind: "agent-wait", cat: "wait", text: "Self-QA failed 3 runs, needs Isaac", detail: t };
  if ((m = /^self-review stopped: .*still has (\d+) blocking/.exec(t)) && m[1]) return { kind: "agent-wait", cat: "wait", text: `Self review stopped at ${m[1]} blocking, needs Isaac`, detail: t };
  if (/^dev self-QA stopped/.test(t)) return { kind: "agent-wait", cat: "wait", text: "Dev self-QA blocked, needs Isaac", detail: t };
  if (/bounced back from QA/.test(t)) return { kind: "agent-wait", cat: "wait", text: "Bounced back from QA", detail: t };
  if (/needs Isaac/.test(t)) return { kind: "agent-wait", cat: "wait", text: "Needs Isaac", detail: t };
  if (/^(?!.*waits).*(QA handoff (done|applied)|moved .*In QA|assigned Steve)/.test(t)) return { kind: "agent", cat: "qa", text: "Handed to QA", action: true };
  return undefined;
}

/** Ledger `## Log` notes worth a timeline line; the rest stay in the ledger. */
function noteEvent(t: string): AgentEv | undefined {
  let m: RegExpExecArray | null;
  if (/^auto-work: opened/.test(t)) return { kind: "agent", cat: "pickup", text: "Picked up the ticket" };
  if ((m = /^self-QA (pre-ready|dev) run (\d)(?:\/3)?(?: on \w+)?: ([A-Z-]{3,})/.exec(t)) && m[1] && m[3])
    return { kind: "agent", cat: "selfqa", text: `Self-QA (${m[1]}) ${m[3] === "PASS" ? "passed" : m[3].toLowerCase()}`, detail: t };
  if ((m = /^sol-loop:? (\d+) rounds?/.exec(t)) && m[1]) return { kind: "agent", cat: "selfreview", text: `Sol review loop, ${m[1]} round${m[1] === "1" ? "" : "s"}`, detail: t };
  if (/^Proof \(|proof (re)?posted|posted .*proof/i.test(t)) return { kind: "agent", cat: "proof", text: /posted/i.test(t) ? "Posted before/after proof" : "Captured before/after proof", detail: t };
  if (/PR Validation|CI flake|CI fail/i.test(t)) return { kind: "agent", cat: "ci", text: /pushed|fix/i.test(t) ? "Fixed CI" : "Investigated CI failure", detail: t };
  return undefined;
}

// ---- Releases: shipped days from GitHub (runs < 2.5 days apart are one release), then the cadence.
interface Release {
  date: string;
  cutoff: string;
  kind: "shipped" | "upcoming";
  at?: string;
}

export function releaseList(r: TicketReleases, now: number): Release[] {
  const gap = (r.releaseDay - r.regressionDay + 7) % 7 || 7;
  // Code cutoff: regression starts, ~4pm Eastern the regression day.
  const cutoffOf = (date: string): string => `${addDays(date, -gap)}T21:00:00Z`;
  const groups: { date: string; end: string }[] = [];
  for (const d of [...(r.days ?? [])].sort()) {
    const last = groups.at(-1);
    if (last && Date.parse(`${d}T00:00:00Z`) - Date.parse(`${last.date}T00:00:00Z`) < 2.5 * DAY) last.end = d;
    else groups.push({ date: d, end: d });
  }
  const nowIso = new Date(now).toISOString();
  const out: Release[] = groups.map((g) => {
    const at = `${g.end}T17:00:00Z`;
    return { date: g.date, cutoff: cutoffOf(g.date), kind: "shipped", at: at < nowIso ? at : nowIso };
  });
  const today = nowIso.slice(0, 10);
  const last = groups.at(-1)?.end;
  let d = last !== undefined && addDays(last, 1) > today ? addDays(last, 1) : today;
  for (const end = addDays(today, 70); d <= end; d = addDays(d, 1))
    if (new Date(`${d}T12:00:00Z`).getUTCDay() === r.releaseDay) out.push({ date: d, cutoff: cutoffOf(d), kind: "upcoming" });
  return out;
}

// ---- Folding similar steps into one line, at the latest of them: agent events of one kind within a
// run of agent work (until a person acts), a person's comments and review requests within a day.
type Ev = CardTimelineEvent & { cat?: string };
const COUNTED = /^(push|selfreview|selfqa|proof|ci|reply)/;

export function collapse(ev: Ev[]): CardTimelineEvent[] {
  type Folded = Ev & { group?: string; n: number; tags: Set<string> };
  const out: Folded[] = [];
  const byKey = new Map<string, Folded>();
  let run = 0;
  for (const e of ev) {
    const isAgent = e.actor === ASTRA;
    if (!isAgent) run++;
    const g = e.cat ?? (e.kind === "comment" ? `comment:${e.actor}` : e.kind === "review-request" ? "review-request" : undefined);
    const k = isAgent ? `${String(g)}|run${String(run)}` : `${String(g)}|${day(e.at)}`;
    const hit = g === undefined ? undefined : byKey.get(k);
    if (!hit) {
      const m: Folded = { ...e, n: 1, tags: new Set(e.url ? [tagOfUrl(e.url)] : []), ...(g === undefined ? {} : { group: g }) };
      if (g !== undefined) byKey.set(k, m);
      out.push(m);
      continue;
    }
    Object.assign(hit, { at: e.at, kind: e.kind, text: e.text, n: hit.n + 1 });
    if (e.url) hit.url = e.url;
    if (e.detail) hit.detail = e.detail;
    if (e.url) hit.tags.add(tagOfUrl(e.url));
  }
  for (const m of byKey.values()) {
    const n = m.n;
    const g = m.group ?? "";
    const on = m.tags.size > 2 ? `${String(m.tags.size)} PRs` : [...m.tags].join(" + ");
    if (g === "push") m.text = `Pushed ${String(n)} commit${n > 1 ? "s" : ""} to ${on}`;
    else if (n === 1 || !(COUNTED.test(g) || g.startsWith("comment:"))) continue;
    else if (g === "selfreview") m.text = `${String(n)} self reviews of ${on}, last ${m.tags.size > 1 ? m.text.replace(/^Self review /, "") : (m.text.split(": ").at(-1) ?? m.text)}`;
    else if (g.startsWith("comment:")) m.text = `${String(n)} comments: ${m.text}`;
    else m.text = `${m.text} (${String(n)}×)`;
  }
  return out
    .map(({ at, kind, actor, text, url, detail }) => ({ at, kind, actor, text, ...(url === undefined ? {} : { url }), ...(detail === undefined ? {} : { detail }) }))
    .sort((a, b) => a.at.localeCompare(b.at));
}

// ---- Assembly
export interface TimelineInputs {
  issue: RawIssue;
  prs: RawPr[];
  /** GitHub login → display name. */
  names: ReadonlyMap<string, string>;
  releases: Release[];
  me: { linear: string | null; github: string | null };
  records: EvaRecords | null;
  now: number;
  notes: string[];
}

export function assemble(x: TimelineInputs): CardTimeline {
  const { issue: is, records } = x;
  const key = is.identifier;
  const nowIso = new Date(x.now).toISOString();
  const ISAAC = x.me.linear;
  const ISAAC_GH = x.me.github;
  const who = (login?: string, name?: string | null): string => (login && login === ISAAC_GH && ISAAC ? ISAAC : (x.names.get(login ?? "") ?? name ?? (login ? shortLogin(login) : "GitHub")));
  const led = records?.ledger(key) ?? null;
  const jobLines = records?.jobLines(key) ?? [];
  const own = records?.own(key) ?? new Set<string>();
  const win = records?.windows(key) ?? [];
  const jobEvs = jobLines.flatMap((l) => {
    const e = jobEvent(l.text);
    return e ? [{ l, e }] : [];
  });
  // The scan's own actions (marking ready, review requests, Linear moves) just before their job.log line.
  for (const { l, e } of jobEvs) if (e.action) win.push([Date.parse(l.at) - 15 * MIN, Date.parse(l.at) + 2 * MIN]);
  const inAgent = (at: string): boolean => {
    const t = Date.parse(at);
    return win.some(([a, b]) => t >= a && t <= b);
  };
  const agent = (at: string, e: AgentEv, extra: Partial<Ev> = {}): Ev => {
    const { action: _action, ...rest } = e;
    return { at, actor: ASTRA, ...rest, ...extra };
  };
  const dayAt = (d: string): string => (`${d}T12:00:00Z` < nowIso ? `${d}T12:00:00Z` : nowIso);
  // Linear moves the ledger records as the agent's ("Moved to In Progress", "moved In QA, assigned Steve") on that day.
  const ledgerMoves = new Set(
    (led?.notes ?? []).flatMap((n) => [...n.text.matchAll(/\bmoved (?:it )?(?:to )?(In Progress|In Review|In QA|Done|Parking Lot)\b/gi)].map((m) => `${n.at}|${(m[1] ?? "").toLowerCase()}`)),
  );

  const ev: Ev[] = [{ at: is.createdAt, kind: "created", actor: is.creator?.name ?? "Linear", text: "Created the ticket" }];
  for (const h of is.history.nodes) {
    const actor = h.actor?.name ?? h.botActor?.name ?? "Linear";
    const mine = ISAAC !== null && actor === ISAAC && (inAgent(h.createdAt) || (h.toState?.name ? ledgerMoves.has(`${day(h.createdAt)}|${h.toState.name.toLowerCase()}`) : false));
    if (h.toState?.name) {
      const to = h.toState.name;
      ev.push(
        mine
          ? agent(h.createdAt, { kind: "agent", cat: ({ "In Progress": "pickup", "In Review": "review", "In QA": "qa" } as Record<string, string>)[to] ?? "state", text: `Moved to ${to}` })
          : { at: h.createdAt, kind: "state", actor, text: `Moved from ${h.fromState?.name ?? "?"} to ${to}` },
      );
    }
    if (h.toAssignee?.name || h.fromAssignee?.name) {
      const text = h.toAssignee?.name ? `Assigned to ${h.toAssignee.name}` : `Unassigned ${h.fromAssignee?.name ?? ""}`;
      ev.push(mine ? agent(h.createdAt, { kind: "agent", cat: h.toAssignee?.name?.startsWith("Steve") ? "qa" : "assign", text }) : { at: h.createdAt, kind: "assignee", actor, text });
    }
  }
  const PROOF = /^\W*(before\/after proof|proof\b)/i;
  for (const c of is.comments.nodes) {
    const body = c.body?.trim();
    if (!body) continue;
    const actor = c.user?.name ?? c.botActor?.name ?? "Linear";
    const ready = /^ready for review\b/i.test(body);
    if (ISAAC !== null && actor === ISAAC && (own.has(`linear:${c.id}`) || PROOF.test(body) || ready))
      ev.push(
        agent(
          c.createdAt,
          PROOF.test(body)
            ? { kind: "agent", cat: "proof", text: "Posted proof to Linear", detail: clip(body, 200) }
            : ready
              ? { kind: "agent", cat: "review", text: "Posted ready-for-review note" }
              : { kind: "agent", cat: "reply", text: `Replied: ${clip(body, 60)}`, detail: clip(body, 200) },
        ),
      );
    else ev.push({ at: c.createdAt, kind: "comment", actor, text: clip(body) });
  }

  const prs: CardTimelinePr[] = x.prs.map((p) => {
    const repo = /github\.com\/[^/]+\/([^/]+)/.exec(p.url)?.[1] ?? "";
    const tag = tagOf(repo, p.number);
    const byIsaac = ISAAC_GH !== null && p.author?.login === ISAAC_GH;
    const draftJob = jobLines.some((l) => l.text.includes(`Draft ${p.url}`));
    if (byIsaac && inAgent(p.createdAt)) ev.push(agent(p.createdAt, { kind: "agent", cat: "draft", text: `Opened branch + ${p.isDraft || draftJob ? "draft " : ""}${tag}`, url: p.url, detail: p.headRefName }));
    else ev.push({ at: p.createdAt, kind: "pr", actor: who(p.author?.login), text: `Opened ${tag}${p.isDraft ? " (draft)" : ""}`, url: p.url });
    if (byIsaac)
      for (const { commit: c } of p.allCommits.nodes)
        if ((led?.shas ?? []).some((s) => c.oid.startsWith(s)) || inAgent(c.committedDate)) ev.push(agent(c.committedDate, { kind: "agent", cat: "push", text: `Pushed to ${tag}` }, { url: p.url }));
    for (const c of p.prComments.nodes) {
      if (!c?.body || !(own.has(`gh-comment:${String(c.databaseId)}`) || (ISAAC_GH !== null && c.author?.login === ISAAC_GH && inAgent(c.createdAt)))) continue;
      ev.push(
        agent(c.createdAt, PROOF.test(c.body) ? { kind: "agent", cat: "proof", text: `Posted proof to ${tag}` } : { kind: "agent", cat: "reply", text: `Commented on ${tag}`, detail: clip(c.body, 200) }, {
          url: p.url,
        }),
      );
    }
    for (const r of records?.selfReviews(repo, p.number) ?? [])
      ev.push(
        agent(
          r.at,
          { kind: "agent", cat: "selfreview", text: r.blocking ? `Self review ${tag}: ${String(r.blocking)} blocking, ${String(r.should)} should-fix` : `Self review ${tag}: clean (${String(r.should)} should-fix)` },
          { url: p.url },
        ),
      );
    let lastReview = "";
    const latest = new Map<string, string>();
    for (const t of p.timelineItems.nodes) {
      const at = t.createdAt ?? t.submittedAt ?? "";
      if (!at) continue;
      const byAgent = ISAAC_GH !== null && t.actor?.login === ISAAC_GH && inAgent(at);
      if (t.__typename === "ReadyForReviewEvent")
        ev.push(byAgent ? agent(at, { kind: "agent", cat: "review", text: `Marked ${tag} ready for review`, url: p.url }) : { at, kind: "pr", actor: who(t.actor?.login), text: `Marked ${tag} ready for review`, url: p.url });
      if (t.__typename === "ConvertToDraftEvent") ev.push({ at, kind: "pr", actor: who(t.actor?.login), text: `Moved ${tag} back to draft`, url: p.url });
      if (t.__typename === "ReviewRequestedEvent" && t.requestedReviewer && !isBot(t.requestedReviewer.login)) {
        const text = `Asked ${who(t.requestedReviewer.login, t.requestedReviewer.name)} to review ${tag}`;
        ev.push(byAgent ? agent(at, { kind: "agent", cat: "review", text, url: p.url }) : { at, kind: "review-request", actor: who(t.actor?.login), text, url: p.url });
      }
      if (t.__typename === "PullRequestReview" && !isBot(t.author?.login) && t.author?.login !== p.author?.login) {
        const state = t.state ?? "COMMENTED";
        if (state !== "COMMENTED") latest.set(who(t.author?.login), state);
        const k = `${t.author?.login ?? ""}:${state}`;
        if (k === lastReview && state === "COMMENTED") continue;
        lastReview = k;
        const verb = state === "APPROVED" ? "Approved" : state === "CHANGES_REQUESTED" ? "Requested changes on" : "Reviewed";
        ev.push({ at, kind: state === "APPROVED" ? "approved" : state === "CHANGES_REQUESTED" ? "changes" : "review", actor: who(t.author?.login), text: `${verb} ${tag}`, url: p.url });
      }
      if (t.__typename === "MergedEvent") ev.push({ at, kind: "merged", actor: who(t.actor?.login), text: `Merged ${tag} into ${p.baseRefName}`, url: p.url });
      if (t.__typename === "ClosedEvent" && !p.mergedAt) ev.push({ at, kind: "closed", actor: who(t.actor?.login), text: `Closed ${tag} unmerged`, url: p.url });
    }
    const reviewers = p.reviewRequests.nodes.flatMap((n) => (n.requestedReviewer && n.requestedReviewer.login && !isBot(n.requestedReviewer.login) ? [who(n.requestedReviewer.login, n.requestedReviewer.name)] : []));
    return {
      tag,
      url: p.url,
      title: p.title,
      state: p.state,
      draft: p.isDraft,
      base: p.baseRefName,
      createdAt: p.createdAt,
      mergedAt: p.mergedAt,
      ci: p.commits.nodes[0]?.commit.statusCheckRollup?.state ?? null,
      reviewers: reviewers.slice(0, 20),
      approvals: [...latest].filter(([, s]) => s === "APPROVED").map(([n]) => n),
      changes: [...latest].filter(([, s]) => s === "CHANGES_REQUESTED").map(([n]) => n),
    };
  });

  for (const { l, e } of jobEvs) ev.push(agent(l.at, e));
  // Ledger lines carry a date only: a pickup goes at the agent's first timed action that day, other
  // notes after its last one (noon when there is none).
  const dated: Ev[] = [];
  for (const s of led?.stages ?? []) if (s.text.startsWith("opened at")) dated.push(agent(dayAt(s.at), { kind: "agent", cat: "pickup", text: "Picked up the ticket" }));
  for (const n of led?.notes ?? []) {
    const e = noteEvent(n.text);
    if (e) dated.push(agent(dayAt(n.at), e));
  }
  for (const e of dated) {
    const same = ev
      .filter((y) => y.actor === ASTRA && day(y.at) === day(e.at))
      .map((y) => y.at)
      .sort();
    e.at = (e.cat === "pickup" ? same[0] : same.at(-1)) ?? e.at;
  }
  ev.push(...dated);

  // Release: merged trunk PRs map to the first release after they landed; open work targets the next open cutoff.
  const merged = prs.filter((p) => p.mergedAt && ["develop", "main"].includes(p.base));
  const openPrs = prs.filter((p) => p.state === "OPEN");
  let release: CardTimelineRelease | null = null;
  if (merged.length && !openPrs.length) {
    const landed = merged.map((p) => p.mergedAt ?? "").sort().at(-1) ?? "";
    const r = x.releases.find((y) => y.cutoff > landed);
    // Older than the release history the host reads: shipped, but in a release it can't name.
    if (r && Date.parse(r.cutoff) - Date.parse(landed) < 21 * DAY) {
      release = { date: r.date, cutoff: r.cutoff, status: r.kind === "shipped" ? "shipped" : "on stage" };
      if (r.kind === "shipped" && r.at) ev.push({ at: r.at, kind: "deploy", actor: "GitHub", text: `Shipped to production (${r.date} release)` });
    }
  } else if (is.state.type !== "completed" && is.state.type !== "canceled") {
    const r = x.releases.find((y) => y.kind === "upcoming" && y.cutoff > nowIso);
    if (r) release = { date: r.date, cutoff: r.cutoff, status: "target" };
  }

  ev.sort((a, b) => a.at.localeCompare(b.at));
  const since =
    is.history.nodes
      .filter((h) => h.toState?.name === is.state.name)
      .map((h) => h.createdAt)
      .sort()
      .at(-1) ?? is.createdAt;
  const stateType = STATE_TYPES.find((t) => t === is.state.type) ?? "unstarted";
  return {
    key,
    title: is.title,
    url: is.url,
    state: is.state.name,
    stateType,
    stateColor: is.state.color,
    assignee: is.assignee?.name ?? null,
    since,
    me: ISAAC,
    prs: prs.slice(0, 20),
    ledger: led ? { move: led.move, next: led.next, open: led.open.slice(-3) } : null,
    release,
    events: collapse(ev).slice(-400),
    notes: x.notes.slice(0, 6),
    at: x.now,
  };
}

// ---- The reader the host runs
export interface CardTimelinesDeps {
  /** Linear's GraphQL with the host's key (interactive lane). */
  readonly gql: LinearGql;
  /** GitHub's GraphQL through gh (interactive lane). */
  readonly ghGraphql: GhGraphql;
  /** Eva's root (work/items, jobs, work/eva); null: no agent events. */
  readonly evaRoot: string | null;
  readonly releases: () => Promise<TicketReleases>;
  readonly now: () => number;
}

export class CardTimelines {
  private readonly cache = new Map<string, { at: number; value: Promise<CardTimeline> }>();
  private readonly records: EvaRecords | null;
  private readonly names = new Map<string, string>();
  private linearNames: { at: number; names: string[] } | null = null;

  constructor(private readonly deps: CardTimelinesDeps) {
    this.records = deps.evaRoot === null ? null : new EvaRecords(deps.evaRoot);
  }

  /** The card's timeline, read at most once a minute per key; a failed read is not kept. */
  get(key: string, identity: HostIdentity): Promise<CardTimeline> {
    const now = this.deps.now();
    const hit = this.cache.get(key);
    if (hit && now - hit.at < TTL_MS) return hit.value;
    const value = this.read(key, identity);
    const entry = { at: now, value };
    this.cache.delete(key);
    this.cache.set(key, entry);
    if (this.cache.size > MAX_CACHED) this.cache.delete(this.cache.keys().next().value ?? "");
    value.catch(() => {
      if (this.cache.get(key) === entry) this.cache.delete(key);
    });
    return value;
  }

  private async read(key: string, identity: HostIdentity): Promise<CardTimeline> {
    const notes: string[] = [];
    const [issueData, releases] = await Promise.all([this.deps.gql(ISSUE, { id: key }), this.deps.releases()]);
    const issue = (issueData as { issue?: RawIssue | null } | null)?.issue;
    if (!issue) throw new Error(`${key} is not in Linear`);
    if (releases.error) notes.push(releases.error);
    if (this.records === null) notes.push("Astra's work is not shown: this host has no Eva records");

    const refs: { owner: string; repo: string; number: number }[] = [];
    const seen = new Set<string>();
    for (const a of issue.attachments.nodes) {
      const m = /github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)/.exec(a.url);
      if (!m?.[1] || !m[2] || !m[3] || !GH_NAME.test(m[1]) || !GH_NAME.test(m[2])) continue;
      const id = `${m[1]}/${m[2]}#${m[3]}`;
      if (seen.has(id)) continue;
      seen.add(id);
      refs.push({ owner: m[1], repo: m[2], number: Number(m[3]) });
    }
    let prs: RawPr[] = [];
    if (refs.length) {
      const picked = refs.slice(-MAX_PRS);
      try {
        const q = `{ ${picked.map((r, i) => `p${String(i)}: repository(owner: "${r.owner}", name: "${r.repo}") { pullRequest(number: ${String(r.number)}) { ${PR_FIELDS} } }`).join(" ")} }`;
        const { data } = await this.deps.ghGraphql(q);
        prs = picked.flatMap((_, i) => {
          const pr = (data[`p${String(i)}`] as { pullRequest?: RawPr | null } | null | undefined)?.pullRequest;
          return pr ? [pr] : [];
        });
        await this.resolveNames(prs, identity.github?.login ?? null);
      } catch (error) {
        notes.push(`GitHub unavailable: ${error instanceof Error ? error.message : String(error)}`.slice(0, 300));
      }
    }
    return assemble({
      issue,
      prs,
      names: this.names,
      releases: releaseList(releases, this.deps.now()),
      me: { linear: identity.linear?.name ?? null, github: identity.github?.login ?? null },
      records: this.records,
      now: this.deps.now(),
      notes,
    });
  }

  /** GitHub logins → names: the profile name, else the Linear user whose name spells the login (`noahchampoux`). */
  private async resolveNames(prs: RawPr[], mine: string | null): Promise<void> {
    const logins = new Set<string>();
    const add = (l?: Login | null): void => {
      if (l?.login && !isBot(l.login) && l.login !== mine && !this.names.has(l.login) && GH_NAME.test(l.login)) logins.add(l.login);
    };
    for (const p of prs) {
      add(p.author);
      for (const n of p.reviewRequests.nodes) add(n.requestedReviewer);
      for (const t of p.timelineItems.nodes) {
        add(t.actor);
        add(t.author);
        add(t.requestedReviewer);
      }
    }
    if (!logins.size) return;
    const list = [...logins];
    const { data } = await this.deps.ghGraphql(`{ ${list.map((l, i) => `u${String(i)}: user(login: "${l}") { name }`).join(" ")} }`);
    let linear: string[] | null = null;
    for (const [i, l] of list.entries()) {
      const name = (data[`u${String(i)}`] as { name?: string | null } | null | undefined)?.name;
      if (name) {
        this.names.set(l, name);
        continue;
      }
      linear ??= await this.linearUserNames();
      const short = letters(shortLogin(l));
      const match = linear.find((n) => letters(n) === short);
      if (match) this.names.set(l, match);
    }
  }

  private async linearUserNames(): Promise<string[]> {
    const now = this.deps.now();
    if (this.linearNames && now - this.linearNames.at < NAMES_TTL_MS) return this.linearNames.names;
    try {
      const d = (await this.deps.gql(`{ users(first: 250) { nodes { name } } }`)) as { users?: { nodes?: { name?: string }[] } } | null;
      const names = (d?.users?.nodes ?? []).flatMap((u) => (u.name ? [u.name] : []));
      this.linearNames = { at: now, names };
      return names;
    } catch {
      return [];
    }
  }
}
