# Recover confirmed subscription exhaustion and restore primary

Status: PLANNED
Review Mode: REVIEW_AFTER
Depends on: 03
Expected production LOC: 120
Maximum production LOC: 200
Expected files touched: 6

## For Isaac

- Outcome: A confirmed subscription limit continues on the saved fallback; the primary returns after reset.
- Why it matters: Ordinary failures should not spend another account's quota or override a newer choice.
- Proof: Separate herdr and managed omp traces show one counted effect despite duplicate exhaustion, a newer manual save winning, and primary restoration only at a safe boundary.

## Why

AC3 and AC6 require more than a catalog chain or a test of the selector in isolation.

## Implement

- Accept only the verified adapter's structured exhaustion of the active primary subscription. Scope reset evidence to that profile/provider; at the first safe boundary after authoritative reset use the latest desired primary. Missing reset evidence is not a timer. Never interrupt a fallback stream or running tool. Reuse issue 03's conditional operation, rechecking revision and exact profile before dispatch. No fallback, unavailable binding or failed fallback: remain blocked without cascading.
- Compare omp's `retry.fallbackOn: usage-limit` reference path with the structured signal: prove it excludes reserve, ineligible accounts and temporary blocks and never rotates accounts before considering reuse. Leave global retry settings unchanged.
- Record an isolated activation/rollback procedure: verify owner/build/profile first; enable only on the disposable assistant, disable fallback and restore prior choices through settings, reconcile in-flight claims without replay. Live activation is separate, never part of proof.

## Do Not

- No global omp retry-chain edits, 429/string heuristics, guessed cooldown, paid keys, other-account retry, polling providers or changes to jobs/workers/ordinary chat.

## Open Questions

None.

## Verify

- Run separately on isolated herdr and managed omp using real Assistant settings save → registry revision → actual owner → effective provider/model. Inject only provider outcomes; no paid call. After one counted tool effect, inject confirmed exhaustion twice, then reset: same thread/branch/user turn, complete call/result context, one continuation, one terminal reply, effect count one; next safe turn uses primary. Record selected/effective model and redacted binding at each transition.
- On each lane repeat with newer manual save racing delayed automatic delivery and reset during fallback; newest selection wins. Inject transient rate limit, overload, auth, network, tool failure, cancellation, ambiguous binding and fallback failure separately: zero automatic switches/loops. Confirm independent profiles and rollback on each lane. Neither a settings screenshot nor a direct runtime command substitutes for the save-to-runtime trace.
- Compare isolated unrelated assistant/profile settings, global config, jobs, workers and ordinary chat routing before/after; no out-of-scope routing changes. Verify disabled fallback never dispatches.
