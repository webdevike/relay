/**
 * The live (GPT-Live) call on this phone, mirrored from the native engine (modules/live-call):
 * it runs natively, also with no JS (the Action Button), so this store only follows its `state`
 * events and `current()`. A call that ends cleanly, or hands over to the legacy call (`fallback`),
 * is cleared at once; one that ends on an error stays until its screen is closed. `failure` is a
 * legacy call that a fallback could not start, shown on that assistant's thread.
 *
 * `view`: how the call shows. `bar` is the slim call bar above the composer of the thread being
 * talked to (the thread stays visible and scrolls as replies and widgets land), `full` the
 * full-screen call. A call the thread's Call button started (`expectBar`) opens as the bar; one the
 * Action Button, lock screen or Shortcuts started opens full screen. Either can switch any time.
 */
import { create } from "zustand";
import type { LiveCallSnapshot } from "../../modules/live-call";

export interface LiveCallFailure {
  readonly agent: string;
  readonly message: string;
}

export type LiveCallView = "bar" | "full";

export interface LiveCallStore {
  call: LiveCallSnapshot | null;
  failure: LiveCallFailure | null;
  view: LiveCallView;
  /** The assistant whose thread's Call button is starting a live call: that call opens as the bar. */
  barFor: string | null;
  apply: (snapshot: LiveCallSnapshot | null) => void;
  dismiss: () => void;
  setFailure: (failure: LiveCallFailure | null) => void;
  expectBar: (agent: string | null) => void;
  setView: (view: LiveCallView) => void;
}

/** What the store holds after the engine reports `snapshot` (null: no call running). */
export function nextLiveCall(previous: LiveCallSnapshot | null, snapshot: LiveCallSnapshot | null): LiveCallSnapshot | null {
  if (snapshot === null) return previous?.state === "ended" ? previous : null;
  if (snapshot.state !== "ended") return snapshot;
  // A late `ended` from a call already replaced by a newer one.
  if (previous !== null && previous.callId !== snapshot.callId && previous.state !== "ended") return previous;
  return snapshot.fallback || snapshot.error === undefined ? null : snapshot;
}

/** How a call shows once the store holds `next` after `previous`: a new call picks its view, a running one keeps it. */
export function nextLiveCallView(
  previous: LiveCallSnapshot | null,
  next: LiveCallSnapshot | null,
  view: LiveCallView,
  barFor: string | null,
): { view: LiveCallView; barFor: string | null } {
  if (next === null || previous?.callId === next.callId) return { view, barFor };
  return { view: barFor === next.agent ? "bar" : "full", barFor: null };
}

export const useLiveCallStore = create<LiveCallStore>((set) => ({
  call: null,
  failure: null,
  view: "full",
  barFor: null,
  apply: (snapshot) => {
    set((store) => {
      const call = nextLiveCall(store.call, snapshot);
      return { call, ...nextLiveCallView(store.call, call, store.view, store.barFor) };
    });
  },
  dismiss: () => {
    set({ call: null });
  },
  setFailure: (failure) => {
    set({ failure });
  },
  expectBar: (agent) => {
    set({ barFor: agent });
  },
  setView: (view) => {
    set({ view });
  },
}));

/** Whether a live call is up (not ended). */
export function liveCallIsUp(): boolean {
  const call = useLiveCallStore.getState().call;
  return call !== null && call.state !== "ended";
}
