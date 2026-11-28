// The managed lane machine (`src/assistant/lane.machine.ts`) with scripted actors: operations that
// are not allowed in a state are not transitions, and results route where the plan says.
import { describe, expect, it } from "vitest";
import { type Actor, createActor, fromPromise } from "xstate";
import {
  type CloseInput,
  type DeliverInput,
  type LaneChildRef,
  type LaneCloseResult,
  type LaneInputItem,
  laneMachine,
  type LaunchInput,
  type ReturnInput,
} from "../src/assistant/lane.machine";

const CHILD: LaneChildRef = { launchId: "L1", pid: 4242, launchDir: "/s/polaris/L1", startedAt: 1 };
const input = (opId: string, kind: LaneInputItem["kind"] = "user"): LaneInputItem => ({ opId, text: opId, kind, deadline: Number.POSITIVE_INFINITY });
const rollover = (opId: string) => ({ type: "lane.rollover", opId, line: input("line", "rollover"), deadline: 1_000 }) as const;
const indeterminate = () => Object.assign(new Error("did not confirm in time"), { indeterminate: true });

/** What `Promise.withResolvers` returns (the lib target here predates its global type). */
interface Resolvers<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

/** Actors the test settles by hand: every invoke waits on a resolver the test holds; actions are recorded. */
function harness(o: { held?: string | null } = {}) {
  const launches: { input: LaunchInput; done: Resolvers<LaneChildRef> }[] = [];
  const deliveries: { input: DeliverInput; done: Resolvers<undefined> }[] = [];
  const closes: { input: CloseInput; done: Resolvers<LaneCloseResult> }[] = [];
  const releases: Resolvers<undefined>[] = [];
  const returns: { input: ReturnInput; done: Resolvers<string> }[] = [];
  const exits: { quoted: string | null; closing: boolean }[] = [];
  const holds: string[] = [];
  const machine = laneMachine.provide({
    actors: {
      launch: fromPromise<LaneChildRef, LaunchInput>(({ input: launchInput }) => {
        const done = Promise.withResolvers<LaneChildRef>();
        launches.push({ input: launchInput, done });
        return done.promise;
      }),
      deliver: fromPromise<undefined, DeliverInput>(({ input: deliverInput }) => {
        const done = Promise.withResolvers<undefined>();
        deliveries.push({ input: deliverInput, done });
        return done.promise;
      }),
      close: fromPromise<LaneCloseResult, CloseInput>(({ input: closeInput }) => {
        const done = Promise.withResolvers<LaneCloseResult>();
        closes.push({ input: closeInput, done });
        return done.promise;
      }),
      release: fromPromise<undefined, { readonly id: string }>(() => {
        const done = Promise.withResolvers<undefined>();
        releases.push(done);
        return done.promise;
      }),
      returnToHerdr: fromPromise<string, ReturnInput>(({ input: returnInput }) => {
        const done = Promise.withResolvers<string>();
        returns.push({ input: returnInput, done });
        return done.promise;
      }),
    },
    actions: {
      showExit: ({ context, event }) => {
        exits.push({ quoted: (context.unobserved ?? context.pending)?.opId ?? null, closing: event.type !== "child.exited" });
      },
      recordHeld: ({ context }) => {
        holds.push(context.held ?? "held");
      },
    },
  });
  const actor: Actor<typeof machine> = createActor(machine, { input: { id: "polaris", title: "Polaris", held: o.held ?? null } });
  actor.start();
  const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve)).then(() => Promise.resolve());
  return { actor, launches, deliveries, closes, releases, returns, exits, holds, settle };
}

/** First input launches the child; omp admits it (or, `unconfirmed`, its admission is not seen). */
async function toReady(h: ReturnType<typeof harness>, unconfirmed = false): Promise<void> {
  h.actor.send({ type: "input.submit", input: input("i1") });
  h.launches[0]?.done.resolve(CHILD);
  await h.settle();
  if (unconfirmed) h.deliveries[0]?.done.reject(indeterminate());
  else h.deliveries[0]?.done.resolve(undefined);
  await h.settle();
}

describe("lane machine: what cannot happen", () => {
  it("starts held when its file says so, and takes no input there", () => {
    const h = harness({ held: "lane file unreadable" });
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("x") })).toBe(false);
    expect(h.actor.getSnapshot().can({ type: "lane.backout", opId: "b", force: false })).toBe(true);
  });

  it("takes no second input while starting, admitting, or while the first's admission is unconfirmed", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    expect(h.actor.getSnapshot().value).toBe("starting");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    expect(h.actor.getSnapshot().can(rollover("r"))).toBe(false);
    expect(h.actor.getSnapshot().can({ type: "lane.close", opId: "c" })).toBe(false);
    h.launches[0]?.done.resolve(CHILD);
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("admitting");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    h.deliveries[0]?.done.reject(indeterminate());
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "unconfirmed" });
    expect(h.actor.getSnapshot().context.unobserved?.opId).toBe("i1");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    h.actor.send({ type: "input.settled" });
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(true);
  });

  it("Sol B2 / Astra 6a: omp's admission is the input's receipt, so the next steer goes in during a running turn", async () => {
    const h = harness();
    await toReady(h);
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().context.unobserved).toBeNull();
    h.actor.send({ type: "input.submit", input: input("steer") });
    h.deliveries[1]?.done.resolve(undefined);
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "steer", ok: true, value: "admitted" });
  });

  it("takes no input, rollover or second close while closing", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send({ type: "lane.close", opId: "c1" });
    expect(h.actor.getSnapshot().value).toBe("closing");
    for (const event of [
      { type: "input.submit", input: input("x") } as const,
      { type: "lane.close", opId: "c2" } as const,
      rollover("r"),
      { type: "lane.quiesce", opId: "q" } as const,
    ])
      expect(h.actor.getSnapshot().can(event), event.type).toBe(false);
  });

  it("holds on any close that is not clean and not late, keeping a stuck child; release only once no child lives", async () => {
    for (const [result, keepsChild] of [
      [{ outcome: "exit_error", late: false }, false],
      [{ outcome: "forced", late: false }, false],
      [{ outcome: "clean", late: true }, false],
      [{ outcome: "stuck", late: false }, true],
    ] as const) {
      const h = harness();
      await toReady(h);
      h.actor.send({ type: "lane.close", opId: "c" });
      h.closes[0]?.done.resolve(result);
      await h.settle();
      const snapshot = h.actor.getSnapshot();
      expect(snapshot.value, JSON.stringify(result)).toBe("held");
      expect(snapshot.context.result).toMatchObject({ opId: "c", ok: false, code: "held" });
      expect(snapshot.context.child !== null).toBe(keepsChild);
      expect(snapshot.can({ type: "lane.release", opId: "rel" })).toBe(!keepsChild);
      expect(snapshot.can({ type: "input.submit", input: input("x") })).toBe(false);
    }
  });

  it("a busy quiet close changes nothing: back where it was, with the operation refused", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send(rollover("r1"));
    expect(h.closes[0]?.input).toMatchObject({ mode: "quiet", deadline: 1_000 });
    h.closes[0]?.done.resolve({ outcome: "busy", late: false, detail: "status working" });
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "r1", ok: false, code: "busy" });
    expect(h.actor.getSnapshot().context.pending).toBeNull();
  });
});

describe("lane machine: a rollover answers rolled only once its line was admitted (Sol B3 / Astra 8)", () => {
  it("a clean close launches again with the line, with no answer yet; `rolled` only after the line's admission", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send(rollover("r1"));
    h.closes[0]?.done.resolve({ outcome: "clean", late: false });
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("starting");
    // Past EOF the launch keeps its own step bounds: the op's deadline only decides when the job hears `pending`.
    expect(h.launches[1]?.input).toMatchObject({ rollover: true, deadline: null });
    expect(h.actor.getSnapshot().context.result?.opId).not.toBe("r1");
    h.launches[1]?.done.resolve(CHILD);
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("admitting");
    expect(h.actor.getSnapshot().context.result?.opId).not.toBe("r1");
    h.deliveries[1]?.done.resolve(undefined);
    await h.settle();
    expect(h.actor.getSnapshot().context.result).toEqual({ opId: "r1", ok: true, value: "rolled" });
  });

  it("from idle: a failed seed or launch answers failed (never rolled) and holds the lane", async () => {
    const h = harness();
    h.actor.send(rollover("r1"));
    expect(h.actor.getSnapshot().context.result).toBeNull();
    h.launches[0]?.done.reject(new Error("recap exit 3"));
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "r1", ok: false, code: "failed" });
    expect(h.holds).toHaveLength(1);
  });

  it("a line written but unanswered answers pending and stays the one unconfirmed input; a refused line answers failed", async () => {
    const pending = harness();
    pending.actor.send(rollover("r1"));
    pending.launches[0]?.done.resolve(CHILD);
    await pending.settle();
    pending.deliveries[0]?.done.reject(indeterminate());
    await pending.settle();
    expect(pending.actor.getSnapshot().value).toEqual({ ready: "unconfirmed" });
    expect(pending.actor.getSnapshot().context.result).toMatchObject({ opId: "r1", ok: false, code: "pending" });

    const refused = harness();
    refused.actor.send(rollover("r1"));
    refused.launches[0]?.done.resolve(CHILD);
    await refused.settle();
    refused.deliveries[0]?.done.reject(new Error("omp refused it"));
    await refused.settle();
    expect(refused.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(refused.actor.getSnapshot().context.result).toMatchObject({ opId: "r1", ok: false, code: "failed" });
  });
});

describe("lane machine: backout from every state", () => {
  it("from idle, starting, held and sealed goes straight to returning", async () => {
    const idle = harness();
    idle.actor.send({ type: "lane.backout", opId: "b", force: false });
    expect(idle.actor.getSnapshot().value).toBe("returning");

    const starting = harness();
    starting.actor.send({ type: "input.submit", input: input("i1") });
    starting.actor.send({ type: "lane.backout", opId: "b", force: false });
    expect(starting.actor.getSnapshot().value).toBe("returning");
    expect(starting.actor.getSnapshot().context.result).toMatchObject({ opId: "i1", ok: false });

    const held = harness({ held: "close forced" });
    held.actor.send({ type: "lane.backout", opId: "b", force: false });
    expect(held.actor.getSnapshot().value).toBe("returning");

    const sealed = harness();
    sealed.actor.send({ type: "lane.quiesce", opId: "q" });
    expect(sealed.actor.getSnapshot().value).toBe("sealed");
    sealed.actor.send({ type: "lane.backout", opId: "b", force: false });
    expect(sealed.actor.getSnapshot().value).toBe("returning");
  });

  it("from ready closes first: force closes by force and returns whatever the close found", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send({ type: "lane.backout", opId: "b", force: true });
    expect(h.closes[0]?.input).toMatchObject({ mode: "force", purpose: "backout" });
    h.closes[0]?.done.resolve({ outcome: "forced", late: true });
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("returning");
    h.returns[0]?.done.resolve("child forced; recapped");
    await h.settle();
    expect(h.actor.getSnapshot().status).toBe("done");
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "b", ok: true, value: "child forced; recapped" });
  });

  it("a failed return holds the lane and can be run again", async () => {
    const h = harness();
    h.actor.send({ type: "lane.backout", opId: "b1", force: false });
    h.returns[0]?.done.reject(new Error("disk full"));
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.holds).toEqual(["backout failed: disk full"]);
    expect(h.actor.getSnapshot().can({ type: "lane.backout", opId: "b2", force: true })).toBe(true);
  });

  it("Sol SF: a backout without --force that finds the held child still running answers busy, the hold unchanged and not re-recorded", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    h.launches[0]?.done.reject(Object.assign(new Error("could not start, and its omp did not stop"), { childStuck: true, child: CHILD }));
    await h.settle();
    const held = h.actor.getSnapshot().context.held;
    h.actor.send({ type: "lane.backout", opId: "b", force: false });
    h.returns[0]?.done.reject(Object.assign(new Error("still runs; use --force"), { stillRunning: true }));
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.value).toBe("held");
    expect(snapshot.context.held).toBe(held);
    expect(snapshot.context.child).toEqual(CHILD);
    expect(snapshot.context.result).toMatchObject({ opId: "b", ok: false, code: "busy" });
    expect(h.holds).toHaveLength(1);
  });

  it("the child exiting while its input is unconfirmed returns the lane to idle with the input quoted", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send({ type: "child.exited" });
    expect(h.actor.getSnapshot().value).toBe("idle");
    expect(h.actor.getSnapshot().context.child).toBeNull();
    expect(h.exits).toEqual([{ quoted: "i1", closing: false }]);
  });
});

describe("lane machine: a close that cuts an unconfirmed input shows its recovery row (Sol B2 / Astra 6b)", () => {
  it("operator, forced backout and clean closes all report the unconfirmed input before dropping it", async () => {
    for (const [event, result] of [
      [{ type: "lane.close", opId: "c" }, { outcome: "clean", late: false }],
      [{ type: "lane.backout", opId: "b", force: true }, { outcome: "forced", late: false }],
      [{ type: "lane.close", opId: "c" }, { outcome: "exit_error", late: false }],
    ] as const) {
      const h = harness();
      await toReady(h, true);
      h.actor.send(event);
      h.closes[0]?.done.resolve(result);
      await h.settle();
      expect(h.exits, JSON.stringify(result)).toEqual([{ quoted: "i1", closing: true }]);
      expect(h.actor.getSnapshot().context.unobserved).toBeNull();
    }
  });
});

describe("lane machine: an input being written is never interrupted or written twice", () => {
  it("takes no close, rollover, quiesce or backout while delivering; a busy close afterwards does not run the delivery again", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send({ type: "input.submit", input: input("effectful") });
    expect(h.actor.getSnapshot().value).toEqual({ ready: "delivering" });
    for (const event of [
      { type: "lane.close", opId: "c" } as const,
      rollover("r"),
      { type: "lane.quiesce", opId: "q" } as const,
      { type: "lane.backout", opId: "b", force: true } as const,
    ])
      expect(h.actor.getSnapshot().can(event), event.type).toBe(false);
    h.deliveries[1]?.done.reject(indeterminate());
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "unconfirmed" });
    h.actor.send({ type: "lane.quiesce", opId: "q" });
    h.closes[0]?.done.resolve({ outcome: "busy", late: false, detail: "an input is still unconfirmed" });
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "unconfirmed" });
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "q", ok: false, code: "busy" });
    expect(h.deliveries).toHaveLength(2);
  });

  it("a busy rollover from unconfirmed drops its line, keeps the unconfirmed input and leaves the actor running", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send(rollover("r"));
    h.closes[0]?.done.resolve({ outcome: "busy", late: false });
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.status).toBe("active");
    expect(snapshot.value).toEqual({ ready: "unconfirmed" });
    expect(snapshot.context).toMatchObject({ pending: null, unobserved: { opId: "i1" }, result: { opId: "r", code: "busy" } });
    expect(h.deliveries).toHaveLength(1);
  });

  it("an indeterminate delivery (written, unanswered) is answered as such and stays the one unconfirmed input", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send({ type: "input.submit", input: input("maybe") });
    h.deliveries[1]?.done.reject(indeterminate());
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.value).toEqual({ ready: "unconfirmed" });
    expect(snapshot.context.result).toMatchObject({ opId: "maybe", ok: false, code: "indeterminate" });
    expect(snapshot.context.unobserved?.opId).toBe("maybe");
    expect(snapshot.can({ type: "input.submit", input: input("next") })).toBe(false);
  });

  it("the child exiting while the launch's input is written answers it indeterminate", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    h.launches[0]?.done.resolve(CHILD);
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("admitting");
    h.actor.send({ type: "child.exited" });
    expect(h.actor.getSnapshot().value).toBe("idle");
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "i1", ok: false, code: "indeterminate" });
  });
});

describe("lane machine: lane-file writes are fallible and hold only that lane (Astra 4)", () => {
  it("a launch whose lane-file write failed holds the lane: no relaunch", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    h.launches[0]?.done.reject(Object.assign(new Error("ENOSPC: no space left on device"), { persistFailed: true }));
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "i1", ok: false });
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    expect(h.launches).toHaveLength(1);
  });

  it("a failed write while a child runs lets it run, and holds the lane once it exits", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send({ type: "persist.failed", reason: "lane file does not name its transcript" });
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(true);
    h.actor.send({ type: "child.exited" });
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i3") })).toBe(false);
  });

  it("a release whose write fails stays held and answers persist_failed", async () => {
    const h = harness({ held: "close exit_error" });
    h.actor.send({ type: "lane.release", opId: "rel" });
    expect(h.actor.getSnapshot().value).toBe("releasing");
    h.releases[0]?.reject(new Error("EACCES"));
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().context).toMatchObject({ held: "close exit_error", result: { opId: "rel", ok: false, code: "persist_failed" } });
    h.actor.send({ type: "lane.release", opId: "rel2" });
    h.releases[1]?.resolve(undefined);
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("idle");
    expect(h.actor.getSnapshot().context).toMatchObject({ held: null, result: { opId: "rel2", ok: true, value: "released" } });
  });
});

describe("lane machine: the phone's /new", () => {
  it("closes the running child (operator mode) and launches a fresh one with no input; from idle it just launches", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send({ type: "lane.new", opId: "n1", deadline: 5_000 });
    expect(h.closes[0]?.input).toMatchObject({ mode: "operator", purpose: "new" });
    h.closes[0]?.done.resolve({ outcome: "clean", late: false });
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("starting");
    expect(h.launches[1]?.input).toMatchObject({ rollover: false, deadline: 5_000 });
    h.launches[1]?.done.resolve(CHILD);
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().context.result).toEqual({ opId: "n1", ok: true, value: "new" });
    expect(h.deliveries).toHaveLength(1);

    const idle = harness();
    idle.actor.send({ type: "lane.new", opId: "n", deadline: 5_000 });
    expect(idle.actor.getSnapshot().value).toBe("starting");
  });
});

describe("lane machine: the lane is never handed back or freed with its child alive", () => {
  it("a backout whose close ends stuck holds with the child kept: no return, no release, no install seal", async () => {
    const h = harness();
    await toReady(h);
    h.actor.send({ type: "lane.backout", opId: "b", force: true });
    h.closes[0]?.done.resolve({ outcome: "stuck", late: false });
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.value).toBe("held");
    expect(h.returns).toHaveLength(0);
    expect(snapshot.context.child).toEqual(CHILD);
    expect(snapshot.context.result).toMatchObject({ opId: "b", ok: false });
    expect(snapshot.can({ type: "lane.release", opId: "rel" })).toBe(false);
    h.actor.send({ type: "lane.quiesce", opId: "q" });
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "q", ok: false, code: "busy" });
    // Once it exits, release is possible and a backout goes straight to the return.
    h.actor.send({ type: "child.exited" });
    expect(h.actor.getSnapshot().can({ type: "lane.release", opId: "rel" })).toBe(true);
    h.actor.send({ type: "lane.backout", opId: "b2", force: false });
    expect(h.actor.getSnapshot().value).toBe("returning");
  });

  it("a launch whose child did not stop holds with that child kept, and never launches over it", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    h.launches[0]?.done.reject(Object.assign(new Error("could not start, and its omp did not stop"), { childStuck: true, child: CHILD }));
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.value).toBe("held");
    expect(snapshot.context.child).toEqual(CHILD);
    expect(snapshot.context.result).toMatchObject({ opId: "i1", ok: false });
    expect(snapshot.can({ type: "input.submit", input: input("i2") })).toBe(false);
    expect(snapshot.can({ type: "lane.release", opId: "rel" })).toBe(false);
    expect(h.launches).toHaveLength(1);
  });
});
