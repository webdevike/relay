# Managed assistant lane (host)

One managed assistant lane on the host (`apps/linux/src/assistant/lane.machine.ts`, run by `lane.ts`): an assistant whose `<id>.lane.json` exists runs as the host's own `omp --mode rpc-ui` child, a new session every launch, and the host speaks omp RPC to it for every input and control. Every lane operation is an event with an `opId`; its answer lands in `context.result`, and an operation the state does not allow is not a transition (refused before anything is sent).

- `idle`: no child. The first input (or a rollover) launches one.
- `starting`: seed `thread.md` (recap), spawn `omp --session-dir <fresh dir>`, accept only that process's hello, write the lane file once, send the prime. A failed seed or launch refuses the input visibly; a failed rollover launch holds the lane.
- `admitting` / `ready.delivering`: the one input goes to omp as a `prompt`; omp's response is the admission. An input that already settled (a builtin slash command, or its `prompt_result` arrived with the response) goes straight back to `ready.open`.
- `ready.awaitingRow`: omp took the input but has not reported it yet (user row or its own `prompt_result`); no second input is taken. If the child exits here, the exit row quotes the input.
- `closing`: quiet check (`get_state`, no dialog, no unobserved input, idle status, no background jobs), EOF, then the exit ladder. Busy goes back where it was; only a clean, not-late close counts as a routine close (`closed`), anything else holds the lane.
- `held`: launches refused until an operator releases it (only once no child lives) or backs out. A stuck child stays recorded so backout can still stop it.
- `sealed`: quiesced for an install; no launches until unsealed.
- `returning` → `returned`: backout from any state: stop the lane's own child (`--force` kills it by identity), recap the last transcript, write the herdr record without a session file, rename the lane file. A failure holds the lane and the backout can run again.

<!-- diagram:start (generated from the machine by `pnpm machines:docs`; do not edit) -->
```mermaid
stateDiagram-v2
  [*] --> boot
  state ready {
    [*] --> ready_open
    state "open" as ready_open
    state "delivering" as ready_delivering
    state "awaitingRow" as ready_awaitingRow
    state "hist" as ready_hist
  }
  boot --> held : always [startsHeld]
  boot --> idle : always
  idle --> starting : input.submit
  idle --> starting : lane.rollover
  idle --> returning : lane.backout
  idle --> sealed : lane.quiesce
  starting --> returning : lane.backout
  starting --> admitting : done launch
  starting --> held : error launch [guard]
  starting --> held : error launch [guard]
  starting --> idle : error launch
  admitting --> idle : child.exited
  admitting --> ready_open : done deliver [guard]
  admitting --> ready_awaitingRow : done deliver
  admitting --> ready_awaitingRow : error deliver [guard]
  admitting --> ready_open : error deliver
  ready --> idle : child.exited
  ready_open --> ready_delivering : input.submit
  ready_open --> closing : lane.close
  ready_open --> closing : lane.rollover
  ready_open --> closing : lane.backout
  ready_open --> closing : lane.quiesce
  ready_delivering --> ready_open : done deliver [guard]
  ready_delivering --> ready_awaitingRow : done deliver
  ready_delivering --> ready_awaitingRow : error deliver [guard]
  ready_delivering --> ready_open : error deliver
  ready_awaitingRow --> ready_open : row.observed
  ready_awaitingRow --> closing : lane.close
  ready_awaitingRow --> closing : lane.rollover
  ready_awaitingRow --> closing : lane.backout
  ready_awaitingRow --> closing : lane.quiesce
  closing --> ready_hist : done close [guard]
  closing --> returning : done close [guard]
  closing --> closed : done close [guard]
  closing --> held : done close
  closing --> held : error close
  closed --> starting : always [purposeIs]
  closed --> sealed : always [purposeIs]
  closed --> idle : always
  held --> returning : lane.backout
  held --> idle : lane.release [guard]
  sealed --> idle : quiesce.cancel
  sealed --> returning : lane.backout
  returning --> returned : done returnToHerdr
  returning --> held : error returnToHerdr
  returned --> [*]
```
<!-- diagram:end -->
