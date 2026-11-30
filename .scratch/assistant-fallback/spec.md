# Live model selection and subscription fallback for persistent assistants

Status: PLANNING
Review Mode: CHECKPOINTS
Open Question Policy: AGENT_DEFAULTS
Complexity: 8

## For Isaac

### Outcome

Recover the blocked turn in the same assistant thread, automatically on a confirmed subscription limit or when Isaac changes its model in Assistant settings.

### Proposed Plan

First prove Claude Code subscription Opus 5.5 and native Codex GPT-6.2 Astra in disposable profiles on both herdr and managed omp. If either cannot safely continue the original turn, stop and replan. Only after that gate: save the per-assistant pair, wire manual continuation, then reuse it for confirmed exhaustion and reset.

### Decisions Needed

Approve the gated plan before any probe or implementation. No provider substitution or live activation is authorized. Runtime recovery has not been demonstrated.

## Goal

Persist a primary and optional fallback per persistent assistant; honor the saved choice in its current thread.

## Acceptance Criteria

- [ ] AC1: Save and reopen Assistant settings; default order is Claude Code subscription Opus 5.5 then native Codex GPT-6.2 Astra. Preserve existing manual choices; no silent live registry edits.
- [ ] AC2: A manual change resumes a currently blocked turn on the selected model with no user reload, restart or resend. Do not interrupt a running tool or let an automatic retry override a newer manual choice.
- [ ] AC3: Only confirmed subscription exhaustion switches automatically; transient rate limits, overload, auth, network, tool errors and cancellation do not. Prefer primary at the next safe boundary after reset; do not loop.
- [ ] AC4: Same thread and turn, complete conversation and tool calls/results, exactly one continuation and one terminal reply; never replay a completed or ambiguously committed side effect.
- [ ] AC5: Only same-profile subscription providers, fail closed if binding unavailable or ambiguous. No paid keys, account rotation, jobs, workers or ordinary chat changes.
- [ ] AC6: Prove real settings save drives runtime on herdr and omp independently in isolated profiles with injected quota after a counted tool effect, duplicate event, manual switch race and reset. Record selected vs effective model, turn identity, effect count and rollback/activation.

## Constraints

- Research and local planning only until approved. No live changes, restarts, deployment, pushes, secret output or calls to spend quota. Never use a live assistant to reproduce the block.

## Spike

### Relevant Existing Code

- **Desired policy is not live state.** `apps/linux/src/assistant/registry.ts` (`REGISTRY_FILE`, `AssistantAgentConfig.model/profile`) and `admin.ts` own `.omp/assistant/agents.json`. `service.ts:444–453,1018–1025,1347–1367`: `configure` writes the registry and updates the thread listing; `start()` passes the model/profile and exact resume file on launch. Nothing in that write continues a turn. Desktop `apps/desktop/src/main/assistants/assistants.ts` parses both registry and host views (`parseRegistry`, `parseHostAgents`).
- **Herdr is a launcher, not a model controller.** `apps/linux/src/agents/herdr.ts` (`launchInHerdr`, `profileIntegrations`) keeps profile credentials/transcripts separate while loading the bridge. `agents/bridge.ts` (`OmpBridgeProvider`) sends correlated `configure` frames; `apps/linux/omp-extension/relay-bridge.ts:1506–1512` resolves the model and calls `pi.setModel`. Its `pi.appendEntry(TURN_ERROR_TYPE, …)` and `assistant/turn-failure.ts:pendingFailure` support display; neither proves a safe continuation point.
- **Shipped managed runtime:** installed Relay Host 0.2.137 executable matches archived binary by SHA-256; `BUILD.txt` pins `985c1f20`. Source isolated in `work/relay-assistant-fallback-host137`. `assistant/lane.ts:1–14,879–894,1554–1564`: the bridge observes; only the owning child receives RPC. New launches recap into a fresh session directory. They do NOT resume the original tool history. `agents/omp-rpc.ts:206–210` passes `--mode rpc-ui`, profile, model and overlay. Never use a lane relaunch as fallback.
- **omp has a continuation engine, not just a prompt API.** Under `work/omp-server/research/omp-src/packages/coding-agent/src/`, `session/agent-session.ts:5568–5625` schedules `agent.continue(signal)` against existing context, guards against concurrent streams and avoids restoring primary during a retry. `modes/rpc/rpc-mode.ts` case `set_model` changes selection only. `session/retry-fallback-reason.ts:describeUsageFallback` includes reserve, ineligible accounts and temporary blocks: this broader policy is not the requested trigger.
- Runtime inventory: `relay-host assistant lanes` returned Polaris `ready.open`; its reported owner PID launched with personal, `rpc-ui`, and Opus (saved model: Codex). Isolated inspection of process markers identified Astra/work and Nova, Penny, Iris/personal under herdr. Dot is external. During inspection, the host registry's four personal entries changed to work without any writes by this investigation. Treat owner-profile mismatch as a hard stop, never transfer a thread across accounts.
- `omp/18.22.2` profile-scoped `config list --json` reported empty fallback chains, trigger `any`, `cooldown-expiry`, usage-aware fallback disabled. Omp supports `--config` overlays and the source enum includes `usage-limit`. Reuse where tests prove positive subscription exhaustion, no implicit account walk, correct reset and live settings updates. A global or profile edit is disallowed.
- Work/personal read-only SQLite projection: each has one enabled OAuth row per `anthropic` and `openai-codex`; stored identities differ between profiles for both. Both local catalogs include `anthropic/claude-opus-5-5` (`anthropic-messages`) and `openai-codex/gpt-6.2-astra` (`openai-codex-responses`). Not proof of live subscription entitlement or independent native CLI profile binding. No tokens, account names or provider probes required for these checks.

### Recommended Implementation

1. Keep `model` as desired primary and add one fallback to the same per-assistant registry update. Round-trip both through Assistant settings and host list; preserve explicit choices, default absent choices to subscription Claude Code Opus 5.5 and native `openai-codex/gpt-6.2-astra`. Resolve both within the assistant’s own profile; distinguish desired from effective route and report when saved but not applied.
2. Send one assistant-only, idempotent apply/continue operation to the verified session owner (bridge for Herdr, RPC for managed). Serialize manual and automatic requests against the same turn and settings revision. With no blocked turn, change only the next safe model boundary. Switch automatically only on positive subscription-exhaustion evidence from the active primary; record reset per profile/provider and restore the configured primary at the first safe turn after reset, never midway through fallback. No cascade if fallback fails.
3. At the runtime that executes tools, bind the operation to assistant/profile, session/branch, original user entry ID and last committed turn entry. Before continuation, compare that boundary with the current durable transcript: keep accepted user input, completed assistant steps and tool results by call ID; exclude only the failed attempt from provider input without deleting its audit history. Persist a continuation claim keyed to that boundary before dispatch, and record progress/completion against it. Do not invoke a second prompt. Reject stale branch/turn/owner, pending approvals, unfinished tool batches and competing claims.
4. Reconcile reconnects/ack loss against that same claim and committed entries. A tool dispatch without its durable result could already have changed the world; a written continuation without a reply could already be running. Never infer nonexecution from silence, generate a replacement call ID, or repeat either operation. Show a held turn with the uncertain step until an authoritative result or explicit operator reconciliation clears it. A transport ack, status row or `prompt_result` alone is not a side-effect receipt.

### Reuse Opportunities

- Reuse registry watch/update, existing socket/RPC request correlation and checked lane ownership, native session history and omp’s serialized continuation scheduler. Keep desired policy in the registry, turn receipts with the owning session. Managed `Lane.keepForReview` behavior (file-local `keepForReview` in `lane.ts`) is the precedent for explicitly retaining uncertain input without replaying it.

### Things We Should NOT Build

- No global retry-chain settings, general 429/text matching, credential copying, other-account fallback, new session seeded by recap, resend via `reply`, Herdr keystrokes, duplicate transcript database, parallel runner, or changes to ordinary chats, jobs, workers, rooms or external assistants. `apps/desktop/src/main/chat/claude-transport.ts` is a chat transport, not evidence that an omp session can hot-swap into that harness.

### Risks / Unknowns

- **Architecture gate:** reconcile the assigned base with the managed-lane owner branch before implementation; do not copy lane infrastructure into this worktree or assume Herdr commands control managed assistants. The inspected RPC and extension configuration paths do not establish a public, durable conditional-continue command. If the installed runtime lacks one, it needs a narrow runtime contract on both transports, not a UI workaround.
- **Provider gate:** an `anthropic/…` model name, OAuth fingerprint or paid account is not proof of Claude Code subscription execution. Establish the precise profile-scoped Opus adapter and its structured exhaustion/reset evidence, and whether its authoritative tool history is in omp. If the adapter owns an independent opaque tool loop, native continuation cannot guarantee preservation without an explicit history/receipt handoff. Missing reset data must not be replaced with a guessed reset or probing paid requests.
- **Exactly-once limit:** no generic transcript write can atomically commit a third-party side effect. Safe automatic continuation is possible only at a known committed boundary. If the requirement includes automatic recovery of indeterminate effects without reconciliation, escalate rather than claim that guarantee.

### Proposed Atomic Subissues

1. Prove exact binding, native capability, release base and safe tool ownership offline on both lanes.
2. Persist and reopen per-assistant routing intent.
3. Apply a settings change once at the original turn owner.
4. Reuse that operation for confirmed exhaustion and safe reset; demonstrate isolation and rollback.

## Plan Review

Status: APPROVED

### Acceptance Coverage
- AC1 → 02: desktop/phone save and reopen default, explicit, disabled and unavailable choices; compare registry rows.
- AC2 → 03/04: save while blocked before output and after tools; show continued work without resend and newest manual revision winning a delayed retry.
- AC3 → 01/04: prove structured subscription-only signal, reject unrelated failures, duplicate events and paid overage; capture fallback through reset and primary at next safe turn.
- AC4 → 01/03/04: same session, branch and user entry, original inputs and tool results by ID; one effect, one continuation, one final reply. Uncertain dispatch or lost owner holds instead of replay.
- AC5 → 01/02/03/04: refuse missing/ambiguous credentials and saved-work/running-personal mismatch. No account walk, paid keys or shared settings; compare unrelated routing before/after.
- AC6 → 03/04: retain separate herdr bridge and managed child RPC traces from a real settings save to selected/effective models, revision, turn IDs and counts; inject quota twice, race a manual save, reset and roll back. These are required future results, not observations.

### Simplification
One zero-production ability probe precedes all product work. Prefer assistant-scoped native settings, existing live selection, session entries and serialized continuation; do not build a new scheduler, journal, account router or managed launcher. A missing owning-runtime primitive or unverified harness blocks this envelope rather than authorizing new infrastructure. Offline identity evidence (distinct subscription org/workspace per profile) is not entitlement or execution proof.

### Complexity and Budget
- Score: 8 rather than 5 because two different owners must retain the same committed tool boundary under duplicate delivery, manual races and reset. Removing either lane or those cases weakens acceptance.
- Production LOC added: 595 expected / 960 hard cap, excluding tests. Issue expected/maximum: 01 0/0, 02 175/280, 03 300/480, 04 120/200.
- Distinct production and test files: 29 expected / 32 hard cap. Issue footprints 1/17/10/6: offline probe; existing settings/protocol surfaces and tests; two owner paths plus continuation tests; trigger and shared end-to-end evidence. Five repeat touches across issues reduce 34 slots to 29 unique files. Replan rather than squeezing an upstream runtime change into this budget.
- New dependencies: 0. New abstractions: at most 1 assistant-specific conditional apply operation shared by both triggers.

## Human Feedback

Status: ADDRESSED

### 2026-11-30
> Challenge costly speculative infra, use isolated ability probe first, maintain no global effects. Do not ask Isaac to repeat provider requirement: retain exact requested subscription/native, stop/replan if unavailable, no silent substitution. Show both lanes and exact acceptance evidence, no fabricated runtime proof. Confirm file budgets plausible.

Response: 01 gates production on the exact pair and both owners; 03/04 share one operation, require separate traces and reject global effects. Removed the substitution question. File overlap and hard limits are recorded above; implementation approval remains pending.

## Parent Completion

Pending implementation.
