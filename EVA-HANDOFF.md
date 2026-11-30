# Handoff: board card PR page matches the board prototype

- Branch `eva/board-pr-page`, PR https://github.com/webdevike/relay/pull/26 (open, not merged, not deployed).
- Target: https://isaacs-mac-mini.tail80fdb0.ts.net/board-proto/#/item/ENG-7308/pr/8 (source `~/Eva/work/relay-board-proto/src/prpage.tsx`, `prside.tsx`).
- Auto-merge toggle left out per Isaac (the host gate only merges now).
- Proof screenshots (this branch's Electron build, real ENG-7308 synced ticket and real PR #8 data
  served by FakeRelayHost): `~/Eva/work/relay-board-pr-page-proof/{board,pr,pr-folded,pr-diff,fixture-pr}.png`.
- Relay Dev `dev:live` was tried for a fully live shot; its dockview opened no pages in this profile,
  so the proof used the e2e harness instead.
- Tests: desktop `npx vitest run src/renderer/reviews src/renderer/tickets src/main/reviews` (356),
  linux `npx vitest run test/reviews.test.ts` (43), e2e `board-proof`, `ticket-page`, `pr-page`.
- Not yet: the host must be redeployed for check durations on live reads (older hosts show the state word).
