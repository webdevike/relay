# Managed assistant lane (host)

One managed assistant lane on the host (`apps/linux/src/assistant/lane.machine.ts`, run by `lane.ts`): an assistant whose `<id>.lane.json` exists runs as the host's own `omp --mode rpc-ui` child, a new session every launch, and the host speaks omp RPC to it for every input and control. Every lane operation is an event with an `opId`; its answer lands in `context.result`, and an operation the state does not allow is not a transition (refused before anything is sent).

- `idle`: no child. The first input, a rollover or the phone's `/new` launches one. A lane whose file could not be written (`persist.failed`) goes to `held` instead.
- `starting`: seed the host's recap (`recap.ts --from <transcript> --out <sessionsRoot>/<id>/recap.md`; never `thread.md`), spawn `omp --session-dir <fresh dir>`, accept only that process's hello, write the lane file once, send the prime (`prime.md` plus the recap, or no recap when there was nothing to recap). A turn's one deadline bounds every step; a rollover's launch keeps each step's own bound (EOF was its point of no return). A failed seed or launch refuses the input visibly; a failed rollover launch answers `failed` and holds the lane; a lane file that cannot be written holds the lane.
- `admitting` / `ready.delivering`: the one input goes to omp as a `prompt` (or a classified native command, `lane-slash.ts`); omp's response for that request id is its admission, and the lane takes the next input (in-turn steering). A job line (`/assistant/say`) needs omp settled, also right after a cold launch; only the rollover's own line steers in behind the prime. A rollover answers `rolled` here and only here: its prime and its line were admitted.
- `ready.unconfirmed`: the input was written and omp's admission was not seen (`IndeterminateAck`, rollover `pending`); no second input is taken. Only omp's own later answer for that request id settles it (`input.settled`: a late admission, a late local completion, its `prompt_result`, or a late refusal, which is definite because no admission came first); a bridge row or a transcript row with the same words never does.
- `closing`: quiet check (`get_state` inside the operation's deadline, no dialog, no unconfirmed input, idle status, no background jobs), EOF, then the exit ladder. Busy goes back where it was; only a clean, not-late close counts as a routine close (`closed`), anything else holds the lane. Any close that cuts an unconfirmed or unfinished input shows the exit row quoting it and its pictures: check what completed before sending it again.
- `closed`: a rollover or `/new` launches again; a quiesce seals; an operator close goes idle.
- `held`: launches refused until an operator releases it (only once no child lives) or backs out. A stuck child stays recorded so a `--force` backout can still stop it; a backout without `--force` that finds it running answers busy and changes nothing.
- `releasing`: clearing `held` in the lane file; a failed write stays held (`persist_failed`).
- `sealed`: quiesced for an install; no launches until unsealed.
- `returning` → `returned`: backout from any state: join a launch in flight, see the lane's own child gone (only `--force` runs the stop ladder on a running one), recap the last transcript into `thread.md` for the herdr lane (or say there was nothing to recap), write the herdr record without a session file, rename the lane file. A failure holds the lane and the backout can run again.

Every lane-file write is fallible on its own: a failed write or rename is an operator alert (`persist_failed`), holds only that lane (owner and marker kept, never relaunched) and never throws out of the actor.

<!-- diagram:start (generated from the machine by `pnpm machines:docs`; do not edit) -->
```mermaid
stateDiagram-v2
  state "any state" as anyState
  [*] --> boot
  state ready {
    [*] --> ready_open
    state "open" as ready_open
    state "delivering" as ready_delivering
    state "unconfirmed" as ready_unconfirmed
    state "hist" as ready_hist
  }
  boot --> held : always [isHeld]
  boot --> idle : always
  idle --> starting : input.submit
  idle --> starting : lane.rollover
  idle --> starting : lane.new
  idle --> returning : lane.backout
  idle --> sealed : lane.quiesce
  idle --> held : always [isHeld]
  starting --> returning : lane.backout
  starting --> ready_open : done launch [guard]
  starting --> admitting : done launch
  starting --> held : error launch [guard]
  starting --> held : error launch [guard]
  starting --> held : error launch [guard]
  starting --> idle : error launch
  admitting --> idle : child.exited
  admitting --> ready_open : done deliver
  admitting --> ready_unconfirmed : error deliver [guard]
  admitting --> ready_open : error deliver
  ready --> idle : child.exited
  ready_open --> ready_delivering : input.submit
  ready_open --> closing : lane.close
  ready_open --> closing : lane.new
  ready_open --> closing : lane.rollover
  ready_open --> closing : lane.backout
  ready_open --> closing : lane.quiesce
  ready_delivering --> ready_open : done deliver
  ready_delivering --> ready_unconfirmed : error deliver [guard]
  ready_delivering --> ready_open : error deliver
  ready_unconfirmed --> ready_open : input.settled
  ready_unconfirmed --> closing : lane.close
  ready_unconfirmed --> closing : lane.new
  ready_unconfirmed --> closing : lane.rollover
  ready_unconfirmed --> closing : lane.backout
  ready_unconfirmed --> closing : lane.quiesce
  closing --> ready_hist : done close [guard]
  closing --> returning : done close [guard]
  closing --> closed : done close [guard]
  closing --> held : done close
  closing --> held : error close
  closed --> held : always [isHeld]
  closed --> starting : always [purposeIs]
  closed --> starting : always [purposeIs]
  closed --> sealed : always [purposeIs]
  closed --> idle : always
  held --> returning : lane.backout
  held --> releasing : lane.release [guard]
  releasing --> idle : done release
  releasing --> held : error release
  sealed --> idle : quiesce.cancel
  sealed --> returning : lane.backout
  returning --> returned : done returnToHerdr
  returning --> held : error returnToHerdr [guard]
  returning --> held : error returnToHerdr
  returned --> [*]
```
<!-- diagram:end -->
