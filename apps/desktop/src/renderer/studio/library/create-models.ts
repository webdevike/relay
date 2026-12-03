// What the create bar can make with (images, videos and edits, by lab), and how a create is routed.
import {
  studioFrameSlots,
  studioRefs,
  studioResolutions,
  studioSeconds,
  type StudioAspect,
  type StudioBackend,
  type StudioBackendId,
  type StudioHow,
  type StudioModel,
  type StudioParent,
  type StudioReference,
  type StudioSpec,
} from '@evaos/contract'

/** The model picker's tabs: what a create makes. */
export type CreateModality = 'image' | 'video' | 'edit'
export const CREATE_MODALITIES: readonly CreateModality[] = ['image', 'video', 'edit']

/** The company or project behind a model; `id` picks its logo. */
export interface Lab {
  id: string
  name: string
}

/** One model the create bar can make with. */
export interface CreateChoice {
  /** `backend` or `backend:model`. */
  key: string
  /** The create bar's name for it, unambiguous on its own ("FLUX.2 Klein (ComfyUI)"). */
  label: string
  /** Its name inside its lab in the picker ("FLUX.2 Klein"). */
  name: string
  lab: Lab
  /** What a job makes. */
  mode: 'image' | 'video'
  /** The picker tabs it shows under. */
  modalities: CreateModality[]
  /** Where it runs or what it costs: "Local", "ChatGPT plan", "$0.039", "Higgsfield credits". */
  where: string
  /** What it takes beyond a prompt ("Edits up to 4 images", "Start and end frame"). */
  can?: string
  backend: StudioBackendId
  model?: string
  paid: boolean
  /** Why it cannot run now (the host's reason). */
  off?: string
}

export const choiceKey = (backend: string, model?: string): string =>
  model === undefined ? backend : `${backend}:${model}`

/** The key a job is filtered by and labelled with (its backend and model). */
export function engineKey(spec: Pick<StudioSpec, 'backend' | 'model'>): string {
  return choiceKey(spec.backend, spec.model)
}

/** A short engine name for a job: the model's name, else the backend's label. */
export function engineLabel(
  spec: Pick<StudioSpec, 'backend' | 'model'>,
  backends: readonly StudioBackend[],
): string {
  const backend = backends.find((b) => b.id === spec.backend)
  const model =
    spec.model === undefined ? undefined : backend?.models?.find((m) => m.id === spec.model)
  return model?.name ?? backend?.label ?? spec.model ?? spec.backend
}

/**
 * ComfyUI presets are named for what they do on the host ("Create", "Relight"), which says nothing
 * beside MOSS-Image. The one preset whose name hides its model says that.
 */
const COMFY_NAMES: Record<string, string> = { 'klein-create': 'FLUX.2 Klein' }

const comfyName = (model: Pick<StudioModel, 'id' | 'name'>): string =>
  COMFY_NAMES[model.id] ?? model.name

/** A ComfyUI preset's name in the create bar, saying where it runs. */
export function comfyLabel(model: Pick<StudioModel, 'id' | 'name'>): string {
  return `${comfyName(model)} (ComfyUI)`
}

const LAB_NAMES: Record<string, string> = {
  openai: 'OpenAI',
  google: 'Google',
  'black-forest-labs': 'Black Forest Labs',
  alibaba: 'Alibaba',
  bytedance: 'ByteDance',
  xai: 'xAI',
  microsoft: 'Microsoft',
  recraft: 'Recraft',
  ideogram: 'Ideogram',
  lightricks: 'Lightricks',
  higgsfield: 'Higgsfield',
  comfyui: 'ComfyUI',
  moss: 'MOSS',
  tencent: 'Tencent',
  minimax: 'MiniMax',
  kling: 'Kling',
  meta: 'Meta',
  krea: 'Krea',
  stability: 'Stability AI',
}

/** OpenRouter's `lab/` prefixes that name a lab another way. */
const PREFIX_LABS: Record<string, string> = {
  'bytedance-seed': 'bytedance',
  qwen: 'alibaba',
  'x-ai': 'xai',
  stabilityai: 'stability',
  'meta-llama': 'meta',
}

const lab = (id: string, fallback?: string): Lab => ({
  id,
  name: LAB_NAMES[id] ?? fallback ?? id,
})

/**
 * An OpenRouter model's lab and its own name: ids are `lab/model` and names `Lab: Model`. A lab Relay
 * has no name for keeps the one OpenRouter gives it.
 */
function openRouterLab(model: StudioModel): { lab: Lab; name: string } {
  const prefix = model.id.split('/')[0] ?? model.id
  const colon = model.name.indexOf(': ')
  const name = colon > 0 ? model.name.slice(colon + 2) : model.name
  const id = PREFIX_LABS[prefix] ?? prefix
  return { lab: lab(id, colon > 0 ? model.name.slice(0, colon) : prefix), name }
}

/** The lab of a Higgsfield model, by its id (`kling3_0`, `veo3_1_lite`); Higgsfield for its own. */
function higgsfieldLab(id: string): Lab {
  const known: [RegExp, string][] = [
    [/seedance|seedream/i, 'bytedance'],
    [/kling/i, 'kling'],
    [/wan/i, 'alibaba'],
    [/veo|nano|gemini/i, 'google'],
    [/hailuo|minimax/i, 'minimax'],
    [/sora|gpt/i, 'openai'],
    [/grok/i, 'xai'],
  ]
  return lab(known.find(([re]) => re.test(id))?.[1] ?? 'higgsfield')
}

/** "$0.039" from the host's "About $0.039 per image, ..." line. */
function priceOf(description: string | undefined): string | undefined {
  return description?.match(/^About (\$[\d.]+) per image/)?.[1]
}

/** What a model takes beyond a prompt, one short line. */
function canOf(backend: StudioBackend, model: StudioModel | undefined): string | undefined {
  if (backend.mode === 'video') {
    const slots = studioFrameSlots(backend, model?.id)
    if (slots.includes('start') && slots.includes('end')) return 'Start and end frame'
    if (slots.includes('start')) return 'Start frame'
    return undefined
  }
  const { min, max } = studioRefs(backend, model?.id)
  if (max === 0) return undefined
  if (min === 0) return max === 1 ? 'Edits one image' : `Edits up to ${max} images`
  if (min === max) return min === 1 ? 'Edits one image' : `Combines ${min} images`
  return `Edits ${min} to ${max} images`
}

const off = (b: StudioBackend): string | undefined =>
  b.available ? undefined : (b.reason ?? `${b.label} can't run right now`)

/** Backends of tools that work on an image rather than make from a prompt (the editor's). */
const TOOL_BACKENDS: Partial<Record<StudioBackendId, true>> = { sam: true, crop: true }

/**
 * Every model the host lists that the create bar can run, with its lab and tabs: images from a prompt
 * (MOSS, ComfyUI presets, Codex image, OpenRouter), videos (LTX, ComfyUI video, Higgsfield) and edits
 * (Codex edit, Kontext, ComfyUI edit presets, OpenRouter models that take references). Tools that take
 * no prompt (upscale, cutout, crop) stay in the editor.
 */
export function createChoices(backends: readonly StudioBackend[]): CreateChoice[] {
  const out: CreateChoice[] = []
  for (const b of backends) {
    if (TOOL_BACKENDS[b.id]) continue
    const entries: (StudioModel | undefined)[] = b.models === undefined ? [undefined] : b.models
    for (const m of entries) {
      if (m?.prompt === false) continue
      const mode = m?.mode ?? b.mode
      // A backend's models run in its own mode only (the host refuses the rest).
      if (mode !== b.mode) continue
      const refs = studioRefs(b, m?.id)
      const modalities: CreateModality[] =
        mode === 'video'
          ? ['video']
          : refs.min > 0
            ? ['edit']
            : b.id === 'openrouter-image' && refs.max > 0
              ? ['image', 'edit']
              : ['image']
      const why = off(b)
      const can = canOf(b, m)
      const base = {
        key: choiceKey(b.id, m?.id),
        mode,
        modalities,
        backend: b.id,
        ...(m === undefined ? {} : { model: m.id }),
        paid: b.paid,
        ...(why === undefined ? {} : { off: why }),
        ...(can === undefined ? {} : { can }),
      }
      const name = m?.name ?? b.label
      switch (b.id) {
        case 'moss':
          out.push({ ...base, label: name, name, lab: lab('moss'), where: 'Local' })
          break
        case 'comfyui':
        case 'comfyui-video':
          if (m === undefined) break
          out.push({
            ...base,
            label: comfyLabel(m),
            name: comfyName(m),
            lab: lab('comfyui'),
            where: 'Local',
          })
          break
        case 'kontext':
          out.push({ ...base, label: name, name, lab: lab('black-forest-labs'), where: 'Local' })
          break
        case 'ltx':
          out.push({ ...base, label: name, name, lab: lab('lightricks'), where: 'Local' })
          break
        case 'codex-image':
        case 'codex-edit':
          out.push({ ...base, label: name, name, lab: lab('openai'), where: 'ChatGPT plan' })
          break
        case 'openrouter-image': {
          if (m === undefined) break
          const or = openRouterLab(m)
          out.push({
            ...base,
            label: or.name,
            name: or.name,
            lab: or.lab,
            where: priceOf(m.description) ?? 'Paid',
          })
          break
        }
        case 'higgsfield':
          if (m === undefined) break
          out.push({ ...base, label: name, name, lab: higgsfieldLab(m.id), where: 'Higgsfield' })
          break
        default:
          out.push({
            ...base,
            label: name,
            name,
            lab: lab(b.id, b.label),
            where: b.paid ? 'Paid' : 'Local',
          })
      }
    }
  }
  return out
}

/** The labs of a tab by name, each with its models in the host's order. */
export function labsOf(
  choices: readonly CreateChoice[],
  modality: CreateModality,
): { lab: Lab; choices: CreateChoice[] }[] {
  const groups = new Map<string, { lab: Lab; choices: CreateChoice[] }>()
  for (const c of choices) {
    if (!c.modalities.includes(modality)) continue
    const group = groups.get(c.lab.id) ?? { lab: c.lab, choices: [] }
    group.choices.push(c)
    groups.set(c.lab.id, group)
  }
  return [...groups.values()].sort((a, b) => a.lab.name.localeCompare(b.lab.name))
}

/** A tab's models matching every word of `query` (in name, lab or id). */
export function searchChoices(
  choices: readonly CreateChoice[],
  modality: CreateModality,
  query: string,
): CreateChoice[] {
  const words = query.toLowerCase().split(/\s+/).filter(Boolean)
  return choices.filter((c) => {
    if (!c.modalities.includes(modality)) return false
    const text = `${c.name} ${c.label} ${c.lab.name} ${c.key}`.toLowerCase()
    return words.every((w) => text.includes(w))
  })
}

/** The model on a backend, if it lists it. */
export function modelOf(
  backend: StudioBackend | undefined,
  model?: string,
): StudioModel | undefined {
  return model === undefined ? undefined : backend?.models?.find((m) => m.id === model)
}

/** The lengths a video choice makes, and the one a create uses for `wanted`. */
export function videoSeconds(
  choice: CreateChoice | undefined,
  backends: readonly StudioBackend[],
  wanted: number | null,
): { options: number[]; seconds: number | undefined } {
  const backend = choice ? backends.find((b) => b.id === choice.backend) : undefined
  if (!choice || choice.mode !== 'video' || !backend) return { options: [], seconds: undefined }
  const options = studioSeconds(backend, choice.model)
  const seconds =
    wanted !== null && options.includes(wanted) ? wanted : options.includes(5) ? 5 : options[0]
  return { options, seconds }
}

export interface RoutedCreate {
  spec: StudioSpec
  parent?: StudioParent
}

export interface CreateInput {
  choice: CreateChoice
  prompt: string
  aspect: StudioAspect
  /** @ picks: saved reference asset ids or image asset ids. */
  refs: readonly string[]
  seed?: number
  steps?: number | null
  /** Video length; null or absent takes the model's default. */
  seconds?: number | null
}

/** At most this many references go to the FLUX.2 klein presets. */
export const MAX_KLEIN_REFS = 2

/** True when the create bar's refs make FLUX.2 klein do the job (the muted hint). */
export function refsUseKlein(choice: CreateChoice | undefined, refs: readonly string[]): boolean {
  return (
    refs.length > 0 &&
    choice !== undefined &&
    choice.modalities.includes('image') &&
    choice.backend !== 'codex-image' &&
    choice.backend !== 'openrouter-image'
  )
}

/** How an edit preset's job reads in lineage. */
const PRESET_HOW: Record<string, StudioHow> = {
  combine: 'combine',
  character: 'character',
  relight: 'relight',
  angles: 'angle',
}

/**
 * The spec (and lineage) a create makes. An image model without refs: itself. With refs: Codex
 * image becomes Codex edit, an OpenRouter model edits them itself, anything else goes to FLUX.2 klein
 * on ComfyUI (one Character: `character`, one other: `klein-edit`, two: `combine`). An edit model
 * takes the refs itself. A video model takes them as its start (and end) frame. A first ref that is
 * a library image is the parent. Returns a line for the UI when it can't be made.
 */
export function routeCreate(
  input: CreateInput,
  backends: readonly StudioBackend[],
  references: readonly StudioReference[],
): RoutedCreate | string {
  const prompt = input.prompt.trim()
  if (prompt === '') return 'Write a prompt first'
  const { choice } = input
  let refs = [...input.refs]
  let backendId: StudioBackendId = choice.backend
  let model = choice.model
  let how: StudioHow | undefined
  let frames: StudioSpec['frames']
  const savedOf = (id: string): StudioReference | undefined =>
    references.find((r) => r.asset.id === id)
  if (choice.mode === 'video') {
    const backend = backends.find((b) => b.id === backendId)
    const slots = backend ? studioFrameSlots(backend, model) : []
    const takes = (['start', 'end'] as const).filter((s) => slots.includes(s))
    if (refs.length > takes.length) {
      return takes.length === 0
        ? `${choice.label} takes no frames`
        : `${choice.label} takes ${takes.length === 1 ? 'a start frame' : 'a start and an end frame'}`
    }
    if (refs.length > 0) {
      frames = Object.fromEntries(refs.map((id, i) => [takes[i]!, id])) as StudioSpec['frames']
      how = 'video'
      refs = []
    }
  } else if (
    refs.length > 0 &&
    (choice.modalities.includes('edit') || choice.backend === 'openrouter-image')
  ) {
    // An edit model or an OpenRouter model takes the references itself (or says it takes none).
    how = (model !== undefined ? PRESET_HOW[model] : undefined) ?? 'edit'
  } else if (refs.length > 0) {
    if (choice.backend === 'codex-image') {
      backendId = 'codex-edit'
      model = undefined
      how = 'edit'
    } else {
      if (refs.length > MAX_KLEIN_REFS)
        return `FLUX.2 klein takes at most ${MAX_KLEIN_REFS} references`
      backendId = 'comfyui'
      if (refs.length === 2) {
        model = 'combine'
        how = 'combine'
      } else if (savedOf(refs[0]!)?.kind === 'character') {
        model = 'character'
        how = 'character'
      } else {
        model = 'klein-edit'
        how = 'edit'
      }
    }
  }
  const backend = backends.find((b) => b.id === backendId)
  if (!backend) return `This Relay host has no ${backendId} backend`
  if (model !== undefined && !backend.models?.some((m) => m.id === model)) {
    return `${backend.label} has no ${model} preset`
  }
  const name = modelOf(backend, model)?.name ?? backend.label
  if (choice.mode === 'image' && backendId === choice.backend) {
    const { min, max } = studioRefs(backend, model)
    if (refs.length < min)
      return min === 1 ? 'Add a reference image with @ to edit' : `${name} needs ${min} references`
    if (refs.length > max)
      return max === 0
        ? `${name} takes no reference images`
        : `${name} takes at most ${max} reference images`
  }
  const resolution = studioResolutions(backend, input.aspect, model)[0]?.id
  if (resolution === undefined) return `${name} has no ${input.aspect} size`
  const hasSteps = modelOf(backend, model)?.inputs?.some(
    (i) => i.id === 'steps' && i.kind === 'number',
  )
  const seconds = videoSeconds(choice, backends, input.seconds ?? null).seconds
  if (choice.mode === 'video' && seconds === undefined) return `${name} lists no clip length`
  const spec: StudioSpec = {
    mode: choice.mode,
    backend: backendId,
    prompt,
    aspect: input.aspect,
    resolution,
    ...(model === undefined ? {} : { model }),
    ...(seconds === undefined ? {} : { seconds }),
    ...(frames === undefined ? {} : { frames }),
    ...(input.seed !== undefined && backend.seed ? { seed: input.seed } : {}),
    ...(refs.length > 0 ? { refs } : {}),
    ...(hasSteps && input.steps !== null && input.steps !== undefined
      ? { params: { steps: input.steps } }
      : {}),
  }
  const first = input.refs[0]
  const parent =
    first !== undefined && how !== undefined && savedOf(first) === undefined
      ? { asset: first, how }
      : undefined
  return parent ? { spec, parent } : { spec }
}
