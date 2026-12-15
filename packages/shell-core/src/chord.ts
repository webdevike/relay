/** Hotkey chord normalisation and the README chord table (D-11, D-14). */

/**
 * True on macOS. The renderer (sandboxed, no `process`) reads `navigator.platform`; main reads
 * `process.platform`. Off macOS the app modifier is Ctrl: Super belongs to the desktop.
 */
function detectMac(): boolean {
  // Either global may be missing (and untyped) depending on the runtime and tsconfig.
  const runtime: { navigator?: { platform?: unknown }; process?: { platform?: unknown } } =
    globalThis
  const nav = runtime.navigator?.platform
  if (typeof nav === 'string' && nav !== '') return /^mac/i.test(nav)
  const proc = runtime.process?.platform
  return typeof proc === 'string' ? proc === 'darwin' : true
}

export const IS_MAC = detectMac()

/** The app modifier is held: Cmd on macOS, Ctrl elsewhere (Super still counts there). */
export function isMod(e: { metaKey?: boolean; ctrlKey?: boolean }, mac: boolean = IS_MAC): boolean {
  return mac ? e.metaKey === true : e.ctrlKey === true || e.metaKey === true
}

/**
 * A chord written for macOS as this platform's keyboard produces it. Off macOS Ctrl is the app
 * modifier (`cmd` in chords), so a macOS `ctrl+` chord is pressed as `cmd+` there.
 */
export function platformChord(chord: string, mac: boolean = IS_MAC): string {
  if (mac) return chord
  const parts = chord.split('+')
  const out = parts.map((p) => (p === 'ctrl' && parts.length > 1 ? 'cmd' : p))
  return [...new Set(out.slice(0, -1)), out[out.length - 1]!].join('+')
}

const KEY_NAMES: Record<string, string> = {
  '⌃': 'Ctrl',
  '⌘': 'Ctrl',
  '⌥': 'Alt',
  '⇧': 'Shift',
  '↩': 'Enter',
  '↵': 'Enter',
  '←': 'Left',
  '→': 'Right',
  '↑': 'Up',
  '↓': 'Down',
}

/**
 * Shortcut text written with macOS glyphs (`⌘⇧F`, `⌥⌘↩`, "press ⌘P") as this platform shows it:
 * unchanged on macOS, `Ctrl+Shift+F`, `Ctrl+Alt+Enter`, "press Ctrl+P" elsewhere.
 */
export function keyLabel(text: string, mac: boolean = IS_MAC): string {
  if (mac) return text
  return text.replace(/([⌃⌘⌥⇧]+) ?([↩↵←→↑↓]|[^\s⌃⌘⌥⇧)])/g, (_m, mods: string, key: string) => {
    const set = new Set([...mods].map((g) => KEY_NAMES[g]!))
    const order = ['Ctrl', 'Alt', 'Shift'].filter((m) => set.has(m))
    return [...order, KEY_NAMES[key] ?? key.toUpperCase()].join('+')
  })
}

export interface KeyLike {
  key: string
  code: string
  metaKey?: boolean
  ctrlKey?: boolean
  altKey?: boolean
  shiftKey?: boolean
  isComposing?: boolean
}

/** The subset of Electron's `Input` this needs. */
export interface InputLike {
  type: string
  key: string
  code?: string
  meta?: boolean
  control?: boolean
  shift?: boolean
  alt?: boolean
  isAutoRepeat?: boolean
}

const BARE_MODIFIERS = new Set(['meta', 'shift', 'control', 'alt', 'os', 'altgraph', 'capslock'])

function keyPart(key: string, code: string | undefined): string {
  if (code) {
    const digit = /^Digit([0-9])$/.exec(code)
    if (digit) return digit[1]!
    if (code === 'BracketLeft') return '['
    if (code === 'BracketRight') return ']'
    if (code === 'Backslash') return '\\'
    const letter = /^Key([A-Z])$/.exec(code)
    if (letter) return letter[1]!.toLowerCase()
  }
  if (key === 'Escape') return 'escape'
  return key.toLowerCase()
}

function build(
  key: string,
  code: string | undefined,
  m: boolean | undefined,
  c: boolean | undefined,
  a: boolean | undefined,
  s: boolean | undefined,
  mac: boolean,
): string | null {
  if (BARE_MODIFIERS.has(key.toLowerCase())) return null
  const parts: string[] = []
  // Off macOS Ctrl is the app modifier: Ctrl+T is `cmd+t`, like Cmd+T on a Mac.
  if (mac ? m : m || c) parts.push('cmd')
  if (mac && c) parts.push('ctrl')
  if (a) parts.push('alt')
  if (s) parts.push('shift')
  parts.push(keyPart(key, code))
  return parts.join('+')
}

export function chordOf(e: KeyLike, mac: boolean = IS_MAC): string | null {
  if (e.isComposing) return null
  return build(e.key, e.code, e.metaKey, e.ctrlKey, e.altKey, e.shiftKey, mac)
}

export function chordOfInput(input: InputLike, mac: boolean = IS_MAC): string | null {
  if (input.type !== 'keyDown' || input.isAutoRepeat) return null
  return build(input.key, input.code, input.meta, input.control, input.alt, input.shift, mac)
}

export type ActionId =
  | 'new-todo'
  | 'reload'
  | 'toggle-sidebar'
  | 'toggle-panel'
  | 'focus-search'
  | 'new-tab'
  | 'close-tab'
  | 'history-back'
  | 'history-forward'
  | 'dismiss'
  | 'split-right'
  | 'split-down'
  | 'focus-pane-left'
  | 'focus-pane-right'
  | 'focus-pane-up'
  | 'focus-pane-down'
  | 'close-pane'
  | 'zoom-pane'
  | 'copy-link'

export const GLOBAL_CHORDS: ReadonlyArray<{ chord: string; action: ActionId }> = [
  { chord: 'cmd+n', action: 'new-todo' },
  { chord: 'cmd+r', action: 'reload' },
  { chord: 'cmd+b', action: 'toggle-sidebar' },
  { chord: 'cmd+shift+b', action: 'toggle-panel' },
  { chord: 'cmd+f', action: 'focus-search' },
  { chord: 'cmd+t', action: 'new-tab' },
  { chord: 'cmd+w', action: 'close-tab' },
  { chord: 'cmd+[', action: 'history-back' },
  { chord: 'cmd+]', action: 'history-forward' },
  // Back and Forward on the arrows too, except where they move the caret or the page (router.ts).
  { chord: 'cmd+arrowleft', action: 'history-back' },
  { chord: 'cmd+arrowright', action: 'history-forward' },
  { chord: 'escape', action: 'dismiss' },
  // Panes (tiling): split the focused pane, move between panes, close or maximize it.
  { chord: 'cmd+\\', action: 'split-right' },
  { chord: 'cmd+shift+\\', action: 'split-down' },
  { chord: 'cmd+alt+arrowleft', action: 'focus-pane-left' },
  { chord: 'cmd+alt+arrowright', action: 'focus-pane-right' },
  { chord: 'cmd+alt+arrowup', action: 'focus-pane-up' },
  { chord: 'cmd+alt+arrowdown', action: 'focus-pane-down' },
  { chord: 'cmd+alt+w', action: 'close-pane' },
  { chord: 'cmd+alt+enter', action: 'zoom-pane' },
  // Copies a relay:// link to the focused tab.
  { chord: 'cmd+shift+c', action: 'copy-link' },
]

/**
 * The assistant rail's switch chords: Ctrl+1..9 and Cmd+1..9 open the rail's nth assistant (off
 * macOS Ctrl is the app modifier, so both are `cmd+n` there). Web pages forward them too.
 */
export function assistantChords(
  mac: boolean = IS_MAC,
): ReadonlyArray<{ chord: string; n: number }> {
  return [1, 2, 3, 4, 5, 6, 7, 8, 9].flatMap((n) =>
    mac
      ? [
          { chord: `ctrl+${n}`, n },
          { chord: `cmd+${n}`, n },
        ]
      : [{ chord: `cmd+${n}`, n }],
  )
}

export const ASSISTANT_CHORDS = assistantChords()

const BY_CHORD = new Map(GLOBAL_CHORDS.map((c) => [c.chord, c.action]))

export function actionFor(chord: string): ActionId | null {
  return BY_CHORD.get(chord) ?? null
}

/**
 * Chords a focused terminal lets escape to the app; the rest belong to the shell program. Off
 * macOS the app's Ctrl chords are the shell's own keys (tmux Ctrl+B, readline Ctrl+W and Ctrl+T),
 * so only Ctrl+Shift+B escapes as is and Ctrl+Shift+T / Ctrl+Shift+W stand in for new and close
 * tab (TERMINAL_ALIASES), as Linux terminals do.
 */
export function terminalPassThrough(mac: boolean = IS_MAC): readonly string[] {
  return mac ? ['cmd+shift+b', 'cmd+b', 'cmd+t', 'cmd+w', 'cmd+q'] : ['cmd+shift+b']
}

/** In a focused terminal, the chord pressed for an app chord whose own keys the shell keeps. */
export function terminalAliases(mac: boolean = IS_MAC): Readonly<Record<string, string>> {
  return mac ? {} : { 'cmd+shift+t': 'cmd+t', 'cmd+shift+w': 'cmd+w' }
}

export const TERMINAL_PASS_THROUGH = terminalPassThrough()
export const TERMINAL_ALIASES = terminalAliases()

/** Browser panel page scope. cmd+[ and cmd+] belong to main tab history (D-14). */
export const PAGE_BROWSER_CHORDS = {
  'cmd+l': 'focus-address',
  'cmd+alt+i': 'devtools',
} as const

/**
 * Chords that keep their normal meaning in a text field, an editor, the terminal or a web page
 * (caret to line start and end, the page's own history): the router skips them there, and a web
 * page never forwards them.
 */
export const TEXT_OWNED_CHORDS: Readonly<Record<string, true>> = {
  'cmd+arrowleft': true,
  'cmd+arrowright': true,
}

export const FORWARD_FROM_GUEST: ReadonlySet<string> = new Set([
  ...GLOBAL_CHORDS.map((c) => c.chord).filter(
    (c) => c !== 'escape' && TEXT_OWNED_CHORDS[c] !== true,
  ),
  'cmd+l',
  ...ASSISTANT_CHORDS.map((c) => c.chord),
])

const NATIVE_EDIT = new Set(['cmd+c', 'cmd+v', 'cmd+x', 'cmd+a', 'cmd+z', 'cmd+shift+z'])

export function isNativeEditChord(chord: string): boolean {
  return NATIVE_EDIT.has(chord)
}
