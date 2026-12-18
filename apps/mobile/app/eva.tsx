/**
 * One assistant's thread (`/eva?agent=<id>`: Astra, Nova, … from the host's registry, opened from
 * the Assistants list at `/assistants`, which Back returns to): a durable
 * conversation the host keeps for Isaac, separate from the Agent Inbox. The host owns the thread
 * (`useAssistantStore().threads[agent]` mirrors its snapshot while this screen is showing); this
 * screen renders it as a chat, sends a turn with `assistant.turn`, and
 * echoes the sent words and pictures until the host's next snapshot carries them. The pill's "+"
 * opens a sheet for the camera or library photos, and the field's own Paste attaches a copied image; queued images show as
 * thumbnails above the field. Bubbles stack their images above the text, tap to open. The newest
 * settled reply may carry tap-to-answer reply chips (`lib/replyChips.ts`); a tap sends that label as
 * a reply to its row, as the composer does, and leaves the draft alone. Any message becomes the
 * reply target with a swipe left (`ui/SwipeToReply`) or the bubble menu's Reply: its row is
 * highlighted (`ui/ReplyHighlight`), its preview sits in the composer above the field
 * (`ui/ReplyPreview`), and the next send goes out as `[answer to: "<its question>"] <words>`, the
 * bubble showing the quote above Isaac's words (`ui/ReplyQuote`, a tap jumps to the original). What
 * waits on Isaac (the thread's omp session blocked on an `ask` or a tool approval, the session being
 * subscribed while the thread shows as the Agent Inbox does, and the questions the assistant asked
 * that he has not answered, `snapshot.asks`) sits above the composer: the approval card, and one
 * row of badges (`ui/AskBadges`), each opening its question card (`agents/QuestionCard`) as the
 * reply target, grown up out of the composer.
 *
 * Look: one compact frosted header row (`ui/FrostedBar`: back, the agent's small animated portrait
 * with name and status, which opens a menu, then artifacts and call; under it what the thread runs,
 * worker sessions, helpers and canvas rooms, as one sideways row of chips, `agents/RunningChips`) that the conversation scrolls under; the user's
 * words are blue bubbles on the right with a delivery receipt, the agent's replies are dark grey bubbles
 * on the left with three typing dots while she works before her reply text streams. The rounded composer keeps multiline text
 * above a persistent row of attachment, hold-to-talk mic and send controls. The mic is the Agent Inbox's: hold to talk, release to send.
 */
import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  ActionSheetIOS,
  FlatList,
  Keyboard,
  Pressable,
  StyleSheet,
  useWindowDimensions,
  View,
  type LayoutChangeEvent,
  type TextInput,
  type ViewToken,
} from "react-native";
import { SafeAreaView, useSafeAreaInsets } from "react-native-safe-area-context";
import { useFocusEffect, useLocalSearchParams, useRouter } from "expo-router";
import Animated, {
  FadeIn,
  FadeOut,
  ReduceMotion,
  useAnimatedStyle,
  useSharedValue,
} from "react-native-reanimated";
import { expectKeyboard, keyboardHeight } from "@/lib/keyboardMotion";
import { invertedIndicatorInsets } from "@/lib/invertedIndicatorInsets";
import {
  answerText,
  assistantReactionThread,
  MAX_ASK_ANSWER,
  MAX_REPLY_IMAGES,
  splitRoomCards,
  bubbleMessageId,
  quotedIndex,
  replyOf,
  stripAnswerContext,
  type AssistantMessage,
  type LiveVoice,
  type OpenAsk,
} from "@relay/protocol";
import { AvatarTitle } from "@/ui/AvatarTitle";
import { FrostedBar } from "@/ui/FrostedBar";
import { Banner } from "@/ui/Banner";
import { Callout } from "@/ui/Callout";
import { SigninFixAction } from "@/agents/SigninFixAction";
import { EmptyState } from "@/ui/EmptyState";
import { IconButton } from "@/ui/IconButton";
import { Chip } from "@/ui/Chip";
import { SignInCard } from "@/ui/SignInCard";
import { RoomCardRow } from "@/rooms/RoomCardRow";
import { Text } from "@/ui/Text";
import { MessageAppearance } from "@/ui/MessageAppearance";
import { ReplyChips } from "@/ui/ReplyChips";
import { ReplyHighlight } from "@/ui/ReplyHighlight";
import { ReplyPreview } from "@/ui/ReplyPreview";
import { ReplyQuote } from "@/ui/ReplyQuote";
import { SwipeToReply } from "@/ui/SwipeToReply";
import { AskBadges, type AskBadge } from "@/ui/AskBadges";
import { useCoversContent } from "@/ui/covering";
import { TypingDots } from "@/ui/TypingDots";
import { ScrollToBottom } from "@/ui/ScrollToBottom";
import { useInvertedChatScroll } from "@/ui/useInvertedChatScroll";
import { useMessageEntrances } from "@/ui/useMessageEntrances";
import { ImageViewer } from "@/agents/ImageViewer";
import { MessageImageStack } from "@/agents/MessageImageStack";
import { bubbleSegments, topLevelImages } from "@/agents/markdown";
import { MessageText } from "@/agents/MessageText";
import { openTurnWork, TurnWorkSheet, useTurnWork } from "@/agents/TurnWorkSheet";
import { WorkBrain } from "@/agents/WorkBrain";
import { workBrains, type WorkBrain as Brain } from "@/lib/turnWork";
import { useSettingsStore } from "@/state/settings";
import { useTurnWorkStore } from "@/connection/turnWork";
import { BackgroundRow } from "@/agents/BackgroundRow";
import { usePendingAsk } from "@/agents/usePendingAsk";
import { useAgentsStore } from "@/state/agents";
import { ReplyWidgetActions } from "@/agents/WidgetActions";
import { backgroundOf } from "@/lib/background";
import { guestRowKind } from "@/lib/guests";
import { GuestBubble, GuestLine, WorkCardRow } from "@/agents/GuestRows";
import { BubbleMenuProvider, ChatBubble } from "@/agents/BubbleMenu";
import { bubbleReactionKey } from "@/lib/reactions";
import { radii, spacing, useColors, useScheme } from "@/theme";
import {
  agentPortrait,
  agentTitle,
  threadOf,
  useAssistantStore,
  type PendingTurnState,
} from "@/state/assistant";
import { useMotionSignals } from "@/state/motion";
import { useConnectionStore } from "@/state/connection";
import {
  requestAgentOptions,
  requestAssistant,
  sendCommand,
  stopAssistant,
  subscribeAgent,
  unsubscribeAgent,
  watchArtifacts,
} from "@/connection";
import { dismissTurn, newClientId, retryTurn, startTurn, type TurnStart } from "@/state/turns";
import { notifyHaptic } from "@/lib/haptics";
import { liveReplies } from "@/lib/replyChips";
import { clearBandPosition } from "@/lib/clearBand";
import { asksOnBubbles, expandBubbles, hostRowOf, rowGist } from "@/lib/bubbleRows";
import { photoOfImage } from "@/lib/clipboard";
import { userImageUrls } from "@evaos/chat-core/image-urls";
import { MarkdownImages } from "@/agents/MarkdownImages";
import { RenderMessage } from "@/agents/RenderReportContext";
import { usePasteImage } from "@/lib/pasteImage";
import { CallScreen } from "@/call/CallScreen";
import { startVoiceCall } from "@/call/live";
import { LiveCallBar } from "@/call/LiveCallBar";
import { useCallStore } from "@/state/call";
import { useLiveCallStore } from "@/state/liveCall";
import { ListeningOrb } from "@/dictation/ListeningOrb";
import { pushDictationTarget } from "@/dictation/deliver";
import { useDictation } from "@/dictation/useDictation";
import { useWalkieOrb } from "@/dictation/walkie";
import { AssistantComposer } from "@/agents/AssistantComposer";
import { AssistantMenuSheet, type AssistantMenuItem } from "@/agents/AssistantMenuSheet";
import { COMPOSER_PILL_HEIGHT } from "@/ui/ComposerPill";
import { choosePhoto, chooseLibraryPhotos, type Photo } from "@/lib/photo";
import { ArtifactsButton } from "@/artifacts/ArtifactsButton";
import { CanvasEntryRow } from "@/canvas/CanvasEntryRow";
import { draftKey, useThreadDraft } from "@/state/drafts";
import { useThreadModes } from "@/state/modes";
import { turnText } from "@/dictation/surface";
import { ModesSheet } from "@/agents/ModesSheet";
import { activeModes } from "@evaos/chat-core/modes";
import { placeDraft, useThreadHandoff } from "@/state/threadHandoff";
import { ArtifactsSheet } from "@/artifacts/ArtifactsSheet";
import { QuestionCard } from "@/agents/QuestionCard";
import { formAnswers, formQuestions, formTitle } from "@/agents/askForm";
import { SessionApprovalCard } from "@/agents/SessionApprovalCard";
import {
  askQuestions,
  pageAnswer,
  questionCardState,
  typeAnswer,
  type QuestionCardState,
  type QuestionCardStep,
} from "@evaos/chat-core/question-card";
import { RunningChips } from "@/agents/RunningChips";
import { AskInlineCard } from "@/agents/AskInlineCard";
import { WaitingMark, WaitingTag } from "@/ui/WaitingMark";
import {
  askCards,
  defaultNote,
  askRowId,
  askRowTarget,
  hiddenAskIds,
  isAskRow,
  openAskKey,
  visibleAsks,
  waitingMessageIds,
  withAskRows,
} from "@/lib/openAsks";
import { answerAsk, dismissAsk } from "@/agents/asks";
import type { AskReply } from "@/agents/ask.machine";
import { WidgetCloseProvider } from "@/agents/WidgetActions";
import { isLocalRow, localRowsOf, useLocalRowsStore } from "@/state/localRows";
import { assistantTurnRows } from "@/turns/rows";
import { useTurnBookmarks } from "@/turns/useTurnBookmarks";
import { MeetingCards } from "@/meetings/MeetingCardRow";
import { CardUndoToast } from "@/ui/CardUndoToast";

/** Prefix of the rows echoing sent turns before the host's snapshot lists them (then the echo's id). */
const PENDING_ID = "pending-turn:";
/** Rows that are not the host's: echoes, this screen's local rows, ask cards (no turn, no work of their own). */
function notHostRow(message: AssistantMessage): boolean {
  return message.id.startsWith(PENDING_ID) || isLocalRow(message.id) || isAskRow(message.id);
}
/** The receipt under an echo, by its turn's state (`state/turn.machine.ts`). */
const ECHO_RECEIPT: Record<PendingTurnState, string> = {
  sending: "Sending",
  sent: "Sent",
  unconfirmed: "Not confirmed",
};
/** The header's one row: back, identity and buttons, under the status bar. */
const HEADER_ROW = 44;
/** The header's round glyph buttons. */
const HEADER_BUTTON = 36;
/** The oldest rows start this far below the header. */
const HEADER_GAP = 8;
/** Gap between the idle pill and the bottom safe area: low, just above the home indicator, as the Claude app's. */
const COMPOSER_BOTTOM = spacing.xs;
/** Gap between the open card and the keyboard. */
const KEYBOARD_GAP = spacing.sm;
/** Thread background in dark mode: pure black, as Dot's; the pill and bubbles sit on it. */
const BG_DARK = "#000000";
/** Assistant bubble fill in dark mode. */
const BUBBLE_DARK = "#212121";
/** Space between rows of different senders, and between rows of one sender's run. */
const GAP_SENDER = 16;
const GAP_RUN = 4;
/** A menu item that opens something else waits for the sheet to start closing. */
const SHEET_CLOSE_MS = 250;
/** Proportion of the width a bubble may take. */
const USER_MAX_WIDTH = "80%";
const USER_RADIUS = 24;
const EVA_RADIUS = 22;
/** The reply bubble's padding: its words start this far in from its edge, and its first line this far down. */
const EVA_TEXT_INSET = 17;
const EVA_TEXT_TOP = 11;
/**
 * Where each agent's thread was left: the inverted list's offset (0 = the newest message in view)
 * and how many rows it held, as AgentCard keeps the offset per session: a thread that remounts
 * opens where Isaac was, with the history he had scrolled back to.
 */
const scrollMemory = new Map<string, { offset: number; drawn: number }>();
/**
 * Rows the list holds at first, newest first; nearing the oldest held row adds this many more. A
 * thread keeps every context it ever had (Nova's: 7,000+ rows), and the list measures and lays out
 * every row it holds, so history comes in as Isaac scrolls back to it.
 */
const PAGE = 40;
/**
 * Screens of rows kept drawn around the visible one (2 above, 2 below). The list's default, 21,
 * kept ten screens of images, videos, widgets and web views alive on each side of a long thread.
 */
const WINDOW_SCREENS = 5;
/** Rows of the thread the host sends at a time (`assistant.get` `rows`): the list's held rows rounded up a step, plus one. */
const ASSISTANT_ROWS_STEP = 200;
/** A row the screen scrolled to flashes once the scroll has about landed. */
const FLASH_DELAY_MS = 300;
/** A badge's row is shown once its question card has laid out above the composer, or after this at the latest. */
const CARD_LAYOUT_MS = 120;
/** The open question card's body grows to this share of the window before it scrolls. */
const CARD_BODY_SHARE = 0.4;

/**
 * What the next send answers: a message (its preview in the composer), or an open question as its
 * card above the composer, `id` a badge's (`form:<ask form id>` for the session's ask form,
 * `ask:<open ask id>` for an open ask) with the card's picks and typed answers.
 */
type ReplyTarget = { kind: "row"; rowId: string } | { kind: "card"; id: string; state: QuestionCardState };

/** Content that scrolls sideways itself (widgets, code, tables): its row keeps the menu's Reply, not the swipe. */
const SIDEWAYS = /```|^\s*\|/m;

/** Whether a row takes a swipe to reply: the host's own bubbles and the inline ask rows. */
function swipesToReply(message: AssistantMessage): boolean {
  if (isAskRow(message.id)) return true;
  if (message.id.startsWith(PENDING_ID) || isLocalRow(message.id)) return false;
  if (message.role !== "user" && message.role !== "assistant") return false;
  if (message.guest !== undefined || backgroundOf(message) !== null) return false;
  return !SIDEWAYS.test(message.text);
}

/** Keyed by agent, so moving to another agent's thread (a notification tap) starts with a fresh composer. */
export default function Eva() {
  const { agent } = useLocalSearchParams<{ agent: string }>();
  return <Thread key={agent} agent={agent} />;
}

function Thread({ agent }: { agent: string }) {
  const colors = useColors();
  const router = useRouter();
  const insets = useSafeAreaInsets();
  const { height: windowHeight } = useWindowDimensions();
  const title = useAssistantStore((state) => agentTitle(state.agents, agent));
  const portrait = useAssistantStore((state) => agentPortrait(state.agents, agent));
  const snapshot = useAssistantStore((state) => threadOf(state, agent).snapshot);
  const pending = useAssistantStore((state) => threadOf(state, agent).pending);
  const connected = useConnectionStore((state) => state.status === "connected");
  const [draft, setDraft] = useThreadDraft(draftKey("assistant", agent));
  // The composer's Modes (per thread, else the last set): told to the assistant in each turn's surface tag.
  const [modes, setModes] = useThreadModes(draftKey("assistant", agent));
  const [modesOpen, setModesOpen] = useState(false);
  const composer = useRef<TextInput>(null);
  // The dictation pipeline, from pressing the mic to the words being sent: no image pastes meanwhile.
  const dictationPhase = useDictation().phase;
  const listening =
    dictationPhase === "listening" ||
    dictationPhase === "finishing" ||
    dictationPhase === "sending";
  const [failure, setFailure] = useState<string | null>(null);
  // A legacy call that a live call's fallback (Action Button, Call) could not start.
  const callFailure = useLiveCallStore((state) =>
    state.failure?.agent === agent ? state.failure.message : null,
  );
  const banner = failure ?? callFailure;
  // The last turn sent from here was refused or timed out: the portrait shows Error until the next one.
  const [turnFailed, setTurnFailed] = useState(false);
  const signals = useMotionSignals(agent, turnFailed);
  const onCall = useCallStore((state) => state.call?.agent === agent);
  // The composer floats over the list, so the list pads itself by however tall the composer is: the
  // banner and ask cards above the pill (`stack`) plus the pill, whose height animates on the UI thread.
  const [stackHeight, setStackHeight] = useState(0);
  const stack = useSharedValue(0);
  const pillHeight = useSharedValue(COMPOSER_PILL_HEIGHT);
  // The keyboard, frame by frame on the UI thread (`lib/keyboardMotion`: started by the composer's
  // tap, on the keyboard's own curve): the composer and the list ride on it as a transform, so nothing
  // re-lays out while it moves.
  const bottomInset = insets.bottom;
  // One style object per view (the list's and the composer's), the same lift in both.
  const listLiftStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: -Math.max(
          0,
          keyboardHeight.value + KEYBOARD_GAP - bottomInset - COMPOSER_BOTTOM,
        ),
      },
    ],
  }));
  const composerLiftStyle = useAnimatedStyle(() => ({
    transform: [
      {
        translateY: -Math.max(
          0,
          keyboardHeight.value + KEYBOARD_GAP - bottomInset - COMPOSER_BOTTOM,
        ),
      },
    ],
  }));
  // Inverted list: room at its visual bottom for the composer, so the newest message sits fully above the pill and rises with the card.
  const reserveStyle = useAnimatedStyle(() => ({
    height: stack.value + pillHeight.value + COMPOSER_BOTTOM + spacing.md,
  }));
  const emptyStyle = useAnimatedStyle(() => ({
    paddingBottom: stack.value + pillHeight.value + COMPOSER_BOTTOM,
  }));
  const overComposerStyle = useAnimatedStyle(() => ({
    transform: [{ translateY: -(stack.value + pillHeight.value + COMPOSER_BOTTOM) }],
  }));
  // The list is lifted with the keyboard, which pushes its oldest end under the header: pad that end by as much while it is up.
  const [keyboardRoom, setKeyboardRoom] = useState(0);
  useEffect(() => {
    const shown = Keyboard.addListener("keyboardWillShow", (event) => {
      setKeyboardRoom(Math.max(0, event.endCoordinates.height - bottomInset));
    });
    const hidden = Keyboard.addListener("keyboardWillHide", () => {
      setKeyboardRoom(0);
    });
    return () => {
      shown.remove();
      hidden.remove();
    };
  }, [bottomInset]);
  // The avatar menu sheet.
  const [menuOpen, setMenuOpen] = useState(false);
  // Images queued on the composer, sent with the next turn.
  const [photos, setPhotos] = useState<Photo[]>([]);
  // The images of the tapped bubble, open in the full-screen viewer.
  const [viewing, setViewing] = useState<{ uris: string[]; start: number } | null>(null);
  // Read once per mount: coming back to the thread restores its position, follow mode and loaded
  // history; one left at its newest row starts again from the newest page.
  const kept = scrollMemory.get(agent);
  const memory = useRef(kept === undefined || kept.offset < 1 ? { offset: 0, drawn: PAGE } : kept);
  scrollMemory.set(agent, memory.current);
  const initialOffset = useRef(memory.current.offset);
  // Rows the list holds, newest first: a page more each time Isaac nears the oldest one held.
  const [drawn, setDrawn] = useState(memory.current.drawn);
  useEffect(() => {
    memory.current.drawn = drawn;
  }, [drawn]);
  const { listRef, awayFromBottom, scrollToBottom, followContent, jumpTo, scrollHandlers } =
    useInvertedChatScroll<AssistantMessage>({
      initialOffset: initialOffset.current,
      onOffset: (offset) => {
        memory.current.offset = offset;
      },
    });
  const viewerImages = useMemo(
    () => (viewing === null ? null : viewing.uris.map((uri) => ({ uri }))),
    [viewing],
  );
  const artifactsThread = assistantReactionThread(agent);
  const [artifactsOpen, setArtifactsOpen] = useState(false);
  // The Artifacts tab the sheet opens on: the Working group when a running card with no session opened it.
  const [artifactsTab, setArtifactsTab] = useState<string | null>(null);
  // The frosted header floats over the list, so the list pads itself by however tall the header is.
  const [headerHeight, setHeaderHeight] = useState(insets.top + HEADER_ROW);
  // Follow the thread's artifacts while it shows, so the header button's dot is live.
  useEffect(() => watchArtifacts(artifactsThread), [artifactsThread]);
  // Rows this screen adds to the thread (the avatar editor) go with it.
  const localRows = useLocalRowsStore((state) => localRowsOf(state, agent));
  useEffect(
    () => () => {
      useLocalRowsStore.getState().clear(agent);
    },
    [agent],
  );

  // The thread is fetched only while this screen shows; the driver re-asks on every welcome in between.
  // The host sends the newest rows only, always a step more than the list holds, so scrolling up
  // finds the next page already here.
  const rowsWanted =
    ASSISTANT_ROWS_STEP * Math.ceil((drawn + ASSISTANT_ROWS_STEP) / ASSISTANT_ROWS_STEP);
  useFocusEffect(
    useCallback(() => {
      requestAssistant(agent, rowsWanted);
      return () => {
        stopAssistant(agent);
      };
    }, [agent, rowsWanted]),
  );

  const full = photos.length >= MAX_REPLY_IMAGES;
  const [composing, setComposing] = useState(false);

  const attach = (source: "camera" | "library"): void => {
    setFailure(null);
    const picked =
      source === "library"
        ? chooseLibraryPhotos(MAX_REPLY_IMAGES - photos.length)
        : choosePhoto("camera").then((photo) => (photo === null ? [] : [photo]));
    picked.then(
      (added) => {
        setPhotos((current) => [...current, ...added].slice(0, MAX_REPLY_IMAGES));
      },
      (error: unknown) => {
        setFailure(
          error instanceof Error && error.message !== ""
            ? error.message
            : "Couldn't attach the image.",
        );
      },
    );
  };
  // Long-press Paste in the field attaches a copied image (native `modules/paste-image`), shown in the tray like a picked photo.
  usePasteImage(composing && connected && !listening && !full, (image) => {
    setPhotos((current) => [...current, photoOfImage(image)].slice(0, MAX_REPLY_IMAGES));
  });

  /**
   * Sends a turn: the composer's words and photos, or a tapped reply chip's label. Either shows the
   * pending echo at once; a refusal clears it and says why. Only a composer send empties the draft
   * and photos, and gets them back on a refusal (`restore`: the words as typed, without a reply's
   * tag); a chip leaves the draft alone and shows again.
   * The same turn tapped again while its echo shows sends nothing: while the JS thread is busy taps
   * queue up and each runs before the screen redraws, so this reads the store (`startTurn` adds the
   * echo there synchronously), not the rendered draft. Its echo Not confirmed, the same words again
   * are its Try again: the same `clientId`, which the host lands once.
   */
  const sendTurn = (words: string, sent: Photo[], fromComposer: boolean, restore = words): void => {
    const same = threadOf(useAssistantStore.getState(), agent).pending.find(
      (echo) => echo.text === words && echo.images.length === sent.length,
    );
    if (same !== undefined && same.state !== "unconfirmed") return;
    if (fromComposer) {
      setDraft("");
      setPhotos([]);
    }
    if (same !== undefined) {
      retryTurn(agent, same.id);
      return;
    }
    const clientId = newClientId();
    const command = {
      kind: "assistant.turn" as const,
      agent,
      text: turnText(words, modes),
      clientId,
      ...(sent.length > 0 ? { images: sent.map((photo) => photo.image) } : {}),
    };
    trackTurn(clientId, words, sent, sendCommand(command), command, (error) => {
      // Refused, or it never got out: the words and pictures come back to the composer, so a lost connection never eats a message.
      if (fromComposer) {
        setDraft((current) => (current === "" ? restore : current));
        setPhotos((current) => (current.length === 0 ? sent : current));
      }
      setFailure(
        error instanceof Error && error.message !== ""
          ? error.message
          : `Couldn't reach ${titleRef.current}.`,
      );
    });
  };

  /**
   * Shows a turn in flight as echo `clientId` (`state/turns.ts`): Sending, Sent once acked, and Not
   * confirmed with Try again once its ack is overdue (it may still land, so the words stay in the
   * bubble, never back in the composer). A refusal drops it, marks the portrait and hands the error
   * to `fail`.
   */
  const trackTurn = (
    clientId: string,
    words: string,
    sent: Photo[],
    delivery: Promise<void>,
    command: TurnStart["command"],
    fail: (error: unknown) => void,
  ): void => {
    setFailure(null);
    setTurnFailed(false);
    startTurn({
      agent,
      clientId,
      text: words,
      images: sent,
      delivery,
      command,
      onRefused: (error) => {
        notifyHaptic("error");
        setTurnFailed(true);
        fail(error);
      },
    });
  };

  // Hold-to-talk delivers what was heard as Isaac's next turn, to this thread, for as long as the
  // thread has focus; leaving releases only this thread's entry, so the next screen's focus may land
  // first. A tap dictation lands in the composer from the dictation machine and never touches it.
  // The title is read when an error shows, so its arrival (`assistant.agents`) never re-runs this.
  const titleRef = useRef(title);
  titleRef.current = title;
  const trackTurnRef = useRef(trackTurn);
  trackTurnRef.current = trackTurn;
  useFocusEffect(
    useCallback(
      () =>
        pushDictationTarget({
          kind: "assistant",
          agent,
          onTurn: (words, delivery, clientId) => {
            trackTurnRef.current(
              clientId,
              words,
              [],
              delivery,
              { kind: "assistant.turn", agent, text: words, clientId },
              (error) => {
                setFailure(
                  error instanceof Error && error.message !== ""
                    ? error.message
                    : `Couldn't reach ${titleRef.current}.`,
                );
              },
            );
          },
        }),
      [agent],
    ),
  );
  // A hold mounts the edge glow until it has faded; a tap that dictates into the field never shows it.
  const walkieOrb = useWalkieOrb();

  // A widget's reply button or input in the thread answers as a chip does: Isaac's next turn. One
  // callback for the thread's life, so the widgets below don't redraw on every keystroke.
  const sendTurnRef = useRef(sendTurn);
  sendTurnRef.current = sendTurn;
  const widgetReply = useCallback((words: string) => {
    sendTurnRef.current(words, [], false);
  }, []);

  // A `relay://assistant/<id>?send=` or `?draft=` link handed this thread its text
  // (`state/threadHandoff.ts`), taken once: a tapped `send` goes out as if typed (without touching the
  // draft), anything else lands in the composer, unsent.
  const handoff = useThreadHandoff((state) => state.handoffs[agent]);
  useEffect(() => {
    if (handoff === undefined) return;
    const taken = useThreadHandoff.getState().take(agent);
    if (taken === null) return;
    if (taken.send) sendTurnRef.current(taken.text, [], false);
    else setDraft((current) => placeDraft(current, taken.text));
  }, [handoff, agent, setDraft]);

  // Image bytes are fetched against the omp session the thread runs in; empty while the agent is not running.
  const sessionId = snapshot === null || snapshot.sessionId === "" ? null : snapshot.sessionId;

  // The session the thread runs in stays subscribed while the thread shows: that is how the host
  // hands this phone an `ask` (or a tool approval) the assistant is blocked on, as a card in the
  // card stack, and replays it after a reconnect. A rolled-over session moves the subscription.
  useFocusEffect(
    useCallback(() => {
      if (!connected || sessionId === null) return;
      subscribeAgent(sessionId);
      return () => {
        unsubscribeAgent(sessionId);
      };
    }, [sessionId, connected]),
  );
  // Open asks (`snapshot.asks`): questions the assistant is still waiting on. An older host sends
  // none, so it gets no question cards and never an `assistant.ask.resolve`. One answered or dismissed here
  // hides at once (its answer record, `agents/asks.ts`, outlives this screen) until the host's next
  // snapshot drops it; a failed one shows again with the reason in the banner, to answer again.
  const hostAsks = snapshot?.asks;
  const showAskFailure = useCallback((reason: string) => {
    setFailure(reason);
  }, []);
  const {
    ask: pendingAsk,
    answer: answerCard,
    cancel: cancelCard,
  } = usePendingAsk(sessionId ?? undefined, {
    thread: { agent, asks: hostAsks },
    onFailed: showAskFailure,
  });
  const askRecords = useAgentsStore((state) => state.askRecords);
  const hiddenAsks = useMemo(
    () => hiddenAskIds(agent, hostAsks, askRecords),
    [agent, hostAsks, askRecords],
  );
  /**
   * Closes `ask` on the host, once: `answer` is the text Isaac picked or typed, which a session ask's
   * asker gets, and `turn` the words sent as his turn with it. Turn and resolve are one unit: a
   * second tap meanwhile sends nothing, and answering again after a failure reuses the turn's `clientId`.
   */
  const resolveAsk = (
    ask: OpenAsk,
    how: "answered" | "dismissed",
    answer?: string,
    turn?: string,
  ): void => {
    const reply: AskReply = {
      turn: turn === undefined ? null : { agent, clientId: newClientId(), text: turn },
      commands: [
        {
          kind: "assistant.ask.resolve",
          agent,
          id: ask.id,
          how,
          ...(answer === undefined ? {} : { answer }),
        },
      ],
    };
    const sources = { open: { agent, id: ask.id } };
    if (how === "answered") answerAsk(openAskKey(agent, ask), reply, sources, showAskFailure);
    else dismissAsk(openAskKey(agent, ask), reply, sources, showAskFailure);
  };
  const pendingApproval = useAgentsStore((state) =>
    sessionId === null ? undefined : state.approvals[sessionId],
  );
  // The model and thinking level of the thread's session, for the avatar menu when the registry names none: primitives, so the
  // screen redraws when they change, not on every status frame of any session the host follows.
  const threadModel = useAgentsStore((state) =>
    sessionId === null ? undefined : state.sessions[sessionId]?.model,
  );
  const threadThinking = useAgentsStore((state) =>
    sessionId === null ? undefined : state.sessions[sessionId]?.thinkingLevel,
  );
  const threadOptions = useAgentsStore((state) =>
    sessionId === null ? undefined : state.options[sessionId],
  );
  // What the registry starts the assistant on (`provider/id[:level]`): the menu edits it.
  const registryModel = useAssistantStore(
    (state) => state.agents?.find((entry) => entry.id === agent)?.model,
  );
  // The voice its live calls speak in (null: the host's default; undefined: a host that cannot set it).
  const registryVoice = useAssistantStore(
    (state) => state.agents?.find((entry) => entry.id === agent)?.liveVoice,
  );
  useEffect(() => {
    if (connected && sessionId !== null) requestAgentOptions(sessionId);
  }, [connected, sessionId]);

  // Background messages (the host's job lines arrive as `status` rows) show as quiet rows, and so do a guest's joined/left lines from a host that sends guests; any other status row is machinery, never shown.
  // Memoized: the bookmarks index these rows, and a keystroke in the composer must not rebuild them.
  const pendingRow = useMemo<AssistantMessage[]>(
    () =>
      pending.map((echo) => ({
        id: `${PENDING_ID}${echo.id}`,
        role: "user",
        text: echo.text,
        at: Date.now(),
      })),
    [pending],
  );
  const guests = useAssistantStore((state) => state.guests);
  const hostRows = useMemo(
    () =>
      (snapshot?.messages ?? []).filter(
        (message) =>
          message.role !== "status" ||
          backgroundOf(message) !== null ||
          guestRowKind(message, guests) !== null,
      ),
    [snapshot, guests],
  );
  const busy = snapshot?.busy === true;
  // The reply streaming in: the newest row while the thread works and no echo follows it.
  const lastHostRow = hostRows[hostRows.length - 1];
  const streamingRow =
    busy && pending.length === 0 && lastHostRow?.role === "assistant" ? lastHostRow : null;
  // A reply in several bubbles (`[[bubble]]` lines) is a row per bubble, its open ask on the bubble that asks it.
  const { rows: messages, questions } = useMemo(
    () => expandBubbles(hostRows, streamingRow),
    [hostRows, streamingRow],
  );
  const openAsks = useMemo(() => asksOnBubbles(hostAsks, questions), [hostAsks, questions]);
  // What the host's transcript (plus the echo of a turn in flight) says; local rows come after it and never count as its newest reply.
  const settled = useMemo(() => [...messages, ...pendingRow], [messages, pendingRow]);
  const newestSettled = settled[settled.length - 1];
  const newestReply = newestSettled === undefined ? null : bubbleMessageId(newestSettled.id);
  // Tap-to-answer replies under the newest reply (its asking bubble) once it has settled; hidden while offline, where a tap could not send.
  const replies = connected ? liveReplies(messages, busy, pending.length > 0) : null;
  // Open questions, minus the one whose ask form already stands for it: the badges' open asks and the inline ask rows.
  const shownAsks = useMemo(
    () =>
      visibleAsks(
        openAsks,
        pendingAsk === undefined || sessionId === null ? null : { sessionId, askId: pendingAsk.id },
        hiddenAsks,
      ),
    [openAsks, pendingAsk, sessionId, hiddenAsks],
  );
  // An open ask with a bubble in the thread marks that bubble; one without (a session's, an `ask` card left open) is a card where it was asked.
  const messageIds = useMemo(() => new Set(messages.map((message) => message.id)), [messages]);
  const waitingIds = useMemo(
    () => waitingMessageIds(openAsks, hiddenAsks, messageIds),
    [openAsks, hiddenAsks, messageIds],
  );
  const cards = useMemo(() => askCards(shownAsks, messageIds), [shownAsks, messageIds]);
  const cardByRow = useMemo(() => new Map(cards.map((ask) => [askRowId(ask), ask])), [cards]);
  const { rows, newestFirst } = useMemo(() => {
    const all = [...withAskRows(messages, cards), ...localRows, ...pendingRow];
    return { rows: all, newestFirst: [...all].reverse() };
  }, [messages, cards, localRows, pendingRow]);
  // What the list holds: the newest `drawn` rows. Nearing the oldest of them adds a page.
  const listed = useMemo(() => newestFirst.slice(0, drawn), [newestFirst, drawn]);
  const total = newestFirst.length;
  const loadOlder = useCallback(() => {
    setDrawn((count) => (count < total ? count + PAGE : count));
  }, [total]);

  // The reply target (`ReplyTarget`) and the row the screen last scrolled to, flashing (`n` counts up, so each jump flashes again).
  const [target, setTarget] = useState<ReplyTarget | null>(null);
  const [flash, setFlash] = useState<{ id: string; n: number } | null>(null);
  const cardId = target?.kind === "card" ? target.id : null;
  /** The question behind badge `id`: its card's pages, header, quiet line and the row that asks it; null once it is no longer open. */
  const questionOf = useCallback(
    (id: string) => {
      if (pendingAsk !== undefined && id === `form:${pendingAsk.id}`) {
        const asked = openAsks?.find(
          (ask) => ask.askId === pendingAsk.id && ask.messageId !== undefined && messageIds.has(ask.messageId),
        );
        return {
          kind: "form" as const,
          form: pendingAsk,
          questions: formQuestions(pendingAsk),
          title: formTitle(pendingAsk),
          detail: null,
          rowId: asked?.messageId ?? null,
        };
      }
      const ask = shownAsks.find((entry) => `ask:${entry.id}` === id);
      if (ask === undefined) return null;
      return {
        kind: "open" as const,
        ask,
        questions: askQuestions(ask),
        title: ask.label !== ask.question ? ask.label : `${ask.from ?? title} asks`,
        detail: defaultNote(ask),
        rowId: askRowTarget(ask, messageIds),
      };
    },
    [pendingAsk, openAsks, shownAsks, messageIds, title],
  );
  const question = useMemo(() => (cardId === null ? null : questionOf(cardId)), [cardId, questionOf]);
  const cardState = target?.kind === "card" && question !== null ? target.state : null;
  // A message as the target: the open ask it carries (its bubble's, or an inline ask row's) and what the reply quotes.
  const preview = useMemo(() => {
    if (target?.kind !== "row") return null;
    const row = rows.find((entry) => entry.id === target.rowId);
    if (row === undefined) return null;
    const ask =
      cardByRow.get(row.id) ??
      openAsks?.find((entry) => entry.messageId === row.id && !hiddenAsks.has(entry.id));
    return { row, ask, quote: ask?.question ?? rowGist(row) };
  }, [target, rows, cardByRow, openAsks, hiddenAsks]);
  const highlightId = preview?.row.id ?? (cardState === null ? null : (question?.rowId ?? null));
  const activeBadge =
    cardState !== null ? cardId : preview?.ask === undefined ? null : `ask:${preview.ask.id}`;
  // The rows on screen (the list's viewability), by id: an open ask whose asking row shows is read there already.
  const [onScreen, setOnScreen] = useState<ReadonlySet<string>>(() => new Set());
  const viewability = useRef({
    viewabilityConfig: { itemVisiblePercentThreshold: 50 },
    onViewableItemsChanged: ({ viewableItems }: { viewableItems: ViewToken<AssistantMessage>[] }) => {
      setOnScreen(new Set(viewableItems.map((token) => token.key)));
    },
  }).current;
  // Every open question as a badge above the composer: the session's ask form, then the open asks
  // oldest first. An open ask whose bubble or inline card is on screen has no badge (its question and
  // answers are right there; a badge would say it twice) unless its card or reply target is open.
  const badges = useMemo<AskBadge[]>(
    () => [
      ...(pendingAsk === undefined
        ? []
        : [{ id: `form:${pendingAsk.id}`, label: formTitle(pendingAsk), pages: pendingAsk.questions.length }]),
      ...[...shownAsks]
        .filter((ask) => `ask:${ask.id}` === activeBadge || !onScreen.has(askRowTarget(ask, messageIds)))
        .sort((a, b) => a.at - b.at)
        .map((ask) => ({ id: `ask:${ask.id}`, label: ask.label, pages: 1 })),
    ],
    [pendingAsk, shownAsks, activeBadge, onScreen, messageIds],
  );
  // The question card and the approval card reach over the transcript.
  useCoversContent(cardState !== null || (sessionId !== null && pendingApproval !== undefined));

  /**
   * Scrolls row `rowId` to the middle of the band nothing floats over (under the header, above the
   * composer with its badges and question card, read as it scrolls), holding more history first when
   * it is older than the list holds, and flashes it.
   */
  const showRow = (rowId: string, flashes: boolean): void => {
    const index = newestFirst.findIndex((row) => row.id === rowId);
    if (index < 0) return;
    const go = (): void => {
      jumpTo(
        index,
        clearBandPosition(
          windowHeight - insets.bottom,
          headerHeight + keyboardRoom,
          stack.value + pillHeight.value + COMPOSER_BOTTOM,
        ),
      );
      if (flashes)
        setTimeout(() => {
          setFlash((current) => ({ id: rowId, n: (current?.n ?? 0) + 1 }));
        }, FLASH_DELAY_MS);
    };
    if (index < drawn) {
      go();
      return;
    }
    setDrawn(Math.ceil((index + 1) / PAGE) * PAGE);
    requestAnimationFrame(() => {
      requestAnimationFrame(go);
    });
  };
  /** Makes row `rowId` the reply target and brings the keyboard up for the reply. */
  const replyToRowId = (rowId: string): void => {
    setTarget({ kind: "row", rowId });
    requestAnimationFrame(() => {
      expectKeyboard();
      composer.current?.focus();
    });
  };
  const replyToRowIdRef = useRef(replyToRowId);
  replyToRowIdRef.current = replyToRowId;
  const onSwipeReply = useCallback((rowId: string) => {
    replyToRowIdRef.current(rowId);
  }, []);
  /** A sent reply's quote was tapped: the message it names among the rows before it, if loaded. */
  const showQuoted = (message: AssistantMessage, quote: string): void => {
    const at = rows.findIndex((row) => row.id === message.id);
    if (at < 0) return;
    const found = quotedIndex(
      rows.slice(0, at).map((row) => row.text),
      quote,
    );
    const quoted = rows[found];
    if (found >= 0 && quoted !== undefined) showRow(quoted.id, true);
  };
  const showQuotedRef = useRef(showQuoted);
  showQuotedRef.current = showQuoted;
  const onQuote = useCallback((message: AssistantMessage, quote: string) => {
    showQuotedRef.current(message, quote);
  }, []);
  /** The bubble menu's Reply: the row behind the bubble's reaction key becomes the target. */
  const replyFromMenu = (key: string): void => {
    const row = newestFirst.find(
      (entry) => !entry.id.startsWith(PENDING_ID) && bubbleReactionKey(entry) === key,
    );
    if (row !== undefined) replyToRowId(row.id);
  };
  // The row a badge brings into view once its question card has laid out (`onStackLayout`), so the card never covers it.
  const showAfterLayout = useRef<string | null>(null);
  const showPendingRow = (): void => {
    const rowId = showAfterLayout.current;
    if (rowId === null) return;
    showAfterLayout.current = null;
    showRow(rowId, true);
  };
  const showPendingRowRef = useRef(showPendingRow);
  showPendingRowRef.current = showPendingRow;
  /** A badge: its question's card opens as the target (keeping its answers when it already is), and its row comes into view, flashing. */
  const openBadge = (id: string): void => {
    const opened = questionOf(id);
    if (opened === null) return;
    setTarget((current) =>
      current?.kind === "card" && current.id === id
        ? current
        : { kind: "card", id, state: questionCardState(opened.questions) },
    );
    if (opened.rowId === null) return;
    showAfterLayout.current = opened.rowId;
    // A card already open (or one as tall as the last) lays nothing out again.
    setTimeout(() => {
      showPendingRowRef.current();
    }, CARD_LAYOUT_MS);
  };
  // Turns of the host's rows, for bookmarks: flagged by an ask nobody answered and by reactions.
  const turnRows = useMemo(
    () => assistantTurnRows(rows, notHostRow, pendingAsk !== undefined),
    [rows, pendingAsk],
  );
  useTurnBookmarks({ turnRows, thread: artifactsThread });
  const enteringMessages = useMessageEntrances(rows, snapshot !== null);
  // The dots stand in for a reply that has not started: while the host says the session is working
  // and the newest row is not an assistant message already showing words. Once text streams, it is the indicator.
  const newest = newestFirst[0];
  const typing = busy && !(newestSettled?.role === "assistant" && newestSettled.text.trim() !== "");
  // Show work: a brain on the last reply of each turn (and by the dots while a turn has no reply yet) opens the
  // turn's work, fetched only then; off in Settings, or on a host that cannot answer, no brain and no fetch.
  const showWork = useSettingsStore((state) => state.showWork);
  const workUp = useTurnWorkStore((state) => state.up);
  const peek = showWork && workUp;
  const brains = useMemo(() => workBrains(rows, busy, peek, notHostRow), [rows, busy, peek]);
  const turnWork = useTurnWork(snapshot?.rev);
  useEffect(() => {
    if (!peek) turnWork.send({ type: "sheet.close" });
  }, [peek, turnWork]);
  useEffect(() => {
    turnWork.send({ type: "sheet.close" });
  }, [agent, turnWork]);

  // Only the newest message Isaac typed carries a receipt: Sending while its echo waits on the host's
  // ack, Sent once the host has it (a turn sent while the assistant works waits there until it is
  // free), Seen once the host's snapshot lists it. Any echo whose ack is overdue says Not confirmed,
  // with Try again (the same turn, the same `clientId`) and an x for one that will never land.
  const latestUserId =
    newestFirst.find((message) => message.role === "user" && backgroundOf(message) === null)?.id ??
    null;
  const latestEcho =
    latestUserId?.startsWith(PENDING_ID) === true
      ? pending.find((echo) => `${PENDING_ID}${echo.id}` === latestUserId)
      : undefined;
  const receipt =
    latestUserId === null
      ? null
      : latestEcho !== undefined
        ? ECHO_RECEIPT[latestEcho.state]
        : "Seen";

  const dark = useScheme() === "dark";
  const bg = dark ? BG_DARK : colors.bg;
  const listTop = headerHeight + HEADER_GAP;

  const onStackLayout = (event: LayoutChangeEvent): void => {
    const height = event.nativeEvent.layout.height;
    setStackHeight(height);
    stack.value = height;
    showPendingRow();
  };

  /** The avatar menu: a bottom sheet (`AssistantMenuSheet`) over the thread. */
  const openMenu = (): void => {
    Keyboard.dismiss();
    setMenuOpen(true);
  };

  /** The attach menu, native too: the camera or the photo library. */
  const openAttach = (): void => {
    Keyboard.dismiss();
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: full ? `Up to ${String(MAX_REPLY_IMAGES)} images` : "Attach",
        options: ["Camera", "Photo library", "Cancel"],
        cancelButtonIndex: 2,
        disabledButtonIndices: full ? [0, 1] : [],
      },
      (index) => {
        if (index === 0) attach("camera");
        if (index === 1) attach("library");
      },
    );
  };

  /**
   * The header's voice-call button: a live call, or the legacy call when GPT-Live is unavailable.
   * With a live call to this assistant already up, it opens that call full screen.
   */
  const call = (): void => {
    Keyboard.dismiss();
    const live = useLiveCallStore.getState();
    if (live.call?.agent === agent && live.call.state !== "ended") {
      live.setView("full");
      return;
    }
    setFailure(null);
    startVoiceCall(agent).catch((error: unknown) => {
      setFailure(
        error instanceof Error && error.message !== "" ? error.message : `Couldn't call ${title}.`,
      );
    });
  };

  // The avatar menu's items; each closes the sheet first, and the ones that open another sheet wait for it to leave.
  const menuItems: AssistantMenuItem[] = [
    {
      key: "avatar",
      symbol: "face.smiling",
      label: "Edit avatar",
      onPress: () => {
        setMenuOpen(false);
        setTimeout(() => {
          useLocalRowsStore.getState().openAvatarEditor(agent, portrait);
        }, SHEET_CLOSE_MS);
      },
    },
    {
      key: "instructions",
      symbol: "doc.text",
      label: "Edit instructions",
      onPress: () => {
        setMenuOpen(false);
        // The phone has no Files tab: the assistant takes the change as a chat turn.
        sendTurn("I'd like to change your instructions", [], false);
      },
    },
    {
      key: "computer",
      symbol: "desktopcomputer",
      label: `${title}'s computer`,
      onPress: () => {
        setMenuOpen(false);
        router.push("/eva-computer");
      },
    },
    {
      key: "screen",
      symbol: "display",
      label: "Mac live view",
      onPress: () => {
        setMenuOpen(false);
        router.push("/screen");
      },
    },
    {
      key: "inbox",
      symbol: "tray",
      label: "Agent Inbox",
      onPress: () => {
        setMenuOpen(false);
        router.push("/agents");
      },
    },
  ];
  /** Writes the assistant's registry model (`provider/id[:level]`); the host applies it when the assistant's session next starts. */
  const setRegistryModel = (model: string): void => {
    sendCommand({ kind: "assistant.configure", agent, model }).catch((error: unknown) => {
      setFailure(
        error instanceof Error && error.message !== ""
          ? error.message
          : "Couldn't change the model.",
      );
    });
  };
  /** Writes the assistant's registry `liveVoice` (null for the host's default); its next call speaks in it. */
  const setRegistryVoice = (liveVoice: LiveVoice | null): void => {
    sendCommand({ kind: "assistant.configure", agent, liveVoice }).catch((error: unknown) => {
      setFailure(
        error instanceof Error && error.message !== ""
          ? error.message
          : "Couldn't change the call voice.",
      );
    });
  };
  const menu = {
    open: menuOpen,
    close: () => {
      setMenuOpen(false);
    },
    models: threadOptions?.models ?? [],
    registryModel,
    sessionModel: threadModel,
    sessionThinking: threadThinking,
    setModel: setRegistryModel,
    liveVoice: registryVoice,
    setLiveVoice: setRegistryVoice,
    items: menuItems,
  };

  /**
   * An answer to an open ask, from an inline ask row or its question card: a thread ask goes out as
   * Isaac's turn too, always tagged with its question so his bubble quotes it; a session ask's
   * answer only to the host, which hands it to the asking session.
   */
  const answerOpenAsk = (ask: OpenAsk, reply: string): void => {
    const turn = ask.source === "session" ? undefined : answerText(reply, ask.question, true);
    resolveAsk(ask, "answered", reply.slice(0, MAX_ASK_ANSWER), turn);
  };

  /** Sign-in card tapped: Eva's browser as a sheet, already on the login page, with `Password` for the form. */
  const openSignIn = useCallback(
    (messageId: string, signin: NonNullable<AssistantMessage["signin"]>): void => {
      Keyboard.dismiss();
      router.push({
        pathname: "/eva-computer",
        params: { agent, messageId, url: signin.url, host: signin.host },
      });
    },
    [agent, router],
  );

  /** A reply chip under a bubble: sent as a reply to that bubble (tagged with its question), and the chips' open ask is answered with it. */
  const replyToRow = (message: AssistantMessage, reply: string): void => {
    const ask = openAsks?.find((entry) => entry.messageId === message.id);
    const turn = answerText(reply, ask?.question ?? rowGist(message), true);
    if (target?.kind === "row" && target.rowId === message.id) setTarget(null);
    if (ask === undefined) sendTurn(turn, [], false);
    else resolveAsk(ask, "answered", reply, turn);
  };
  // The rows get callbacks that never change (each reads the screen's latest state), so a memoized row
  // redraws only when its own message or marks change, not on every snapshot or keystroke.
  const replyToRowRef = useRef(replyToRow);
  replyToRowRef.current = replyToRow;
  const onRowReply = useCallback((message: AssistantMessage, reply: string) => {
    replyToRowRef.current(message, reply);
  }, []);
  const onOpenImages = useCallback((uris: string[], start: number) => {
    setViewing({ uris, start });
  }, []);
  const onWork = useCallback(
    (message: AssistantMessage) => {
      // A bubble's brain opens the work of its whole reply, as the host knows it.
      const host = hostRowOf(message);
      openTurnWork(turnWork, { agent, at: host.at, row: host.id });
    },
    [agent, turnWork],
  );
  const onTypingWork = useCallback(() => {
    openTurnWork(turnWork, { agent });
  }, [agent, turnWork]);
  const onEcho = useCallback(
    (messageId: string, action: "retry" | "dismiss") => {
      const clientId = messageId.slice(PENDING_ID.length);
      if (action === "retry") retryTurn(agent, clientId);
      else dismissTurn(agent, clientId);
    },
    [agent],
  );

  /** The open question card takes a step of its model: its answers go out when the step says so. */
  const stepCard = (step: QuestionCardStep): void => {
    if (target?.kind !== "card") return;
    if (step.send) sendCard(step.state);
    else setTarget({ ...target, state: step.state });
  };
  /** Sends the open card's answers: an ask form's through `agent.ask.answer`, an open ask's as `answerOpenAsk`. */
  const sendCard = (state: QuestionCardState): void => {
    if (question === null) return;
    if (question.kind === "form") answerCard(formAnswers(question.form, state));
    else answerOpenAsk(question.ask, pageAnswer(state, 0));
    setTarget(null);
  };
  /** The card's Dismiss: the question itself goes (an ask form cancelled, an open ask resolved as dismissed). */
  const dismissCard = (): void => {
    if (question === null) return;
    if (question.kind === "form") cancelCard();
    else resolveAsk(question.ask, "dismissed");
    setTarget(null);
  };
  /**
   * The composer's send. With a question card open the words answer its shown page ("Other"). With
   * a message as the target they go out as a reply to it (`[answer to: "<its question>"] words`),
   * answering the open ask it carries (unless a session's); the draft never holds the tag.
   */
  const sendFromComposer = (words: string, sent: Photo[]): void => {
    if (target?.kind === "card" && question !== null) {
      setDraft("");
      stepCard(typeAnswer(question.questions, target.state, words));
      return;
    }
    if (preview === null) {
      sendTurn(words, sent, true);
      return;
    }
    const turn = answerText(words, preview.quote, true);
    const ask = preview.ask;
    setTarget(null);
    if (ask === undefined || ask.source === "session") sendTurn(turn, sent, true, words);
    else if (sent.length > 0) {
      sendTurn(turn, sent, true, words);
      resolveAsk(ask, "answered", words.slice(0, MAX_ASK_ANSWER));
    } else {
      setDraft("");
      resolveAsk(ask, "answered", words.slice(0, MAX_ASK_ANSWER), turn);
    }
  };

  const screen = (
    <SafeAreaView style={[styles.root, { backgroundColor: bg }]} edges={["bottom"]}>
      <View style={styles.fill}>
        {/* The list rides on the keyboard with the composer (a transform, so it never re-lays out while the keyboard moves). */}
        <Animated.View style={[styles.fill, listLiftStyle]}>
          {rows.length === 0 ? (
            <Animated.View style={[styles.fill, { paddingTop: listTop }, emptyStyle]}>
              <EmptyState
                symbol="bubble.left.and.text.bubble.right"
                title={`Say hi to ${title}`}
                body={
                  connected || snapshot !== null
                    ? "She lives on your Mac and keeps this one conversation going, day and night."
                    : "Connect to your host to load the conversation."
                }
              />
            </Animated.View>
          ) : (
            // Reply buttons and inputs in the thread's widgets answer as Isaac's turn; offline they stay disabled.
            <ReplyWidgetActions reply={connected ? widgetReply : null}>
              <FlatList
                ref={listRef}
                style={styles.fill}
                data={listed}
                inverted
                keyExtractor={(message) => message.id}
                extraData={`${latestUserId ?? ""}|${receipt ?? ""}|${String(connected)}|${[...waitingIds].join(",")}|${highlightId ?? ""}|${flash === null ? "" : `${flash.id}:${String(flash.n)}`}`}
                renderItem={({ item, index }) => {
                  const card = cardByRow.get(item.id);
                  const echo = item.id.startsWith(PENDING_ID)
                    ? pending.find((entry) => `${PENDING_ID}${entry.id}` === item.id)
                    : undefined;
                  return (
                    // Inverted: the next index is the older row above this one, and a row's top margin is the space above it.
                    <MessageAppearance
                      animate={enteringMessages.has(item.id)}
                      user={senderOf(item) === "user"}
                      gap={gapAbove(item, newestFirst[index + 1])}
                    >
                      <ReplyHighlight
                        active={item.id === highlightId}
                        flash={flash?.id === item.id ? flash.n : 0}
                      >
                        <SwipeToReply
                          enabled={connected && swipesToReply(item)}
                          onReply={() => {
                            onSwipeReply(item.id);
                          }}
                        >
                          {card !== undefined ? (
                            <AskInlineCard
                              ask={card}
                              source={card.from ?? title}
                              fill={dark ? BUBBLE_DARK : colors.surface}
                              onPick={
                                connected
                                  ? (reply) => {
                                      answerOpenAsk(card, reply);
                                    }
                                  : null
                              }
                            />
                          ) : (
                            <LocalRowFrame agent={agent} id={item.id}>
                              <Row
                                agent={agent}
                                message={item}
                                receipt={
                                  echo?.state === "unconfirmed"
                                    ? ECHO_RECEIPT.unconfirmed
                                    : item.id === latestUserId
                                      ? receipt
                                      : null
                                }
                                streaming={busy && item === newestSettled && item.role === "assistant"}
                                sessionId={sessionId}
                                local={echo?.images}
                                replies={
                                  replies !== null && item.id === replies.id
                                    ? replies.replies
                                    : bubbleMessageId(item.id) === newestReply
                                      ? null
                                      : connected
                                      ? (openAsks?.find(
                                          (entry) =>
                                            entry.messageId === item.id && waitingIds.has(item.id),
                                        )?.replies ?? null)
                                        : null
                                }
                                waiting={waitingIds.has(item.id)}
                                onReply={onRowReply}
                                onOpenImages={onOpenImages}
                                onSignIn={openSignIn}
                                onEcho={echo?.state === "unconfirmed" ? onEcho : null}
                                onQuote={onQuote}
                                title={title}
                                work={brains.get(item.id) ?? null}
                                onWork={onWork}
                              />
                            </LocalRowFrame>
                          )}
                        </SwipeToReply>
                      </ReplyHighlight>
                    </MessageAppearance>
                  );
                }}
                // Inverted: the header sits at the visual bottom, below the newest row; under it, room for the floating composer
                // that grows with the card on the UI thread, so the newest message stays just above the pill.
                ListHeaderComponent={
                  <>
                    {typing && (
                      <TypingRow
                        title={title}
                        onWork={peek ? onTypingWork : null}
                        gap={
                          newest !== undefined && senderOf(newest) === "eva" ? GAP_RUN : GAP_SENDER
                        }
                      />
                    )}
                    <Animated.View style={reserveStyle} />
                  </>
                }
                // Inverted: room at the visual top for the frosted header, and for the keyboard's lift while it is up.
                contentContainerStyle={{ paddingBottom: listTop + keyboardRoom }}
                // The scroll view is flipped, so UIKit's top inset is the visual bottom: the composer there, the header (and keyboard lift) at the visual top.
                scrollIndicatorInsets={invertedIndicatorInsets(
                  headerHeight + keyboardRoom,
                  stackHeight + COMPOSER_PILL_HEIGHT + COMPOSER_BOTTOM,
                )}
                contentOffset={{ x: 0, y: initialOffset.current }}
                onEndReached={loadOlder}
                onEndReachedThreshold={1}
                initialNumToRender={10}
                maxToRenderPerBatch={6}
                windowSize={WINDOW_SCREENS}
                viewabilityConfig={viewability.viewabilityConfig}
                onViewableItemsChanged={viewability.onViewableItemsChanged}
                {...scrollHandlers}
                // On drag, not interactive: the composer rides the keyboard's whole moves, and a finger-driven dismiss is not one it can follow without a native keyboard module.
                keyboardDismissMode="on-drag"
                keyboardShouldPersistTaps="handled"
              />
            </ReplyWidgetActions>
          )}
          {/* Pinned to the composer's top edge as it grows and lifts. */}
          <Animated.View pointerEvents="box-none" style={[styles.overComposer, overComposerStyle]}>
            <ScrollToBottom visible={awayFromBottom} onPress={scrollToBottom} />
          </Animated.View>
        </Animated.View>
        <FrostedBar
          style={[styles.header, { paddingTop: insets.top }]}
          onLayout={(event) => {
            setHeaderHeight(event.nativeEvent.layout.height);
          }}
        >
          <View style={styles.headerRow}>
            <BackButton
              onPress={() => {
                // Opened from Assistants it goes back there; a notification tap into a cold app has nothing behind it.
                if (router.canGoBack()) router.back();
                else router.replace("/assistants");
              }}
            />
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={`${title} menu`}
              onPress={openMenu}
              style={styles.identity}
            >
              <AvatarTitle name={title} portrait={portrait} motion={{ signals, paused: onCall }} />
            </Pressable>
            <ArtifactsButton
              thread={artifactsThread}
              size={HEADER_BUTTON}
              onPress={() => {
                Keyboard.dismiss();
                setArtifactsOpen(true);
              }}
            />
            <IconButton
              symbol="waveform"
              size={HEADER_BUTTON}
              glyphSize={19}
              backgroundColor="transparent"
              disabled={!connected}
              onPress={call}
              accessibilityLabel={`Call ${title}`}
            />
          </View>
          {/* What the thread runs (worker sessions, helpers, canvas rooms): one sideways row of chips under the header row (spinner and clock, then a check or red); a tap opens it. */}
          <RunningChips
            agent={agent}
            thread={artifactsThread}
            sessionId={sessionId}
            onOpenSession={(id) => {
              router.push({ pathname: "/agents/[sessionId]", params: { sessionId: id } });
            }}
            onOpenWorking={() => {
              Keyboard.dismiss();
              setArtifactsTab("subagents");
              setArtifactsOpen(true);
            }}
          />
        </FrostedBar>
        {/* No Pinned row under the header on the phone (Isaac, 2026-11-05): pins stay in the thread's Artifacts and on
            the desktop rail; `@/pins/PinnedRow` is kept for when it comes back. */}
        {/* Floats over the list at the safe-area bottom and rides on the keyboard; the list pads itself by its height. */}
        <Animated.View pointerEvents="box-none" style={[styles.composer, composerLiftStyle]}>
          {/* The Undo offer after a status card was dismissed; it outlives the card. */}
          <CardUndoToast />
          <View onLayout={onStackLayout}>
            {/* The live call with this assistant as a slim bar: the thread stays in sight; its caption shows the newest rows. */}
            <LiveCallBar agent={agent} onCaption={scrollToBottom} />
            {/* A meeting routed to this assistant: one row each, live first; a tap opens the meeting full screen. */}
            <MeetingCards agent={agent} />
            {banner !== null && (
              <View style={[styles.banner, { backgroundColor: bg }]}>
                <Banner tone="danger" message={banner} />
              </View>
            )}
            {/* The tool call the session waits on Isaac to approve. */}
            {sessionId !== null && pendingApproval !== undefined && (
              <View style={styles.approval}>
                <SessionApprovalCard sessionId={sessionId} approval={pendingApproval} />
              </View>
            )}
            {/* Every open question, one badge each; a tap opens its card as the reply target. Sending a message instead of answering an ask form cancels it (the host's bridge does). */}
            <AskBadges badges={badges} active={activeBadge} onPress={openBadge} />
            {/* The open question card grows up out of the composer, tucked behind the pill. */}
            {question !== null && cardState !== null && (
              <View style={styles.tabRow}>
                <QuestionCard
                  key={cardId}
                  frame="tab"
                  questions={question.questions}
                  state={cardState}
                  title={question.title}
                  detail={question.detail}
                  connected={connected}
                  maxBodyHeight={Math.round(windowHeight * CARD_BODY_SHARE)}
                  onStep={stepCard}
                  onSend={() => {
                    sendCard(cardState);
                  }}
                  onClose={() => {
                    setTarget(null);
                  }}
                  onDismiss={dismissCard}
                  onShowSource={
                    question.rowId === null
                      ? undefined
                      : () => {
                          if (question.rowId !== null) showRow(question.rowId, true);
                        }
                  }
                />
              </View>
            )}
          </View>
          <View style={styles.pillRow}>
            <AssistantComposer
              title={title}
              connected={connected}
              draft={draft}
              setDraft={setDraft}
              photos={photos}
              setPhotos={setPhotos}
              inputRef={composer}
              reply={
                preview === null ? undefined : (
                  <ReplyPreview
                    text={preview.quote === "" ? "Message" : preview.quote}
                    onShow={() => {
                      showRow(preview.row.id, true);
                    }}
                    onCancel={() => {
                      setTarget(null);
                    }}
                  />
                )
              }
              placeholder={cardState === null ? undefined : "Or type your own answer"}
              onComposing={(focused) => {
                setComposing(focused);
                if (focused) followContent();
              }}
              onAttach={openAttach}
              onSend={(words, sent) => {
                if (connected) sendFromComposer(words, sent);
              }}
              onWalkie={walkieOrb.start}
              height={pillHeight}
              modesActive={activeModes(modes).length > 0}
              onModes={() => {
                composer.current?.blur();
                setModesOpen(true);
              }}
            />
          </View>
        </Animated.View>
      </View>
      <ImageViewer
        images={viewerImages}
        start={viewing?.start ?? 0}
        onClose={() => {
          setViewing(null);
        }}
      />
      {walkieOrb.shown && <ListeningOrb />}
      {onCall && <CallScreen agent={agent} title={title} portrait={portrait} />}
    </SafeAreaView>
  );
  return (
    <BubbleMenuProvider thread={assistantReactionThread(agent)} onReply={replyFromMenu}>
      <View style={styles.fill}>
        {screen}
        <ArtifactsSheet
          thread={artifactsThread}
          agent={agent}
          session={sessionId}
          open={artifactsOpen}
          tab={artifactsTab}
          onClose={() => {
            setArtifactsOpen(false);
            setArtifactsTab(null);
          }}
        />
        <TurnWorkSheet actor={turnWork} />
        <ModesSheet
          open={modesOpen}
          onClose={() => {
            setModesOpen(false);
          }}
          modes={modes}
          onChange={setModes}
        />
        {/* The avatar menu, last, over everything. */}
        <AssistantMenuSheet
          open={menu.open}
          onClose={menu.close}
          title={title}
          portrait={portrait}
          models={menu.models}
          registryModel={menu.registryModel}
          sessionModel={menu.sessionModel}
          sessionThinking={menu.sessionThinking}
          connected={connected}
          onSetModel={menu.setModel}
          liveVoice={menu.liveVoice}
          onSetLiveVoice={menu.setLiveVoice}
          items={menu.items}
        />
      </View>
    </BubbleMenuProvider>
  );
}

/** Back chevron, a plain glyph on the frosted header. */
function BackButton({ onPress }: { onPress: () => void }) {
  return (
    <IconButton
      symbol="chevron.left"
      size={HEADER_BUTTON}
      glyphSize={19}
      backgroundColor="transparent"
      onPress={onPress}
      accessibilityLabel="Back"
    />
  );
}

/** A row this screen added itself (the avatar editor) can close itself; host rows pass through. */
function LocalRowFrame({
  agent,
  id,
  children,
}: {
  agent: string;
  id: string;
  children: ReactNode;
}) {
  if (!isLocalRow(id)) return <>{children}</>;
  return (
    <WidgetCloseProvider
      close={() => {
        useLocalRowsStore.getState().dismiss(agent, id);
      }}
    >
      {children}
    </WidgetCloseProvider>
  );
}

/** Space above a row: the sender gap when the row above (older) is by someone else, the run gap when it is by the same one. */
function gapAbove(message: AssistantMessage, above: AssistantMessage | undefined): number {
  if (above === undefined) return 0;
  return senderOf(message) === senderOf(above) ? GAP_RUN : GAP_SENDER;
}

/** Who a row reads as for spacing and entrance: a background message is a quiet system row, not Isaac's turn. */
function senderOf(message: AssistantMessage): "user" | "status" | "eva" {
  if (
    message.role === "status" ||
    backgroundOf(message) !== null ||
    message.guest?.kind === "join" ||
    message.guest?.kind === "leave"
  )
    return "status";
  return message.role === "user" ? "user" : "eva";
}

/** The typing dots at the live edge of the inverted list, in the incoming bubble's fill. */
function TypingRow({
  title,
  gap,
  onWork,
}: {
  title: string;
  gap: number;
  onWork: (() => void) | null;
}) {
  const colors = useColors();
  const fill = useScheme() === "dark" ? BUBBLE_DARK : colors.surface;
  return (
    <Animated.View
      entering={FadeIn.duration(180).reduceMotion(ReduceMotion.System)}
      exiting={FadeOut.duration(150).reduceMotion(ReduceMotion.System)}
      style={[styles.evaRow, { marginTop: gap }]}
    >
      <TypingDots fill={fill} label={`${title} is typing`} />
      {onWork !== null && <WorkBrain state="live" title={title} onOpen={onWork} />}
    </Animated.View>
  );
}

interface RowProps {
  /** The thread's agent id, for its acked sign-ins. */
  agent: string;
  message: AssistantMessage;
  receipt: string | null;
  streaming: boolean;
  /** The omp session the thread runs in, for fetching image bytes; null while the agent is not running. */
  sessionId: string | null;
  /** The echoed turn's images, still on the phone; shown instead of the message's host refs. */
  local: Photo[] | undefined;
  onOpenImages: (uris: string[], start: number) => void;
  /** The sign-in card was tapped. */
  onSignIn: (messageId: string, signin: NonNullable<AssistantMessage["signin"]>) => void;
  /** Tap-to-answer replies to show under the bubble: the newest settled reply's asking bubble, and any older bubble with an open ask. */
  replies: readonly string[] | null;
  /** A reply chip under `message` was tapped: send its words as Isaac's turn. */
  onReply: (message: AssistantMessage, reply: string) => void;
  /** An open ask sits on this bubble: it keeps its accent edge and the "Waiting on you" tag above it. */
  waiting: boolean;
  /** The echo's ack is overdue: Try again or take it away. Null for every other row. */
  onEcho: ((messageId: string, action: "retry" | "dismiss") => void) | null;
  /** A sent reply's quote was tapped: jump to the message it quotes. */
  onQuote: (message: AssistantMessage, quote: string) => void;
  /** The assistant's name, for the brain's VoiceOver label. */
  title: string;
  /** The brain under the last reply of a turn (Show work on); null for every other row. */
  work: Brain | null;
  /** The brain was tapped: open the work behind this reply's turn. */
  onWork: (message: AssistantMessage) => void;
}

function RowView({
  agent,
  message,
  receipt,
  streaming,
  sessionId,
  local,
  onOpenImages,
  onSignIn,
  replies,
  onReply,
  waiting,
  onEcho,
  onQuote,
  title,
  work,
  onWork,
}: RowProps) {
  // A sign-in card sits on a reply's last bubble but belongs to the host's row.
  const hostId = hostRowOf(message).id;
  const signedIn = useAssistantStore((state) => threadOf(state, agent).signedIn[hostId] === true);
  const guests = useAssistantStore((state) => state.guests);
  const colors = useColors();
  const dark = useScheme() === "dark";
  const bubbleFill = dark ? BUBBLE_DARK : colors.surface;
  const page = dark ? BG_DARK : colors.bg;
  // The echo of a turn still being sent has the phone's clock, not the host's: no reaction yet.
  const reactionKey = bubbleReactionKey(message, message.id.startsWith(PENDING_ID));
  const hasText = message.text !== "";
  const imageCount = local !== undefined ? local.length : (message.images?.length ?? 0);
  // Images stack above the text, left or right with the bubble.
  const images = (align: "flex-start" | "flex-end") =>
    imageCount === 0 ? null : (
      <View style={hasText ? styles.imagesAbove : undefined}>
        <MessageImageStack
          sessionId={sessionId}
          refs={message.images}
          local={local}
          align={align}
          onOpen={onOpenImages}
        />
      </View>
    );
  // Another assistant in the thread (a host that sends guests): its joined/left line, its bubble or its work card.
  const guestKind = guestRowKind(message, guests);
  if (guestKind !== null && message.guest !== undefined) {
    if (guestKind === "line") return <GuestLine entry={message.guest} />;
    if (guestKind === "say") return <GuestBubble entry={message.guest} />;
    return <WorkCardRow entry={message.guest} />;
  }
  // A turn Isaac did not type (a job line, heartbeat, canvas notice, handoff, tapback): a quiet centered row.
  const background = backgroundOf(message);
  if (background !== null)
    return <BackgroundRow message={background} at={message.at} fill={bubbleFill} />;
  switch (message.role) {
    case "user": {
      // A reply shows the message it answers as a one-line quote above it, and only his words in the bubble.
      const reply = replyOf(message.text);
      // A direct image link Isaac typed shows as a picture above the bubble, like an attached photo.
      const linked = userImageUrls(reply?.words ?? stripAnswerContext(message.text));
      const bubbleText = linked.rest;
      const showText = bubbleText !== "" || (imageCount === 0 && linked.urls.length === 0);
      return (
        <View style={styles.userRow}>
          {reply !== null && (
            <ReplyQuote
              quote={reply.quote}
              onPress={() => {
                onQuote(message, reply.quote);
              }}
            />
          )}
          {images("flex-end")}
          {linked.urls.length > 0 && (
            <View style={hasText ? styles.imagesAbove : undefined}>
              <MarkdownImages images={linked.urls.map((src) => ({ src, alt: "" }))} />
            </View>
          )}
          {showText && (
            <ChatBubble
              messageKey={reactionKey}
              side="right"
              text={bubbleText}
              style={styles.userBubbleFrame}
              radius={USER_RADIUS}
              ring={page}
              accessibilityLabel={bubbleText}
            >
              <View style={[styles.userBubble, { backgroundColor: colors.bubbleUser }]}>
                <Text style={styles.userText}>{bubbleText}</Text>
              </View>
            </ChatBubble>
          )}
          {receipt !== null && onEcho === null && (
            <Text variant="label" color="textMuted" style={styles.receipt}>
              {receipt}
            </Text>
          )}
          {receipt !== null && onEcho !== null && (
            <View style={styles.unconfirmed}>
              <Text variant="label" color="textMuted">
                {receipt}
              </Text>
              <Chip
                label="Try again"
                accessibilityHint="Sends the same message again; it lands once"
                onPress={() => {
                  onEcho(message.id, "retry");
                }}
              />
              <IconButton
                symbol="xmark"
                size={28}
                accessibilityLabel="Remove unconfirmed message"
                onPress={() => {
                  onEcho(message.id, "dismiss");
                }}
              />
            </View>
          )}
        </View>
      );
    }
    case "assistant": {
      // Markdown images Eva embeds stack above the bubble as tiles, as Dot's do; the prose keeps its bubble.
      // A `[[room:<id>]]` line (an assistant set up a room) is a room card under it.
      const roomed = splitRoomCards(message.text, streaming);
      const text = roomed.text;
      const { images: tiles, hasBody } = topLevelImages(text);
      const { signin } = message;
      const showBubble =
        hasBody ||
        (imageCount === 0 &&
          tiles.length === 0 &&
          signin === undefined &&
          roomed.rooms.length === 0);
      // A reply with widgets breaks out to the row's full width: its prose stays in texting bubbles,
      // each widget sits in a card of its own between them. One reaction target for the whole reply.
      const segments = hasBody ? bubbleSegments(text) : [];
      const wide = segments.some((segment) => segment.kind === "widget");
      // The whole row reports its media's failures, tiles above the bubble included (`RenderMessage`).
      return (
        <RenderMessage thread={assistantReactionThread(agent)} message={reactionKey}>
          <View style={styles.evaRow}>
            {signin !== undefined && (
              <View
                style={
                  showBubble || imageCount > 0 || tiles.length > 0 ? styles.signinAbove : undefined
                }
              >
                <SignInCard
                  host={signin.host}
                  submitted={signin.submitted === true || signedIn}
                  id={`signin:${agent}:${hostId}`}
                  onPress={() => {
                    onSignIn(hostId, signin);
                  }}
                />
              </View>
            )}
            {images("flex-start")}
            {tiles.length > 0 && (
              <View style={[styles.tiles, hasBody && styles.tilesAboveCaption]}>
                <MarkdownImages images={tiles} />
              </View>
            )}
            {showBubble && waiting && <WaitingTag />}
            {showBubble && (
              <ChatBubble
                messageKey={reactionKey}
                side="left"
                text={text}
                style={wide ? styles.evaWideFrame : styles.evaBubbleFrame}
                radius={EVA_RADIUS}
                ring={page}
              >
                {wide ? (
                  <View style={styles.segments}>
                    {segments.map((segment, i) =>
                      segment.kind === "widget" ? (
                        <View
                          key={i}
                          style={[styles.widgetCard, { backgroundColor: bubbleFill }]}
                          testID="eva-widget-card"
                        >
                          <MessageText text={segment.text} large streaming={streaming} />
                        </View>
                      ) : topLevelImages(segment.text).hasBody ? (
                        <View
                          key={i}
                          style={[
                            styles.evaBubble,
                            styles.segmentBubble,
                            { backgroundColor: bubbleFill },
                          ]}
                        >
                          <MessageText text={segment.text} large skipImages streaming={streaming} />
                        </View>
                      ) : null,
                    )}
                  </View>
                ) : (
                  <View style={[styles.evaBubble, { backgroundColor: bubbleFill }]}>
                    <MessageText text={text} large skipImages streaming={streaming} />
                  </View>
                )}
                {waiting && <WaitingMark radius={EVA_RADIUS} />}
              </ChatBubble>
            )}
            {roomed.rooms.map((r) => (
              <RoomCardRow key={r.id} refRoom={r} />
            ))}
            {replies !== null && (
              <View style={styles.replies}>
                <ReplyChips
                  replies={replies}
                  onPick={(reply) => {
                    onReply(message, reply);
                  }}
                />
              </View>
            )}
            {work !== null && (
              <WorkBrain
                state={work}
                title={title}
                onOpen={() => {
                  onWork(message);
                }}
              />
            )}
          </View>
        </RenderMessage>
      );
    }
    case "status":
      return (
        <Text variant="label" color="textMuted" style={styles.status}>
          {message.text}
        </Text>
      );
    case "card":
      return (
        <View style={styles.evaRow}>
          {message.canvas !== undefined ? (
            <CanvasEntryRow
              entry={message.canvas}
              messageId={message.id}
              origin={`/eva?agent=${encodeURIComponent(agent)}`}
            />
          ) : (
            <View style={[styles.card, { borderColor: colors.hairline }]}>
              {message.title !== undefined && message.title !== "" && (
                <Text variant="label">{message.title}</Text>
              )}
              <MessageText text={message.text} />
            </View>
          )}
        </View>
      );
    case "error":
      return (
        <View style={styles.evaRow}>
          <Callout tone="danger" title={message.title} text={message.text}>
            {message.fix !== undefined && <SigninFixAction fix={message.fix} />}
          </Callout>
        </View>
      );
  }
}

/** A snapshot redraws only the rows whose message or marks changed: unchanged messages keep their objects (`sharedSnapshot`) and the callbacks never change. */
const Row = memo(RowView);

const styles = StyleSheet.create({
  root: { flex: 1 },
  fill: { flex: 1 },
  /** Floats over the list's top; the list pads itself by its measured height. */
  header: { position: "absolute", top: 0, left: 0, right: 0 },
  headerRow: {
    height: HEADER_ROW,
    flexDirection: "row",
    alignItems: "center",
    paddingHorizontal: spacing.sm,
    gap: spacing.xs,
  },
  /** The identity takes the room the buttons leave. */
  identity: { flex: 1, minWidth: 0, paddingHorizontal: spacing.xs },
  userRow: { paddingHorizontal: spacing.lg, alignItems: "flex-end" },
  userBubbleFrame: { maxWidth: USER_MAX_WIDTH },
  userBubble: { borderRadius: USER_RADIUS, paddingVertical: 11, paddingHorizontal: 17 },
  userText: { fontSize: 17, lineHeight: 23, color: "#FFFFFF" },
  receipt: {
    marginTop: spacing.xs,
    marginRight: spacing.lg,
    fontSize: 13,
    lineHeight: 18,
    fontWeight: "400",
  },
  unconfirmed: {
    flexDirection: "row",
    alignItems: "center",
    gap: spacing.sm,
    marginTop: spacing.xs,
    marginRight: spacing.lg,
  },
  evaRow: { paddingHorizontal: spacing.lg },
  tiles: { alignItems: "flex-start" },
  tilesAboveCaption: { marginBottom: GAP_RUN },
  evaBubbleFrame: { alignSelf: "flex-start", maxWidth: "88%" },
  evaBubble: {
    borderRadius: EVA_RADIUS,
    paddingVertical: EVA_TEXT_TOP,
    paddingHorizontal: EVA_TEXT_INSET,
  },
  /** A reply with widgets: the row's full width, prose bubbles hugging the left at the usual measure. */
  evaWideFrame: { alignSelf: "stretch" },
  segments: { gap: GAP_RUN },
  segmentBubble: { alignSelf: "flex-start", maxWidth: "88%" },
  /** Padding of radii.md's difference from the bubble's, so the widget's own frame sits concentric in the card. */
  widgetCard: { borderRadius: EVA_RADIUS, padding: EVA_RADIUS - radii.md },
  card: {
    borderWidth: StyleSheet.hairlineWidth,
    borderRadius: radii.lg,
    padding: spacing.md,
    gap: spacing.sm,
  },
  status: { textAlign: "center", paddingHorizontal: spacing.xxxl, fontWeight: "400" },
  /** At the safe-area bottom, over the list (the list reserves its height); lifted by the keyboard as a transform. */
  composer: { position: "absolute", left: 0, right: 0, bottom: 0, paddingBottom: COMPOSER_BOTTOM },
  /** A zero-height line at the list's bottom, moved up to the composer's top edge: the scroll-to-bottom button sits on it. */
  overComposer: { position: "absolute", left: 0, right: 0, bottom: 0, height: 0 },
  banner: { paddingBottom: spacing.sm },
  /** The approval card over the composer. */
  approval: { paddingHorizontal: spacing.lg, paddingBottom: spacing.sm },
  /** The open question card, inset on the pill (`agents/QuestionCard` keeps its own inset from the pill's sides). */
  tabRow: { paddingHorizontal: spacing.lg },
  pillRow: { paddingHorizontal: spacing.lg },
  menuTitle: { textAlign: "center", paddingBottom: spacing.md },
  menuRows: { marginHorizontal: -spacing.xl },
  imagesAbove: { marginBottom: spacing.xs },
  signinAbove: { marginBottom: spacing.sm },
  /** Clear of the reaction badges that overlap the bubble's bottom corner. */
  replies: { marginTop: spacing.sm },
});
