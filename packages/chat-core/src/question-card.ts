/**
 * The question card (Relay desktop and the phone): one card for every question waiting on Isaac, an
 * open ask of an assistant's thread (a reply's `[[replies: ...]]`, an omp ask card) and a session's
 * blocked `ask` or `select`. One question per page; a pick on a lone single-choice question answers
 * at once, a pick on a page of several moves on to the next unanswered page, and the card sends once
 * every page has an answer. A typed answer (the card's field, or the composer while the card is the
 * reply target: "Other") replaces the page's picks. Pure; each app draws it and keeps the state.
 */
// Types are spelled out here (the same shapes as `dialogs.ts`' `AskQuestion`, `Dialog` and
// `DialogAnswer`) so the phone can take this module without compiling the frame parser.

/** One question of the card: omp's `AskQuestion`. */
export interface CardQuestion {
  id: string
  question: string
  header?: string
  options: { label: string; description?: string }[]
  recommended?: number
  multi: boolean
}

export interface QuestionCardState {
  page: number
  picks: readonly (readonly string[])[]
  typed: readonly string[]
}

/** What a step did: the next state, and whether the card's answers go out now. */
export interface QuestionCardStep {
  state: QuestionCardState
  send: boolean
}

/** A dialog the card draws: omp's `ask`, or an extension's `select` (`Dialog` of those kinds). */
export type ChoiceDialog =
  | { kind: 'select'; id: string; title: string; options: CardQuestion['options'] }
  | { kind: 'ask'; id: string; questions: CardQuestion[] }

/** The answer a choice dialog takes: `DialogAnswer` of its kind. */
export type ChoiceAnswer =
  | { kind: 'select'; value: string }
  | {
      kind: 'ask'
      answers: Array<{ id: string; picked: string[] } | { id: string; typed: string }>
    }

/** A choice dialog's questions, one per page (a `select` is one single-choice question). */
export function dialogQuestions(d: ChoiceDialog): CardQuestion[] {
  return d.kind === 'ask'
    ? d.questions
    : [{ id: d.id, question: d.title, options: d.options, multi: false }]
}

/** An open ask as the card's one question: its answers as options. */
export function askQuestions(ask: {
  id: string
  question: string
  replies: readonly string[]
}): CardQuestion[] {
  return [
    {
      id: ask.id,
      question: ask.question,
      options: ask.replies.map((label) => ({ label })),
      multi: false,
    },
  ]
}

export function questionCardState(questions: readonly CardQuestion[]): QuestionCardState {
  return { page: 0, picks: questions.map(() => []), typed: questions.map(() => '') }
}

export function pageAnswered(s: QuestionCardState, page: number): boolean {
  return (s.picks[page]?.length ?? 0) > 0 || (s.typed[page] ?? '').trim() !== ''
}

export function cardComplete(s: QuestionCardState): boolean {
  return s.picks.every((_, i) => pageAnswered(s, i))
}

/** After page `from` got its answer: a lone question sends, else the next unanswered page shows. */
function moveOn(
  questions: readonly CardQuestion[],
  s: QuestionCardState,
  from: number,
): QuestionCardStep {
  if (questions.length === 1) return { state: s, send: true }
  const next = s.picks.findIndex((_, i) => i !== from && !pageAnswered(s, i))
  return { state: next < 0 ? s : { ...s, page: next }, send: false }
}

/** Isaac picks option `label` on the shown page: toggled on a multi-choice page, else chosen. */
export function pickOption(
  questions: readonly CardQuestion[],
  s: QuestionCardState,
  label: string,
): QuestionCardStep {
  const page = s.page
  const q = questions[page]
  if (q === undefined) return { state: s, send: false }
  const cur = s.picks[page] ?? []
  const nextPick = q.multi
    ? cur.includes(label)
      ? cur.filter((l) => l !== label)
      : [...cur, label]
    : [label]
  const state: QuestionCardState = {
    page,
    picks: s.picks.map((p, i) => (i === page ? nextPick : p)),
    typed: s.typed.map((t, i) => (i === page ? '' : t)),
  }
  return q.multi ? { state, send: false } : moveOn(questions, state, page)
}

/** Isaac types an answer for the shown page ("Other"): it replaces the page's picks, then moves on. */
export function typeAnswer(
  questions: readonly CardQuestion[],
  s: QuestionCardState,
  text: string,
): QuestionCardStep {
  const page = s.page
  const value = text.trim()
  if (value === '' || questions[page] === undefined) return { state: s, send: false }
  const state: QuestionCardState = {
    page,
    picks: s.picks.map((p, i) => (i === page ? [] : p)),
    typed: s.typed.map((t, i) => (i === page ? value : t)),
  }
  return moveOn(questions, state, page)
}

/** The card `by` pages on, held at either end. */
export function stepPage(
  questions: readonly CardQuestion[],
  s: QuestionCardState,
  by: number,
): QuestionCardState {
  const page = Math.min(questions.length - 1, Math.max(0, s.page + by))
  return page === s.page ? s : { ...s, page }
}

/** A page's answer as words: what was typed, else the picks joined. */
export function pageAnswer(s: QuestionCardState, page: number): string {
  const typed = (s.typed[page] ?? '').trim()
  return typed !== '' ? typed : (s.picks[page] ?? []).join(', ')
}

/** The answer a choice dialog takes (omp's `ask` answers, or a `select`'s value): unchanged from before the card. */
export function dialogAnswerOf(
  d: ChoiceDialog,
  questions: readonly CardQuestion[],
  s: QuestionCardState,
): ChoiceAnswer {
  if (d.kind === 'select') return { kind: 'select', value: s.picks[0]?.[0] ?? '' }
  return {
    kind: 'ask',
    answers: questions.map((q, i) => {
      const typed = (s.typed[i] ?? '').trim()
      return typed !== '' ? { id: q.id, typed } : { id: q.id, picked: [...(s.picks[i] ?? [])] }
    }),
  }
}

/** The option a question recommends (omp's `recommended` index), when it names one of its options. */
export function recommendedLabel(q: CardQuestion): string | null {
  return q.recommended === undefined ? null : (q.options[q.recommended]?.label ?? null)
}
