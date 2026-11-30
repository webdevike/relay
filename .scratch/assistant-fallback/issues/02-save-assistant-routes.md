# Save primary and fallback for one assistant

Status: PLANNED
Review Mode: REVIEW_AFTER
Depends on: 01
Expected production LOC: 175
Maximum production LOC: 280
Expected files touched: 17

## For Isaac

- Outcome: Set and reopen a primary and optional fallback on desktop or phone.
- Why it matters: Saved choices belong to one assistant; only the running owner can confirm they took effect.
- Proof: Both settings surfaces reopen with the same choices and distinguish saved from effective.

## Why

AC1 and AC5 require per-assistant intent, not machine-wide retry settings.

## Implement

- Extend `assistant.configure`, host registry update and list projections through the existing desktop and phone model controls. Keep `model` as primary (including thinking choice); persist fallback in the same update. Distinguish absent/default from explicitly disabled. Model-only callers preserve fallback.
- For missing choices display the verified Claude Code subscription Opus 5.5 then native Codex GPT-6.2 Astra defaults; never migrate explicit values on read. Validate eligibility against the assistant profile, not the desktop user's ambient catalog. Show unavailable/held and saved-but-not-applied honestly; show effective only from the owner.

## Do Not

- No startup rewrites, new settings page, credential storage, global defaults mutation or change to ordinary chat.

## Open Questions

None.

## Verify

- Through settings save/reopen in an isolated registry: legacy explicit primary/thinking, default pair, fallback disabled, changed pair, unavailable binding. Compare unrelated assistant rows before/after; listing defaults alone writes nothing.

## Visual Intent

Keep both choices in the existing model controls; clearly label primary, fallback and current effective model.

## Existing UI Reference

Desktop `AgentModelSettings`; phone `AssistantMenuSheet`.

Visual Review: AFTER
