/**
 * Following the newest row of an inverted transcript (XState v5). At offset 0 the inverted list
 * grows upward from the newest row, so `following` just pins it there as content arrives. Only a
 * reader's gesture suspends that: a drag (or the flick after it) is `reading.moving` and decides
 * from the offset where it ends, near the bottom (follow again) or away (`reading.still`).
 *
 * The scroll-to-bottom button animates home (`returning`). Its end is normally a momentum-end
 * event, but an animated scroll that does not move (already at 0) sends none, so `returning`
 * also gives up waiting after a deadline and follows anyway. A jump to an older row (a reply's
 * quote, an ask badge) is the screen scrolling for the reader: it stops following there.
 *
 * Effects are named actions `useInvertedChatScroll` provides: `followNewest` (pin to 0 on the
 * next frame, if still following) and `scrollHome` (to 0, animated or not).
 */
import { assign, setup, type SnapshotFrom } from "xstate";

/** Within this many points of the newest row counts as at the bottom. */
export const BOTTOM_THRESHOLD = 24;
/** Longest an animated scroll home may take before following resumes without its end event. */
export const RETURN_TIMEOUT_MS = 600;

export interface ChatFollowContext {
  /** The newest row is in view; the screen hides its scroll-to-bottom button and anchors nothing. */
  near: boolean;
}

export type ChatFollowEvent =
  | { type: "follow.dragStart" }
  | { type: "follow.dragEnd"; offset: number }
  | { type: "follow.momentumStart" }
  | { type: "follow.momentumEnd"; offset: number }
  | { type: "follow.scroll"; offset: number }
  /** Rows arrived or grew. */
  | { type: "follow.contentChanged" }
  | { type: "follow.toBottom"; animated: boolean }
  /** The screen scrolls to an older row for the reader (`useInvertedChatScroll` `jumpTo`). */
  | { type: "follow.jump" };

export const chatFollowMachine = setup({
  types: {
    context: {} as ChatFollowContext,
    events: {} as ChatFollowEvent,
    input: {} as { initialOffset: number },
  },
  actions: {
    // Supplied by `useInvertedChatScroll`; nothing to do without a list.
    followNewest: () => undefined,
    scrollHome: () => undefined,
    atBottom: assign({ near: true }),
    leftBottom: assign({ near: false }),
    trackOffset: assign({
      near: ({ context, event }) => ("offset" in event ? event.offset <= BOTTOM_THRESHOLD : context.near),
    }),
  },
  guards: {
    startsNear: ({ context }) => context.near,
    nearBottom: ({ event }) => "offset" in event && event.offset <= BOTTOM_THRESHOLD,
    animated: ({ event }) => event.type === "follow.toBottom" && event.animated,
  },
  delays: {
    RETURN_TIMEOUT: RETURN_TIMEOUT_MS,
  },
}).createMachine({
  id: "chatFollow",
  context: ({ input }) => ({ near: input.initialOffset <= BOTTOM_THRESHOLD }),
  on: {
    "follow.toBottom": [
      { guard: "animated", target: ".returning", actions: "scrollHome" },
      { target: ".following", actions: "scrollHome" },
    ],
    "follow.jump": { target: ".reading.still", actions: "leftBottom" },
  },
  initial: "restoring",
  states: {
    /** Back on a thread: follow if it was left at the bottom, else keep the reader's place. */
    restoring: {
      always: [{ guard: "startsNear", target: "following" }, { target: "reading" }],
    },
    following: {
      entry: "atBottom",
      on: {
        "follow.contentChanged": { actions: "followNewest" },
        "follow.dragStart": "reading.moving",
        "follow.momentumStart": "reading.moving",
      },
    },
    reading: {
      initial: "still",
      states: {
        /** A finger or the flick after it; native anchoring never moves the offset here. */
        moving: {
          on: {
            "follow.scroll": { actions: "trackOffset" },
            "follow.dragEnd": [
              { guard: "nearBottom", target: "#chatFollow.following" },
              { target: "still", actions: "trackOffset" },
            ],
            "follow.momentumEnd": [
              { guard: "nearBottom", target: "#chatFollow.following", actions: "followNewest" },
              { target: "still", actions: "trackOffset" },
            ],
          },
        },
        still: {
          on: {
            "follow.dragStart": "moving",
            "follow.momentumStart": "moving",
          },
        },
      },
    },
    /** Animating home; rows that arrive meanwhile wait for the landing. */
    returning: {
      entry: "atBottom",
      after: { RETURN_TIMEOUT: { target: "following", actions: "followNewest" } },
      on: {
        "follow.momentumEnd": { target: "following", actions: "followNewest" },
        "follow.dragStart": "reading.moving",
      },
    },
  },
});

export type ChatFollowSnapshot = SnapshotFrom<typeof chatFollowMachine>;

/** The newest row is out of view: the screen shows its scroll-to-bottom button and anchors the reader's rows. */
export function awayFromBottom(snapshot: ChatFollowSnapshot): boolean {
  return !snapshot.context.near;
}
