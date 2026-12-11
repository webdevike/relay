import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { Image, Keyboard, KeyboardAvoidingView, Pressable, StyleSheet, View } from "react-native";
import { Gesture, GestureDetector } from "react-native-gesture-handler";
import { SymbolView } from "expo-symbols";
import { useFocusEffect, useRouter } from "expo-router";
import { SafeAreaView } from "react-native-safe-area-context";
import Animated, {
  useAnimatedReaction,
  useAnimatedStyle,
  useSharedValue,
  withTiming,
  type EntryExitAnimationFunction,
} from "react-native-reanimated";
import { MAX_ASK_ANSWER, answerText, messageGist, sessionReactionThread, type AgentSession } from "@relay/protocol";
import { questionCardState, typeAnswer, type QuestionCardState, type QuestionCardStep } from "@evaos/chat-core/question-card";
import { Text } from "@/ui/Text";
import { Banner } from "@/ui/Banner";
import { EmptyState } from "@/ui/EmptyState";
import { Cutout, CUTOUT_GAP } from "@/ui/Cutout";
import { NotchedSurface, type Notch } from "@/ui/NotchedSurface";
import { CardUndoToast } from "@/ui/CardUndoToast";
import { IconButton } from "@/ui/IconButton";
import { useCoversContent } from "@/ui/covering";
import { ReplyPreview } from "@/ui/ReplyPreview";
import { motion, spacing, useColors } from "@/theme";
import { LAUNCH_ECHO, subagentsOf, useAgentsStore } from "@/state/agents";
import { agentTitle, useAssistantStore } from "@/state/assistant";
import { useConnectionStore } from "@/state/connection";
import { useSettingsStore } from "@/state/settings";
import { draftKey, useThreadDraft } from "@/state/drafts";
import { requestAgentOptions, sendCommand, subscribeAgent, unsubscribeAgent } from "@/connection";
import { DictationButton } from "@/dictation/DictationButton";
import { ActionCarousel, type CarouselAction } from "@/agents/ActionCarousel";
import { ListeningOrb } from "@/dictation/ListeningOrb";
import { SkillWheel, WHEEL_EXTENT } from "@/dictation/SkillWheel";
import {
  LAUNCH_PROFILE,
  pushDictationTarget,
  setLaunchListener,
  setLaunchThinkingLevel,
} from "@/dictation/deliver";
import { dictationActor } from "@/dictation/actor";
import { useDictation } from "@/dictation/useDictation";
import { AgentCard, AgentHeader } from "@/agents/AgentCard";
import { AgentScrubber, TRACK_HEIGHT } from "@/agents/AgentScrubber";
import { AgentSettingsSheet } from "@/agents/AgentSettingsSheet";
import { TypedReply } from "@/agents/TypedReply";
import { SessionWidgetActions } from "@/agents/WidgetActions";
import { QuestionCard } from "@/agents/QuestionCard";
import { formAnswers, formQuestions, formTitle } from "@/agents/askForm";
import { usePendingAsk } from "@/agents/usePendingAsk";
import { SessionApprovalCard } from "@/agents/SessionApprovalCard";
import { HabitGate } from "@/gate/HabitGate";
import { useGateStore } from "@/state/gate";
import { type ActionWheelEntry } from "@/agents/ActionWheel";
import { useActionWheel } from "@/agents/useActionWheel";
import { SubagentsSheet } from "@/agents/SubagentsSheet";
import { SessionActivity } from "@/agents/SessionActivity";
import { useSentCommand } from "@/agents/useSentCommand";
import { BubbleMenuProvider } from "@/agents/BubbleMenu";
import { tapHaptic } from "@/lib/haptics";
import { copyText, readClipboardImage, readClipboardText } from "@/lib/clipboard";
import { warn } from "@/connection/log";

const MIC_SIZE = 60;
const CARD_RADIUS = 28;
/** The armed-skill notch on the seam between the header and the chat. */
const NOTCH_HEIGHT = 32;
/** The bites the surfaces take: the element plus the ring of screen background around it. */
const PILL_NOTCH_HEIGHT = NOTCH_HEIGHT + CUTOUT_GAP * 2;
/** How far inside the chat card's top edge the pill sits while typing (the header is folded away). */
const PILL_INSET = spacing.sm;
const MIC_NOTCH_SIZE = MIC_SIZE + CUTOUT_GAP * 2;
/** The image pill's thumbnail, standing where the skill pill has its mic glyph. */
const CHIP_SIZE = 20;
/** Tallest the ask form's card body grows over the transcript before it scrolls. */
const ASK_BODY_MAX = 320;

const wheelEntries: ActionWheelEntry[] = [
  { key: "copy", label: "Copy", symbol: "doc.on.doc" },
  { key: "paste", label: "Paste", symbol: "doc.on.clipboard" },
];
/** How far the outgoing/incoming card content travels sideways during a session switch. */
const SLIDE_PX = 28;
/** Room the mic needs above the scrubber track; the panel's fixed height keeps the seam math static. */
const PANEL_TOP = MIC_SIZE / 2 + CUTOUT_GAP + spacing.md;
const PANEL_HEIGHT = PANEL_TOP + TRACK_HEIGHT + spacing.md + 16 + spacing.lg;
const START_SIZE = 36;
const SUBAGENTS_SIZE = 44;
const SUBAGENTS_NOTCH_SIZE = SUBAGENTS_SIZE + CUTOUT_GAP * 2;
/** Centre of the subagents button, right of the mic's centre: clear of the mic's notch by a real gap. */
const SUBAGENTS_OFFSET = MIC_NOTCH_SIZE / 2 + spacing.xxl + SUBAGENTS_NOTCH_SIZE / 2;
/** A launched omp normally registers within a few seconds; past this the spinner is a lie. */
const LAUNCH_TIMEOUT_MS = 20_000;

const slideIn =
  (direction: number): EntryExitAnimationFunction =>
  () => {
    "worklet";
    return {
      initialValues: { opacity: 0, transform: [{ translateX: SLIDE_PX * direction }] },
      animations: {
        opacity: withTiming(1, { duration: motion.duration.base }),
        transform: [{ translateX: withTiming(0, { duration: motion.duration.base }) }],
      },
    };
  };

const slideOut =
  (direction: number): EntryExitAnimationFunction =>
  () => {
    "worklet";
    return {
      initialValues: { opacity: 1, transform: [{ translateX: 0 }] },
      animations: {
        opacity: withTiming(0, { duration: motion.duration.fast }),
        transform: [
          { translateX: withTiming(-SLIDE_PX * direction, { duration: motion.duration.fast }) },
        ],
      },
    };
  };

export interface AgentScreenProps {
  /** Inbox: the session a tapped notification asked for (`?sessionId=`); it wins until the user scrubs elsewhere. */
  linkedId?: string;
  /**
   * Drill-in: show exactly this session (a subagent opened from its parent's chips) with no
   * scrubber or launcher; the panel offers the way back instead.
   */
  pinnedId?: string;
}

/**
 * Every top-level coding-agent session on the host, one at a time: a card shows the focused
 * session, the scrubber below picks which one, and the mic on the seam dictates into it. A
 * session's subagents ride along as chips under its header; tapping one pushes this same screen
 * pinned to that subagent.
 */
export function AgentScreen({ linkedId, pinnedId }: AgentScreenProps) {
  const colors = useColors();
  const router = useRouter();
  const order = useAgentsStore((state) => state.order);
  const sessions = useAgentsStore((state) => state.sessions);
  const orderRef = useRef(order);
  orderRef.current = order;
  const conversations = useAgentsStore((state) => state.conversations);
  const connected = useConnectionStore((state) => state.status === "connected");
  const pinned = pinnedId !== undefined;

  // Selection sticks to a session id, not a slot, so re-sorting never silently changes the focus.
  const [pickedId, setPickedId] = useState<string | null>(linkedId ?? null);
  useEffect(() => {
    if (linkedId !== undefined) setPickedId(linkedId);
  }, [linkedId]);
  const selectedId = pinned
    ? pinnedId
    : pickedId !== null && order.includes(pickedId)
      ? pickedId
      : order[0];
  // Cleared on the phone: hidden at once, whether or not the session's bridge can drop them.
  const [cleared, setCleared] = useState<ReadonlySet<string>>(new Set());
  const subagents = useMemo(
    () =>
      selectedId === undefined
        ? []
        : subagentsOf(sessions, selectedId).filter((s) => !cleared.has(s.id)),
    [sessions, selectedId, cleared],
  );
  const [subagentsOpen, setSubagentsOpen] = useState(false);
  // Same gesture system as the mic beside it, so the seam's pan handlers never swallow the tap.
  const subagentsTap = useMemo(
    () =>
      Gesture.Tap()
        .runOnJS(true)
        .onEnd((_event, success) => {
          if (!success) return;
          tapHaptic();
          setSubagentsOpen(true);
        }),
    [],
  );
  const parent = pinned ? sessions[sessions[pinnedId]?.parentId ?? ""] : undefined;
  // A session an assistant started (auto-work) leads back to that assistant's thread, where it is listed.
  const owner = pinned && parent === undefined ? sessions[pinnedId]?.owner : undefined;
  const ownerTitle = useAssistantStore((state) =>
    owner === undefined ? null : agentTitle(state.agents, owner),
  );
  const backTitle = parent?.title ?? ownerTitle ?? "Parent session";
  const index = selectedId === undefined ? -1 : order.indexOf(selectedId);
  const lastIndex = useRef(index);
  const direction = index >= lastIndex.current ? 1 : -1;
  lastIndex.current = index;
  // The store orders manual sessions ahead of job runs; the boundary is where the jobs section starts.
  const jobsFrom = order.findIndex((id) => sessions[id]?.kind === "job");
  const manualCount = jobsFrom === -1 ? order.length : jobsFrom;

  // Starting a session from a dictation: the new screen shows the words at once, as the first
  // message of a stand-in session, until the real one registers and takes over; the words' bubble
  // (the store's launch echo) moves to it and stays until its transcript carries the turn. A
  // launch that fails keeps the stand-in, its bubble marked, until the next launch or a scrub.
  const [launchPrompt, setLaunchPrompt] = useState<string | null>(null);
  const launchedAt = useRef(0);
  // Starting a session: ack means the terminal opened; the session itself arrives as a delta a
  // few seconds later, and whichever id is new at that point becomes the focus. A launch with
  // words shows them immediately; the host hands them to omp as its first turn.
  const [launching, setLaunching] = useState(false);
  const pending = useMemo<AgentSession | undefined>(
    () =>
      launchPrompt === null
        ? undefined
        : {
            id: LAUNCH_ECHO,
            provider: "omp",
            title: "New session",
            projectPath: "",
            status: launching ? "working" : "ended",
            statusDetail: launching ? "starting omp" : "didn't start",
            lastActivity: launchPrompt,
            lastActivityAt: launchedAt.current,
            canRespond: false,
          },
    [launchPrompt, launching],
  );
  const session = pending ?? (selectedId === undefined ? undefined : sessions[selectedId]);
  const messages =
    pending !== undefined
      ? []
      : selectedId === undefined
        ? undefined
        : conversations[selectedId]?.messages;
  // Words sent from this phone that the transcript does not carry yet.
  const echoKey = pending !== undefined ? LAUNCH_ECHO : selectedId;
  const echoes = useAgentsStore((state) =>
    echoKey === undefined ? undefined : state.echoes[echoKey],
  );
  // A slash command sent from here that the session has not answered yet.
  const sent = useSentCommand(pending === undefined ? selectedId : undefined);
  // The session's skills and commands: the typed reply's "/" menu always has them; the wheel only
  // when it is on (without it the button gets none, so the swipe left does nothing).
  const commands = useAgentsStore((state) =>
    selectedId === undefined ? undefined : state.options[selectedId]?.skills,
  );
  const wheelEnabled = useSettingsStore((state) => state.skillWheelEnabled);
  const skills = wheelEnabled ? commands : undefined;
  // The multiple-choice prompt the focused session is blocked on, if any; the host replays it on
  // subscribe, so it survives a reconnect or a scrub away and back.
  const { ask: pendingAsk, answer: answerAsk, cancel: cancelAsk } = usePendingAsk(selectedId);
  // The tool call it is blocked on, if any (replayed on subscribe like the ask). Destructive calls
  // need Face ID on this phone; see `SessionApprovalCard`.
  const pendingApproval = useAgentsStore((state) =>
    selectedId === undefined ? undefined : state.approvals[selectedId],
  );
  const gateLocked = useGateStore((state) => state.gate?.locked === true);
  // The approval, ask or habit-gate card floats over the transcript.
  useCoversContent(
    (session !== undefined &&
      ((selectedId !== undefined && pendingApproval !== undefined) || pendingAsk !== undefined)) ||
      gateLocked,
  );
  const pendingAskId = pendingAsk?.id;
  // The ask form's card keeps its page state here: the typed reply under it is its "Other" answer.
  const formQs = useMemo(() => (pendingAsk === undefined ? [] : formQuestions(pendingAsk)), [pendingAsk]);
  const [form, setForm] = useState<{ id: string; state: QuestionCardState } | null>(null);
  const formState = pendingAsk === undefined ? null : form?.id === pendingAsk.id ? form.state : questionCardState(formQs);
  const formShown = session !== undefined && pendingAsk !== undefined && !(selectedId !== undefined && pendingApproval !== undefined);
  const stepForm = (step: QuestionCardStep): void => {
    if (pendingAsk === undefined) return;
    setForm({ id: pendingAsk.id, state: step.state });
    if (step.send) answerAsk(formAnswers(pendingAsk, step.state));
  };

  // Subscriptions live on the socket: re-subscribe whenever focus or the connection changes.
  useFocusEffect(
    useCallback(() => {
      if (!connected || selectedId === undefined) return;
      subscribeAgent(selectedId);
      // The skill wheel needs the session's skills before the first hold; the settings sheet
      // shares the same answer.
      requestAgentOptions(selectedId);
      return () => {
        unsubscribeAgent(selectedId);
      };
    }, [selectedId, connected]),
  );

  // Releases only this screen's entry on blur, so a thread whose focus landed first keeps its own.
  useFocusEffect(
    useCallback(() => {
      if (selectedId === undefined) return;
      return pushDictationTarget({
        kind: "agent",
        sessionId: selectedId,
        ...(pendingAskId === undefined ? {} : { pendingAskId }),
      });
    }, [selectedId, pendingAskId]),
  );

  const [launchError, setLaunchError] = useState<string | null>(null);
  const knownIds = useRef(new Set(order));
  useEffect(() => {
    const fresh = order.filter((id) => !knownIds.current.has(id));
    knownIds.current = new Set(order);
    if (launching && fresh[0] !== undefined) {
      useAgentsStore.getState().adoptLaunch(fresh[0]);
      setPickedId(fresh[0]);
      setLaunching(false);
      setLaunchPrompt(null);
    }
  }, [order, launching]);
  /** The launch failed: the error shows, and so does the stand-in while it holds words to mark. */
  const failLaunch = useCallback((message: string): void => {
    const agents = useAgentsStore.getState();
    agents.failEcho(LAUNCH_ECHO, message);
    if (agents.echoes[LAUNCH_ECHO] === undefined) setLaunchPrompt(null);
    setLaunching(false);
    setLaunchError(message);
  }, []);
  useEffect(() => {
    if (!launching) return;
    const timer = setTimeout(() => {
      failLaunch("The new session never showed up.");
    }, LAUNCH_TIMEOUT_MS);
    return () => {
      clearTimeout(timer);
    };
  }, [launching, failLaunch]);
  /** Marks a launch as in flight and shows it; `prompt` is the dictation the session starts with. */
  const beginLaunch = useCallback((prompt: string | null): void => {
    setLaunchError(null);
    launchedAt.current = Date.now();
    useAgentsStore.getState().noteLaunch(prompt ?? "", launchedAt.current);
    setLaunchPrompt(prompt);
    setLaunching(true);
  }, []);
  // A failed launch's stand-in gives way to the session the scrubber picks.
  const failedLaunch = useRef(false);
  failedLaunch.current = launchPrompt !== null && !launching;
  const onScrub = useCallback((next: number) => {
    if (failedLaunch.current) {
      useAgentsStore.getState().clearLaunch();
      setLaunchPrompt(null);
      setLaunchError(null);
    }
    const id = orderRef.current[next];
    if (id !== undefined) setPickedId(id);
  }, []);
  const startSession = (): void => {
    beginLaunch(null);
    const level = useSettingsStore.getState().defaultThinkingLevel;
    sendCommand({
      kind: "agent.start",
      profile: LAUNCH_PROFILE,
      ...(level.length > 0 ? { thinkingLevel: level } : {}),
    }).catch((error: unknown) => {
      failLaunch(error instanceof Error ? error.message : "Couldn't start a session.");
    });
  };
  // The dictation actor sends the `agent.start` itself; this puts the words on screen first and
  // marks them if the host refuses the launch.
  // A drill-in never starts sessions: the flick up stays a plain send there.
  useFocusEffect(
    useCallback(() => {
      if (pinned) return;
      setLaunchListener((prompt, delivery) => {
        beginLaunch(prompt);
        delivery.catch((error: unknown) => {
          failLaunch(
            error instanceof Error && error.message !== ""
              ? error.message
              : "Couldn't start a session.",
          );
        });
      });
      return () => {
        setLaunchListener(null);
      };
    }, [beginLaunch, failLaunch, pinned]),
  );

  const defaultThinkingLevel = useSettingsStore((state) => state.defaultThinkingLevel);
  useEffect(() => {
    setLaunchThinkingLevel(defaultThinkingLevel);
  }, [defaultThinkingLevel]);

  const canRespond = session?.canRespond === true;

  // Typing instead of speaking: the header folds away so the chat keeps its room above the
  // keyboard, the seam loses its action, and the panel becomes the field. The draft outlives the
  // mode, the screen and the app (kept per session in the drafts store); only a send clears it.
  const [typing, setTyping] = useState(false);
  const [draft, setDraft] = useThreadDraft(draftKey("session", selectedId ?? "new"));
  // The seam carousel: the mic first, a swipe left brings the keyboard, and around again. The
  // position outlives typing mode so the keyboard is one tap away the next time.
  const [action, setAction] = useState(0);
  const seamActions = useMemo<CarouselAction[]>(
    () => [
      {
        key: "mic",
        ownsSwipes: true,
        render: (turn) => (
          <DictationButton
            size={MIC_SIZE}
            backgroundColor={colors.surface}
            {...(skills === undefined ? {} : { skills })}
            launches={!pinned && connected && !launching}
            onTurn={turn}
          />
        ),
      },
      {
        key: "keyboard",
        render: () => (
          <IconButton
            symbol="keyboard"
            size={MIC_SIZE}
            tintColor={colors.textMuted}
            backgroundColor={colors.surface}
            onPress={() => {
              setTyping(true);
            }}
          />
        ),
      },
    ],
    [skills, connected, launching, colors, pinned],
  );
  useEffect(() => {
    if (!canRespond) setTyping(false);
  }, [canRespond]);
  // Swiping the keyboard away is leaving typing mode, same as the mic button. Only a keyboard that
  // showed counts: a hide with none shown (a hardware keyboard, the bubble menu's dismiss) is no swipe.
  useEffect(() => {
    if (!typing) return;
    let shown = false;
    const show = Keyboard.addListener("keyboardDidShow", () => {
      shown = true;
    });
    const hide = Keyboard.addListener("keyboardWillHide", () => {
      if (shown) setTyping(false);
    });
    return () => {
      show.remove();
      hide.remove();
    };
  }, [typing]);
  const collapse = useSharedValue(0);
  useEffect(() => {
    collapse.value = withTiming(typing ? 1 : 0, { duration: motion.duration.base });
  }, [typing, collapse]);
  // Reply from a bubble's menu: that message is the reply target of this session's typed reply (its
  // preview above the field); the next send quotes it as `[answer to: "<its question>"] words`.
  const [replyTo, setReplyTo] = useState<{ session: string; quote: string } | null>(null);
  const replyQuote = replyTo !== null && replyTo.session === selectedId ? replyTo.quote : null;
  const sendTyped = (): void => {
    // The ask form's card is open: the words answer its shown page, nothing goes to the chat.
    if (formShown && formState !== null) {
      const words = draft.trim().slice(0, MAX_ASK_ANSWER);
      if (words === "") return;
      stepForm(typeAnswer(formQs, formState, words));
      setDraft("");
      return;
    }
    const text = replyQuote === null ? draft : answerText(draft, replyQuote, true);
    dictationActor.send({ type: "typed", text });
    setDraft("");
    setReplyTo(null);
  };
  /** Reply from a bubble's menu: the message becomes the typed reply's target, which opens focused. */
  const replyWith = useCallback(
    (_key: string, text: string) => {
      if (selectedId === undefined) return;
      setReplyTo({ session: selectedId, quote: messageGist(text) });
      setTyping(true);
    },
    [selectedId],
  );
  const [settingsFor, setSettingsFor] = useState<string | null>(null);
  const onHold = useCallback((slot: number) => {
    const id = orderRef.current[slot];
    if (id !== undefined) setSettingsFor(id);
  }, []);

  const { skill: armed, images, pasted, phase } = useDictation();
  const [headerHeight, setHeaderHeight] = useState(0);
  const [chatHeight, setChatHeight] = useState(0);
  const [chatWidth, setChatWidth] = useState(0);
  // The header slides up by its own height and the chat grows into the gap; the seam pill rides
  // along so it stays on the chat's top edge.
  const headerStyle = useAnimatedStyle(() => ({
    marginTop: -headerHeight * collapse.value,
    opacity: 1 - collapse.value,
  }));
  // Typing folds the header away, which would leave the pill straddling the screen's top edge
  // under the status bar; it rides down inside the chat card instead, and the card's bite follows.
  const pillStyle = useAnimatedStyle(() => ({
    top:
      (1 - collapse.value) * (headerHeight + spacing.sm / 2 - NOTCH_HEIGHT / 2 - CUTOUT_GAP) +
      collapse.value * (spacing.sm + PILL_INSET),
  }));

  // Holding still on the chat opens the action wheel under the finger; the wheel draws in the
  // stack's coordinates, so the chat card's offset (below the header) is mirrored for the worklets.
  const chatTop = useSharedValue(0);
  useAnimatedReaction(
    () => headerHeight * (1 - collapse.value) + spacing.sm,
    (top) => {
      chatTop.value = top;
    },
  );
  const selectedRef = useRef(selectedId);
  selectedRef.current = selectedId;
  const onWheelSelect = useCallback((key: string) => {
    const sessionId = selectedRef.current;
    if (sessionId === undefined) return;
    if (key === "copy") {
      const messages = useAgentsStore.getState().conversations[sessionId]?.messages ?? [];
      let last: string | undefined;
      for (let i = messages.length - 1; i >= 0 && last === undefined; i -= 1) {
        const message = messages[i];
        if (message?.role === "assistant" && message.text !== "") last = message.text;
      }
      if (last === undefined) return;
      tapHaptic();
      void copyText(last);
      return;
    }
    // Paste: an image or text attaches to the next send.
    void (async () => {
      const image = await readClipboardImage();
      if (image !== null) {
        tapHaptic();
        dictationActor.send({ type: "attach", image });
        return;
      }
      const text = await readClipboardText();
      if (text === null) return;
      tapHaptic();
      dictationActor.send({ type: "attachText", text });
    })().catch((error: unknown) => {
      warn("agents", "paste failed", error);
    });
  }, []);
  const { gesture: chatGesture, wheel } = useActionWheel({
    entries: wheelEntries,
    onSelect: onWheelSelect,
    offsetY: chatTop,
  });

  const notchShown = (armed !== null || images.length > 0 || pasted !== null) && headerHeight > 0;
  // The seam pill and the action carousel bite into the surfaces they straddle; `cy` is in each
  // surface's own coordinates (the pill center sits half the card gap below the header, the
  // carousel half the gap below the chat card). The Cutout overlays still paint the gap ring over
  // scrolled content. While typing the seam is empty and the panel is unbroken.
  const pillWidth = notchShown ? notchWidth(armed, images.length, pasted) + CUTOUT_GAP * 2 : 0;
  const seamShown = canRespond && !typing;
  const headerNotches = useMemo<Notch[]>(
    () =>
      pillWidth === 0
        ? []
        : [{ cy: headerHeight + spacing.sm / 2, width: pillWidth, height: PILL_NOTCH_HEIGHT }],
    [pillWidth, headerHeight],
  );
  const subagentsShown = !pinned && subagents.length > 0 && chatWidth > 0;
  const seamNotches = useCallback(
    (cy: number): Notch[] => [
      { cy, width: MIC_NOTCH_SIZE, height: MIC_NOTCH_SIZE },
      ...(subagentsShown
        ? [
            {
              cx: chatWidth / 2 + SUBAGENTS_OFFSET,
              cy,
              width: SUBAGENTS_NOTCH_SIZE,
              height: SUBAGENTS_NOTCH_SIZE,
            },
          ]
        : []),
    ],
    [subagentsShown, chatWidth],
  );
  const chatNotches = useMemo<Notch[]>(() => {
    const pillCy = typing ? PILL_INSET + PILL_NOTCH_HEIGHT / 2 : -spacing.sm / 2;
    const notches: Notch[] =
      pillWidth === 0 ? [] : [{ cy: pillCy, width: pillWidth, height: PILL_NOTCH_HEIGHT }];
    if (seamShown) notches.push(...seamNotches(chatHeight + spacing.sm / 2));
    return notches;
  }, [pillWidth, seamShown, seamNotches, chatHeight, typing]);
  const panelNotches = useMemo<Notch[]>(
    () => (seamShown ? seamNotches(-spacing.sm / 2) : []),
    [seamShown, seamNotches],
  );

  const screen = (
    <SafeAreaView style={[styles.root, { backgroundColor: colors.bg }]} edges={["top", "bottom"]}>
      <KeyboardAvoidingView
        style={[styles.root, { backgroundColor: colors.bg }]}
        behavior="padding"
      >
        <View style={styles.stack}>
          {session === undefined ? (
            <View
              style={[
                styles.card,
                { borderColor: colors.hairline, backgroundColor: colors.surface },
                styles.chat,
              ]}
            >
              <EmptyState
                symbol="tray"
                title={pinned ? "Subagent is gone" : "No agent sessions"}
                body={
                  pinned
                    ? "Its parent session ended or dropped it from the list."
                    : connected
                      ? "Start one here, or open omp on your host."
                      : "Sessions show up here while omp is running on your host."
                }
                {...(pinned
                  ? {
                      actionLabel: "Back",
                      onAction: () => {
                        router.back();
                      },
                    }
                  : connected && !launching
                    ? { actionLabel: "Start a session", onAction: startSession }
                    : {})}
              />
            </View>
          ) : (
            <Animated.View
              key={session.id}
              style={StyleSheet.absoluteFill}
              entering={slideIn(direction)}
              exiting={slideOut(direction)}
            >
              <Animated.View style={headerStyle}>
                <NotchedSurface
                  color={colors.surfaceRaised}
                  radius={CARD_RADIUS}
                  notches={headerNotches}
                  onLayout={(event) => {
                    setHeaderHeight(event.nativeEvent.layout.height);
                  }}
                >
                  <AgentHeader session={session} />
                </NotchedSurface>
              </Animated.View>
              <GestureDetector gesture={chatGesture}>
                <NotchedSurface
                  color={colors.surface}
                  radius={CARD_RADIUS}
                  notches={chatNotches}
                  style={styles.chat}
                  onLayout={(event) => {
                    setChatHeight(event.nativeEvent.layout.height);
                    setChatWidth(event.nativeEvent.layout.width);
                  }}
                >
                  {/* Reply buttons and inputs in the transcript answer this session; none while it's still launching. */}
                  <SessionWidgetActions sessionId={pending === undefined ? selectedId : undefined}>
                    <AgentCard
                      sessionId={pending === undefined ? selectedId : LAUNCH_ECHO}
                      messages={messages}
                      connected={connected}
                      status={session.status}
                      activity={session.statusDetail}
                      {...(pending === undefined ? {} : { activityLabel: "Starting omp" })}
                      sent={sent}
                      echoes={echoes}
                      thread={
                        session === undefined || pending !== undefined
                          ? null
                          : sessionReactionThread(session)
                      }
                    />
                  </SessionWidgetActions>
                  <SessionActivity
                    session={session}
                    sent={sent}
                    bottomInset={
                      seamShown ? MIC_NOTCH_SIZE / 2 - spacing.sm / 2 + spacing.xs : spacing.md
                    }
                  />
                </NotchedSurface>
              </GestureDetector>
              {notchShown && (
                <Animated.View pointerEvents="box-none" style={[styles.pillLane, pillStyle]}>
                  <Cutout
                    size={NOTCH_HEIGHT}
                    width={notchWidth(armed, images.length, pasted)}
                    style={{ alignSelf: "center" }}
                  >
                    <View
                      style={[
                        styles.notchBody,
                        { backgroundColor: colors.surface, borderColor: colors.hairline },
                      ]}
                    >
                      {armed !== null && (
                        <>
                          <Pressable
                            onPress={() => {
                              tapHaptic();
                              setSettingsFor(session.id);
                            }}
                            style={({ pressed }) => [
                              styles.notchLabel,
                              pressed && { opacity: 0.7 },
                            ]}
                          >
                            <SymbolView name="mic" size={12} tintColor={colors.accent} />
                            <Text variant="label" color="text" numberOfLines={1}>
                              {armed}
                            </Text>
                          </Pressable>
                          <Pressable
                            hitSlop={8}
                            onPress={() => {
                              tapHaptic();
                              dictationActor.send({ type: "arm", skill: null });
                            }}
                            style={({ pressed }) => [
                              styles.notchClose,
                              { backgroundColor: colors.surfaceRaised },
                              pressed && { opacity: 0.7 },
                            ]}
                          >
                            <SymbolView name="xmark" size={11} tintColor={colors.textMuted} />
                          </Pressable>
                        </>
                      )}
                      {images[0] !== undefined && (
                        <>
                          <Pressable
                            onPress={() => {
                              tapHaptic();
                              dictationActor.send({ type: "sendAttachments" });
                            }}
                            style={({ pressed }) => [
                              styles.notchLabel,
                              pressed && { opacity: 0.7 },
                            ]}
                          >
                            <Image
                              source={{
                                uri: `data:${images[0].mimeType};base64,${images[0].data}`,
                              }}
                              style={[
                                styles.chip,
                                {
                                  borderColor: colors.hairline,
                                  backgroundColor: colors.surfaceRaised,
                                },
                              ]}
                            />
                            <Text variant="label" color="text" numberOfLines={1}>
                              {images.length === 1 ? "Image" : `${String(images.length)} images`}
                            </Text>
                            <SymbolView name="arrow.up" size={11} tintColor={colors.accent} />
                          </Pressable>
                          <Pressable
                            hitSlop={8}
                            onPress={() => {
                              tapHaptic();
                              dictationActor.send({ type: "detach", index: images.length - 1 });
                            }}
                            style={({ pressed }) => [
                              styles.notchClose,
                              { backgroundColor: colors.surfaceRaised },
                              pressed && { opacity: 0.7 },
                            ]}
                          >
                            <SymbolView name="xmark" size={11} tintColor={colors.textMuted} />
                          </Pressable>
                        </>
                      )}
                      {pasted !== null && (
                        <>
                          <Pressable
                            onPress={() => {
                              tapHaptic();
                              dictationActor.send({ type: "sendAttachments" });
                            }}
                            style={({ pressed }) => [
                              styles.notchLabel,
                              pressed && { opacity: 0.7 },
                            ]}
                          >
                            <SymbolView name="text.quote" size={12} tintColor={colors.accent} />
                            <Text variant="label" color="text" numberOfLines={1}>
                              {pastedLabel(pasted)}
                            </Text>
                            <SymbolView name="arrow.up" size={11} tintColor={colors.accent} />
                          </Pressable>
                          <Pressable
                            hitSlop={8}
                            onPress={() => {
                              tapHaptic();
                              dictationActor.send({ type: "attachText", text: null });
                            }}
                            style={({ pressed }) => [
                              styles.notchClose,
                              { backgroundColor: colors.surfaceRaised },
                              pressed && { opacity: 0.7 },
                            ]}
                          >
                            <SymbolView name="xmark" size={11} tintColor={colors.textMuted} />
                          </Pressable>
                        </>
                      )}
                    </View>
                  </Cutout>
                </Animated.View>
              )}
            </Animated.View>
          )}
          <ListeningOrb />
          {skills !== undefined && skills.length > 0 && (
            <View pointerEvents="none" style={styles.wheel}>
              <SkillWheel skills={skills} />
            </View>
          )}
          {wheel}
          {session !== undefined && selectedId !== undefined && pendingApproval !== undefined ? (
            <View style={styles.askOverlay}>
              <SessionApprovalCard sessionId={selectedId} approval={pendingApproval} />
            </View>
          ) : session !== undefined && pendingAsk !== undefined && formState !== null ? (
            <View style={styles.askOverlay}>
              <QuestionCard
                key={pendingAsk.id}
                frame="card"
                questions={formQs}
                state={formState}
                title={formTitle(pendingAsk)}
                connected={connected}
                maxBodyHeight={ASK_BODY_MAX}
                onDismiss={cancelAsk}
                onStep={stepForm}
                onSend={() => {
                  answerAsk(formAnswers(pendingAsk, formState));
                }}
              />
            </View>
          ) : (
            gateLocked && (
              // A locked habit gate refuses prompts, so its card takes the ask's spot until it unlocks.
              <View style={styles.askOverlay}>
                <HabitGate />
              </View>
            )
          )}
        </View>
        {session !== undefined && typing && (
          <NotchedSurface
            color={colors.surfaceRaised}
            radius={CARD_RADIUS}
            notches={panelNotches}
            style={styles.panelTyping}
            clip={false}
          >
            <TypedReply
              draft={draft}
              onDraft={setDraft}
              canSend={phase === "idle"}
              onSend={sendTyped}
              skills={commands}
              {...(formShown ? { placeholder: "Or type your own answer" } : {})}
              reply={
                replyQuote === null ? undefined : (
                  <ReplyPreview
                    text={replyQuote === "" ? "Message" : replyQuote}
                    onCancel={() => {
                      setReplyTo(null);
                    }}
                  />
                )
              }
              onPasteImage={(image) => {
                tapHaptic();
                dictationActor.send({ type: "attach", image });
              }}
            />
          </NotchedSurface>
        )}
        {session !== undefined && !typing && (
          <NotchedSurface
            color={colors.surfaceRaised}
            radius={CARD_RADIUS}
            notches={panelNotches}
            style={styles.panel}
            clip={false}
            overlay={
              launchError !== null ? (
                <View style={styles.banner}>
                  <Banner tone="danger" message={launchError} />
                </View>
              ) : pending !== undefined ? null : canRespond ? (
                <>
                  <Cutout size={MIC_SIZE} style={styles.mic}>
                    <ActionCarousel
                      actions={seamActions}
                      index={action}
                      onChange={setAction}
                      size={MIC_SIZE}
                    />
                  </Cutout>
                  {subagentsShown && (
                    <Cutout
                      size={SUBAGENTS_SIZE}
                      style={[
                        styles.subagentsButton,
                        { left: chatWidth / 2 + SUBAGENTS_OFFSET - SUBAGENTS_NOTCH_SIZE / 2 },
                      ]}
                    >
                      <GestureDetector gesture={subagentsTap}>
                        <View
                          accessible
                          accessibilityRole="button"
                          accessibilityLabel={`Subagents, ${String(subagents.length)}`}
                          style={[styles.subagentsFace, { backgroundColor: colors.surfaceRaised }]}
                        >
                          <SymbolView
                            name="person.2.fill"
                            size={17}
                            tintColor={
                              subagents.some((s) => s.status === "working")
                                ? colors.working
                                : colors.textMuted
                            }
                          />
                        </View>
                      </GestureDetector>
                    </Cutout>
                  )}
                </>
              ) : pinned ? null : (
                <View style={styles.banner}>
                  <Banner tone="warn" message="This session can't take replies." />
                </View>
              )
            }
          >
            {pinned ? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={`Back to ${backTitle}`}
                onPress={() => {
                  tapHaptic();
                  // Opened from somewhere else (an artifact, a cold start): still back to the owner's thread.
                  if (owner !== undefined && !router.canGoBack())
                    router.replace({ pathname: "/eva", params: { agent: owner } });
                  else router.back();
                }}
                style={({ pressed }) => [styles.backRow, pressed && { opacity: 0.7 }]}
              >
                <SymbolView name="chevron.left" size={14} tintColor={colors.textMuted} />
                <Text variant="label" color="textMuted" numberOfLines={1} style={{ flexShrink: 1 }}>
                  {backTitle}
                </Text>
              </Pressable>
            ) : (
              <>
                <View style={styles.scrubRow}>
                  <View style={{ flex: 1 }}>
                    <AgentScrubber
                      statuses={order.map((id) => sessions[id]?.status ?? "ended")}
                      index={index}
                      {...(jobsFrom > 0 ? { divider: jobsFrom } : {})}
                      onChange={onScrub}
                      onLongPress={onHold}
                    />
                  </View>
                  <IconButton
                    symbol="plus"
                    size={START_SIZE}
                    tintColor={colors.textMuted}
                    backgroundColor={colors.bg}
                    disabled={!connected || launching}
                    onPress={startSession}
                  />
                </View>
                <Text variant="caption" color="textFaint" tabular style={styles.counter}>
                  {launching
                    ? "Starting a session…"
                    : jobsFrom !== -1 && index >= jobsFrom
                      ? `Jobs · ${index - jobsFrom + 1} of ${order.length - jobsFrom}`
                      : `${index + 1} of ${manualCount}`}
                </Text>
              </>
            )}
          </NotchedSurface>
        )}
        <View pointerEvents="box-none" style={styles.undoToast}>
          <CardUndoToast />
        </View>
      </KeyboardAvoidingView>
      {subagentsOpen && subagents.length > 0 && (
        <SubagentsSheet
          visible
          subagents={subagents}
          onClose={() => {
            setSubagentsOpen(false);
          }}
          onOpen={(id) => {
            tapHaptic();
            setSubagentsOpen(false);
            router.push({ pathname: "/agents/[sessionId]", params: { sessionId: id } });
          }}
          onClear={(ids) => {
            tapHaptic();
            setCleared((prev) => new Set([...prev, ...ids]));
            for (const id of ids) {
              sendCommand({ kind: "agent.end", sessionId: id }).catch((error: unknown) => {
                warn(`clear subagent ${id}: ${String(error)}`);
              });
            }
          }}
        />
      )}
      <AgentSettingsSheet
        sessionId={settingsFor}
        onClose={() => {
          setSettingsFor(null);
        }}
      />
    </SafeAreaView>
  );
  return (
    // Reactions belong to the session on screen (its assistant's thread when it runs one); none while one is launching.
    <BubbleMenuProvider
      thread={
        session === undefined || pending !== undefined ? null : sessionReactionThread(session)
      }
      onReply={replyWith}
    >
      {screen}
    </BubbleMenuProvider>
  );
}

/** The pasted text's first words, enough to recognise it, never long enough to crowd the pill. */
function pastedLabel(text: string): string {
  const line = text.trim().split("\n")[0] ?? "";
  return line.length > 18 ? `${line.slice(0, 17)}…` : line;
}

/**
 * Pill width for the seam notch: the armed token (mic, text at the label size, close button; capped
 * for long tokens), the image segment (thumbnail, "Image" or "N images", arrow, close) and the
 * pasted-text segment (quote glyph, first words, arrow, close). Mirrors `notchBody`'s padding
 * and gap so the pill hugs its content.
 */
function notchWidth(token: string | null, chips: number, pasted: string | null): number {
  const close = spacing.sm + 22;
  const segments: number[] = [];
  if (token !== null) segments.push(12 + spacing.xs + Math.min(180, token.length * 7.2) + close);
  if (chips > 0)
    segments.push(
      CHIP_SIZE +
        spacing.xs +
        (chips === 1 ? "Image" : `${String(chips)} images`).length * 7.2 +
        spacing.xs +
        11 +
        close,
    );
  if (pasted !== null)
    segments.push(12 + spacing.xs + pastedLabel(pasted).length * 7.2 + spacing.xs + 11 + close);
  const content =
    segments.reduce((sum, width) => sum + width, 0) + Math.max(0, segments.length - 1) * spacing.sm;
  return Math.round(spacing.md + content + spacing.xs);
}

const styles = StyleSheet.create({
  root: { flex: 1 },
  stack: { flex: 1, marginHorizontal: spacing.md, marginTop: spacing.sm },
  /** The empty state's card, which nothing bites into. */
  card: {
    borderRadius: CARD_RADIUS,
    borderWidth: 1,
    overflow: "hidden",
  },
  chat: { flex: 1, marginTop: spacing.sm },
  /** Full-width lane the seam pill is centered in; its `top` follows the header as it folds. */
  pillLane: { position: "absolute", left: 0, right: 0 },
  /** The Undo offer after a canvas card was dismissed, over the transcript's bottom. */
  undoToast: { position: "absolute", left: 0, right: 0, bottom: 120 },
  notchBody: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    borderRadius: NOTCH_HEIGHT / 2,
    borderWidth: 1,
    paddingLeft: spacing.md,
    paddingRight: spacing.xs,
    gap: spacing.sm,
  },
  notchLabel: { flex: 1, flexDirection: "row", alignItems: "center", gap: spacing.xs },
  notchClose: {
    width: 22,
    height: 22,
    borderRadius: 11,
    alignItems: "center",
    justifyContent: "center",
  },
  chip: {
    width: CHIP_SIZE,
    height: CHIP_SIZE,
    borderRadius: 5,
    borderWidth: 1,
  },
  panel: {
    height: PANEL_HEIGHT,
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
    paddingTop: PANEL_TOP,
    paddingHorizontal: spacing.lg,
  },
  /** The field panel: sized by its content, no seam bite above it. */
  panelTyping: {
    marginHorizontal: spacing.md,
    marginTop: spacing.sm,
    marginBottom: spacing.sm,
    padding: spacing.md,
  },
  /** Subagents button on the seam, right of the mic. */
  subagentsButton: {
    // Ring centred on the seam, like the mic's.
    top: -(SUBAGENTS_SIZE / 2 + CUTOUT_GAP + spacing.sm / 2),
  },
  subagentsFace: {
    width: SUBAGENTS_SIZE,
    height: SUBAGENTS_SIZE,
    borderRadius: SUBAGENTS_SIZE / 2,
    alignItems: "center",
    justifyContent: "center",
  },
  mic: {
    alignSelf: "center",
    // Outer ring centered on the seam: half the gap above the panel's top edge.
    top: -(MIC_SIZE / 2 + CUTOUT_GAP + spacing.sm / 2),
  },
  /** Dial centered on the mic: the mic's center sits half the card gap below the card's bottom edge. */
  wheel: {
    position: "absolute",
    alignSelf: "center",
    bottom: -(spacing.sm / 2 + WHEEL_EXTENT),
  },
  banner: {
    position: "absolute",
    left: spacing.lg,
    right: spacing.lg,
    top: spacing.sm,
  },
  /** The pending-ask (or locked habit gate) card, floating at the bottom of the transcript, above the reply seam. */
  askOverlay: {
    position: "absolute",
    left: spacing.sm,
    right: spacing.sm,
    bottom: spacing.sm,
  },
  scrubRow: { flexDirection: "row", alignItems: "center", gap: spacing.sm },
  /** Drill-in panel: the way back to the parent, where the inbox has its scrubber. */
  backRow: {
    flexDirection: "row",
    alignItems: "center",
    justifyContent: "center",
    gap: spacing.xs,
    height: TRACK_HEIGHT,
  },
  counter: { textAlign: "center", marginTop: spacing.md },
});
