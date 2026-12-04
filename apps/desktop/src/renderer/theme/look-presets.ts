import type { MantineColorsTuple } from '@mantine/core'
import { defaultConfig, type SemanticColors, type ThemeConfig } from '@relay/widget-runtime/theme'
import { ANIM_SCENES } from './anim'
import { defaultLook, type ShellLook } from './look'

/**
 * The four looks from the theme prototypes (work/relay-themes-proto), as ordinary theme presets:
 * colors for light and dark, an accent, a radius, and a shell look. Each is a starting point he
 * edits and saves like any built-in.
 */

const green: MantineColorsTuple = [
  '#ebfbee',
  '#d3f9d8',
  '#b2f2bb',
  '#8ce99a',
  '#69db7c',
  '#51cf66',
  '#40c057',
  '#37b24d',
  '#2f9e44',
  '#2b8a3e',
]
const yellow: MantineColorsTuple = [
  '#fff9db',
  '#fff3bf',
  '#ffec99',
  '#ffe066',
  '#ffd43b',
  '#fcc419',
  '#fab005',
  '#f59f00',
  '#f08c00',
  '#e67700',
]
const orange: MantineColorsTuple = [
  '#fff4e6',
  '#ffe8cc',
  '#ffd8a8',
  '#ffc078',
  '#ffa94d',
  '#ff922b',
  '#fd7e14',
  '#f76707',
  '#e8590c',
  '#d9480f',
]

interface LookPreset {
  value: string
  label: string
  config: ThemeConfig & { look: ShellLook }
}

function lookPreset(
  value: string,
  label: string,
  theme: Partial<ThemeConfig> & { semantic: Record<'light' | 'dark', SemanticColors> },
  look: {
    background: Partial<ShellLook['background']>
    surface: Partial<ShellLook['surface']>
    chatBackdrop?: Partial<ShellLook['chatBackdrop']>
    labels?: ShellLook['labels']
    decorations?: Partial<ShellLook['decorations']>
    input: ShellLook['input']['style']
  },
): LookPreset {
  return {
    value,
    label,
    config: {
      ...defaultConfig,
      ...theme,
      look: {
        ...defaultLook,
        background: { ...defaultLook.background, ...look.background },
        surface: { ...defaultLook.surface, ...look.surface },
        chatBackdrop: { ...defaultLook.chatBackdrop, ...look.chatBackdrop },
        labels: look.labels ?? defaultLook.labels,
        decorations: { ...defaultLook.decorations, ...look.decorations },
        // A look preset sets everything together: floating panels with the chat as text on the
        // art, activity as a tree, subtle motion with the dot-grid spinner (each can be changed).
        activity: { ...defaultLook.activity, style: 'tree' },
        motion: { level: 'subtle', spinner: 'dots' },
        layout: { panels: 'floating', chat: 'text' },
        input: { style: look.input },
      },
    },
  }
}

export const LOOK_PRESETS: LookPreset[] = [
  lookPreset(
    'forest-glass',
    'Forest Glass',
    {
      primaryColor: 'green',
      primaryPalette: green,
      // Shade 6 in both schemes with dark marks on fills: white on these greens is under 4.5:1.
      primaryShade: { light: 6, dark: 6 },
      autoContrast: true,
      defaultRadius: 'lg',
      semantic: {
        light: {
          body: '#f4f8f3',
          card: '#ffffff',
          border: '#cfdccd',
          dimmed: '#5f7262',
          placeholder: '#9aab9b',
          input: '#ffffff',
          muted: '#e6efe4',
          surface: '#eaf2e8',
          popover: '#ffffff',
          text: '#14261a',
        },
        dark: {
          body: '#0d1a12',
          card: '#10261a',
          border: '#2a4733',
          dimmed: '#a3b5a2',
          placeholder: '#6f8570',
          input: '#132b1d',
          muted: '#1a3324',
          surface: '#122a1c',
          popover: '#132b1d',
          text: '#eef5ec',
        },
      },
    },
    {
      background: { kind: 'image', image: 'still:forest-glass', dim: 0 },
      surface: {
        style: 'glass',
        tint: { light: '#f2f8f1', dark: '#10261a' },
        opacity: 0.45,
        blur: 10,
      },
      input: 'pill',
    },
  ),
  lookPreset(
    'mecha-hangar',
    'Mecha Hangar',
    {
      primaryColor: 'yellow',
      primaryPalette: yellow,
      primaryShade: { light: 6, dark: 4 },
      // Yellow fills need dark marks.
      autoContrast: true,
      defaultRadius: 'xs',
      semantic: {
        light: {
          body: '#f3f5fb',
          card: '#ffffff',
          border: '#cdd4e6',
          dimmed: '#5b6787',
          placeholder: '#98a2bd',
          input: '#ffffff',
          muted: '#e5e9f4',
          surface: '#eceff8',
          popover: '#ffffff',
          text: '#111a33',
        },
        dark: {
          body: '#050914',
          card: '#0a1228',
          border: '#25335c',
          dimmed: '#a3afcf',
          placeholder: '#5d6a8f',
          input: '#0d1630',
          muted: '#141e3d',
          surface: '#0c1530',
          popover: '#0d1630',
          text: '#e9eefc',
        },
      },
    },
    {
      // The bundled illustration of the hangar; the readable wash (readable.ts) covers light mode.
      background: { kind: 'image', image: 'still:mecha-hangar', dim: 0 },
      surface: {
        style: 'glass',
        tint: { light: '#eef2fb', dark: '#0a1228' },
        opacity: 0.45,
        blur: 10,
      },
      labels: 'mono',
      decorations: { hazardStripes: true },
      input: 'bracketed',
    },
  ),
  lookPreset(
    'koi-pond',
    'Koi Pond',
    {
      primaryColor: 'orange',
      primaryPalette: orange,
      // Shade 6 in both schemes with dark marks on fills: white on these oranges is under 4.5:1.
      primaryShade: { light: 6, dark: 6 },
      autoContrast: true,
      defaultRadius: 'xl',
      semantic: {
        light: {
          body: '#effaf5',
          card: '#ffffff',
          border: '#c9e6da',
          dimmed: '#4f6f66',
          placeholder: '#8fb0a6',
          input: '#ffffff',
          muted: '#e0f3ea',
          surface: '#e8f7f0',
          popover: '#ffffff',
          text: '#14302a',
        },
        dark: {
          body: '#0c201b',
          card: '#12302a',
          border: '#24493f',
          dimmed: '#9cbdb3',
          placeholder: '#5c7f75',
          input: '#143229',
          muted: '#183a31',
          surface: '#12302a',
          popover: '#143229',
          text: '#e6f7f0',
        },
      },
    },
    {
      background: {
        kind: 'scene',
        scene: 'koi-pond',
        anim: { ...ANIM_SCENES['koi-pond'].defaults, palette: 'theme' },
        dim: 0,
      },
      surface: {
        style: 'glass',
        tint: { light: '#ffffff', dark: '#12302a' },
        opacity: 0.5,
        blur: 6,
      },
      input: 'minimal',
    },
  ),
  lookPreset(
    'dusk-observatory',
    'Dusk Observatory',
    {
      primaryColor: 'orange',
      primaryPalette: orange,
      primaryShade: { light: 6, dark: 6 },
      autoContrast: true,
      defaultRadius: 'xl',
      fontFamilyHeadings: '"New York", "Iowan Old Style", Georgia, serif',
      semantic: {
        light: {
          body: '#fff7f2',
          card: '#ffffff',
          border: '#eed6cb',
          dimmed: '#7d5f62',
          placeholder: '#b79a9a',
          input: '#ffffff',
          muted: '#f8e9e2',
          surface: '#fbefe9',
          popover: '#ffffff',
          text: '#2a1430',
        },
        dark: {
          body: '#1d1230',
          card: '#2a1430',
          border: '#4e3050',
          dimmed: '#d6b9b0',
          placeholder: '#8a6c78',
          input: '#2e1836',
          muted: '#36203d',
          surface: '#2a1632',
          popover: '#2e1836',
          text: '#fff3ea',
        },
      },
    },
    {
      background: { kind: 'image', image: 'still:dusk-observatory', dim: 0 },
      surface: {
        style: 'glass',
        tint: { light: '#fff6f0', dark: '#2a1430' },
        opacity: 0.4,
        blur: 12,
      },
      input: 'card',
    },
  ),
]
