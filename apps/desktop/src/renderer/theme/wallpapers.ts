import type { ColorScheme } from '@relay/widget-runtime/theme'

/**
 * The pictures that ship with Relay (from work/relay-theme-art): 16 illustrations made for Relay
 * and 8 photos and paintings from Wikimedia Commons, each 2560x1440 JPEG plus a 384 px thumb.
 * Every file is its own asset: a thumb loads when the picker shows it, a full picture only when a
 * look shows it. `credit` is the attribution shown with the picture (the CC BY licences require
 * it; the public-domain and CC0 ones name their author too).
 *
 * A night picture can ship its day: `<slug>-day.jpg` beside it is the same painting repainted in
 * daylight, and a light scheme shows that instead (`light`), as a dynamic desktop wallpaper does.
 * Dark art under a light scheme could only be washed toward the page into fog; its day keeps the
 * colour and asks the glass over it for little.
 */

export interface Wallpaper {
  /** The look's `background.image` value. */
  value: `still:${string}`
  label: string
  group: 'Illustrated' | 'Photos & paintings'
  url: string
  thumb: string
  /** The same picture by day, shown under a light scheme. */
  light?: { url: string; thumb: string }
  credit?: { text: string; href: string }
}

const FULL = import.meta.glob<string>('../assets/looks/*.jpg', {
  eager: true,
  query: '?no-inline',
  import: 'default',
})
const THUMBS = import.meta.glob<string>('../assets/looks/thumbs/*.jpg', {
  eager: true,
  query: '?no-inline',
  import: 'default',
})

const ILLUSTRATED: [slug: string, label: string][] = [
  ['forest-glass', 'Glasshouse at dusk'],
  ['overgrown-express', 'Overgrown express'],
  ['mecha-hangar', 'Orbital hangar'],
  ['koi-pond', 'Lotus koi pond'],
  ['dusk-observatory', 'Hilltop observatory'],
  ['cozy-study', 'Midnight study'],
  ['summer-countryside', 'Summer countryside'],
  ['neon-rain', 'Neon rain alley'],
  ['deep-ocean', 'Twilight depths'],
  ['snowy-cabin', 'Snowbound cabin'],
  ['desert-observatory', 'Desert array'],
  ['solarpunk-terraces', 'Solarpunk terraces'],
  ['rainy-cafe', 'Rainy night café'],
  ['ink-mountains', 'Ink-wash mountains'],
  ['lantern-river', 'Lantern river'],
  ['aurora-fjord', 'Aurora fjord'],
]

const COMMONS = 'https://commons.wikimedia.org/wiki/File:'
const CURATED: [slug: string, label: string, credit: string, file: string][] = [
  [
    'cc-rubin-milky-way',
    'Rubin Observatory under the Milky Way',
    'Hernán Stockebrand, CC BY 4.0',
    'Rubin_Observatory_Under_the_Milky_Way_(noirlab2409b).jpg',
  ],
  [
    'cc-cosmic-cliffs',
    'Cosmic Cliffs, Carina Nebula (JWST)',
    'NASA, ESA, CSA, STScI, public domain',
    'NASA%E2%80%99s_Webb_Reveals_Cosmic_Cliffs,_Glittering_Landscape_of_Star_Birth.jpg',
  ],
  [
    'cc-church-aurora',
    'Aurora Borealis (Church, 1865)',
    'Frederic Edwin Church, public domain',
    'Frederic_Edwin_Church_-_Aurora_Borealis_-_Google_Art_Project.jpg',
  ],
  [
    'cc-bierstadt-yosemite',
    'Valley of the Yosemite (Bierstadt, 1864)',
    'Albert Bierstadt, public domain',
    'Albert_Bierstadt_-_Valley_of_the_Yosemite_-_Google_Art_Project.jpg',
  ],
  [
    'cc-aivazovsky-calm-sea',
    'Calm Sea (Aivazovsky, 1887)',
    'Ivan Aivazovsky, public domain',
    'Ruhige_See_by_Iwan_Aiwasowski,_1887.jpg',
  ],
  [
    'cc-pokljuka-winter-night',
    'Winter night, Pokljuka forest',
    'Dreamy Pixel, CC BY 4.0',
    'Winter_night_at_Pokljuka_forest.jpg',
  ],
  [
    'cc-cropsey-hudson-autumn',
    'Autumn on the Hudson (Cropsey, 1860)',
    'Jasper Francis Cropsey, public domain',
    'Autumn--On_the_Hudson_River-1860-Jasper_Francis_Cropsey.jpg',
  ],
  [
    'cc-brofjorden-moon',
    'Half moon over Brofjorden',
    'W.carter, CC0',
    'Waxing_half_moon_over_Brofjorden_1.jpg',
  ],
]

function asset(map: Record<string, string>, dir: string, slug: string): string {
  const url = map[`../assets/looks/${dir}${slug}.jpg`]
  if (!url) throw new Error(`wallpaper ${slug} is not bundled`)
  return url
}

/** The day picture of `slug`, when one ships. */
function day(slug: string): Wallpaper['light'] {
  const url = FULL[`../assets/looks/${slug}-day.jpg`]
  return url ? { url, thumb: asset(THUMBS, 'thumbs/', `${slug}-day`) } : undefined
}

export const WALLPAPERS: Wallpaper[] = [
  ...ILLUSTRATED.map(([slug, label]) => ({
    value: `still:${slug}` as const,
    label,
    group: 'Illustrated' as const,
    url: asset(FULL, '', slug),
    thumb: asset(THUMBS, 'thumbs/', slug),
    light: day(slug),
  })),
  ...CURATED.map(([slug, label, text, file]) => ({
    value: `still:${slug}` as const,
    label,
    group: 'Photos & paintings' as const,
    url: asset(FULL, '', slug),
    thumb: asset(THUMBS, 'thumbs/', slug),
    light: day(slug),
    credit: { text, href: `${COMMONS}${file}` },
  })),
]

/** The picture and thumb a scheme shows: its day under a light scheme when it has one. */
export function wallpaperFor(
  wallpaper: Wallpaper,
  scheme: ColorScheme,
): { url: string; thumb: string } {
  return (scheme === 'light' && wallpaper.light) || wallpaper
}
