// One managed assistant lane: the assistant runs as the host's own `omp --mode rpc-ui` child, a new
// session every launch (pure: xstate and types only). The runtime (`lane.ts`) provides the actors
// that seed, spawn and prime a child, deliver one input over omp RPC, close it, clear a hold and hand
// the lane back to herdr. Every lane operation is an event carrying an `opId`; its outcome lands in
// `context.result` with that id, so a caller waits for its own answer and nothing else.
//
//   idle -> starting -> admitting -> ready.{open, delivering, unconfirmed} -> closing -> idle | starting | held | sealed | returning
//   held -> releasing -> idle | held
//   any of idle, starting, ready.open, ready.unconfirmed, held, sealed -> returning -> returned (a herdr lane again)
//
// What it rules out: a second launch while one runs; a second input while omp's admission of the
// last one is unknown (`unconfirmed` takes no `input.submit`: the one-unobserved-input bound); input
// while closing, sealed, held or returning; any close, rollover, quiesce or backout while an input is
// being written (`admitting`, `ready.delivering`: the write cannot be taken back, so they wait for its
// answer); a routine close that was not clean counting as one; handing the lane back while the own
// child may still run (`stuck` holds the lane with the child kept); launching again after the lane
// file could not be written (`persist.failed` holds the lane once its child is gone); a rollover
// answered `rolled` before omp admitted its prime and its line.

import { assign, fromPromise, setup } from "xstate";
import type { SlashDecision } from "./lane-slash";

/** The live child as the machine knows it; the runtime keeps the process handle under `launchId`. */
export interface LaneChildRef {
  readonly launchId: string;
  readonly pid: number;
  readonly launchDir: string;
  readonly startedAt: number;
}

/**
 * One input for omp. `user`: Isaac's turn or an answer follow-up; while one is unfinished (no
 * `prompt_result` yet) the runtime refuses the next before anything is written (contract 5: one
 * unfinished user input, never steered in behind it). `background`: a job line (`/assistant/say`), never
 * queued behind work: omp must be settled, also right after a cold launch (it never steers behind the
 * prime). `rollover`: the rollover's own trigger line, the one input that steers in right behind the prime.
 */
export interface LaneInputItem {
  readonly opId: string;
  readonly text: string;
  readonly kind: "user" | "background" | "rollover";
  /** Monotonic ms (the runtime's clock): past it the input is refused instead of written. */
  readonly deadline: number;
  readonly images?: readonly { readonly mimeType: string; readonly data: string }[];
  /** A phone slash command already classified (`lane-slash.ts`): a rewritten prompt or a native RPC command. */
  readonly decision?: Extract<SlashDecision, { kind: "prompt" | "rpc" }>;
}

export type CloseOutcome = "clean" | "exit_error" | "forced" | "stuck" | "busy";

export interface LaneCloseResult {
  readonly outcome: CloseOutcome;
  /** The transcript grew past the pre-close cursor with more than omp's exit marker: something may have run. */
  readonly late: boolean;
  readonly detail?: string;
}

/** `new`: the phone's `/new`, a managed close then a fresh seeded launch with no input. */
export type ClosePurpose = "operator" | "rollover" | "backout" | "quiesce" | "new";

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
  /** The one input written to omp whose admission was not seen (`IndeterminateAck`). */
  readonly unobserved: LaneInputItem | null;
  readonly held: string | null;
  readonly purpose: ClosePurpose | null;
  /** The lane operation (close, rollover, /new, backout, quiesce, release) whose answer is due. */
  readonly closeOp: string | null;
  readonly force: boolean;
  /** Monotonic deadline of the operation under way: bounds a quiet check and, for a turn, the whole launch. Null: step bounds only. */
  readonly deadline: number | null;
  /** Set by a rollover: the launch's answer is the rollover's (`closeOp`), `rolled` only once its line was admitted. */
  readonly rollover: boolean;
  readonly lastClose: LaneCloseResult | null;
  readonly result: LaneResult | null;
}

export type LaneEvent =
  | { readonly type: "input.submit"; readonly input: LaneInputItem }
  /** omp accounted for the unobserved input: a late admission or local completion, its `prompt_result`, or a definite late refusal. */
  | { readonly type: "input.settled" }
  | { readonly type: "child.exited" }
  /** The lane file could not be written: the lane stops launching (held once no child runs). */
  | { readonly type: "persist.failed"; readonly reason: string }
  | { readonly type: "lane.close"; readonly opId: string }
  /** The phone's `/new`: `deadline` bounds the fresh launch, as a turn's does. */
  | { readonly type: "lane.new"; readonly opId: string; readonly deadline: number }
  | { readonly type: "lane.rollover"; readonly opId: string; readonly line: LaneInputItem; readonly deadline: number }
  | { readonly type: "lane.backout"; readonly opId: string; readonly force: boolean }
  | { readonly type: "lane.quiesce"; readonly opId: string }
  | { readonly type: "quiesce.cancel"; readonly opId: string }
  | { readonly type: "lane.release"; readonly opId: string };

export interface LaunchInput {
  readonly id: string;
  readonly rollover: boolean;
  /** The trigger's deadline (a turn's): every launch step fits inside it. Null: each step has its own bound. */
  readonly deadline: number | null;
}
export interface DeliverInput {
  readonly child: LaneChildRef;
  readonly input: LaneInputItem;
}
export interface CloseInput {
  readonly child: LaneChildRef;
  readonly mode: "quiet" | "operator" | "force";
  readonly purpose: ClosePurpose;
  /** A quiet check must finish before it; past it the close answers busy with nothing done. */
  readonly deadline: number | null;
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
const flagged = (error: unknown, flag: "indeterminate" | "childStuck" | "persistFailed" | "stillRunning"): boolean =>
  typeof error === "object" && error !== null && flag in error && (error as Record<string, unknown>)[flag] === true;
/**
 * The input's line was written to omp but no answer came (`IndeterminateAck`): omp may have taken
 * it. It stays the lane's one unobserved input until omp's own late answer for that request id or
 * the child's exit; the sender is told to check the thread, never to send again blindly.
 */
const indeterminate = (error: unknown): boolean => flagged(error, "indeterminate");
/** A lane result the provider turns into `IndeterminateAck`. */
export const INDETERMINATE = "indeterminate";

/** Who waits on a launch or its first input: the rollover or `/new` that started it, else the input's sender. */
const answerTo = (context: LaneContext): string | null => (context.rollover || context.pending === null ? context.closeOp : context.pending.opId);

/** A launch that failed: a rollover answers `failed` (the job counts it, never as done); an input gets the launch's own code. */
const launchFailed = (context: LaneContext, error: unknown): LaneResult | null => {
  const opId = answerTo(context);
  if (opId === null) return null;
  return context.rollover ? fail(opId, "failed", `rollover launch failed: ${errorText(error)}`) : fail(opId, errorCode(error), errorText(error));
};

export const laneMachine = setup({
  types: {
    input: {} as LaneInput,
    context: {} as LaneContext,
    events: {} as LaneEvent,
  },
  actors: {
    /** Seeds the recap, spawns a fresh-session child, accepts its hello, writes the lane file, sends the prime. */
    launch: fromPromise<LaneChildRef, LaunchInput>(() => Promise.reject(new Error("launch not provided"))),
    /**
     * Sends one input as an omp RPC `prompt` (steering behind a running turn) or a classified native
     * command; resolves once omp admitted it (its response), rejects `indeterminate` when the line
     * was written and no answer came, else with a refusal (nothing was taken).
     */
    deliver: fromPromise<undefined, DeliverInput>(() => Promise.reject(new Error("deliver not provided"))),
    /** Quiet check (quiet mode), EOF, the exit ladder and the late check. */
    close: fromPromise<LaneCloseResult, CloseInput>(() => Promise.reject(new Error("close not provided"))),
    /** Clears `held` in the lane file; rejects when the file cannot be written (the lane stays held). */
    release: fromPromise<undefined, { readonly id: string }>(() => Promise.reject(new Error("release not provided"))),
    /** Joins a launch in flight, sees the own child gone (`force` may stop it), recaps, writes the herdr record, renames the lane file. */
    returnToHerdr: fromPromise<string, ReturnInput>(() => Promise.reject(new Error("returnToHerdr not provided"))),
  },
  actions: {
    /**
     * The child stopped (`child.exited`) or was closed (a close's result): a visible row, quoting the
     * input it had not confirmed and naming its pictures, with "check what completed before sending it
     * again". After a close, only when there is something to report (an unconfirmed or unfinished input).
     */
    showExit: () => undefined,
    /** The lane stopped launching: the operator alert and the lane file's `held` (a failed write is alerted, never thrown). */
    recordHeld: () => undefined,
  },
  guards: {
    purposeIs: ({ context }, params: { purpose: ClosePurpose }) => context.purpose === params.purpose,
    isHeld: ({ context }) => context.held !== null,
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
    deadline: null,
    rollover: false,
    lastClose: null,
    result: null,
  }),
  initial: "boot",
  on: {
    // Wherever the lane is, a lane file it could not write stops the next launch; `idle` turns it into `held`.
    "persist.failed": { actions: assign({ held: ({ context, event }) => context.held ?? event.reason }) },
  },
  states: {
    boot: { always: [{ guard: "isHeld", target: "held" }, { target: "idle" }] },
    idle: {
      always: { guard: "isHeld", target: "held" },
      on: {
        "input.submit": {
          target: "starting",
          actions: assign({ pending: ({ event }) => event.input, rollover: false, deadline: ({ event }) => event.input.deadline }),
        },
        "lane.rollover": {
          target: "starting",
          actions: assign({ pending: ({ event }) => event.line, rollover: true, closeOp: ({ event }) => event.opId, deadline: null }),
        },
        "lane.new": {
          target: "starting",
          actions: assign({ pending: null, rollover: false, closeOp: ({ event }) => event.opId, deadline: ({ event }) => event.deadline }),
        },
        "lane.close": { actions: assign({ result: ({ event }) => ok(event.opId, "no_child") }) },
        "lane.backout": { target: "returning", actions: assign({ force: ({ event }) => event.force, closeOp: ({ event }) => event.opId }) },
        "lane.quiesce": { target: "sealed", actions: assign({ result: ({ event }) => ok(event.opId, "sealed") }) },
      },
    },
    starting: {
      invoke: {
        src: "launch",
        input: ({ context }) => ({ id: context.id, rollover: context.rollover, deadline: context.deadline }),
        onDone: [
          {
            // `/new`: a fresh child with no input of its own.
            guard: ({ context }) => context.pending === null,
            target: "ready.open",
            actions: assign({ child: ({ event }) => event.output, result: ({ context }) => ok(context.closeOp as string, "new") }),
          },
          { target: "admitting", actions: assign({ child: ({ event }) => event.output }) },
        ],
        onError: [
          {
            // The launch failed and its child outlived the cleanup (`ChildStuck`): no relaunch over it; the lane holds until a backout sees it gone.
            guard: ({ event }) => flagged(event.error, "childStuck"),
            target: "held",
            actions: [
              assign({
                held: ({ event }) => `launch failed and its child did not stop: ${errorText(event.error)}`,
                // The child that did not stop: held keeps it, so release and the install seal refuse until it exits.
                child: ({ event }) => {
                  const error = event.error;
                  return typeof error === "object" && error !== null && "child" in error ? (error.child as LaneChildRef) : null;
                },
                result: ({ context, event }) => launchFailed(context, event.error),
                pending: null,
                rollover: false,
              }),
              "recordHeld",
            ],
          },
          {
            // The lane file could not be written (`PersistFailed`): the lane stops launching; owner and marker stay as they are.
            guard: ({ event }) => flagged(event.error, "persistFailed"),
            target: "held",
            actions: [
              assign({
                held: ({ event }) => `lane file not written: ${errorText(event.error)}`,
                result: ({ context, event }) => launchFailed(context, event.error),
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
                result: ({ context, event }) => launchFailed(context, event.error),
                pending: null,
                rollover: false,
              }),
              "recordHeld",
            ],
          },
          {
            target: "idle",
            actions: assign({ result: ({ context, event }) => launchFailed(context, event.error), pending: null }),
          },
        ],
      },
      on: {
        "lane.backout": {
          target: "returning",
          actions: assign({
            force: ({ event }) => event.force,
            closeOp: ({ event }) => event.opId,
            result: ({ context }) => {
              const opId = answerTo(context);
              return opId === null ? null : fail(opId, context.rollover ? "failed" : "agent_launch_failed", `${context.title} is switching back; nothing was sent`);
            },
            pending: null,
            rollover: false,
          }),
        },
      },
    },
    admitting: {
      invoke: {
        src: "deliver",
        input: ({ context }) => ({ child: context.child as LaneChildRef, input: context.pending as LaneInputItem }),
        onDone: {
          target: "ready.open",
          actions: assign({
            // A rollover is `rolled` here and only here: its prime and its line were both admitted.
            result: ({ context }) => (context.rollover ? ok(context.closeOp as string, "rolled") : ok((context.pending as LaneInputItem).opId, "admitted")),
            pending: null,
            rollover: false,
          }),
        },
        onError: [
          {
            guard: ({ event }) => indeterminate(event.error),
            target: "ready.unconfirmed",
            actions: assign({
              unobserved: ({ context }) => context.pending,
              result: ({ context, event }) =>
                context.rollover
                  ? fail(context.closeOp as string, "pending", `rollover line written, its admission not seen yet: ${errorText(event.error)}`)
                  : fail((context.pending as LaneInputItem).opId, INDETERMINATE, errorText(event.error)),
              pending: null,
              rollover: false,
            }),
          },
          {
            target: "ready.open",
            actions: assign({
              result: ({ context, event }) =>
                context.rollover
                  ? fail(context.closeOp as string, "failed", `rollover line refused: ${errorText(event.error)}`)
                  : fail((context.pending as LaneInputItem).opId, errorCode(event.error), errorText(event.error)),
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
                context.rollover
                  ? fail(context.closeOp as string, "failed", `${context.title} stopped while taking the rollover line`)
                  : fail((context.pending as LaneInputItem).opId, INDETERMINATE, `${context.title} stopped while taking it; check what completed before sending it again`),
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
                  : fail(context.pending.opId, INDETERMINATE, `${context.title} stopped while taking it; check what completed before sending it again`),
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
            "lane.close": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "operator", force: false, closeOp: ({ event }) => event.opId, deadline: null }),
            },
            "lane.new": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "new", force: false, closeOp: ({ event }) => event.opId, deadline: ({ event }) => event.deadline }),
            },
            "lane.rollover": {
              target: "#assistantLane.closing",
              actions: assign({
                purpose: "rollover",
                force: false,
                closeOp: ({ event }) => event.opId,
                pending: ({ event }) => event.line,
                deadline: ({ event }) => event.deadline,
              }),
            },
            "lane.backout": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "backout", force: ({ event }) => event.force, closeOp: ({ event }) => event.opId, deadline: null }),
            },
            "lane.quiesce": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "quiesce", force: false, closeOp: ({ event }) => event.opId, deadline: null }),
            },
          },
        },
        delivering: {
          invoke: {
            src: "deliver",
            input: ({ context }) => ({ child: context.child as LaneChildRef, input: context.pending as LaneInputItem }),
            onDone: {
              target: "open",
              actions: assign({ result: ({ context }) => ok((context.pending as LaneInputItem).opId, "admitted"), pending: null }),
            },
            onError: [
              {
                guard: ({ event }) => indeterminate(event.error),
                target: "unconfirmed",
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
        unconfirmed: {
          on: {
            "input.settled": { target: "open", actions: assign({ unobserved: null }) },
            // A quiet close answers busy (the input is unconfirmed); operator and force closes interrupt it and the exit row quotes it.
            "lane.close": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "operator", force: false, closeOp: ({ event }) => event.opId, deadline: null }),
            },
            "lane.new": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "new", force: false, closeOp: ({ event }) => event.opId, deadline: ({ event }) => event.deadline }),
            },
            "lane.rollover": {
              target: "#assistantLane.closing",
              actions: assign({
                purpose: "rollover",
                force: false,
                closeOp: ({ event }) => event.opId,
                pending: ({ event }) => event.line,
                deadline: ({ event }) => event.deadline,
              }),
            },
            "lane.backout": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "backout", force: ({ event }) => event.force, closeOp: ({ event }) => event.opId, deadline: null }),
            },
            "lane.quiesce": {
              target: "#assistantLane.closing",
              actions: assign({ purpose: "quiesce", force: false, closeOp: ({ event }) => event.opId, deadline: null }),
            },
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
          mode: context.force ? "force" : context.purpose === "operator" || context.purpose === "new" ? "operator" : "quiet",
          purpose: context.purpose as ClosePurpose,
          deadline: context.deadline,
        }),
        onDone: [
          {
            // Entered only from `open` or `unconfirmed` (no write in flight): history lands back there and never re-invokes a delivery.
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
            actions: [
              assign({ lastClose: ({ event }) => event.output }),
              "showExit",
              assign({ child: null, unobserved: null }),
            ],
          },
          {
            guard: ({ event }) => event.output.outcome === "clean" && !event.output.late,
            target: "#assistantLane.closed",
            actions: [
              assign({ lastClose: ({ event }) => event.output }),
              "showExit",
              assign({ child: null, unobserved: null }),
            ],
          },
          {
            target: "held",
            actions: [
              assign({
                lastClose: ({ event }) => event.output,
                held: ({ event }) => `close ${event.output.outcome}${event.output.late ? " (late)" : ""}`,
                result: ({ context, event }) =>
                  fail(context.closeOp as string, "held", `close ${event.output.outcome}${event.output.late ? " (late)" : ""}`),
                pending: null,
                purpose: null,
                rollover: false,
              }),
              "showExit",
              assign({ child: ({ context, event }) => (event.output.outcome === "stuck" ? context.child : null), unobserved: null }),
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
            "showExit",
            assign({ unobserved: null }),
            "recordHeld",
          ],
        },
      },
    },
    /** A clean, not-late close: where it goes depends on why it closed. */
    closed: {
      always: [
        {
          // The lane file could not be written meanwhile: no launch.
          guard: "isHeld",
          target: "held",
          actions: assign({ purpose: null, pending: null, result: ({ context }) => fail(context.closeOp as string, "held", context.held ?? "held") }),
        },
        // Past EOF (the point of no return) each launch step keeps its own bound: the op's deadline only decides when the job hears `pending`.
        { guard: { type: "purposeIs", params: { purpose: "rollover" } }, target: "starting", actions: assign({ rollover: true, purpose: null, deadline: null }) },
        { guard: { type: "purposeIs", params: { purpose: "new" } }, target: "starting", actions: assign({ rollover: false, pending: null, purpose: null }) },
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
        "lane.release": { guard: ({ context }) => context.child === null, target: "releasing", actions: assign({ closeOp: ({ event }) => event.opId }) },
        "lane.close": { actions: assign({ result: ({ context, event }) => fail(event.opId, "held", context.held ?? "held") }) },
        "lane.new": { actions: assign({ result: ({ context, event }) => fail(event.opId, "held", context.held ?? "held") }) },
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
    /** Clearing `held` in the lane file; the lane is released only once that write landed. */
    releasing: {
      invoke: {
        src: "release",
        input: ({ context }) => ({ id: context.id }),
        onDone: { target: "idle", actions: assign({ held: null, result: ({ context }) => ok(context.closeOp as string, "released") }) },
        onError: {
          target: "held",
          actions: assign({ result: ({ context, event }) => fail(context.closeOp as string, "persist_failed", `lane file not written: ${errorText(event.error)}`) }),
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
        onError: [
          {
            // A backout without --force found the own child still running: nothing was stopped or written; the hold stands.
            guard: ({ event }) => flagged(event.error, "stillRunning"),
            target: "held",
            actions: assign({ result: ({ context, event }) => fail(context.closeOp as string, "busy", errorText(event.error)) }),
          },
          {
            target: "held",
            actions: [
              assign({
                held: ({ event }) => `backout failed: ${errorText(event.error)}`,
                result: ({ context, event }) => fail(context.closeOp as string, "internal", `backout failed: ${errorText(event.error)}`),
              }),
              "recordHeld",
            ],
          },
        ],
      },
    },
    returned: { type: "final" },
  },
});
