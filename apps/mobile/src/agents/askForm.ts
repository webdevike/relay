/**
 * An omp ask form (`AgentAsk`, the session's blocked `ask`) on the question card
 * (`@evaos/chat-core/question-card`): its questions as the card's pages, and the card's picks and
 * typed answers back as the `agent.ask.answer` results the host has always taken. No React Native
 * imports.
 */
import type { AgentAsk } from "@relay/protocol";
import type { CardQuestion, QuestionCardState } from "@evaos/chat-core/question-card";

/** One answer per question: chosen option labels, or free text the user typed instead. */
export interface AskAnswer {
  id: string;
  selectedOptions: string[];
  customInput?: string;
}

/** The form's questions, one card page each. */
export function formQuestions(ask: AgentAsk): CardQuestion[] {
  return ask.questions.map((q) => ({
    id: q.id,
    question: q.question,
    ...(q.header === undefined || q.header === "" ? {} : { header: q.header }),
    options: q.options.map((option) => ({ label: option.label, ...(option.description === undefined ? {} : { description: option.description }) })),
    ...(q.recommended === undefined ? {} : { recommended: q.recommended }),
    multi: q.multi === true,
  }));
}

/** The answers to send: typed text wins over picks for a question, as on desktop. */
export function formAnswers(ask: AgentAsk, s: QuestionCardState): AskAnswer[] {
  return ask.questions.map((q, i) => {
    const typed = (s.typed[i] ?? "").trim();
    return typed !== "" ? { id: q.id, selectedOptions: [], customInput: typed } : { id: q.id, selectedOptions: [...(s.picks[i] ?? [])] };
  });
}

/** A form's badge and card title: its one question's header (else the question), or how many it asks. */
export function formTitle(ask: AgentAsk): string {
  const only = ask.questions.length === 1 ? ask.questions[0] : undefined;
  if (only === undefined) return `${String(ask.questions.length)} questions`;
  return only.header !== undefined && only.header !== "" ? only.header : only.question;
}
