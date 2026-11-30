# Timeline plan draft, Apply and re-plan (desktop)

The Board's Timeline (`apps/desktop/src/renderer/agents-board/timeline/plan.machine.ts`, one actor per Timeline in `plan-actor.ts`) turns drags, resizes, row reorders and Astra proposals into a draft. Apply sends only the rows in the confirmation as one `applyPlan` batch through the host's gate (`tickets.prepare`, then `tickets.commit`). Each row retains its own opId, issue id, and baseline ticket timestamp and Relay start. The host writes the Linear part before saving the Relay-only start (`plan.json`, per account and issue id). It saves that start only if the baseline still matches. Failed or unknown rows leave starts untouched. The gate remembers each row's opId: a row it already wrote, or may have written, is never sent again under another batch.

The Timeline shows current state and priority, not guessed progress. Tickets without a Linear due date show clearly marked projected bars by default. Projections use an existing Relay start or real in-progress start when known, then follow priority order, with an estimated duration (the Linear estimate × 1.5 days, at least two days; five days without an estimate). No provider date changes when the chart opens. Turn off **Show projected dates** to keep just dated bars and move the other tickets to **No date**. Projects and milestones can be expanded from their row controls; narrow panes switch between Rows and Chart without discarding that expansion or the draft. Opening a ticket from a draft shows it next to the Timeline.

- **viewing**: no draft; the bars show real due dates and clearly labeled projections. A message (an unreadable answer, a refusal) may still show.
- **drafting**: a manual draft. Ghost bars show the new dates, order badges the new places; each edit replaces the draft, and an edit that undoes every change goes back to viewing.
- **replanning**: Astra is re-planning the chosen project or milestone in its private item session, with optional guidance on hosts that support it. Cancel stops waiting and keeps the draft as it was.
- **back**: passes straight on: to the draft if there is one, else to viewing (after a re-plan that was unreadable, changed nothing, failed or was cancelled, or a refusal).
- **reviewingProposal**: Astra's plan as a draft against the host's baseline, with its summary and each row's reason. Apply all or choose the rows to apply. Editing makes it a manual draft. A proposal with any stale row goes to `stale` instead.
- **confirming**: the Apply confirm lists every included change (key, field, old -> new). Closing it returns to the original draft or full proposal. The chart takes no edits here, nor while Astra re-plans, rows write, the draft is stale or an outcome is unknown.
- **applying**: the gate writes the batch. A lost answer goes to `unknown` with the batch kept exactly as sent.
- **applied**: every row was written; the draft is empty.
- **partiallyFailed**: every row has a definite outcome and some failed; they stay in the draft with their errors (done rows left it). Retry opens the confirm again: a fresh approval under a new batch opId, the rows keep their opIds.
- **unknown**: some row may or may not be written (or no answer came back). Nothing can be edited or retried; Check again sends the same commit (same batch and row opIds, no approval), which the host answers from its record, reconciling unknown rows with Linear without sending them again. Discard drops the draft only.
- **checking**: the host is asked how the kept batch ended. Every row done: applied; still unknown: back to `unknown`; definite failures: `partiallyFailed`; a batch the host never got: back to the confirm under the same batch opId.
- **stale**: a ticket, its issue or its Relay start changed since the draft (seen before writing, the gate's conflict, or flagged in Astra's proposal): nothing was written. "Review again" re-bases the draft on the tickets as they are now and opens the confirm with that fresh comparison.

<!-- diagram:start (generated from the machine by `pnpm machines:docs`; do not edit) -->
```mermaid
stateDiagram-v2
  [*] --> viewing
  viewing --> drafting : plan.edit [eventHasRows]
  viewing --> replanning : plan.replan
  drafting --> drafting : plan.edit [eventHasRows]
  drafting --> viewing : plan.edit
  drafting --> replanning : plan.replan
  drafting --> confirming : plan.apply [hasRows]
  drafting --> viewing : plan.discard
  replanning --> back : plan.cancel
  replanning --> back : done replan [unreadable]
  replanning --> back : done replan [noChanges]
  replanning --> stale : done replan [staleProposal]
  replanning --> reviewingProposal : done replan
  replanning --> back : error replan
  back --> drafting : always [hasRows]
  back --> viewing : always
  reviewingProposal --> drafting : plan.edit [eventHasRows]
  reviewingProposal --> viewing : plan.edit
  reviewingProposal --> replanning : plan.replan
  reviewingProposal --> confirming : plan.apply [hasSelectedRows]
  reviewingProposal --> viewing : plan.discard
  confirming --> applying : plan.confirm
  confirming --> reviewingProposal : plan.back [fromAstra]
  confirming --> drafting : plan.back
  applying --> stale : done apply [isStale]
  applying --> back : done apply [isRefused]
  applying --> confirming : done apply [isUnsent]
  applying --> applied : done apply [allApplied]
  applying --> unknown : done apply [anyUnknown]
  applying --> partiallyFailed : done apply
  applying --> unknown : error apply
  applied --> drafting : plan.edit [eventHasRows]
  applied --> replanning : plan.replan
  applied --> viewing : plan.dismiss
  partiallyFailed --> confirming : plan.retry
  partiallyFailed --> drafting : plan.edit [eventHasRows]
  partiallyFailed --> viewing : plan.edit
  partiallyFailed --> viewing : plan.discard
  unknown --> checking : plan.check
  unknown --> viewing : plan.discard
  checking --> unknown : done check [isRefused]
  checking --> confirming : done check [isUnsent]
  checking --> applied : done check [allApplied]
  checking --> unknown : done check [anyUnknown]
  checking --> partiallyFailed : done check
  checking --> unknown : error check
  stale --> confirming : plan.reconfirm [eventHasRows]
  stale --> viewing : plan.reconfirm
  stale --> viewing : plan.discard
```
<!-- diagram:end -->
