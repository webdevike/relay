import type { AgentAsk } from "@relay/protocol";

/** One answer per question: chosen option labels and/or typed text. A single-select never carries both (omp refuses that shape); a multi-select may carry picks and an "Other" text together, or neither. */
export interface AskAnswer {
  id: string;
  selectedOptions: string[];
  customInput?: string;
}

/** What the card holds while the ask is open: the page shown, the picks and the typed answers, by question id. */
export interface AskDraft {
  step: number;
  selections: Record<string, string[]>;
  customs: Record<string, string>;
}

export type AskAction =
  /** An option tapped on page `index`: single-select replaces the pick, multi-select toggles it. */
  | { type: "pick"; index: number; label: string }
  /** The typed answer of page `index` changed; on a single-select any text supersedes the pick, on a multi-select the picks stay. */
  | { type: "custom"; index: number; text: string }
  /** Moves on from page `from`; a no-op once the card is no longer on that page, so a late timer or a double tap never skips one. */
  | { type: "advance"; from: number }
  | { type: "back" }
  | { type: "goto"; index: number };

export const initialDraft: AskDraft = { step: 0, selections: {}, customs: {} };

/** Whether a question holds something: a picked option or typed text. */
export function isAnswered(draft: AskDraft, id: string): boolean {
  return (draft.selections[id]?.length ?? 0) > 0 || (draft.customs[id]?.trim().length ?? 0) > 0;
}

/**
 * Whether a question may be left as it is: a multi-select may be answered empty (omp allows an empty
 * `selectedOptions` there), a single-select needs a pick or typed text. The protocol carries no
 * required flag, so multi-select is the only field shape that is optional.
 */
export function isComplete(ask: AgentAsk, draft: AskDraft, id: string): boolean {
  return ask.questions.find((q) => q.id === id)?.multi === true || isAnswered(draft, id);
}

/** The index of the first question that cannot be submitted as it is, or -1 when every one can. */
export function firstUnanswered(ask: AgentAsk, draft: AskDraft): number {
  return ask.questions.findIndex((q) => !isComplete(ask, draft, q.id));
}

/** Whether tapping an option on page `index` moves to the next page by itself: single-select, not the last page. */
export function advancesOnPick(ask: AgentAsk, index: number): boolean {
  return ask.questions[index]?.multi !== true && index < ask.questions.length - 1;
}

export function reduceAsk(ask: AgentAsk, draft: AskDraft, action: AskAction): AskDraft {
  const last = ask.questions.length - 1;
  switch (action.type) {
    case "pick": {
      const question = ask.questions[action.index];
      if (question === undefined) return draft;
      const current = draft.selections[question.id] ?? [];
      const next =
        question.multi === true
          ? current.includes(action.label)
            ? current.filter((label) => label !== action.label)
            : [...current, action.label]
          : [action.label];
      return {
        ...draft,
        selections: { ...draft.selections, [question.id]: next },
        customs: question.multi === true ? draft.customs : { ...draft.customs, [question.id]: "" },
      };
    }
    case "custom": {
      const question = ask.questions[action.index];
      if (question === undefined) return draft;
      return {
        ...draft,
        customs: { ...draft.customs, [question.id]: action.text },
        selections: action.text.length > 0 && question.multi !== true ? { ...draft.selections, [question.id]: [] } : draft.selections,
      };
    }
    case "advance":
      return draft.step === action.from ? { ...draft, step: Math.min(draft.step + 1, last) } : draft;
    case "back":
      return { ...draft, step: Math.max(0, draft.step - 1) };
    case "goto":
      return { ...draft, step: Math.max(0, Math.min(action.index, last)) };
  }
}

/** The answers to send: on a single-select typed text wins over the pick (never both), on a multi-select picks and typed text go together. */
export function answersOf(ask: AgentAsk, draft: AskDraft): AskAnswer[] {
  return ask.questions.map((q) => {
    const custom = draft.customs[q.id]?.trim() ?? "";
    const picks = draft.selections[q.id] ?? [];
    if (q.multi === true) return custom.length > 0 ? { id: q.id, selectedOptions: picks, customInput: custom } : { id: q.id, selectedOptions: picks };
    return custom.length > 0 ? { id: q.id, selectedOptions: [], customInput: custom } : { id: q.id, selectedOptions: picks };
  });
}
