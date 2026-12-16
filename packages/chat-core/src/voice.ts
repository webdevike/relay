/**
 * A call's turns as the chat shows them. The host (apps/linux/src/assistant/voice.ts owns the
 * format) sends each thing Isaac says on a call as a user turn whose first line is a
 * `[Voice call: ...]` note to the agent, and the agent puts what he should read after a line
 * holding only `[[details]]`: the call speaks what comes before it, the chat shows all of it.
 */

const VOICE_OPENING = '[Voice call'
const DETAILS_LINE = /^[ \t]*\[\[details\]\][ \t]*$/m

/** Isaac's words of a call turn without the note to the agent; any other text as is. */
export function withoutVoiceNote(text: string): string {
  if (!text.startsWith(VOICE_OPENING)) return text
  const newline = text.indexOf('\n')
  return newline === -1 ? '' : text.slice(newline + 1).trim()
}

/** A reply with its details marker line as a paragraph break; text without one as is. */
export function withoutDetailsMarker(text: string): string {
  const match = DETAILS_LINE.exec(text)
  if (match === null) return text
  const before = text.slice(0, match.index).trimEnd()
  const after = text.slice(match.index + match[0].length).trimStart()
  return `${before}\n\n${after}`.trim()
}
