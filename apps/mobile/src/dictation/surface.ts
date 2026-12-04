/**
 * Marks prompts sent from the phone so the agent knows where Isaac is typing:
 * `<surface>iPhone - Relay</surface>` on its own first line, with the thread's composer modes
 * away from their default after it (`<surface>iPhone - Relay · modes: widgets=more</surface>`).
 * Slash commands stay untagged (omp only reads them at the start of a prompt). Every client's tag
 * is stripped before display, with `untagged` from @relay/protocol.
 */
import { activeModes, modesDetail, type Modes } from "@evaos/chat-core/modes";

export const SURFACE = "iPhone - Relay";

export function tagged(text: string, modes?: Modes): string {
  if (text.trim() === "" || /^\s*\//.test(text)) return text;
  return `<surface>${SURFACE}${modesDetail(modes)}</surface>\n${text}`;
}

/** An assistant turn's text: as typed, or tagged when the thread has a mode away from its default. */
export function turnText(text: string, modes: Modes): string {
  return activeModes(modes).length === 0 ? text : tagged(text, modes);
}
