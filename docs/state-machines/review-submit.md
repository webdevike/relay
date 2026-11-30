# Drafting a pull request review (desktop)

The linked PR and Reviews detail pages share a draft for Comment, Approve or Request changes. Opening the draft pins the visible head and GitHub account. On a full-actions Relay Host with `reviews.submit`, the PR write gate checks the pinned account and current head, returns the exact draft for confirmation, and sends it against that head. A host without that feature cannot take a desktop review via the legacy endpoint. A direct local GitHub session keeps the existing confirmed review IPC.

- **idle**: the modal is closed; closing an unsent draft retains the summary.
- **editing**: the modal is open. Only an approval may have a blank summary. A gated submission stays here until the existing PR write gate reports a completed operation, then clears the draft.
- **submitting**: direct local review IPC is in flight; editing, closing and duplicate sends are refused. Failure preserves the summary and shows the reason.

<!-- diagram:start (generated from the machine by `pnpm machines:docs`; do not edit) -->
```mermaid
stateDiagram-v2
  [*] --> idle
  idle --> editing : review.open
  editing --> idle : review.close
  editing --> idle : review.posted
  editing --> submitting : review.submit [hasSummary]
  submitting --> idle : done submit
  submitting --> editing : error submit
```
<!-- diagram:end -->
