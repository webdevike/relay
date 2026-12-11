/**
 * omp's `ask` tool form (`Dialog` kind `form`, its HTML) as the question card: one page per named
 * field in form order, and the card's answers back as the form data omp's RPC takes
 * (`extension_ui_response` `{ data }`). The rules follow omp's own form dialog (tools/html-form,
 * the same ones the relay-bridge mirrors to the phone through apps/linux ask-form.ts): radios,
 * checkboxes and a <select> are choices (an option's `value`, a list for checkboxes or a multiple
 * select of more than one option), a preset choice is the recommended answer, a radio or checkbox
 * group of two or more with no "Other" option also takes a typed answer, and text inputs and
 * textareas take typed text (a preset value, else "Leave blank", is the one option). Fields the card
 * leaves out (hidden inputs, unnamed fields) keep the form's own values on omp's side. Uses the
 * renderer's DOMParser.
 */
import type { CardQuestion, QuestionCardState } from '@evaos/chat-core/question-card'

/** The one option a text field with nothing preset shows: picking it submits the field empty. */
export const LEAVE_BLANK = 'Leave blank'

interface Field {
  name: string
  kind: 'choice' | 'text'
  /** Each card option's submitted value, by option index. */
  values: string[]
  /** A typed answer is the field's value. */
  typed: boolean
  /** The value is a list (checkboxes, a multiple select). */
  array: boolean
}

export interface FormCard {
  questions: CardQuestion[]
  /** Every page takes a typed answer: the composer is the card's "Other". */
  typed: boolean
  /** The form data for the card's answers. */
  data(s: QuestionCardState): Record<string, string | string[]>
}

const flat = (t: string | null | undefined): string => (t ?? '').replace(/\s+/g, ' ').trim()
const CONTROLS = 'input, select, textarea'
const NOT_TEXT = new Set([
  'hidden',
  'radio',
  'checkbox',
  'submit',
  'button',
  'reset',
  'image',
  'file',
])

/** An element's text without the text of the controls inside it (a <select>'s options). */
function ownText(el: Element): string {
  const copy = el.cloneNode(true) as Element
  for (const c of copy.querySelectorAll('select, textarea')) c.remove()
  return flat(copy.textContent)
}

/** `label`, or `label (2)`, `label (3)`... when an earlier option already reads the same. */
function distinct(label: string, taken: Set<string>): string {
  let candidate = label
  for (let n = 2; taken.has(candidate); n += 1) candidate = `${label} (${n})`
  taken.add(candidate)
  return candidate
}

export function formCard(html: string): FormCard {
  const doc = new DOMParser().parseFromString(html, 'text/html')
  const root = doc.querySelector('form') ?? doc.body
  const labels = [...root.querySelectorAll('label')]
  const labelOf = (el: Element): string => {
    const id = el.getAttribute('id')
    const byFor = id ? labels.find((l) => l.getAttribute('for') === id) : undefined
    const label = byFor ?? el.closest('label')
    const text = label ? ownText(label) : ''
    return text || flat(el.getAttribute('aria-label') ?? el.getAttribute('title'))
  }
  /** What a field asks: its fieldset's legend, else the text block before it, else its name. */
  const questionOf = (el: Element, name: string, own: string): string => {
    const legend = el.closest('fieldset')?.querySelector(':scope > legend')
    if (legend) return flat(legend.textContent)
    if (own) return own
    let at: Element | null = el.closest('label') ?? el
    while (at && at !== root) {
      let prev = at.previousElementSibling
      while (prev) {
        if (prev.querySelector(CONTROLS) === null && !prev.matches(CONTROLS)) {
          const text = flat(prev.textContent)
          if (text) return text
        }
        prev = prev.previousElementSibling
      }
      at = at.parentElement
    }
    return name.replace(/[_-]+/g, ' ')
  }

  const fields: Field[] = []
  const questions: CardQuestion[] = []
  const groups = new Map<string, { field: Field; question: CardQuestion; taken: Set<string> }>()
  // Question ids are the field names (`name (2)` for a repeat).
  const ids = new Set<string>()
  for (const el of root.querySelectorAll(CONTROLS)) {
    const name = el.getAttribute('name') ?? ''
    if (name === '' || el.hasAttribute('disabled')) continue
    const tag = el.localName
    const type = (el.getAttribute('type') ?? 'text').toLowerCase()
    if (tag === 'input' && (type === 'radio' || type === 'checkbox')) {
      const value = el.getAttribute('value') ?? 'on'
      const key = `${type}:${name}`
      let group = groups.get(key)
      if (group === undefined) {
        const field: Field = { name, kind: 'choice', values: [], typed: false, array: false }
        const question: CardQuestion = {
          id: distinct(name, ids),
          question: questionOf(el, name, ''),
          options: [],
          multi: false,
        }
        group = { field, question, taken: new Set() }
        groups.set(key, group)
        fields.push(field)
        questions.push(question)
      }
      const label = distinct(labelOf(el) || value, group.taken)
      if (el.hasAttribute('checked') && group.question.recommended === undefined)
        group.question.recommended = group.question.options.length
      group.question.options.push({ label })
      group.field.values.push(value)
      group.field.array = type === 'checkbox' && group.field.values.length > 1
      group.question.multi = group.field.array
      continue
    }
    if (tag === 'select') {
      const taken = new Set<string>()
      const field: Field = { name, kind: 'choice', values: [], typed: false, array: false }
      const question: CardQuestion = {
        id: distinct(name, ids),
        question: questionOf(el, name, labelOf(el)),
        options: [],
        multi: false,
      }
      for (const o of el.querySelectorAll('option')) {
        if (o.hasAttribute('disabled')) continue
        const text = flat(o.textContent)
        if (o.hasAttribute('selected') && question.recommended === undefined)
          question.recommended = question.options.length
        question.options.push({ label: distinct(text || (o.getAttribute('value') ?? ''), taken) })
        field.values.push(o.getAttribute('value') ?? text)
      }
      if (question.options.length === 0) continue
      field.array = el.hasAttribute('multiple') && field.values.length > 1
      question.multi = field.array
      // A single select submits its first option untouched.
      if (!field.array && question.recommended === undefined) question.recommended = 0
      fields.push(field)
      questions.push(question)
      continue
    }
    if (tag === 'input' && NOT_TEXT.has(type)) continue
    const preset = tag === 'textarea' ? (el.textContent ?? '') : (el.getAttribute('value') ?? '')
    const shown = flat(preset)
    fields.push({ name, kind: 'text', values: [preset], typed: true, array: false })
    questions.push({
      id: distinct(name, ids),
      question: questionOf(el, name, labelOf(el)),
      options: [{ label: shown === '' ? LEAVE_BLANK : shown }],
      ...(shown === '' ? {} : { recommended: 0 }),
      multi: false,
    })
  }
  // omp's "Other": a radio or checkbox group of two or more where no option already says Other.
  for (const { field, question } of groups.values()) {
    field.typed =
      question.options.length > 1 && !question.options.some((o) => /^\s*other\b/i.test(o.label))
  }

  return {
    questions,
    typed: fields.length > 0 && fields.every((f) => f.typed),
    data(s) {
      const data: Record<string, string | string[]> = {}
      fields.forEach((f, i) => {
        const q = questions[i]!
        const typed = (s.typed[i] ?? '').trim()
        const picked = (s.picks[i] ?? []).flatMap((label) => {
          const ix = q.options.findIndex((o) => o.label === label)
          return ix >= 0 ? [f.values[ix]!] : []
        })
        if (f.kind === 'text') {
          if (typed !== '') data[f.name] = typed
          else if (picked.length > 0)
            data[f.name] = q.options[0]!.label === LEAVE_BLANK ? '' : picked[0]!
          return
        }
        const other = f.typed && typed !== '' ? [typed] : []
        if (f.array) data[f.name] = [...picked, ...other]
        else if (other.length > 0) data[f.name] = other[0]!
        else if (picked.length > 0) data[f.name] = picked[0]!
      })
      return data
    },
  }
}
