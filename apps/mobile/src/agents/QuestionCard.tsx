/**
 * The question card (Relay desktop's stack AskBody look, Isaac 2026-12-11): one card for every
 * question waiting on Isaac, an assistant thread's open ask (a reply's `[[replies]]`, an omp ask
 * card, a session's ask) and a session's blocked omp ask form. The rules are the shared pure model
 * `@evaos/chat-core/question-card`; this draws it and the caller keeps its state.
 *
 * A header line (the question's header or label, a quiet "1 of 3" with chevrons only when there are
 * several, a small Dismiss and a collapse chevron), the question as the lead, full-width bordered
 * option rows (description dim under the label, a dim "Recommended", a check on picked ones;
 * toggles on a multi-choice question), then "Or type an answer" with a round send arrow. A lone
 * single-choice question answers on tap; on several pages a pick moves on and "Send N answers" sends
 * them together once each has one.
 *
 * `frame="tab"` grows up out of a composer as an inset tab tucked behind its pill (the assistant
 * thread); `frame="card"` is a floating `ui/Card` (the Agent Inbox). `FormQuestionCard` is the card
 * wired to an ask form with its own state.
 */
import { useState, type ReactNode } from "react";
import { Pressable, ScrollView, StyleSheet, View } from "react-native";
import Animated, { Keyframe, ReduceMotion } from "react-native-reanimated";
import { SymbolView } from "expo-symbols";
import { MAX_ASK_ANSWER, type AgentAsk } from "@relay/protocol";
import {
  cardComplete,
  pickOption,
  questionCardState,
  recommendedLabel,
  stepPage,
  typeAnswer,
  type CardQuestion,
  type QuestionCardState,
  type QuestionCardStep,
} from "@evaos/chat-core/question-card";
import { Button } from "@/ui/Button";
import { Card } from "@/ui/Card";
import { useComposerFill } from "@/ui/ComposerPill";
import { IconButton } from "@/ui/IconButton";
import { OptionRow } from "@/ui/OptionRow";
import { Text } from "@/ui/Text";
import { TextField } from "@/ui/TextField";
import { spacing, tabularNumbers, useColors } from "@/theme";
import { formAnswers, formQuestions, formTitle, type AskAnswer } from "./askForm";

/** How far the tab runs on under the composer pill, and its inset from the pill's sides. */
export const CARD_TUCK = 18;
const INSET = 16;
const RADIUS = 16;
/** Answers and buttons are 44pt touch targets at least. */
const TARGET = 44;
/** Room each way so a 24pt header glyph makes a 44pt target. */
const SLOP = { top: 10, bottom: 10, left: 6, right: 6 };

const RISE = new Keyframe({
  0: { opacity: 0, transform: [{ translateY: 24 }] },
  100: { opacity: 1, transform: [{ translateY: 0 }] },
})
  .duration(200)
  .reduceMotion(ReduceMotion.System);

export interface QuestionCardProps {
  questions: readonly CardQuestion[];
  state: QuestionCardState;
  /** The header line when the shown question has no header of its own (an open ask's label). */
  title: string;
  /** A quiet line under the question (what a session's ask goes with unless Isaac says otherwise). */
  detail?: string | null | undefined;
  /** False while offline: nothing could reach the host, so it takes no answers. */
  connected: boolean;
  /** A step of the model (a pick, a typed answer, a page turn); `send` says the answers go out now. */
  onStep: (step: QuestionCardStep) => void;
  /** "Send N answers" (or Send on a lone multi-choice question). */
  onSend: () => void;
  /** The collapse chevron: closes the card, the question stays open. */
  onClose?: (() => void) | undefined;
  /** Dismisses the question itself (resolve dismissed, or cancel the ask form). */
  onDismiss?: (() => void) | undefined;
  /** The header's label was tapped: show the message that asks. */
  onShowSource?: (() => void) | undefined;
  frame: "tab" | "card";
  /** Tallest the card's body may grow before it scrolls. */
  maxBodyHeight: number;
}

export function QuestionCard({ questions, state, title, detail, connected, onStep, onSend, onClose, onDismiss, onShowSource, frame, maxBodyHeight }: QuestionCardProps) {
  const colors = useColors();
  const composerFill = useComposerFill();
  const fill = frame === "tab" ? composerFill : colors.surfaceRaised;
  const page = state.page;
  const question = questions[page];
  if (question === undefined) return null;
  const several = questions.length > 1;
  const picks = state.picks[page] ?? [];
  const recommended = recommendedLabel(question);
  const label = question.header ?? title;
  const glyph = { size: 24, glyphSize: 12, backgroundColor: "transparent", tintColor: colors.textMuted, hitSlop: SLOP } as const;

  const head = (
    <View style={styles.head}>
      <Pressable
        accessibilityRole={onShowSource === undefined ? "text" : "button"}
        accessibilityHint={onShowSource === undefined ? undefined : "Shows the message"}
        disabled={onShowSource === undefined}
        onPress={onShowSource}
        style={({ pressed }) => [styles.source, pressed && styles.pressed]}
      >
        <View style={[styles.dot, { backgroundColor: colors.accent }]} />
        <Text variant="caption" color="textMuted" numberOfLines={1} style={styles.sourceText}>
          {label}
        </Text>
      </Pressable>
      {several && (
        <>
          <Text variant="caption" color="textMuted" style={[styles.count, tabularNumbers]}>
            {`${String(page + 1)} of ${String(questions.length)}`}
          </Text>
          <IconButton symbol="chevron.left" {...glyph} disabled={page === 0} accessibilityLabel="Previous question" onPress={() => { onStep({ state: stepPage(questions, state, -1), send: false }); }} />
          <IconButton symbol="chevron.right" {...glyph} disabled={page === questions.length - 1} accessibilityLabel="Next question" onPress={() => { onStep({ state: stepPage(questions, state, 1), send: false }); }} />
        </>
      )}
      {onDismiss !== undefined && (
        <Pressable accessibilityRole="button" accessibilityLabel={`Dismiss: ${question.question}`} hitSlop={SLOP} disabled={!connected} onPress={onDismiss} style={({ pressed }) => [styles.dismiss, (pressed || !connected) && styles.pressed]}>
          <Text variant="caption" color="textMuted">
            Dismiss
          </Text>
        </Pressable>
      )}
      {onClose !== undefined && <IconButton symbol="chevron.down" {...glyph} accessibilityLabel="Close the question" onPress={onClose} />}
    </View>
  );

  const body = (
    <ScrollView style={{ maxHeight: maxBodyHeight }} contentContainerStyle={styles.body} keyboardShouldPersistTaps="handled" showsVerticalScrollIndicator={false}>
      <Text style={styles.lead}>{question.question}</Text>
      {detail !== undefined && detail !== null && (
        <Text variant="caption" color="textMuted">
          {detail}
        </Text>
      )}
      {question.options.length > 0 && (
        <View style={styles.options}>
          {question.options.map((option) => {
            const picked = picks.includes(option.label);
            return (
              <OptionRow
                key={option.label}
                label={option.label}
                description={option.description}
                selected={picked}
                disabled={!connected}
                minHeight={TARGET}
                fill={fill}
                trailing={
                  <>
                    {option.label === recommended && (
                      <Text variant="caption" color="textMuted">
                        Recommended
                      </Text>
                    )}
                    {picked && <SymbolView name="checkmark" size={13} weight="semibold" tintColor={colors.accent} />}
                  </>
                }
                onPress={() => {
                  onStep(pickOption(questions, state, option.label));
                }}
              />
            );
          })}
        </View>
      )}
      <AnswerField
        key={`${question.id}:${String(page)}`}
        initial={state.typed[page] ?? ""}
        placeholder={question.options.length > 0 ? "Or type an answer" : "Type an answer"}
        label={question.question}
        connected={connected}
        fill={fill}
        onAnswer={(text) => {
          onStep(typeAnswer(questions, state, text));
        }}
      />
      {(several || question.multi) && (
        <View style={styles.foot}>
          <Button
            label={several ? `Send ${String(questions.length)} answers` : "Send"}
            pill
            height={32}
            disabled={!connected || !cardComplete(state)}
            onPress={onSend}
          />
        </View>
      )}
    </ScrollView>
  );

  if (frame === "card") {
    return (
      <Card>
        {head}
        {body}
      </Card>
    );
  }
  return (
    <Animated.View entering={RISE} style={styles.tabHost}>
      <View style={[styles.tab, { backgroundColor: fill, borderColor: colors.hairline }]}>
        {head}
        {body}
      </View>
    </Animated.View>
  );
}

/** "Or type an answer": its own draft until sent, which answers the shown page ("Other"). */
function AnswerField({ initial, placeholder, label, connected, fill, onAnswer }: { initial: string; placeholder: string; label: string; connected: boolean; fill: string; onAnswer: (text: string) => void }) {
  const colors = useColors();
  const [draft, setDraft] = useState(initial);
  const typed = draft.trim();
  const ready = connected && typed !== "";
  const send = (): void => {
    if (ready) onAnswer(typed.slice(0, MAX_ASK_ANSWER));
  };
  const arrow: ReactNode = (
    <IconButton
      symbol="arrow.up"
      size={28}
      glyphSize={13}
      hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
      disabled={!ready}
      backgroundColor={typed === "" ? "transparent" : colors.accent}
      tintColor={typed === "" ? colors.textMuted : "#FFFFFF"}
      accessibilityLabel="Send answer"
      onPress={send}
    />
  );
  return (
    <TextField
      value={draft}
      onChangeText={setDraft}
      placeholder={placeholder}
      editable={connected}
      onSubmit={send}
      maxLength={MAX_ASK_ANSWER}
      minHeight={TARGET}
      fill={fill}
      accessibilityLabel={`Answer: ${label}`}
      trailing={arrow}
    />
  );
}

export interface FormQuestionCardProps {
  ask: AgentAsk;
  connected: boolean;
  onSubmit: (results: AskAnswer[]) => void;
  /** Dismisses the ask unanswered (omp's dialog resolves as cancelled). */
  onCancel: () => void;
  maxBodyHeight: number;
}

/** A session's ask form as a floating question card that keeps its own answers. Key it by the ask's id. */
export function FormQuestionCard({ ask, connected, onSubmit, onCancel, maxBodyHeight }: FormQuestionCardProps) {
  const [questions] = useState(() => formQuestions(ask));
  const [state, setState] = useState(() => questionCardState(questions));
  const submit = (s: QuestionCardState): void => {
    onSubmit(formAnswers(ask, s));
  };
  return (
    <QuestionCard
      questions={questions}
      state={state}
      title={formTitle(ask)}
      connected={connected}
      frame="card"
      maxBodyHeight={maxBodyHeight}
      onDismiss={onCancel}
      onStep={(step) => {
        setState(step.state);
        if (step.send) submit(step.state);
      }}
      onSend={() => {
        submit(state);
      }}
    />
  );
}

const styles = StyleSheet.create({
  tabHost: { marginHorizontal: INSET, marginBottom: -CARD_TUCK },
  tab: {
    borderWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: 0,
    borderTopLeftRadius: RADIUS,
    borderTopRightRadius: RADIUS,
    overflow: "hidden",
    paddingBottom: CARD_TUCK,
  },
  head: { flexDirection: "row", alignItems: "center", gap: 2, height: 36, marginTop: spacing.xs, paddingLeft: spacing.lg, paddingRight: spacing.sm },
  source: { flex: 1, minWidth: 0, flexDirection: "row", alignItems: "center", gap: 6 },
  sourceText: { flexShrink: 1 },
  dot: { width: 6, height: 6, borderRadius: 3 },
  count: { paddingHorizontal: spacing.xs },
  dismiss: { paddingHorizontal: spacing.sm, height: 24, justifyContent: "center" },
  pressed: { opacity: 0.5 },
  body: { paddingHorizontal: spacing.lg, paddingTop: spacing.xs, paddingBottom: spacing.md, gap: 10 },
  lead: { fontWeight: "600" },
  options: { gap: 6 },
  foot: { flexDirection: "row", justifyContent: "flex-end" },
});
