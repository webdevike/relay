import {
  createContext,
  useContext,
  useDeferredValue,
  useEffect,
  useMemo,
  useRef,
  type ReactNode,
} from 'react'
import { createStore, useStore } from 'zustand'
import {
  MantineProvider,
  type CSSVariablesResolver,
  type MantineThemeOverride,
} from '@mantine/core'
import {
  THEME_PRESETS as RELAY_THEME_PRESETS,
  cssVariablesFor,
  themeOverrideFor,
  type ColorScheme,
  type ThemeConfig,
} from '@relay/widget-runtime/theme'
import '@relay/widget-runtime/theme-components.css'
import { invoke } from '../ipc'
import { accentMarks, defaultLook, parseLook, quietMarks, type ShellLook } from './look'
import { LOOK_PRESETS } from './look-presets'

// The theme model, presets and their Mantine override live in @relay/widget-runtime/theme, shared
// with agent-made widgets; this module is the editor's store, persistence and provider.

/**
 * A desktop theme: the shared Mantine config plus the shell look (background, surfaces, labels,
 * decorations; theme/look.ts), which only the desktop shell draws.
 */
export type RelayThemeConfig = ThemeConfig & { look: ShellLook }

export interface RelayThemePreset {
  config: RelayThemeConfig
  label: string
  value: string
}

/**
 * Relay Desktop's built-in presets: the shared ones with the focus ring off and the default look,
 * then the looks from the theme prototypes. The ring stays a setting (Settings > Theme), it just
 * starts off in every theme; the shared runtime (agent-made widgets) keeps its own default.
 */
export const THEME_PRESETS: RelayThemePreset[] = [
  ...RELAY_THEME_PRESETS.map((p) => ({
    ...p,
    config: { ...p.config, look: defaultLook },
  })),
  ...LOOK_PRESETS,
].map((p) => ({ ...p, config: { ...p.config, focusRing: 'never' as const } }))

/**
 * The shared config agent-made widgets and prototypes draw with: the theme without the shell
 * look, which only the window draws (so a look edit never reloads a widget page).
 */
export function widgetConfig(config: RelayThemeConfig): ThemeConfig {
  const { look: _look, ...shared } = config
  return shared
}

/**
 * A theme Isaac saved: his own (`value` starts with `user-`) or his version of a built-in preset
 * (same `value` as the preset, replacing it until he resets it).
 */
export interface UserTheme {
  config: RelayThemeConfig
  label: string
  value: string
}

/**
 * The editor works on a draft (`present`, with undo history, and the `preset` it started from)
 * that only the editor and its preview show. The window draws `applied` until Apply copies the
 * draft over; Revert puts the draft back to it. Only the applied theme is saved to theme.json.
 */
interface ThemeHistory {
  future: RelayThemeConfig[]
  past: RelayThemeConfig[]
  present: RelayThemeConfig
  /** The theme the edits started from; `present` differs from its saved config while unsaved. */
  preset: string
  /** What the window shows, and the theme it came from. */
  applied: RelayThemeConfig
  appliedPreset: string
  themes: UserTheme[]
  /** Light or dark: Isaac's appearance, independent of the preset (a preset never changes it). */
  colorScheme: ColorScheme
}

export interface SavedTheme {
  config: RelayThemeConfig
  preset: string
  themes: UserTheme[]
  colorScheme: ColorScheme
}

// A store rather than Texo's component state, so the boot path and e2e hooks can reach it.
export const themeStore = createStore<ThemeHistory>(() => ({
  future: [],
  past: [],
  present: THEME_PRESETS[0]!.config,
  preset: THEME_PRESETS[0]!.value,
  applied: THEME_PRESETS[0]!.config,
  appliedPreset: THEME_PRESETS[0]!.value,
  themes: [],
  colorScheme: 'light',
}))

const isScheme = (v: unknown): v is ColorScheme => v === 'light' || v === 'dark'

/**
 * A saved config merged over the Default preset, so keys added since it was saved get values.
 * Files written before the ring defaulted to off hold 'auto' only because that was the old
 * default, so `migrate` reads it as 'never'; an explicit 'always' is kept.
 */
function configFrom(value: unknown, migrate: boolean): RelayThemeConfig {
  // Older files kept the scheme inside the config; it moved out of the config.
  const { colorScheme: _legacy, ...rest } = value as Partial<RelayThemeConfig> & {
    colorScheme?: unknown
  }
  if (migrate && rest.focusRing === 'auto') rest.focusRing = 'never'
  // Files written before the look existed get the default look: the window as it always was.
  return { ...THEME_PRESETS[0]!.config, ...rest, look: parseLook(rest.look) }
}

function themesFrom(value: unknown, migrate: boolean): UserTheme[] {
  if (!Array.isArray(value)) return []
  const out: UserTheme[] = []
  for (const item of value) {
    if (typeof item !== 'object' || item === null) continue
    const { value: name, label, config } = item as Record<string, unknown>
    if (typeof name !== 'string' || typeof label !== 'string') continue
    if (typeof config !== 'object' || config === null) continue
    if (out.some((t) => t.value === name)) continue
    out.push({ value: name, label, config: configFrom(config, migrate) })
  }
  return out
}

/** Persisted state merged over the Default preset, as Texo restores it; anything else is ignored. */
export function parseSavedTheme(value: unknown): SavedTheme | undefined {
  if (typeof value !== 'object' || value === null) return undefined
  const {
    config,
    preset: name,
    colorScheme,
    themes,
    focusRingMigrated,
  } = value as Record<string, unknown>
  if (typeof config !== 'object' || config === null || typeof name !== 'string') return undefined
  const legacy = (config as { colorScheme?: unknown }).colorScheme
  const migrate = focusRingMigrated !== true
  const saved = themesFrom(themes, migrate)
  const known = THEME_PRESETS.some((p) => p.value === name) || saved.some((t) => t.value === name)
  return {
    config: configFrom(config, migrate),
    // Older builds marked any edit 'custom' and lost the theme it started from.
    preset: known ? name : THEME_PRESETS[0]!.value,
    themes: saved,
    colorScheme: isScheme(colorScheme) ? colorScheme : isScheme(legacy) ? legacy : 'light',
  }
}

/** Replaces the whole history without persisting: the seed, not an edit. */
export function seedTheme(initial: SavedTheme | undefined): void {
  const config = initial?.config ?? THEME_PRESETS[0]!.config
  const preset = initial?.preset ?? THEME_PRESETS[0]!.value
  seeding = true
  try {
    themeStore.setState({
      future: [],
      past: [],
      present: config,
      preset,
      applied: config,
      appliedPreset: preset,
      themes: initial?.themes ?? [],
      colorScheme: initial?.colorScheme ?? 'light',
    })
  } finally {
    seeding = false
  }
}

/** Built-in presets (with Isaac's saved versions in their place) followed by his own themes. */
export function allThemes(themes: UserTheme[]): RelayThemePreset[] {
  const byValue = new Map(themes.map((t) => [t.value, t]))
  return [
    ...THEME_PRESETS.map((p) => byValue.get(p.value) ?? p),
    ...themes.filter((t) => !THEME_PRESETS.some((p) => p.value === t.value)),
  ]
}

export const isBuiltIn = (value: string): boolean => THEME_PRESETS.some((p) => p.value === value)

/** Deep equality that ignores key order: a config read back from theme.json orders keys its own way. */
function sameValue(a: unknown, b: unknown): boolean {
  if (a === b) return true
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false
  if (Array.isArray(a) !== Array.isArray(b)) return false
  const ka = Object.keys(a)
  const kb = Object.keys(b)
  if (ka.length !== kb.length) return false
  const rb = b as Record<string, unknown>
  return ka.every((k) => k in rb && sameValue((a as Record<string, unknown>)[k], rb[k]))
}

const sameConfig = (a: RelayThemeConfig, b: RelayThemeConfig): boolean => sameValue(a, b)

/** Whether the editor differs from the saved config of the theme it started from. */
export function isDirty(state: Pick<ThemeHistory, 'present' | 'preset' | 'themes'>): boolean {
  const base = allThemes(state.themes).find((t) => t.value === state.preset)
  return !base || !sameConfig(base.config, state.present)
}

/** Whether the editor holds a draft the window does not show yet (Apply / Revert). */
export function isPending(
  state: Pick<ThemeHistory, 'present' | 'preset' | 'applied' | 'appliedPreset'>,
): boolean {
  return state.preset !== state.appliedPreset || !sameConfig(state.applied, state.present)
}

/** Shows the draft in the window and saves it. */
export function applyTheme(): void {
  themeStore.setState((s) => ({ applied: s.present, appliedPreset: s.preset }))
}

/** Puts the draft back to what the window shows (one undo step, so the draft can come back). */
export function revertTheme(): void {
  themeStore.setState((s) =>
    isPending(s)
      ? { past: [...s.past, s.present], future: [], present: s.applied, preset: s.appliedPreset }
      : s,
  )
}

export function updateConfig(update: (config: RelayThemeConfig) => RelayThemeConfig): void {
  themeStore.setState((current) => ({
    future: [],
    past: [...current.past, current.present],
    present: update(current.present),
  }))
}

export function applyPreset(presetName: string): void {
  const selected = allThemes(themeStore.getState().themes).find((t) => t.value === presetName)
  if (!selected) return
  themeStore.setState((current) => ({
    future: [],
    past: [...current.past, current.present],
    present: selected.config,
    preset: selected.value,
  }))
}

/** Saves the edits into the theme they started from (a built-in keeps its name, now his version). */
export function saveTheme(): void {
  themeStore.setState((current) => {
    const base = allThemes(current.themes).find((t) => t.value === current.preset)
    const label = base?.label ?? 'Untitled theme'
    const entry: UserTheme = { value: current.preset, label, config: current.present }
    const exists = current.themes.some((t) => t.value === current.preset)
    return {
      themes: exists
        ? current.themes.map((t) => (t.value === current.preset ? entry : t))
        : [...current.themes, entry],
    }
  })
}

export function themeSlug(label: string): string {
  const slug = label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
  return slug || 'theme'
}

/** Saves the editor as a new theme of his own and switches to it. Returns its value. */
export function saveThemeAs(label: string): string {
  const name = label.trim().slice(0, 80) || 'Untitled theme'
  const taken = new Set(allThemes(themeStore.getState().themes).map((t) => t.value))
  const stem = `user-${themeSlug(name)}`
  let value = stem
  for (let n = 2; taken.has(value); n++) value = `${stem}-${n}`
  themeStore.setState((current) => ({
    themes: [...current.themes, { value, label: name, config: current.present }],
    preset: value,
  }))
  return value
}

/** A built-in goes back to how it ships; the editor follows when it's the current theme. */
export function resetTheme(value: string): void {
  const original = THEME_PRESETS.find((p) => p.value === value)
  if (!original) return
  themeStore.setState((current) => ({
    themes: current.themes.filter((t) => t.value !== value),
    ...(current.preset === value
      ? { past: [...current.past, current.present], future: [], present: original.config }
      : {}),
  }))
}

/** Removes one of his own themes; when it's the current one the editor goes to Default. */
export function deleteTheme(value: string): void {
  if (isBuiltIn(value)) return
  themeStore.setState((current) => {
    const themes = current.themes.filter((t) => t.value !== value)
    if (current.preset !== value) return { themes }
    const fallback = allThemes(themes)[0]!
    return {
      themes,
      preset: fallback.value,
      past: [...current.past, current.present],
      future: [],
      present: fallback.config,
    }
  })
}

export function undo(): void {
  themeStore.setState((current) => {
    const previous = current.past.at(-1)
    if (!previous) return current
    return {
      future: [current.present, ...current.future],
      past: current.past.slice(0, -1),
      present: previous,
    }
  })
}

export function redo(): void {
  themeStore.setState((current) => {
    const next = current.future[0]
    if (!next) return current
    return {
      future: current.future.slice(1),
      past: [...current.past, current.present],
      present: next,
    }
  })
}

/** Switches light or dark only: the preset and the edit history stay as they are. */
export function setColorScheme(colorScheme: ColorScheme): void {
  themeStore.setState({ colorScheme })
}

let unsubscribePersist: (() => void) | null = null
/** True while seedTheme writes the store: a seed is what theme.json already holds. */
let seeding = false

/** Saves the applied theme, his saved themes and the scheme to theme.json; a draft never saves. */
export function persistTheme(): void {
  unsubscribePersist?.()
  unsubscribePersist = themeStore.subscribe((state, previous) => {
    if (
      seeding ||
      (state.applied === previous.applied &&
        state.appliedPreset === previous.appliedPreset &&
        state.themes === previous.themes &&
        state.colorScheme === previous.colorScheme)
    )
      return
    void invoke('theme.save', {
      config: state.applied,
      preset: state.appliedPreset,
      themes: state.themes,
      colorScheme: state.colorScheme,
      focusRingMigrated: true,
    }).catch(() => {})
  })
}

/** The editor's draft and its actions (Settings > Theme and its preview). */
export function useThemeConfig() {
  const config = useStore(themeStore, (s) => s.present)
  const presetName = useStore(themeStore, (s) => s.preset)
  const themes = useStore(themeStore, (s) => s.themes)
  const dirty = useStore(themeStore, isDirty)
  const pending = useStore(themeStore, isPending)
  const canUndo = useStore(themeStore, (s) => s.past.length > 0)
  const canRedo = useStore(themeStore, (s) => s.future.length > 0)
  const options = useMemo(() => allThemes(themes), [themes])
  return {
    applyPreset,
    applyTheme,
    canRedo,
    canUndo,
    config,
    dirty,
    options,
    pending,
    preset: presetName,
    redo,
    revertTheme,
    themes,
    undo,
    updateConfig,
  }
}

/**
 * The applied theme as the window shows it: ThemeProvider renders a switch as a deferred,
 * interruptible render (React slices it across frames), so this lags the store by that render.
 * Surfaces that follow the theme read it here, not from the store: a store subscriber re-renders
 * synchronously in the switch's own task, so the whole switch would land in one frame again.
 */
const ShownThemeContext = createContext<{ config: RelayThemeConfig; scheme: ColorScheme } | null>(
  null,
)

/** The theme the window shows (not the editor's draft): for surfaces that follow it. */
export function useAppliedConfig(): RelayThemeConfig {
  const shown = useContext(ShownThemeContext)
  // Outside ThemeProvider (tests, detached roots) the store itself.
  const applied = useStore(themeStore, (s) => (shown ? null : s.applied))
  return shown ? shown.config : (applied as RelayThemeConfig)
}

export function useColorScheme(): ColorScheme {
  return useStore(themeStore, (s) => s.colorScheme)
}

function lookOf(config: RelayThemeConfig, scheme: ColorScheme) {
  return {
    look: config.look,
    scheme,
    colors: config.semantic[scheme],
    accent: config.primaryPalette[config.primaryShade[scheme]],
    primary: config.primaryColor,
  }
}

/** What the draft's shell look draws with (the editor's preview): look, scheme, colors, accent. */
export function useLook() {
  const config = useStore(themeStore, (s) => s.present)
  const scheme = useStore(themeStore, (s) => s.colorScheme)
  return lookOf(config, scheme)
}

/** What the window's shell look draws with: the shown theme's look, scheme, colors, accent. */
export function useAppliedLook() {
  const shown = useContext(ShownThemeContext)
  const config = useStore(themeStore, (s) => (shown ? null : s.applied))
  const scheme = useStore(themeStore, (s) => (shown ? null : s.colorScheme))
  const c = shown ? shown.config : (config as RelayThemeConfig)
  const sc = shown ? shown.scheme : (scheme as ColorScheme)
  return useMemo(() => lookOf(c, sc), [c, sc])
}

/** Set by the editor's preview: components inside it follow the draft look, not the window's. */
export const DraftLookContext = createContext<ShellLook | null>(null)

/** One part of the look (a stable object until it is edited), for components that follow it. */
export function useLookPart<T>(select: (look: ShellLook) => T): T {
  const draft = useContext(DraftLookContext)
  const shown = useContext(ShownThemeContext)
  const applied = useStore(themeStore, (s) => (draft || shown ? null : select(s.applied.look)))
  if (draft) return select(draft)
  if (shown) return select(shown.config.look)
  return applied as T
}

/** Edits the look of the theme being edited (one undo step, unsaved until he saves). */
export function updateLook(update: (look: ShellLook) => ShellLook): void {
  updateConfig((c) => ({ ...c, look: update(c.look) }))
}

/** The draft a dragging control started from; set while a look slider drags. */
let previewBase: RelayThemeConfig | null = null

/**
 * Moves the draft while a slider drags with no undo step per frame; `commitLookPreview` on
 * release makes it one undo step.
 */
export function previewLook(update: (look: ShellLook) => ShellLook): void {
  previewBase ??= themeStore.getState().present
  themeStore.setState({ present: { ...previewBase, look: update(previewBase.look) } })
}

export function commitLookPreview(): void {
  const base = previewBase
  if (!base) return
  previewBase = null
  themeStore.setState((c) => ({ past: [...c.past, base], future: [], present: { ...c.present } }))
}

/**
 * Mantine's theme for the shell: the shared override plus class hooks for parts Mantine has no
 * variable for, which look.css styles only under a look (glass) and the default never touches.
 */
function shellTheme(config: RelayThemeConfig): MantineThemeOverride {
  const theme = themeOverrideFor(config)
  return {
    ...theme,
    components: {
      ...theme.components,
      SegmentedControl: {
        classNames: { root: 'relay-segmented', indicator: 'relay-segmented-indicator' },
      },
    },
  }
}

export function ThemeProvider({ children }: { children: ReactNode }) {
  // A theme switch restyles the whole window: deferred, React renders it in slices between
  // frames instead of one long task (a store update renders synchronously otherwise).
  const config = useDeferredValue(useStore(themeStore, (s) => s.applied))
  const scheme = useDeferredValue(useStore(themeStore, (s) => s.colorScheme))
  const mantineTheme = useMemo(() => shellTheme(config), [config])
  const resolver = useMemo<CSSVariablesResolver>(() => () => cssVariablesFor(config), [config])
  const shown = useMemo(() => ({ config, scheme }), [config, scheme])
  const body = config.semantic[scheme].body
  useEffect(() => {
    // Shell CSS and e2e read the scheme here; the window behind the renderer follows the body color.
    document.documentElement.dataset['resolved'] = scheme
    void invoke('app.setBackground', { color: body }).catch(() => {})
  }, [scheme, body])
  useEffect(() => {
    document.documentElement.dataset['focusRing'] = config.focusRing
  }, [config.focusRing])
  return (
    <MantineProvider theme={mantineTheme} cssVariablesResolver={resolver} forceColorScheme={scheme}>
      <ShownThemeContext.Provider value={shown}>{children}</ShownThemeContext.Provider>
    </MantineProvider>
  )
}

/**
 * The editor's preview column: everything inside draws with the draft theme, not the window's.
 * Mantine writes the draft's variables on this element (`.relay-draft-scope`, where tokens.css
 * re-resolves the --eva-* tokens too), Mantine components inside take the draft theme, and
 * look-following components read the draft look (DraftLookContext).
 */
export function DraftThemeScope({ children }: { children: ReactNode }) {
  const config = useStore(themeStore, (s) => s.present)
  const scheme = useStore(themeStore, (s) => s.colorScheme)
  const mantineTheme = useMemo(() => shellTheme(config), [config])
  const resolver = useMemo<CSSVariablesResolver>(() => () => cssVariablesFor(config), [config])
  const root = useRef<HTMLDivElement>(null)
  return (
    <MantineProvider
      theme={mantineTheme}
      cssVariablesResolver={resolver}
      forceColorScheme={scheme}
      cssVariablesSelector=".relay-draft-scope"
      deduplicateCssVariables={false}
      withGlobalClasses={false}
      getRootElement={() => root.current ?? undefined}
    >
      <DraftLookContext.Provider value={config.look}>
        <div
          ref={root}
          className="relay-draft-scope"
          data-mantine-color-scheme={scheme}
          // Over the scope's own Mantine variables (its stylesheet rule): the look's readable
          // unfilled accent controls and quiet text, as the window has them.
          style={{
            ...accentMarks(
              config.look,
              scheme,
              config.semantic[scheme],
              config.primaryPalette[config.primaryShade[scheme]],
              config.primaryColor,
            ),
            ...quietMarks(config.look, scheme, config.semantic[scheme]),
          }}
        >
          {children}
        </div>
      </DraftLookContext.Provider>
    </MantineProvider>
  )
}
