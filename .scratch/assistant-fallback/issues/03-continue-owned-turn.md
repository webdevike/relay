# Apply a saved model to the owned turn once

Status: PLANNED
Review Mode: REVIEW_AFTER
Depends on: 02
Expected production LOC: 300
Maximum production LOC: 480
Expected files touched: 10

## For Isaac

- Outcome: Saving a model resumes the blocked turn without reloading, restarting or resending.
- Why it matters: A model change must not execute a tool twice.
- Proof: A real settings save reaches the herdr bridge or managed omp child; each completes the original turn once and holds an uncertain effect.

## Why

AC2, AC4 and AC5 require an operation at the verified tool/session owner; neither registry persistence nor `set_model` is a continuation.

## Implement

- After the real configure write, deliver the saved revision to the verified herdr bridge or the managed owning RPC child, never both. Check assistant/profile, subscription binding, owner, session/branch, original user entry, revision and last committed entry at dispatch. Serialize manual and automatic requests; manual supersedes older retry intent. With no blocked turn apply only at the next safe boundary.
- Compare the actual owner profile with the saved binding immediately before any dispatch. On mismatch, show saved but unapplied and leave the original context untouched. Do not relaunch managed via its recap/new-session path.
- In the runtime scheduler keep the full original history and completed tool calls/results by ID; omit only failed-attempt content from provider input, retaining its audit entry. Claim the boundary durably before `continue`, record progress/completion. No second prompt. Reject stale ownership, pending approvals, running tools, incomplete batches and concurrent claims.
- On lost ack/reconnect inspect the same claim and authoritative entries. Hold and expose the uncertain step if a dispatch lacks a durable result or a continuation may still run. Release only on authoritative reconciliation; a `prompt_result` or timeout alone is insufficient.
- Meet the claim/progress requirements with the native scheduler and authoritative session entries proven in 01. No new receipt service, claim database or general RPC layer. If existing primitives cannot enforce the invariant, stop and replan the owning-runtime change.

## Do Not

- No replay, invented tool ID, transcript truncation, synthetic recap, generic retry layer or transport fallback. If runtime edits in another checkout are required, stop for a scoped owning-repo plan rather than counting them as free work.

## Open Questions

None.

## Verify

- Independently on each owner, save in Assistant settings before first output and after a counted tool effect. Capture saved revision, effective model at runtime, unchanged session/turn, full tool inputs/results, one continuation, one terminal reply, effect count one. Repeat with stale/duplicate commands, pending approval, running tool, ambiguous dispatch, owner loss and lost ack: no duplicate claim/effect or false success.
