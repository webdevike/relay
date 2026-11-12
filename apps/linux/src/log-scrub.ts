// Content-free logging for a managed host (host.json `managed` present). Its stdout and stderr are
// what `docker logs` exports to the operator, who sees health and usage but never what the
// household says or asks. Every console line of the serve process goes through `scrubLogLine`:
//
// - lines that only exist to carry content are dropped: call transcripts (`heard "..."`), the
//   voice and speech-recognition workers' own output;
// - quoted text ("...", '...', `...`, “...”), `[[...]]` reply tokens, parenthesized text
//   (session titles, device names, reasons) and email addresses are replaced with `…`;
// - whatever follows a content key (heard, said, text, prompt, reply, answer, question, message)
//   or an error marker (`failed:`, `error:`) is cut: error lines keep only what failed and its code;
// - a line is at most `MAX_LINE` characters.
//
// Timestamps, ids, codes, counts and durations survive.

import { format } from "node:util";

export const MAX_LINE = 200;

/** Lines whose whole point is content: dropped. */
const DROP = [/\bheard "/, /(?:^|\s)voice \[/, /(?:^|\s)asr: /, /\bcall \S+: (?:said|filler)\b/];

const REDACT: readonly [RegExp, string][] = [
  [/\[\[[\s\S]*?\]\]/g, "[[…]]"],
  [/"(?:[^"\\]|\\.)*"/g, '"…"'],
  [/“[^”]*”/g, "“…”"],
  [/`[^`]*`/g, "`…`"],
  // A quote opens after a space or line start and closes before a space, punctuation or line end, so "Jane's" is no quote.
  [/(^|[\s(=:])'[^'\n]*'(?=$|[\s),.;:])/g, "$1'…'"],
  [/[^\s()<>"']+@[^\s()<>"']+\.[^\s()<>"']+/g, "…@…"],
  // Session titles, device names, error reasons: parenthesized text is never kept.
  [/\([^()]*\)/g, "(…)"],
  [/\b(heard|said|text|prompt|reply|answer|question|message)(\s*[:=]\s*|\s+).*$/i, "$1 …"],
  [/\b(failed|error|refused|rejected)\s*:\s.*$/i, "$1: …"],
  // `TypeError: <message>`, `SyntaxError: ...`, `SomeException: ...`: the message may be anything.
  [/\b([A-Za-z]*(?:Error|Exception))\s*:\s.*$/, "$1: …"],
];

/** `line` without content; null when the whole line is content and must not be logged. */
export function scrubLogLine(line: string): string | null {
  if (DROP.some((pattern) => pattern.test(line))) return null;
  let out = line.replace(/[\r\n]+/g, " ");
  for (const [pattern, replacement] of REDACT) out = out.replace(pattern, replacement);
  return out.length > MAX_LINE ? `${out.slice(0, MAX_LINE - 1)}…` : out;
}

/**
 * Routes console.log/info/warn/error/debug of this process through `scrubLogLine` (a managed
 * host's serve process only). Each call's arguments are formatted into one line first.
 */
export function installContentFreeConsole(): void {
  /* eslint-disable no-console -- this is the console, wrapped */
  for (const method of ["log", "info", "warn", "error", "debug"] as const) {
    const write = console[method].bind(console);
    console[method] = (...args: unknown[]): void => {
      for (const line of format(...args).split("\n")) {
        const scrubbed = scrubLogLine(line);
        if (scrubbed !== null && scrubbed !== "") write(scrubbed);
      }
    };
  }
  /* eslint-enable no-console */
}
