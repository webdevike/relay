// One managed assistant lane: the assistant runs as the host's own `omp --mode rpc-ui` child, a new
// session every launch (pure: xstate and types only). The runtime (`lane.ts`) provides the actors
// that seed, spawn and prime a child, deliver one input over omp RPC, close it and hand the lane back
// to herdr. Every lane operation is an event carrying an `opId`; its outcome lands in
// `context.result` with that id, so a caller waits for its own answer and nothing else.
//
//   idle -> starting -> admitting -> ready.{open, delivering, awaitingRow} -> closing -> idle | starting | held | sealed | returning
//   any of idle, starting, ready.open, ready.awaitingRow, held, sealed -> returning -> returned (a herdr lane again)
//
// What it rules out: a second launch while one runs; a second input omp has accepted, or may have
// accepted, but not yet recorded (`awaitingRow` takes no `input.submit`); input while closing,
// sealed, held or returning; any close, rollover, quiesce or backout while an input is being written
// (`admitting`, `ready.delivering`: the write cannot be taken back, so they wait for its answer);
// a routine close that was not clean counting as one; handing the lane back while the own child
// may still run (`stuck` holds the lane with the child kept).

import { assign, fromPromise, setup } from "xstate";

/** The live child as the machine knows it; the runtime keeps the process handle under `launchId`. */
export interface LaneChildRef {
  readonly launchId: string;
  readonly pid: number;
  readonly launchDir: string;
  readonly startedAt: number;
}

/** One input for omp: Isaac's turn, a job line, an answer follow-up; `kind` decides how a refusal reads. */
export interface LaneInputItem {
  readonly opId: string;
  readonly text: string;
  readonly kind: "user" | "background";
  /** Past this time (ms) the input is refused instead of written: the sender has given up on it. */
  readonly deadline?: number;
  readonly images?: readonly { readonly mimeType: string; readonly data: string }[];
}

export type CloseOutcome = "clean" | "exit_error" | "forced" | "stuck" | "busy";

export interface LaneCloseResult {
  readonly outcome: CloseOutcome;
  /** The transcript grew past the pre-close cursor with more than omp's exit marker: something may have run. */
  readonly late: boolean;
  readonly detail?: string;
}

export type ClosePurpose = "operator" | "rollover" | "backout" | "quiesce";

/** An operation's answer: `ok` with what happened, or the reason it was refused or failed. */
export type LaneResult =
  | { readonly opId: string; readonly ok: true; readonly value: string }
  | { readonly opId: string; readonly ok: false; readonly code: string; readonly message: string };

export interface LaneInput {
  readonly id: string;
  readonly title: string;
  /** The lane file says the lane is held (or could not be read); it starts held. */
  readonly held: string | null;
}

export interface LaneContext {
  readonly id: string;
  readonly title: string;
  readonly child: LaneChildRef | null;
  /** The input waiting for the launch to finish, or the line a rollover launches with. */
  readonly pending: LaneInputItem | null;
  /** The one input omp accepted whose row it has not reported yet. */
  readonly unobserved: LaneInputItem | null;
  readonly held: string | null;
  readonly purpose: ClosePurpose | null;
  readonly closeOp: string | null;
  readonly force: boolean;
  /** Set by a rollover: the launch stamps `## Last rollover` and the line is the first input. */
  readonly rollover: boolean;
  readonly lastClose: LaneCloseResult | null;
  readonly result: LaneResult | null;
}

export type LaneEvent =
  | { readonly type: "input.submit"; readonly input: LaneInputItem }
  | { readonly type: "row.observed" }
  | { readonly type: "child.exited" }
  | { readonly type: "lane.close"; readonly opId: string }
  | { readonly type: "lane.rollover"; readonly opId: string; readonly line: LaneInputItem }
  | { readonly type: "lane.backout"; readonly opId: string; readonly force: boolean }
  | { readonly type: "lane.quiesce"; readonly opId: string }
  | { readonly type: "quiesce.cancel"; readonly opId: string }
  | { readonly type: "lane.release"; readonly opId: string };

export interface LaunchInput {
  readonly id: string;
  readonly rollover: boolean;
}
export interface DeliverInput {
  readonly child: LaneChildRef;
  readonly input: LaneInputItem;
  /** The launch's trigger input, right behind the host's own prime: no running work to check for. */
  readonly afterLaunch: boolean;
}
export interface DeliverOutput {
  /** omp settled the input before the host saw its admission: there is no row to wait for. */
  readonly landed: boolean;
}
export interface CloseInput {
  readonly child: LaneChildRef;
  readonly mode: "quiet" | "operator" | "force";
  readonly purpose: ClosePurpose;
}
export interface ReturnInput {
  readonly child: LaneChildRef | null;
  readonly force: boolean;
}

const ok = (opId: string, value: string): LaneResult => ({ opId, ok: true, value });
const fail = (opId: string, code: string, message: string): LaneResult => ({ opId, ok: false, code, message });
const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));
/** The client-facing code an actor's error carries (`AckFailure.error.code`), else `internal`. */
const errorCode = (error: unknown): string => {
  if (typeof error !== "object" || error === null || !("error" in error)) return "internal";
  const inner = error.error;
  return typeof inner === "object" && inner !== null && "code" in inner && typeof inner.code === "string" ? inner.code : "internal";
};
/**
 * The input's line was written to omp but no answer came (`IndeterminateAck`): omp may have taken
 * it. It stays the lane's one unobserved input until omp's own result for it, its durable row, or
 * the child's exit; the sender is told to check the thread, never to send again blindly.
 */
const indeterminate = (error: unknown): boolean =>
  typeof error === "object" && error !== null && "indeterminate" in error && error.indeterminate === true;
/** A lane result the provider turns into `IndeterminateAck`. */
export const INDETERMINATE = "indeterminate";

export const laneMachine = setup({
  types: {
    input: {} as LaneInput,
    context: {} as LaneContext,
    events: {} as LaneEvent,
  },
  actors: {
    /** Seeds thread.md, spawns a fresh-session child, accepts its hello, writes the lane file, sends the prime. */
    launch: fromPromise<LaneChildRef, LaunchInput>(() => Promise.reject(new Error("launch not provided"))),
    /**
     * Sends one input as an omp RPC `prompt` (steering behind a running turn); resolves once omp
     * admitted it, with `landed` when it already settled too (a builtin slash command, or its
     * `prompt_result` came with the admission): nothing is left to observe.
     */
    deliver: fromPromise<DeliverOutput, DeliverInput>(() => Promise.reject(new Error("deliver not provided"))),
    /** Quiet check (quiet mode), EOF, the exit ladder and the late check. */
    close: fromPromise<LaneCloseResult, CloseInput>(() => Promise.reject(new Error("close not provided"))),
    /** Stops any own child (force), recaps the last transcript, writes the herdr record, renames the lane file. */
    returnToHerdr: fromPromise<string, ReturnInput>(() => Promise.reject(new Error("returnToHerdr not provided"))),
  },
  actions: {
    /** The child stopped: a visible row, quoting the input it had not taken yet. */
    showExit: () => undefined,
    /** The lane stopped launching: a visible row and the lane file's `held`. */
    recordHeld: () => undefined,
    /** The lane was released: the lane file's `held` is cleared. */
    clearHeld: () => undefined,
  },
  guards: {
    purposeIs: ({ context }, params: { purpose: ClosePurpose }) => context.purpose === params.purpose,
    startsHeld: ({ context }) => context.held !== null,
  },
}).createMachine({
  id: "assistantLane",
  context: ({ input }) => ({
    id: input.id,
    title: input.title,
    child: null,
    pending: null,
    unobserved: null,
    held: input.held,
    purpose: null,
    closeOp: null,
    force: false,
    rollover: false,
    lastClose: null,
    result: null,
  }),
  initial: "boot",
  states: {
    boot: { always: [{ guard: "startsHeld", target: "held" }, { target: "idle" }] },
    idle: {
      on: {
        "input.submit": {
          target: "starting",
          actions: assign({ pending: ({ event }) => event.input, rollover: false }),
        },
        "lane.rollover": {
          target: "starting",
          actions: assign({
            pending: ({ event }) => event.line,
            rollover: true,
            result: ({ event }) => ok(event.opId, "rolled"),
          }),
        },
        "lane.close": { actions: assign({ result: ({ event }) => ok(event.opId, "no_child") }) },
        "lane.backout": { target: "returning", actions: assign({ force: ({ event }) => event.force, closeOp: ({ event }) => event.opId }) },
        "lane.quiesce": { target: "sealed", actions: assign({ result: ({ event }) => ok(event.opId, "sealed") }) },
      },
    },
    starting: {
      invoke: {
        src: "launch",
        input: ({ context }) => ({ id: context.id, rollover: context.rollover }),
        onDone: { target: "admitting", actions: assign({ child: ({ event }) => event.output }) },
        onError: [
          {
            // The launch failed and its child outlived the cleanup (`ChildStuck`): no relaunch over it; the lane holds until a backout sees it gone.
            guard: ({ event }) => typeof event.error === "object" && event.error !== null && "childStuck" in event.error && event.error.childStuck === true,
            target: "held",
            actions: [
              assign({
                held: ({ event }) => `launch failed and its child did not stop: ${errorText(event.error)}`,
                // The child that did not stop: held keeps it, so release and the install seal refuse until it exits.
                child: ({ event }) => {
                  const error = event.error;
                  return typeof error === "object" && error !== null && "child" in error ? (error.child as LaneChildRef) : null;
                },
                result: ({ context, event }) =>
                  context.pending === null ? null : fail(context.pending.opId, errorCode(event.error), errorText(event.error)),
                pending: null,
                rollover: false,
              }),
              "recordHeld",
            ],
          },
          {
            // A rollover whose seed or launch failed holds the lane: the job must not keep trying it.
            guard: ({ context }) => context.rollover,
            target: "held",
            actions: [
              assign({
                held: ({ event }) => `rollover launch failed: ${errorText(event.error)}`,
                result: ({ context, event }) =>
                  context.pending === null ? null : fail(context.pending.opId, errorCode(event.error), errorText(event.error)),
                pending: null,
                rollover: false,
              }),
              "recordHeld",
            ],
          },
          {
            target: "idle",
            actions: assign({
              result: ({ context, event }) =>
                context.pending === null ? null : fail(context.pending.opId, errorCode(event.error), errorText(event.error)),
              pending: null,
            }),
          },
        ],
      },
      on: {
        "lane.backout": {
          target: "returning",
          actions: assign({
            force: ({ event }) => event.force,
            closeOp: ({ event }) => event.opId,
            result: ({ context }) => (context.pending === null ? null : fail(context.pending.opId, "agent_launch_failed", `${context.title} is switching back; nothing was sent`)),
            pending: null,
          }),
        },
      },
    },
    admitting: {
      invoke: {
        src: "deliver",
        input: ({ context }) => ({ child: context.child as LaneChildRef, input: context.pending as LaneInputItem, afterLaunch: true }),
        onDone: [
          {
            guard: ({ event }) => event.output.landed,
            target: "ready.open",
            actions: assign({
              result: ({ context }) => ok((context.pending as LaneInputItem).opId, "admitted"),
              pending: null,
              rollover: false,
            }),
          },
          {
            target: "ready.awaitingRow",
            actions: assign({
              unobserved: ({ context }) => context.pending,
              result: ({ context }) => ok((context.pending as LaneInputItem).opId, "admitted"),
              pending: null,
              rollover: false,
            }),
          },
        ],
        onError: [
          {
            guard: ({ event }) => indeterminate(event.error),
            target: "ready.awaitingRow",
            actions: assign({
              unobserved: ({ context }) => context.pending,
              result: ({ context, event }) => fail((context.pending as LaneInputItem).opId, INDETERMINATE, errorText(event.error)),
              pending: null,
              rollover: false,
            }),
          },
          {
            target: "ready.open",
            actions: assign({
              result: ({ context, event }) => fail((context.pending as LaneInputItem).opId, errorCode(event.error), errorText(event.error)),
              pending: null,
              rollover: false,
            }),
          },
        ],
      },
      on: {
        // The input's line may be out already: the sender learns it is unknown, the exit row quotes it.
        "child.exited": {
          target: "idle",
          actions: [
            assign({
              unobserved: ({ context }) => context.pending,
              result: ({ context }) =>
                fail((context.pending as LaneInputItem).opId, INDETERMINATE, `${context.title} stopped while taking it; check the thread before sending it again`),
              pending: null,
              rollover: false,
            }),
            "showExit",
            assign({ child: null, unobserved: null }),
          ],
        },
      },
    },
    ready: {
      initial: "open",
      on: {
        "child.exited": {
          target: "idle",
          actions: [
            assign({
              // An input mid-write (`delivering`) may have reached omp: unknown to its sender, quoted in the exit row.
              unobserved: ({ context }) => context.unobserved ?? context.pending,
              result: ({ context }) =>
                context.pending === null
                  ? context.result
                  : fail(context.pending.opId, INDETERMINATE, `${context.title} stopped while taking it; check the thread before sending it again`),
              pending: null,
            }),
            "showExit",
            assign({ child: null, unobserved: null }),
          ],
        },
      },
      states: {
        open: {
          on: {
            "input.submit": { target: "delivering", actions: assign({ pending: ({ event }) => event.input }) },
            "lane.close": { target: "#assistantLane.closing", actions: assign({ purpose: "operator", force: false, closeOp: ({ event }) => event.opId }) },
            "lane.rollover": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "rollover", force: false, closeOp: ({ event }) => event.opId, pending: ({ event }) => event.line }),
            },
            "lane.backout": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "backout", force: ({ event }) => event.force, closeOp: ({ event }) => event.opId }),
            },
            "lane.quiesce": { target: "#assistantLane.closing", actions: assign({ purpose: "quiesce", force: false, closeOp: ({ event }) => event.opId }) },
          },
        },
        delivering: {
          invoke: {
            src: "deliver",
            input: ({ context }) => ({ child: context.child as LaneChildRef, input: context.pending as LaneInputItem, afterLaunch: false }),
            onDone: [
              {
                guard: ({ event }) => event.output.landed,
                target: "open",
                actions: assign({ result: ({ context }) => ok((context.pending as LaneInputItem).opId, "admitted"), pending: null }),
              },
              {
                target: "awaitingRow",
                actions: assign({
                  unobserved: ({ context }) => context.pending,
                  result: ({ context }) => ok((context.pending as LaneInputItem).opId, "admitted"),
                  pending: null,
                }),
              },
            ],
            onError: [
              {
                guard: ({ event }) => indeterminate(event.error),
                target: "awaitingRow",
                actions: assign({
                  unobserved: ({ context }) => context.pending,
                  result: ({ context, event }) => fail((context.pending as LaneInputItem).opId, INDETERMINATE, errorText(event.error)),
                  pending: null,
                }),
              },
              {
                target: "open",
                actions: assign({
                  result: ({ context, event }) => fail((context.pending as LaneInputItem).opId, errorCode(event.error), errorText(event.error)),
                  pending: null,
                }),
              },
            ],
          },
        },
        awaitingRow: {
          on: {
            "row.observed": { target: "open", actions: assign({ unobserved: null }) },
            // A quiet close answers busy (the input is unobserved); operator and force closes interrupt it and the exit row quotes it.
            "lane.close": { target: "#assistantLane.closing", actions: assign({ purpose: "operator", force: false, closeOp: ({ event }) => event.opId }) },
            "lane.rollover": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "rollover", force: false, closeOp: ({ event }) => event.opId, pending: ({ event }) => event.line }),
            },
            "lane.backout": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "backout", force: ({ event }) => event.force, closeOp: ({ event }) => event.opId }),
            },
            "lane.quiesce": { target: "#assistantLane.closing", actions: assign({ purpose: "quiesce", force: false, closeOp: ({ event }) => event.opId }) },
          },
        },
        hist: { type: "history" },
      },
    },
    closing: {
      invoke: {
        src: "close",
        input: ({ context }) => ({
          child: context.child as LaneChildRef,
          mode: context.force ? "force" : context.purpose === "operator" ? "operator" : "quiet",
          purpose: context.purpose as ClosePurpose,
        }),
        onDone: [
          {
            // Entered only from `open` or `awaitingRow` (no write in flight): history lands back there and never re-invokes a delivery.
            guard: ({ event }) => event.output.outcome === "busy",
            target: "ready.hist",
            actions: assign({
              lastClose: ({ event }) => event.output,
              result: ({ context, event }) => fail(context.closeOp as string, "busy", event.output.detail ?? "busy"),
              pending: null,
              purpose: null,
            }),
          },
          {
            // Backout goes on whatever the close found (the operator chose it, `force` included) once the child is
            // positively gone; a `stuck` child holds the lane below, child kept, and a later backout runs the ladder again.
            guard: ({ context, event }) => context.purpose === "backout" && event.output.outcome !== "stuck",
            target: "returning",
            actions: assign({ lastClose: ({ event }) => event.output, child: null, unobserved: null }),
          },
          {
            guard: ({ event }) => event.output.outcome === "clean" && !event.output.late,
            target: "#assistantLane.closed",
            actions: assign({ lastClose: ({ event }) => event.output, child: null, unobserved: null }),
          },
          {
            target: "held",
            actions: [
              assign({
                lastClose: ({ event }) => event.output,
                held: ({ event }) => `close ${event.output.outcome}${event.output.late ? " (late)" : ""}`,
                result: ({ context, event }) =>
                  fail(context.closeOp as string, "held", `close ${event.output.outcome}${event.output.late ? " (late)" : ""}`),
                child: ({ context, event }) => (event.output.outcome === "stuck" ? context.child : null),
                pending: null,
                purpose: null,
                rollover: false,
              }),
              "recordHeld",
            ],
          },
        ],
        onError: {
          target: "held",
          actions: [
            assign({
              held: ({ event }) => `close failed: ${errorText(event.error)}`,
              result: ({ context, event }) => fail(context.closeOp as string, "held", `close failed: ${errorText(event.error)}`),
              pending: null,
              purpose: null,
              rollover: false,
            }),
            "recordHeld",
          ],
        },
      },
    },
    /** A clean, not-late close: where it goes depends on why it closed. */
    closed: {
      always: [
        {
          guard: { type: "purposeIs", params: { purpose: "rollover" } },
          target: "starting",
          actions: assign({ rollover: true, purpose: null, result: ({ context }) => ok(context.closeOp as string, "rolled") }),
        },
        {
          guard: { type: "purposeIs", params: { purpose: "quiesce" } },
          target: "sealed",
          actions: assign({ purpose: null, result: ({ context }) => ok(context.closeOp as string, "sealed") }),
        },
        { target: "idle", actions: assign({ purpose: null, result: ({ context }) => ok(context.closeOp as string, "closed") }) },
      ],
    },
    held: {
      on: {
        "child.exited": { actions: assign({ child: null }) },
        "lane.backout": { target: "returning", actions: assign({ force: ({ event }) => event.force, closeOp: ({ event }) => event.opId }) },
        "lane.release": {
          guard: ({ context }) => context.child === null,
          target: "idle",
          actions: [assign({ held: null, result: ({ event }) => ok(event.opId, "released") }), "clearHeld"],
        },
        "lane.close": { actions: assign({ result: ({ context, event }) => fail(event.opId, "held", context.held ?? "held") }) },
        "lane.rollover": { actions: assign({ result: ({ context, event }) => fail(event.opId, "held", context.held ?? "held") }) },
        // A held lane with no child is quiet; one whose child outlived its close is not.
        "lane.quiesce": {
          actions: assign({
            result: ({ context, event }) =>
              context.child === null ? ok(event.opId, "held") : fail(event.opId, "busy", `held with its child still running (${context.held ?? "held"})`),
          }),
        },
      },
    },
    sealed: {
      on: {
        "quiesce.cancel": { target: "idle", actions: assign({ result: ({ event }) => ok(event.opId, "unsealed") }) },
        "lane.quiesce": { actions: assign({ result: ({ event }) => ok(event.opId, "sealed") }) },
        "lane.backout": { target: "returning", actions: assign({ force: ({ event }) => event.force, closeOp: ({ event }) => event.opId }) },
      },
    },
    returning: {
      invoke: {
        src: "returnToHerdr",
        input: ({ context }) => ({ child: context.child, force: context.force }),
        onDone: {
          target: "returned",
          actions: assign({ child: null, unobserved: null, result: ({ context, event }) => ok(context.closeOp as string, event.output) }),
        },
        onError: {
          target: "held",
          actions: [
            assign({
              held: ({ event }) => `backout failed: ${errorText(event.error)}`,
              result: ({ context, event }) => fail(context.closeOp as string, "internal", `backout failed: ${errorText(event.error)}`),
            }),
            "recordHeld",
          ],
        },
      },
    },
    returned: { type: "final" },
  },
});
