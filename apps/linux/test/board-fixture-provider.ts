// Provider transport for the real-host desktop proof. Every request is loopback and authenticated
// with test-only credentials. Unrecognized requests fail closed; no real gh, Linear or Claude.
import { randomBytes } from "node:crypto";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { readJson, writeJson, type ToolResult, type ToolRun } from "../src/reviews/exec";
import type { RawPr } from "../src/reviews/github";
import type { Fetch } from "../src/reviews/linear";

export const TICKET_KEY = "ENG-7752";
export const PR_NUMBER = 268;
export const PR_REPO = "relay-proof/board-fixture";
export const REJECTED_BODY = "Disposable provider rejects this exact draft.";
const ISSUE_ID = "5a8d012e-7531-4546-b64a-6ad26f5a7752";
const DOC_ID = "ef604065-d24e-4624-99a1-d63ae8cb7752";
const PR_URL = `https://github.com/${PR_REPO}/pull/${String(PR_NUMBER)}`;
const TICKET_URL = `https://linear.app/relay-proof/issue/${TICKET_KEY}`;
const IMAGE = "https://uploads.linear.app/relay-proof/ticket-proof.png";
const COMMENT_IMAGE = "https://uploads.linear.app/relay-proof/comment-proof.png";
const PR_IMAGE = "https://github.com/user-attachments/assets/relay-proof.png";
const GH_TOKEN = "disposable-gh-token";
export const LINEAR_KEY = "disposable-linear-key";
export const GH = "board-fixture-gh";
export const CLAUDE = "board-fixture-guide-writer";
const HEAD = "c".repeat(40);
const BASE = "b".repeat(40);
const RUN = 7700;
const AT = new Date(Date.now() - 60 * 60_000).toISOString();
const DUE = new Date(Date.now() + 7 * 24 * 60 * 60_000).toISOString().slice(0, 10);
const AUTHOR = { login: "fixture-author" };
const ME = { login: "fixture-reviewer" };
const USER = { id: "fixture-user", name: "Fixture Reviewer", displayName: ME.login, email: "reviewer@example.invalid", url: "https://linear.app/relay-proof/profiles/fixture-reviewer", organization: { name: "Disposable Relay Proof" } };
const STATE = { id: "fixture-backlog", name: "Backlog", type: "backlog", color: "#8a8f98", position: 1 };
const TEAM = { id: "fixture-eng", key: "ENG", name: "Engineering" };
const PR_TITLE = "Transaction detail: support multi-quarter ranges";
const DESCRIPTION = [
  "The transaction detail report should accept a range across multiple quarters.",
  "## Acceptance checks",
  "Keep the saved range when reopening the report.",
  `![Ticket screenshot](${IMAGE})`,
  "## Notes",
  "The change is limited to the reporting view.",
].join("\n\n");
const PR_BODY = [
  "## Summary",
  "Carry the selected date range across quarters without losing the report filter.",
  "## Testing",
  "Tested range boundaries, restore behavior and clearing the filter.",
  "## Proof",
  `![PR proof screenshot](${PR_IMAGE})`,
].join("\n\n");
const PATHS = ["src/reports/date-range.ts", "src/reports/date-range.test.ts", "docs/reporting.md"];
const DIFF = PATHS.map((path) => [
  `diff --git a/${path} b/${path}`,
  `--- a/${path}`,
  `+++ b/${path}`,
  "@@ -1 +1 @@",
  "-singleQuarter",
  "+multiQuarter",
  "",
].join("\n")).join("");
const GUIDE = {
  overview: "This change keeps the selected report range when it spans more than one quarter.",
  risk: "low",
  riskWhy: "It only affects the reporting view.",
  checklist: ["Reopen the report and check its saved range."],
  sections: PATHS.map((path, i) => ({
    title: ["Keep the report range", "Check the quarter boundary", "Update the reporting notes"][i],
    explanation: "Walk through the changed range handling.",
    check: ["Compare the old and new behavior."],
    hunks: [{ id: `${path}#1,1`, side: "new", start: 1, end: 1 }],
  })),
};

interface LinearComment {
  id: string;
  body: string;
  url: string;
  createdAt: string;
  user: typeof USER;
}
interface GhComment {
  id: number;
  body: string;
  url: string;
  createdAt: string;
  author: { login: string };
}
interface GhReview {
  id: number;
  nodeId: string;
  body: string;
  head: string;
  decision: "APPROVED" | "CHANGES_REQUESTED" | "COMMENTED";
  submittedAt: string;
  author: typeof ME;
}
interface ProviderEvent {
  provider: "linear" | "github";
  operation: string;
  result: "read" | "committed" | "rejected";
  body?: string;
  bodies?: string[];
  id?: string | number;
  credentialPinned?: boolean;
  decision?: GhReview["decision"];
  head?: string;
  reviews?: GhReview[];
}
interface State {
  linear: LinearComment[];
  github: GhComment[];
  githubReviews: GhReview[];
  runAttempt: number;
  events: ProviderEvent[];
  children: { id: string; identifier: string; title: string; state: typeof STATE }[];
  links: { id: string; title: string; url: string }[];
  issueReactions: { id: string; emoji: string; user: typeof USER }[];
  labeled: boolean;
}
const LABEL = { id: "fixture-label", name: "Reporting UX", color: "#7483ff" };
const EMPTY: State = { linear: [], github: [], githubReviews: [], runAttempt: 1, events: [], children: [], links: [], issueReactions: [], labeled: false };
const nodes = <T>(values: T[]) => ({ nodes: values });
const pageInfo = { hasNextPage: false, endCursor: null };
const ok = (stdout = ""): ToolResult => ({ code: 0, stdout, stderr: "", timedOut: false });
const ghError = (stderr: string): ToolResult => ({ code: 1, stdout: "", stderr, timedOut: false });
const gql = (data: unknown) => Response.json({ data });
const denied = () => Response.json({ errors: [{ message: "Disposable provider credential required" }] }, { status: 401 });

function issue(state: State) {
  return {
    id: ISSUE_ID, identifier: TICKET_KEY, title: "Transaction Detail: allow multi-quarter ranges", description: DESCRIPTION, url: TICKET_URL,
    priority: 0, priorityLabel: "No priority", prioritySortOrder: 1, dueDate: DUE, startedAt: AT,
    createdAt: AT, updatedAt: state.linear.at(-1)?.createdAt ?? AT, documentContent: { id: DOC_ID }, state: STATE, team: { ...TEAM, labels: nodes([LABEL]) },
    assignee: USER, creator: USER, labels: nodes(state.labeled ? [LABEL] : []), project: { id: "fixture-project", name: "Reporting", targetDate: null },
    projectMilestone: null, parent: null, children: nodes(state.children), relations: nodes([]), inverseRelations: nodes([]),
    reactions: state.issueReactions, reactionData: state.issueReactions.map((r) => ({ emoji: r.emoji, reactions: [{ user: r.user }] })),
    attachments: { ...nodes([{ id: "fixture-pr-link", url: PR_URL, title: PR_TITLE }, ...state.links]), pageInfo }, subscribers: nodes([{ id: USER.id }]),
    comments: nodes([
      { id: "fixture-image-comment", body: `Range-boundary screenshot from the issue discussion.\n\n![Comment screenshot](${COMMENT_IMAGE})`, url: `${TICKET_URL}#comment-fixture-image-comment`, createdAt: AT, user: USER },
      ...state.linear,
    ]),
  };
}

function rawPr(state: State): RawPr {
  const submitted = state.githubReviews.at(-1);
  const decision = submitted?.decision === "COMMENTED" ? undefined : submitted?.decision;
  const commentAt = state.github.at(-1)?.createdAt ?? AT;
  const reviewAt = submitted?.submittedAt ?? AT;
  return {
    title: PR_TITLE, number: PR_NUMBER, url: PR_URL, state: "OPEN", isDraft: false, reviewDecision: decision ?? "REVIEW_REQUIRED", author: AUTHOR,
    createdAt: AT, updatedAt: commentAt > reviewAt ? commentAt : reviewAt, body: PR_BODY,
    baseRefName: "main", headRefName: "fixture/multi-quarter", headRefOid: HEAD, baseRefOid: BASE,
    additions: PATHS.length, deletions: PATHS.length, commits: [{ oid: HEAD, messageHeadline: "Keep the selected date range", authoredDate: AT, authors: [AUTHOR] }],
    files: PATHS.map((path) => ({ path, additions: 1, deletions: 1, changeType: "MODIFIED" })), reviewRequests: submitted ? [] : [ME],
    latestReviews: submitted ? [{ author: ME, state: submitted.decision }] : [],
    reviews: state.githubReviews.map(({ nodeId, author, decision, body, submittedAt }) => ({ id: nodeId, author, state: decision, body, submittedAt })),
    comments: [
      { author: AUTHOR, body: "The range picker is ready for another look.", createdAt: AT, url: `${PR_URL}#issuecomment-100` },
      ...state.github,
    ], assignees: [AUTHOR], labels: [{ name: "reporting", color: "4d78cc" }],
    statusCheckRollup: [{ __typename: "CheckRun", name: "report tests", status: state.runAttempt === 1 ? "COMPLETED" : "IN_PROGRESS", conclusion: state.runAttempt === 1 ? "FAILURE" : null }],
  };
}

function githubData(state: State, query: string): unknown {
  if (!query.includes('repository(owner: "relay-proof", name: "board-fixture")') || !query.includes(`pullRequest(number: ${String(PR_NUMBER)})`)) return null;
  const p = rawPr(state);
  const pullRequest = {
    title: p.title, number: p.number, state: p.state, updatedAt: p.updatedAt, url: p.url, author: p.author,
    isDraft: p.isDraft, headRefOid: HEAD, baseRefName: "main", reviewDecision: p.reviewDecision,
    mergeable: "MERGEABLE", mergeStateStatus: "UNSTABLE", viewerDidAuthor: false,
    isInMergeQueue: false, isMergeQueueEnabled: false, mergeQueueEntry: null,
    latestReviews: nodes(p.reviews.slice(-1)),
    reviews: nodes(state.githubReviews.map((r) => ({ ...r, id: r.nodeId, state: r.decision, commit: { oid: r.head } }))),
    reviewThreads: nodes([]),
    reviewRequests: nodes(p.reviewRequests.map((requestedReviewer) => ({ requestedReviewer }))), reactionGroups: [],
    comments: nodes(p.comments.map((c) => ({ ...c, id: c.url, updatedAt: c.createdAt, databaseId: Number(c.url?.split("-").at(-1)), reactionGroups: [] }))),
    commits: nodes([{ commit: { oid: HEAD, statusCheckRollup: {
      state: state.runAttempt === 1 ? "FAILURE" : "PENDING",
      contexts: nodes(p.statusCheckRollup.map((check) => ({ ...check, checkSuite: { workflowRun: { databaseId: RUN, runNumber: 5, workflow: { name: "Report CI" } } } }))),
    } } }]),
  };
  const repository = { pullRequest, viewerPermission: "WRITE", mergeCommitAllowed: true, squashMergeAllowed: true, rebaseMergeAllowed: false };
  return /^\{\s*p0:/.test(query) ? { p0: repository } : { repository, viewer: ME };
}

export function startBoardFixtureProvider(root: string) {
  const statePath = join(root, "provider.json");
  const image = readFileSync(new URL("../../../fixtures/agent-widgets/media/before.png", import.meta.url));
  const commentImage = readFileSync(new URL("../../../fixtures/agent-widgets/media/after.png", import.meta.url));
  const authorization = `Bearer ${randomBytes(32).toString("hex")}`;
  const load = (): State => readJson(statePath, EMPTY) as State;
  writeJson(statePath, load());
  const record = (state: State, event: ProviderEvent): void => {
    state.events.push(event);
    writeJson(statePath, state);
  };
  const readback = (state: State, provider: ProviderEvent["provider"], operation: string): void => {
    record(state, { provider, operation, result: "read", bodies: state[provider].map((c) => c.body) });
  };
  function linear(state: State, query: string, vars: Record<string, unknown>): Response {
    const found = vars["id"] === TICKET_KEY || vars["id"] === ISSUE_ID ? issue(state) : null;
    if (/^\{\s*viewer\s*\{/.test(query)) return gql({ viewer: USER });
    if (/^\{\s*notifications\(/.test(query)) return gql({ notifications: nodes([]) });
    if (/^query\(\$ids:.*\{\s*teams\(/s.test(query)) return gql({ teams: nodes([{ ...TEAM, states: nodes([STATE]) }]) });
    if (query.startsWith("query TicketTeamStates")) return gql({ team: vars["id"] === TEAM.id ? { ...TEAM, states: nodes([STATE]) } : null });
    if (/^query Board(Parent|Links|IssueLabels|IssueReactions)\(/.test(query)) return gql({ issue: found });
    const input = vars["input"] as Record<string, string> | undefined;
    if (query.startsWith("mutation TicketIssueCreate") && input?.["teamId"] === TEAM.id && input["stateId"] === STATE.id && input["parentId"] === ISSUE_ID && input["assigneeId"] === USER.id) {
      const child = { id: String(input["id"]), title: String(input["title"]), identifier: `ENG-${String(8000 + state.children.length)}`, state: STATE };
      state.children.push(child);
      record(state, { provider: "linear", operation: "issueCreate", result: "committed", id: child.id });
      return gql({ issueCreate: { success: true, issue: { ...child, url: `https://linear.app/relay-proof/issue/${child.identifier}` } } });
    }
    if (query.startsWith("mutation BoardAttachLink") && input?.["issueId"] === ISSUE_ID) {
      const attachment = { id: String(input["id"]), title: String(input["title"]), url: String(input["url"]) };
      state.links.push(attachment);
      record(state, { provider: "linear", operation: "attachmentCreate", result: "committed", id: attachment.id });
      return gql({ attachmentCreate: { success: true, attachment } });
    }
    if (query.startsWith("mutation BoardAddLabel") && found && vars["labelId"] === LABEL.id) {
      state.labeled = true;
      record(state, { provider: "linear", operation: "issueAddLabel", result: "committed" });
      return gql({ issueAddLabel: { success: true } });
    }
    if (query.startsWith("mutation TicketReactionCreate") && input?.["issueId"] === ISSUE_ID) {
      const reaction = { id: String(input["id"]), emoji: String(input["emoji"]), user: USER };
      state.issueReactions.push(reaction);
      record(state, { provider: "linear", operation: "reactionCreate", result: "committed", id: reaction.id });
      return gql({ reactionCreate: { success: true, reaction } });
    }
    if (/^query\(\$filter:.*\{\s*issues\(/s.test(query)) return gql({ issues: { ...nodes([issue(state)]), pageInfo } });
    if (/^query TicketIssueRef\(/.test(query)) return gql({ issue: found });
    if (/^query TicketCommentExists\(/.test(query)) return gql({ comments: nodes(state.linear.filter((c) => c.id === vars["id"])) });
    if (/^query\(\$id: String!\) \{ issue\(/.test(query)) {
      readback(state, "linear", "issue detail");
      return gql({ issue: found });
    }
    if (/^mutation TicketCommentCreate\(/.test(query)) {
      const input = vars["input"] as { id?: unknown; body?: unknown; issueId?: unknown; parentId?: unknown; documentContentId?: unknown } | undefined;
      if (typeof input?.id !== "string" || typeof input.body !== "string" || input.issueId !== ISSUE_ID || input.parentId !== undefined || input.documentContentId !== undefined) return Response.json({ errors: [{ message: "Only the disposable root issue is writable" }] }, { status: 422 });
      if (input.body === REJECTED_BODY) {
        record(state, { provider: "linear", operation: "commentCreate", result: "rejected", body: input.body, id: input.id, credentialPinned: true });
        return gql({ commentCreate: { success: false, comment: null } });
      }
      if (state.linear.some((c) => c.id === input.id)) throw new Error("Duplicate Linear comment commit");
      const comment = { id: input.id, body: input.body, url: `${TICKET_URL}#comment-${input.id}`, user: USER, createdAt: new Date().toISOString() };
      state.linear.push(comment);
      record(state, { provider: "linear", operation: "commentCreate", result: "committed", body: comment.body, id: comment.id, credentialPinned: true });
      return gql({ commentCreate: { success: true, comment } });
    }
    throw new Error(`Unsupported Linear operation: ${query.slice(0, 80)}`);
  }
  function tool(state: State, argv: string[], pinned: boolean): ToolResult {
    const [binary, a, b, c, d, e, f] = argv;
    if (binary === CLAUDE && a === "-p") return ok(JSON.stringify({ result: JSON.stringify(GUIDE) }));
    if (binary !== GH) return ghError("No other programs may run");
    if (a === "auth" && b === "token") return ok(GH_TOKEN);
    if (a === "api" && b === "user" && c === "--jq" && d === ".login") return ok(ME.login);
    if (a === "api" && b === "graphql" && c === "--include" && d === "-f" && e?.startsWith("query=")) {
      const data = githubData(state, e.slice(6));
      return data === null ? ghError("Not a disposable repository") : ok(`HTTP/2 200 OK\r\nX-Ratelimit-Remaining: 4999\r\n\r\n${JSON.stringify({ data })}`);
    }
    if (a === "pr" && b === "view" && c === String(PR_NUMBER) && d === "-R" && e === PR_REPO && f === "--json") {
      if (argv[7]?.includes("comments")) record(state, {
        provider: "github", operation: "pull request detail", result: "read",
        bodies: state.github.map((comment) => comment.body), reviews: state.githubReviews,
      });
      return ok(JSON.stringify(rawPr(state)));
    }
    if (a === "api" && b === `repos/${PR_REPO}/compare/${BASE}...${HEAD}`) return ok(DIFF);
    if (a === "api" && b === `repos/${PR_REPO}/actions/runs/${String(RUN)}`) {
      return ok(c === "--jq" ? String(state.runAttempt) : JSON.stringify({ head_sha: HEAD, conclusion: state.runAttempt === 1 ? "failure" : null, run_attempt: state.runAttempt }));
    }
    if (a === "api" && b === "-X" && c === "POST" && d === `repos/${PR_REPO}/pulls/${String(PR_NUMBER)}/reviews`) {
      if (!pinned) return ghError("Disposable provider requires the pinned gh credential (HTTP 403)");
      const decisions: Record<string, GhReview["decision"]> = { "event=APPROVE": "APPROVED", "event=REQUEST_CHANGES": "CHANGES_REQUESTED", "event=COMMENT": "COMMENTED" };
      const decision = decisions[argv[8] ?? ""];
      const field = argv[10];
      if (e !== "-f" || f !== `commit_id=${HEAD}` || argv[7] !== "-f" || !decision || argv[9] !== "-f" || !field?.startsWith("body=") || argv.length !== 11) {
        return ghError("Review requires the disposable PR's exact head, decision and body (HTTP 422)");
      }
      const body = field.slice("body=".length);
      const id = 201 + state.githubReviews.length;
      const review: GhReview = { id, nodeId: `PRR_fixture_${String(id)}`, body, head: HEAD, decision, submittedAt: new Date().toISOString(), author: ME };
      state.githubReviews.push(review);
      record(state, { provider: "github", operation: "submit review", result: "committed", id, body, head: HEAD, decision, credentialPinned: true });
      return ok(JSON.stringify({ id, node_id: review.nodeId, html_url: `${PR_URL}#pullrequestreview-${String(id)}`, state: decision, commit_id: HEAD }));
    }
    if (a === "pr" && b === "comment" && c === String(PR_NUMBER) && d === "--repo" && e === PR_REPO && f === "--body" && argv[7]) {
      if (!pinned) return ghError("Disposable provider requires the pinned gh credential (HTTP 403)");
      const body = argv[7];
      const id = 101 + state.github.length;
      if (body === REJECTED_BODY) {
        record(state, { provider: "github", operation: "pr comment", result: "rejected", body, credentialPinned: true });
        return ghError("Disposable provider rejected the comment (HTTP 422)");
      }
      const url = `${PR_URL}#issuecomment-${String(id)}`;
      state.github.push({ id, body, url, author: ME, createdAt: new Date().toISOString() });
      record(state, { provider: "github", operation: "pr comment", result: "committed", body, id, credentialPinned: true });
      return ok(url);
    }
    if (a === "run" && b === "rerun" && c === String(RUN) && d === "--failed" && e === "--repo" && f === PR_REPO && pinned && state.runAttempt === 1) {
      state.runAttempt++;
      record(state, { provider: "github", operation: "rerun failed", result: "committed", id: RUN, credentialPinned: true });
      return ok();
    }
    return ghError(`Unsupported disposable gh command: ${argv.slice(1, 4).join(" ")}`);
  }
  const server = Bun.serve({
    hostname: "127.0.0.1", port: 0,
    async fetch(req) {
      if (req.headers.get("authorization") !== authorization || req.method !== "POST") return denied();
      const path = new URL(req.url).pathname;
      if (path === "/linear") {
        const { key, query, variables } = await req.json() as { key: string | null; query: string; variables: Record<string, unknown> };
        return key === LINEAR_KEY ? linear(load(), query, variables) : denied();
      }
      if (path === "/tool") {
        const { argv, token } = await req.json() as { argv: string[]; token?: string };
        if (token !== undefined && token !== GH_TOKEN) return denied();
        return Response.json(tool(load(), argv, token === GH_TOKEN));
      }
      if (path === "/media") {
        const { url, key } = await req.json() as { url: string; key: string | null };
        const github = url === PR_IMAGE && key === `token ${GH_TOKEN}`;
        const linear = (url === IMAGE || url === COMMENT_IMAGE) && key === LINEAR_KEY;
        if (!github && !linear) return denied();
        record(load(), { provider: github ? "github" : "linear", operation: url === COMMENT_IMAGE ? "private comment image" : "private image", result: "read" });
        return new Response(url === COMMENT_IMAGE ? commentImage : image, { headers: { "content-type": "image/png" } });
      }
      return new Response(null, { status: 404 });
    },
  });
  const post = (path: string, body: unknown, signal: AbortSignal | null | undefined = undefined): Promise<Response> => globalThis.fetch(`http://127.0.0.1:${String(server.port)}/${path}`, {
    method: "POST", redirect: "error", headers: { authorization, "content-type": "application/json" }, body: JSON.stringify(body),
    ...(signal == null ? {} : { signal }),
  });
  const fetch: Fetch = async (url, init) => {
    const key = new Headers(init?.headers).get("authorization");
    if (url === "https://api.linear.app/graphql" && init?.method === "POST" && typeof init.body === "string") {
      const { query, variables } = JSON.parse(init.body) as { query: string; variables: Record<string, unknown> };
      return post("linear", { key, query, variables }, init.signal);
    }
    if (url === IMAGE || url === COMMENT_IMAGE || url === PR_IMAGE) return post("media", { key, url }, init?.signal);
    throw new Error("Blocked non-fixture provider request");
  };
  const run: ToolRun = async (argv, options) => {
    const response = await post("tool", { argv, token: options.env?.["GH_TOKEN"] });
    return response.ok ? await response.json() as ToolResult : ghError(`Disposable provider HTTP ${String(response.status)}`);
  };
  return { fetch, run, stop: () => void server.stop(true) };
}
