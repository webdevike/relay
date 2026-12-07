import { useState, type ChangeEvent, type ReactNode } from 'react'
import {
  ActionIcon,
  Anchor,
  Button,
  ColorInput,
  Group,
  SegmentedControl,
  Select,
  Slider,
  Stack,
  Switch,
  Text,
  TextInput,
} from '@mantine/core'
import { notifications } from '@mantine/notifications'
import { IconPhoto, IconPlus, IconX } from '@tabler/icons-react'
import {
  THEME_ANIM_DITHERS,
  THEME_ANIM_PALETTES,
  THEME_EFFECTS,
  THEME_SCENES,
} from '@evaos/contract'
import { invoke } from '../ipc'
import { openLink } from '../navigation/open-link'
import { ANIM_SCENES, withScene } from '../theme/anim'
import { ANIM_PALETTE_LABELS } from '../theme/anim/palette'
import {
  BACKGROUND_FITS,
  BACKGROUND_POSITIONS,
  EFFECT_LABELS,
  SCENE_LABELS,
  type AnimDither,
  type AnimPalette,
  type AnimSettings,
  type InputStyle,
  type ShellLook,
} from '../theme/look'
import { WALLPAPERS, wallpaperFor } from '../theme/wallpapers'
import {
  commitLookPreview,
  previewLook,
  updateLook,
  useColorScheme,
  useThemeConfig,
} from '../theme/theme-config'
import { LOOK_PRESETS } from '../theme/look-presets'

// Settings > Theme > Look: the shell look (theme/look.ts). Background, its effect, surfaces, the
// chat's text backdrop, labels and decorations. Everything starts off (the default look).

type Look = ShellLook
type Edit<T> = (look: Look, value: T) => Look

const percent = (v: number): string => `${Math.round(v * 100)}%`
const pixels = (v: number): string => `${Math.round(v)} px`
/** Every choice row: full width, compact, no divider lines between the unselected options. */
const SEGMENTED = { fullWidth: true, size: 'xs', withItemsBorders: false } as const

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <Stack gap="xs">
      <Text fw={600} size="sm">
        {title}
      </Text>
      {children}
    </Stack>
  )
}

/** A switch on the same row grid as the sliders and labelled inputs: dimmed label, then the switch. */
function LookSwitch({
  label,
  checked,
  onChange,
}: {
  label: string
  checked: boolean
  onChange: (e: ChangeEvent<HTMLInputElement>) => void
}) {
  return (
    <div className="eva-theme-row" data-kind="switch">
      <Text size="sm" c="dimmed" fw={500} className="eva-theme-row-label">
        {label}
      </Text>
      <Switch aria-label={label} checked={checked} onChange={onChange} />
    </div>
  )
}

/**
 * A slider that moves the window live while it drags and lands as one undo step on release
 * (theme-config previewLook / commitLookPreview).
 */
function LookSlider({
  label,
  value,
  min,
  max,
  step,
  format,
  edit,
  testid,
}: {
  label: string
  value: number
  min: number
  max: number
  step: number
  format: (v: number) => string
  edit: Edit<number>
  testid?: string
}) {
  const [dragging, setDragging] = useState<number | null>(null)
  const shown = dragging ?? value
  return (
    // A row like the inspector's labelled inputs (settings.css .eva-theme-row): label, slider, value.
    <div className="eva-theme-row">
      <Text size="sm" c="dimmed" fw={500} className="eva-theme-row-label">
        {label}
      </Text>
      <Slider
        aria-label={label}
        data-testid={testid}
        size="sm"
        value={shown}
        min={min}
        max={max}
        step={step}
        label={null}
        onChange={(v) => {
          setDragging(v)
          previewLook((l) => edit(l, v))
        }}
        onChangeEnd={(v) => {
          setDragging(null)
          previewLook((l) => edit(l, v))
          commitLookPreview()
        }}
      />
      <Text size="xs" c="dimmed" className="eva-theme-row-value">
        {format(shown)}
      </Text>
    </div>
  )
}

/** A choice on the same row grid as the sliders: dimmed label, then the select across the rest. */
function LookSelect<T extends string>({
  label,
  value,
  data,
  onChange,
}: {
  label: string
  value: T
  data: { value: T; label: string }[]
  onChange: (value: T) => void
}) {
  return (
    <div className="eva-theme-row" data-kind="select">
      <Text size="sm" c="dimmed" fw={500} className="eva-theme-row-label">
        {label}
      </Text>
      <Select
        aria-label={label}
        size="xs"
        style={{ gridColumn: '2 / -1' }}
        data={data}
        value={value}
        allowDeselect={false}
        onChange={(v) => v && onChange(v as T)}
      />
    </div>
  )
}

const DITHER_LABELS: Record<AnimDither, string> = {
  bayer: 'Bayer',
  blue: 'Blue noise',
  ign: 'IGN',
}

/** A shader scene's own settings (theme/anim), under its pick in the Scene select. */
function AnimSceneControls({ look }: { look: Look }) {
  const scene = ANIM_SCENES[look.background.scene]
  const anim = look.background.anim
  const edit =
    (key: keyof AnimSettings): Edit<number> =>
    (l, v) => ({ ...l, background: { ...l.background, anim: { ...l.background.anim, [key]: v } } })
  const set = (patch: Partial<AnimSettings>): void =>
    updateLook((l) => ({
      ...l,
      background: { ...l.background, anim: { ...l.background.anim, ...patch } },
    }))
  const [sizeMin, sizeMax] = scene.sizeRange
  return (
    <>
      <LookSlider
        label="Speed"
        value={anim.speed}
        min={0}
        max={3}
        step={0.05}
        format={(v) => `${v.toFixed(2)}×`}
        edit={edit('speed')}
        testid="theme-look-anim-speed"
      />
      <LookSlider
        label="Density"
        value={anim.density}
        min={0}
        max={1}
        step={0.01}
        format={percent}
        edit={edit('density')}
      />
      <LookSlider
        label={scene.sizeLabel}
        value={Math.min(sizeMax, Math.max(sizeMin, anim.size))}
        min={sizeMin}
        max={sizeMax}
        step={1}
        format={pixels}
        edit={edit('size')}
      />
      <LookSlider
        label="Colors"
        value={anim.levels}
        min={2}
        max={8}
        step={1}
        format={String}
        edit={edit('levels')}
      />
      <LookSlider
        label="Calm column"
        value={anim.calm}
        min={0}
        max={1}
        step={0.01}
        format={percent}
        edit={edit('calm')}
      />
      <LookSelect<AnimPalette>
        label="Palette"
        value={anim.palette}
        data={THEME_ANIM_PALETTES.map((p) => ({ value: p, label: ANIM_PALETTE_LABELS[p] }))}
        onChange={(palette) => set({ palette })}
      />
      {scene.dither ? (
        <LookSelect<AnimDither>
          label="Dither pattern"
          value={anim.dither}
          data={THEME_ANIM_DITHERS.map((d) => ({ value: d, label: DITHER_LABELS[d] }))}
          onChange={(dither) => set({ dither })}
        />
      ) : null}
    </>
  )
}

/**
 * Which packaged Looks show each bundled picture and scene ('still:forest-glass' ->
 * ['Forest Glass']), so the pickers can say which items are the Looks' own.
 */
const USED_BY = new Map<string, string[]>()
for (const preset of LOOK_PRESETS) {
  const bg = preset.config.look.background
  const key = bg.kind === 'image' ? bg.image : bg.kind === 'scene' ? bg.scene : null
  if (key) USED_BY.set(key, [...(USED_BY.get(key) ?? []), preset.label])
}

/** The packaged Looks that use a picker item, as a hint line under its name. */
function UsedByHint({ value }: { value: string }) {
  const looks = USED_BY.get(value)
  return looks ? (
    <Text size="xs" c="dimmed">
      Used by {looks.join(', ')}
    </Text>
  ) : null
}

/** A picker option with the packaged Looks that use it under its name. */
function UsedByOption({ option }: { option: { value: string; label: string } }) {
  return (
    <Stack gap={0}>
      <Text size="sm">{option.label}</Text>
      <UsedByHint value={option.value} />
    </Stack>
  )
}

const WALLPAPER_BY_VALUE = new Map(WALLPAPERS.map((w) => [w.value as string, w]))

/** A Picture option: the wallpaper's thumb (by day under a light scheme), its name, and which
 * Looks use it. */
function PictureOption({ option }: { option: { value: string; label: string } }) {
  const scheme = useColorScheme()
  const wallpaper = WALLPAPER_BY_VALUE.get(option.value)
  const thumb = wallpaper ? wallpaperFor(wallpaper, scheme).thumb : undefined
  return (
    <Group gap="sm" wrap="nowrap" style={{ minWidth: 0 }}>
      {thumb ? (
        <img
          src={thumb}
          alt=""
          loading="lazy"
          width={48}
          height={27}
          style={{
            width: 48,
            height: 27,
            flex: '0 0 auto',
            objectFit: 'cover',
            borderRadius: 'var(--mantine-radius-sm)',
          }}
        />
      ) : null}
      <UsedByOption option={option} />
    </Group>
  )
}

function BackgroundControls({ look }: { look: Look }) {
  const bg = look.background
  const set = (patch: Partial<Look['background']>): void =>
    updateLook((l) => ({ ...l, background: { ...l.background, ...patch } }))
  const own = !bg.image.startsWith('still:')
  const pictures = [
    ...(['Illustrated', 'Photos & paintings'] as const).map((group) => ({
      group,
      items: WALLPAPERS.filter((w) => w.group === group).map((w) => ({
        value: w.value as string,
        label: w.label,
      })),
    })),
    ...(own ? [{ group: 'Yours', items: [{ value: bg.image, label: 'Your picture' }] }] : []),
  ]
  const credit = WALLPAPER_BY_VALUE.get(bg.image)?.credit
  const hasDay = WALLPAPER_BY_VALUE.get(bg.image)?.light !== undefined
  const choose = async (): Promise<void> => {
    const res = await invoke('theme.pickBackground', {})
    if (!res.ok) {
      notifications.show({
        color: 'red',
        message: `Couldn't use that picture: ${res.error.message}`,
      })
      return
    }
    if (res.value.path) set({ kind: 'image', image: res.value.path })
  }
  return (
    <Section title="Background">
      <SegmentedControl
        {...SEGMENTED}
        data-testid="theme-look-background"
        value={bg.kind}
        onChange={(kind) => set({ kind: kind as Look['background']['kind'] })}
        data={[
          { value: 'none', label: 'None' },
          { value: 'image', label: 'Picture' },
          { value: 'scene', label: 'Scene' },
        ]}
      />
      {bg.kind === 'image' ? (
        <>
          <Select
            label="Picture"
            data-testid="theme-look-picture"
            data={pictures}
            value={bg.image}
            allowDeselect={false}
            maxDropdownHeight={320}
            comboboxProps={{ width: 280, position: 'bottom-end' }}
            renderOption={({ option }) => <PictureOption option={option} />}
            onChange={(image) => image && set({ image })}
          />
          {credit ? (
            <Text size="xs" className="eva-theme-credit" data-testid="theme-look-credit">
              Credit:{' '}
              <Anchor
                inherit
                href={credit.href}
                title={credit.href}
                target="_blank"
                rel="noreferrer"
                onClick={(e) => {
                  e.preventDefault()
                  openLink(credit.href)
                }}
              >
                {credit.text}
              </Anchor>
            </Text>
          ) : null}
          {hasDay ? (
            <Text size="xs" c="dimmed" data-testid="theme-look-picture-day">
              Light mode shows it by day.
            </Text>
          ) : null}
          <Button
            size="xs"
            variant="default"
            leftSection={<IconPhoto size={14} />}
            data-testid="theme-look-choose-picture"
            onClick={() => void choose()}
          >
            Choose a picture
          </Button>
          <Select
            label="Fit"
            data={BACKGROUND_FITS.map((f) => ({
              value: f,
              label: f[0]!.toUpperCase() + f.slice(1),
            }))}
            value={bg.fit}
            allowDeselect={false}
            onChange={(fit) => fit && set({ fit: fit as Look['background']['fit'] })}
          />
          <Select
            label="Position"
            data={BACKGROUND_POSITIONS.map((p) => ({
              value: p,
              label: p[0]!.toUpperCase() + p.slice(1),
            }))}
            value={bg.position}
            allowDeselect={false}
            onChange={(position) =>
              position && set({ position: position as Look['background']['position'] })
            }
          />
        </>
      ) : null}
      {bg.kind === 'scene' ? (
        <>
          <Select
            label="Scene"
            data-testid="theme-look-scene"
            data={THEME_SCENES.map((s) => ({ value: s, label: SCENE_LABELS[s] }))}
            value={bg.scene}
            allowDeselect={false}
            renderOption={({ option }) => <UsedByOption option={option} />}
            onChange={(scene) =>
              scene && updateLook((l) => withScene(l, scene as Look['background']['scene']))
            }
          />
          <AnimSceneControls look={look} />
          <LookSwitch
            label="Motion"
            checked={bg.motion}
            onChange={(e) => set({ motion: e.currentTarget.checked })}
          />
        </>
      ) : null}
      {bg.kind === 'none' ? null : (
        <>
          <LookSlider
            label="Dim"
            value={bg.dim}
            min={0}
            max={0.9}
            step={0.05}
            format={percent}
            edit={(l, dim) => ({ ...l, background: { ...l.background, dim } })}
          />
          <LookSlider
            label="Blur"
            value={bg.blur}
            min={0}
            max={40}
            step={1}
            format={pixels}
            edit={(l, blur) => ({ ...l, background: { ...l.background, blur } })}
          />
        </>
      )}
    </Section>
  )
}

function DitherColors({ look }: { look: Look }) {
  const colors = look.effect.dither.colors
  const setColors = (next: string[]): void =>
    updateLook((l) => ({
      ...l,
      effect: { ...l.effect, dither: { ...l.effect.dither, colors: next } },
    }))
  return (
    <Stack gap={4}>
      {colors.map((color, i) => (
        <Group key={i} gap={4} wrap="nowrap">
          <ColorInput
            size="xs"
            flex={1}
            aria-label={`Dither color ${i + 1}`}
            value={color}
            onChange={(v) => /^#[0-9a-fA-F]{6}$/.test(v) && setColors(colors.with(i, v))}
          />
          <ActionIcon
            variant="subtle"
            aria-label={`Remove color ${i + 1}`}
            disabled={colors.length <= 2}
            onClick={() => setColors(colors.filter((_, j) => j !== i))}
          >
            <IconX size={14} />
          </ActionIcon>
        </Group>
      ))}
      <Button
        size="xs"
        variant="subtle"
        leftSection={<IconPlus size={14} />}
        disabled={colors.length >= 8}
        onClick={() => setColors([...colors, '#808080'])}
      >
        Add color
      </Button>
    </Stack>
  )
}

function EffectControls({ look }: { look: Look }) {
  const fx = look.effect
  const set = (patch: Partial<Look['effect']>): void =>
    updateLook((l) => ({ ...l, effect: { ...l.effect, ...patch } }))
  const pixel = (
    <LookSlider
      label="Pixel size"
      value={fx.pixel}
      min={1}
      max={fx.kind === 'crt' ? 8 : 16}
      step={1}
      format={pixels}
      edit={(l, p) => ({ ...l, effect: { ...l.effect, pixel: p } })}
    />
  )
  return (
    <Section title="Effect">
      <Select
        data-testid="theme-look-effect"
        aria-label="Effect"
        data={THEME_EFFECTS.map((e) => ({ value: e, label: EFFECT_LABELS[e] }))}
        value={fx.kind}
        allowDeselect={false}
        onChange={(kind) => kind && set({ kind: kind as Look['effect']['kind'] })}
      />
      {fx.kind === 'dither' ? (
        <>
          <SegmentedControl
            {...SEGMENTED}
            value={fx.dither.mode}
            onChange={(mode) =>
              set({ dither: { ...fx.dither, mode: mode as Look['effect']['dither']['mode'] } })
            }
            data={[
              { value: 'bayer', label: 'Ordered' },
              { value: 'diffuse', label: 'Diffused' },
            ]}
          />
          <Select
            label="Colors"
            data={[
              { value: 'accent', label: 'From the accent' },
              { value: 'mono', label: 'Grey' },
              { value: 'custom', label: 'My colors' },
            ]}
            value={fx.dither.palette}
            allowDeselect={false}
            onChange={(palette) =>
              palette &&
              set({
                dither: {
                  ...fx.dither,
                  palette: palette as Look['effect']['dither']['palette'],
                },
              })
            }
          />
          {fx.dither.palette === 'custom' ? (
            <DitherColors look={look} />
          ) : (
            <LookSlider
              label="Levels"
              value={fx.dither.levels}
              min={2}
              max={8}
              step={1}
              format={String}
              edit={(l, levels) => ({
                ...l,
                effect: { ...l.effect, dither: { ...l.effect.dither, levels } },
              })}
            />
          )}
          {pixel}
        </>
      ) : null}
      {fx.kind === 'ascii' ? (
        <>
          <TextInput
            label="Characters, light to dense"
            value={fx.ascii.charset}
            maxLength={32}
            onChange={(e) => {
              const charset = e.currentTarget.value
              if ([...charset].length >= 2) set({ ascii: { ...fx.ascii, charset } })
            }}
          />
          <LookSlider
            label="Cell size"
            value={fx.ascii.cell}
            min={6}
            max={24}
            step={1}
            format={pixels}
            edit={(l, cell) => ({
              ...l,
              effect: { ...l.effect, ascii: { ...l.effect.ascii, cell } },
            })}
          />
          <LookSwitch
            label="Picture colors"
            checked={fx.ascii.color}
            onChange={(e) => set({ ascii: { ...fx.ascii, color: e.currentTarget.checked } })}
          />
          <LookSwitch
            label="Shimmer"
            checked={fx.ascii.animate}
            onChange={(e) => set({ ascii: { ...fx.ascii, animate: e.currentTarget.checked } })}
          />
        </>
      ) : null}
      {fx.kind === 'pixelate' ? pixel : null}
      {fx.kind === 'crt' ? (
        <>
          {pixel}
          <LookSlider
            label="Scanlines"
            value={fx.crt.scanlines}
            min={0}
            max={1}
            step={0.05}
            format={percent}
            edit={(l, scanlines) => ({ ...l, effect: { ...l.effect, crt: { scanlines } } })}
          />
        </>
      ) : null}
    </Section>
  )
}

function SurfaceControls({ look }: { look: Look }) {
  const scheme = useColorScheme()
  const s = look.surface
  const set = (patch: Partial<Look['surface']>): void =>
    updateLook((l) => ({ ...l, surface: { ...l.surface, ...patch } }))
  return (
    <Section title="Panels">
      <SegmentedControl
        {...SEGMENTED}
        data-testid="theme-look-surface"
        value={s.style}
        onChange={(style) => set({ style: style as Look['surface']['style'] })}
        data={[
          { value: 'solid', label: 'Solid' },
          { value: 'glass', label: 'Glass' },
        ]}
      />
      {s.style === 'glass' ? (
        <>
          <ColorInput
            label={`Tint (${scheme})`}
            value={s.tint[scheme]}
            onChange={(v) =>
              /^#[0-9a-fA-F]{6}$/.test(v) && set({ tint: { ...s.tint, [scheme]: v } })
            }
          />
          <LookSlider
            label="Opacity"
            value={s.opacity}
            min={0.2}
            max={1}
            step={0.02}
            format={percent}
            edit={(l, opacity) => ({ ...l, surface: { ...l.surface, opacity } })}
          />
          <LookSlider
            label="Blur"
            value={s.blur}
            min={0}
            max={40}
            step={1}
            format={pixels}
            edit={(l, blur) => ({ ...l, surface: { ...l.surface, blur } })}
          />
        </>
      ) : null}
    </Section>
  )
}

function TextBackdropControls({ look }: { look: Look }) {
  const c = look.chatBackdrop
  return (
    <Section title="Text backdrop">
      <LookSwitch
        label="Behind chat text"
        checked={c.enabled}
        onChange={(e) => {
          const enabled = e.currentTarget.checked
          updateLook((l) => ({ ...l, chatBackdrop: { ...l.chatBackdrop, enabled } }))
        }}
      />
      {c.enabled ? (
        <>
          <LookSlider
            label="Blur"
            value={c.blur}
            min={0}
            max={40}
            step={1}
            format={pixels}
            edit={(l, blur) => ({ ...l, chatBackdrop: { ...l.chatBackdrop, blur } })}
          />
          <LookSlider
            label="Tint"
            value={c.opacity}
            min={0}
            max={0.9}
            step={0.05}
            format={percent}
            edit={(l, opacity) => ({ ...l, chatBackdrop: { ...l.chatBackdrop, opacity } })}
          />
        </>
      ) : null}
    </Section>
  )
}

function LabelControls({ look }: { look: Look }) {
  const d = look.decorations
  const setDeco = (patch: Partial<Look['decorations']>): void =>
    updateLook((l) => ({ ...l, decorations: { ...l.decorations, ...patch } }))
  return (
    <Section title="Labels and accents">
      <SegmentedControl
        {...SEGMENTED}
        value={look.labels}
        onChange={(labels) => updateLook((l) => ({ ...l, labels: labels as Look['labels'] }))}
        data={[
          { value: 'normal', label: 'Normal labels' },
          { value: 'mono', label: 'Mono labels' },
        ]}
      />
      <LookSwitch
        label="Hazard stripes"
        checked={d.hazardStripes}
        onChange={(e) => setDeco({ hazardStripes: e.currentTarget.checked })}
      />
      <Text size="xs" c="dimmed">
        Accents use the primary color (Colors tab).
      </Text>
    </Section>
  )
}

function LayoutControls({ look }: { look: Look }) {
  const set = (patch: Partial<Look['layout']>): void =>
    updateLook((l) => ({ ...l, layout: { ...l.layout, ...patch } }))
  return (
    <Section title="Layout">
      <SegmentedControl
        {...SEGMENTED}
        value={look.layout.panels}
        onChange={(panels) => set({ panels: panels as Look['layout']['panels'] })}
        data={[
          { value: 'relay', label: 'Relay' },
          { value: 'floating', label: 'Floating' },
          { value: 'docked', label: 'Docked' },
        ]}
      />
      <SegmentedControl
        {...SEGMENTED}
        value={look.layout.chat}
        onChange={(chat) => set({ chat: chat as Look['layout']['chat'] })}
        data={[
          { value: 'card', label: 'Chat on a card' },
          { value: 'text', label: 'Chat as text' },
        ]}
      />
    </Section>
  )
}

function InputControls({ look }: { look: Look }) {
  return (
    <Section title="Input">
      <SegmentedControl
        {...SEGMENTED}
        aria-label="Input style"
        data-testid="theme-input-style"
        value={look.input.style}
        onChange={(style) => updateLook((l) => ({ ...l, input: { style: style as InputStyle } }))}
        data={[
          { value: 'relay', label: 'Relay' },
          { value: 'pill', label: 'Pill' },
          { value: 'minimal', label: 'Minimal' },
          { value: 'card', label: 'Card' },
          { value: 'bracketed', label: 'Bracketed' },
        ]}
      />
    </Section>
  )
}

function ActivityControls({ look }: { look: Look }) {
  const a = look.activity
  const set = (patch: Partial<Look['activity']>): void =>
    updateLook((l) => ({ ...l, activity: { ...l.activity, ...patch } }))
  return (
    <Section title="Activity">
      <SegmentedControl
        {...SEGMENTED}
        value={a.style}
        onChange={(style) => set({ style: style as Look['activity']['style'] })}
        data={[
          { value: 'relay', label: 'Relay' },
          { value: 'tree', label: 'Tree' },
        ]}
      />
      {a.style === 'tree' ? (
        <>
          <LookSwitch
            label="Start collapsed"
            checked={a.collapsed}
            onChange={(e) => set({ collapsed: e.currentTarget.checked })}
          />
          <LookSwitch
            label="Detail line"
            checked={a.detail}
            onChange={(e) => set({ detail: e.currentTarget.checked })}
          />
          <LookSwitch
            label="Connector lines"
            checked={a.connectors}
            onChange={(e) => set({ connectors: e.currentTarget.checked })}
          />
        </>
      ) : (
        <Text size="xs" c="dimmed">
          Thinking and tool calls show as they always have.
        </Text>
      )}
    </Section>
  )
}

function MotionControls({ look }: { look: Look }) {
  const m = look.motion
  const set = (patch: Partial<Look['motion']>): void =>
    updateLook((l) => ({ ...l, motion: { ...l.motion, ...patch } }))
  return (
    <Section title="Motion">
      <SegmentedControl
        {...SEGMENTED}
        value={m.level}
        onChange={(level) => set({ level: level as Look['motion']['level'] })}
        data={[
          { value: 'relay', label: 'Relay' },
          { value: 'off', label: 'Off' },
          { value: 'subtle', label: 'Subtle' },
          { value: 'full', label: 'Full' },
        ]}
      />
      <SegmentedControl
        {...SEGMENTED}
        value={m.spinner}
        onChange={(spinner) => set({ spinner: spinner as Look['motion']['spinner'] })}
        data={[
          { value: 'relay', label: 'Ring spinner' },
          { value: 'dots', label: 'Dot grid' },
        ]}
      />
      <Text size="xs" c="dimmed">
        Reduced motion on this Mac always turns animation off.
      </Text>
    </Section>
  )
}

export function ThemeLookControls() {
  const { config } = useThemeConfig()
  const look = config.look
  return (
    <Stack gap="lg" data-testid="theme-look-controls">
      <BackgroundControls look={look} />
      {look.background.kind === 'none' ? null : <EffectControls look={look} />}
      <SurfaceControls look={look} />
      <LayoutControls look={look} />
      <InputControls look={look} />
      {look.background.kind !== 'none' && look.layout.chat === 'text' ? (
        <TextBackdropControls look={look} />
      ) : null}
      <LabelControls look={look} />
      <ActivityControls look={look} />
      <MotionControls look={look} />
    </Stack>
  )
}
