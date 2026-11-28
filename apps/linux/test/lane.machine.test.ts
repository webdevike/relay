// The managed lane machine (`src/assistant/lane.machine.ts`) with scripted actors: operations that
// are not allowed in a state are not transitions, and close results route where the plan says.
import { describe, expect, it } from "vitest";
import { type Actor, createActor, fromPromise } from "xstate";
import {
  type CloseInput,
  type DeliverInput,
  type DeliverOutput,
  type LaneChildRef,
  type LaneCloseResult,
  type LaneInputItem,
  laneMachine,
  type LaunchInput,
  type ReturnInput,
} from "../src/assistant/lane.machine";

const CHILD: LaneChildRef = { launchId: "L1", pid: 4242, launchDir: "/s/polaris/L1", startedAt: 1 };
const input = (opId: string, kind: "user" | "background" = "user"): LaneInputItem => ({ opId, text: opId, kind });

/** What `Promise.withResolvers` returns (the lib target here predates its global type). */
interface Resolvers<T> {
  readonly promise: Promise<T>;
  resolve(value: T): void;
  reject(reason: unknown): void;
}

/** Actors the test settles by hand: every invoke waits on a resolver the test holds. */
function harness(o: { held?: string | null } = {}) {
  const launches: Resolvers<LaneChildRef>[] = [];
  const deliveries: Resolvers<DeliverOutput>[] = [];
  const closes: { input: CloseInput; done: Resolvers<LaneCloseResult> }[] = [];
  const returns: { input: ReturnInput; done: Resolvers<string> }[] = [];
  const machine = laneMachine.provide({
    actors: {
      launch: fromPromise<LaneChildRef, LaunchInput>(() => {
        const p = Promise.withResolvers<LaneChildRef>();
        launches.push(p);
        return p.promise;
      }),
      deliver: fromPromise<DeliverOutput, DeliverInput>(() => {
        const p = Promise.withResolvers<DeliverOutput>();
        deliveries.push(p);
        return p.promise;
      }),
      close: fromPromise<LaneCloseResult, CloseInput>(({ input: closeInput }) => {
        const done = Promise.withResolvers<LaneCloseResult>();
        closes.push({ input: closeInput, done });
        return done.promise;
      }),
      returnToHerdr: fromPromise<string, ReturnInput>(({ input: returnInput }) => {
        const done = Promise.withResolvers<string>();
        returns.push({ input: returnInput, done });
        return done.promise;
      }),
    },
  });
  const actor: Actor<typeof machine> = createActor(machine, { input: { id: "polaris", title: "Polaris", held: o.held ?? null } });
  actor.start();
  const settle = () => new Promise<void>((resolve) => queueMicrotask(resolve)).then(() => Promise.resolve());
  return { actor, launches, deliveries, closes, returns, settle };
}

async function toReady(h: ReturnType<typeof harness>, landed = false): Promise<void> {
  h.actor.send({ type: "input.submit", input: input("i1") });
  h.launches[0]?.resolve(CHILD);
  await h.settle();
  h.deliveries[0]?.resolve({ landed });
  await h.settle();
}

describe("lane machine: what cannot happen", () => {
  it("starts held when its file says so, and takes no input there", () => {
    const h = harness({ held: "lane file unreadable" });
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("x") })).toBe(false);
    expect(h.actor.getSnapshot().can({ type: "lane.backout", opId: "b", force: false })).toBe(true);
  });

  it("takes no second input while starting, admitting or awaiting the first's row", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    expect(h.actor.getSnapshot().value).toBe("starting");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    expect(h.actor.getSnapshot().can({ type: "lane.rollover", opId: "r", line: input("line", "background") })).toBe(false);
    expect(h.actor.getSnapshot().can({ type: "lane.close", opId: "c" })).toBe(false);
    h.launches[0]?.resolve(CHILD);
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("admitting");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    h.deliveries[0]?.resolve({ landed: false });
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "awaitingRow" });
    expect(h.actor.getSnapshot().context.unobserved?.opId).toBe("i1");
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(false);
    h.actor.send({ type: "row.observed" });
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().can({ type: "input.submit", input: input("i2") })).toBe(true);
  });

  it("goes straight back to open when the input landed with its admission (builtin slash command)", async () => {
    const h = harness();
    await toReady(h, true);
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().context.unobserved).toBeNull();
  });

  it("takes no input, rollover or second close while closing", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send({ type: "lane.close", opId: "c1" });
    expect(h.actor.getSnapshot().value).toBe("closing");
    for (const event of [
      { type: "input.submit", input: input("x") } as const,
      { type: "lane.close", opId: "c2" } as const,
      { type: "lane.rollover", opId: "r", line: input("l", "background") } as const,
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
      await toReady(h, true);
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
    await toReady(h, false);
    h.actor.send({ type: "row.observed" });
    h.actor.send({ type: "lane.rollover", opId: "r1", line: input("line", "background") });
    expect(h.closes[0]?.input.mode).toBe("quiet");
    h.closes[0]?.done.resolve({ outcome: "busy", late: false, detail: "status working" });
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "open" });
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "r1", ok: false, code: "busy" });
    expect(h.actor.getSnapshot().context.pending).toBeNull();
  });

  it("a clean rollover close launches again with the line, stamped as a rollover", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send({ type: "lane.rollover", opId: "r1", line: input("line", "background") });
    h.closes[0]?.done.resolve({ outcome: "clean", late: false });
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("starting");
    expect(h.actor.getSnapshot().context).toMatchObject({ rollover: true, pending: { opId: "line" }, result: { opId: "r1", ok: true, value: "rolled" } });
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
    await toReady(h, false);
    h.actor.send({ type: "lane.backout", opId: "b", force: true });
    expect(h.closes[0]?.input).toMatchObject({ mode: "force", purpose: "backout" });
    h.closes[0]?.done.resolve({ outcome: "forced", late: true });
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("returning");
    h.returns[0]?.done.resolve("child forced; recap ok");
    await h.settle();
    expect(h.actor.getSnapshot().status).toBe("done");
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "b", ok: true, value: "child forced; recap ok" });
  });

  it("a failed return holds the lane and can be run again", async () => {
    const h = harness();
    h.actor.send({ type: "lane.backout", opId: "b1", force: false });
    h.returns[0]?.done.reject(new Error("disk full"));
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("held");
    expect(h.actor.getSnapshot().can({ type: "lane.backout", opId: "b2", force: true })).toBe(true);
  });

  it("the child exiting while awaiting a row returns the lane to idle with the input quoted", async () => {
    const h = harness();
    await toReady(h, false);
    h.actor.send({ type: "child.exited" });
    expect(h.actor.getSnapshot().value).toBe("idle");
    expect(h.actor.getSnapshot().context.child).toBeNull();
  });
});

describe("lane machine: an input being written is never interrupted or written twice", () => {
  it("takes no close, rollover, quiesce or backout while delivering; a busy close afterwards does not run the delivery again", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send({ type: "input.submit", input: input("effectful") });
    expect(h.actor.getSnapshot().value).toEqual({ ready: "delivering" });
    for (const event of [
      { type: "lane.close", opId: "c" } as const,
      { type: "lane.rollover", opId: "r", line: input("line", "background") } as const,
      { type: "lane.quiesce", opId: "q" } as const,
      { type: "lane.backout", opId: "b", force: true } as const,
    ])
      expect(h.actor.getSnapshot().can(event), event.type).toBe(false);
    h.deliveries[1]?.resolve({ landed: false });
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "awaitingRow" });
    h.actor.send({ type: "lane.quiesce", opId: "q" });
    h.closes[0]?.done.resolve({ outcome: "busy", late: false, detail: "an input is still waiting to land" });
    await h.settle();
    expect(h.actor.getSnapshot().value).toEqual({ ready: "awaitingRow" });
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "q", ok: false, code: "busy" });
    expect(h.deliveries).toHaveLength(2);
  });

  it("a busy rollover from awaitingRow drops its line, keeps the unobserved input and leaves the actor running", async () => {
    const h = harness();
    await toReady(h, false);
    h.actor.send({ type: "lane.rollover", opId: "r", line: input("line", "background") });
    h.closes[0]?.done.resolve({ outcome: "busy", late: false });
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.status).toBe("active");
    expect(snapshot.value).toEqual({ ready: "awaitingRow" });
    expect(snapshot.context).toMatchObject({ pending: null, unobserved: { opId: "i1" }, result: { opId: "r", code: "busy" } });
    expect(h.deliveries).toHaveLength(1);
  });

  it("an indeterminate delivery (written, unanswered) is answered as such and stays the one unobserved input", async () => {
    const h = harness();
    await toReady(h, true);
    h.actor.send({ type: "input.submit", input: input("maybe") });
    h.deliveries[1]?.reject(Object.assign(new Error("did not confirm in time"), { indeterminate: true }));
    await h.settle();
    const snapshot = h.actor.getSnapshot();
    expect(snapshot.value).toEqual({ ready: "awaitingRow" });
    expect(snapshot.context.result).toMatchObject({ opId: "maybe", ok: false, code: "indeterminate" });
    expect(snapshot.context.unobserved?.opId).toBe("maybe");
    expect(snapshot.can({ type: "input.submit", input: input("next") })).toBe(false);
  });

  it("the child exiting while the launch's input is written answers it indeterminate", async () => {
    const h = harness();
    h.actor.send({ type: "input.submit", input: input("i1") });
    h.launches[0]?.resolve(CHILD);
    await h.settle();
    expect(h.actor.getSnapshot().value).toBe("admitting");
    h.actor.send({ type: "child.exited" });
    expect(h.actor.getSnapshot().value).toBe("idle");
    expect(h.actor.getSnapshot().context.result).toMatchObject({ opId: "i1", ok: false, code: "indeterminate" });
  });
});

describe("lane machine: the lane is never handed back or freed with its child alive", () => {
  it("a backout whose close ends stuck holds with the child kept: no return, no release, no install seal", async () => {
    const h = harness();
    await toReady(h, true);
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
    h.launches[0]?.reject(Object.assign(new Error("could not start, and its omp did not stop"), { childStuck: true, child: CHILD }));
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
