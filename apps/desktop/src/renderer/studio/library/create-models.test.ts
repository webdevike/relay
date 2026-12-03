import { describe, expect, it } from 'vitest'
import type { StudioBackend, StudioModel, StudioReference } from '@evaos/contract'
import { createChoices, refsUseKlein, routeCreate, type CreateChoice } from './create-models'

const one = (id: string) => [{ id, label: id, aspect: '1:1' as const }]
const model = (id: string, name: string, mode: 'image' | 'video' = 'image'): StudioModel => ({
  id,
  name,
  mode,
  resolutions: one('1mp'),
  seconds: [],
  frames: [],
})
const backend = (id: StudioBackend['id'], over: Partial<StudioBackend> = {}): StudioBackend => ({
  id,
  label: id,
  mode: 'image',
  paid: false,
  available: true,
  resolutions: one('1024x1024'),
  seconds: [],
  frames: [],
  refs: 0,
  seed: true,
  serial: true,
  ...over,
})

const BACKENDS: StudioBackend[] = [
  backend('moss', {
    resolutions: [],
    models: [
      {
        ...model('moss-image', 'MOSS-Image'),
        inputs: [
          { kind: 'number', id: 'steps', label: 'Steps', min: 1, max: 50, step: 1, default: 8 },
        ],
      },
      model('Jib_Mix', 'Jib Mix Moss'),
    ],
  }),
  backend('comfyui', {
    resolutions: [],
    refs: 4,
    models: [
      { ...model('klein-create', 'Create'), refs: 0 },
      model('klein-edit', 'FLUX.2 klein edit'),
      model('character', 'Character'),
      model('combine', 'Combine'),
      model('upscale', 'Upscale'),
    ],
  }),
  backend('codex-image', { seed: false }),
  backend('codex-edit', { seed: false, refs: 4 }),
  backend('higgsfield', {
    mode: 'video',
    paid: true,
    resolutions: [],
    models: [
      { ...model('kling3_0', 'Kling 3.0', 'video'), seconds: [5, 10], frames: ['start'] },
      model('soul', 'Soul'),
    ],
  }),
]

const REFS: StudioReference[] = [
  {
    id: 'r1',
    kind: 'character',
    name: 'Mia',
    createdAt: 1,
    asset: {
      id: 'ref-asset',
      kind: 'image',
      mimeType: 'image/png',
      width: 1,
      height: 1,
      size: 1,
      path: '/studio/ref-asset/t',
      thumb: '/studio/ref-asset/t/thumb',
      origin: 'upload',
      createdAt: 1,
    },
  },
]

const choices = createChoices(BACKENDS)
const pick = (key: string): CreateChoice => choices.find((c) => c.key === key)!

describe('createChoices', () => {
  it('lists images, edits and videos, never prompt-less tools or a mode the backend refuses', () => {
    expect(choices.map((c) => [c.key, c.modalities.join('+')])).toEqual([
      ['moss:moss-image', 'image'],
      ['moss:Jib_Mix', 'image'],
      ['comfyui:klein-create', 'image'],
      ['comfyui:klein-edit', 'edit'],
      ['comfyui:character', 'edit'],
      ['comfyui:combine', 'edit'],
      ['comfyui:upscale', 'edit'],
      ['codex-image', 'image'],
      ['codex-edit', 'edit'],
      ['higgsfield:kling3_0', 'video'],
    ])
    expect(pick('higgsfield:kling3_0')).toMatchObject({
      paid: true,
      lab: { id: 'kling', name: 'Kling' },
      where: 'Higgsfield',
      can: 'Start frame',
    })
  })

  it('labels a ComfyUI entry with where it runs, not the preset name alone ("Create")', () => {
    expect(pick('comfyui:klein-create')).toMatchObject({
      label: 'FLUX.2 Klein (ComfyUI)',
      name: 'FLUX.2 Klein',
      lab: { id: 'comfyui' },
    })
    const more = createChoices([
      backend('comfyui', {
        refs: 4,
        models: [
          { ...model('poster', 'Poster'), refs: 0 },
          model('relight', 'Relight'),
          { ...model('upscale', 'Upscale'), prompt: false },
        ],
      }),
    ])
    expect(more.map((c) => [c.key, c.label])).toEqual([
      ['comfyui:poster', 'Poster (ComfyUI)'],
      ['comfyui:relight', 'Relight (ComfyUI)'],
    ])
  })
})

describe('routeCreate', () => {
  const base = { prompt: 'A lighthouse', aspect: '1:1' as const, refs: [] as string[] }

  it('makes the picked model with its first size, seed and steps', () => {
    expect(
      routeCreate({ ...base, choice: pick('moss:moss-image'), seed: 7, steps: 12 }, BACKENDS, REFS),
    ).toEqual({
      spec: {
        mode: 'image',
        backend: 'moss',
        model: 'moss-image',
        prompt: 'A lighthouse',
        aspect: '1:1',
        resolution: '1mp',
        seed: 7,
        params: { steps: 12 },
      },
    })
  })

  it('sends Codex image with refs to Codex edit, the library image as parent', () => {
    expect(
      routeCreate({ ...base, choice: pick('codex-image'), refs: ['a1'] }, BACKENDS, REFS),
    ).toEqual({
      spec: {
        mode: 'image',
        backend: 'codex-edit',
        prompt: 'A lighthouse',
        aspect: '1:1',
        resolution: '1024x1024',
        refs: ['a1'],
      },
      parent: { asset: 'a1', how: 'edit' },
    })
  })

  it('routes other models with refs to FLUX.2 klein presets', () => {
    const route = (refs: string[]) =>
      routeCreate({ ...base, choice: pick('moss:moss-image'), refs }, BACKENDS, REFS)
    expect(route(['ref-asset'])).toMatchObject({ spec: { backend: 'comfyui', model: 'character' } })
    expect(route(['ref-asset'])).not.toHaveProperty('parent')
    expect(route(['a1'])).toMatchObject({
      spec: { backend: 'comfyui', model: 'klein-edit', refs: ['a1'] },
      parent: { asset: 'a1', how: 'edit' },
    })
    expect(route(['a1', 'ref-asset'])).toMatchObject({
      spec: { model: 'combine' },
      parent: { asset: 'a1', how: 'combine' },
    })
    expect(route(['a1', 'a2', 'a3'])).toBe('FLUX.2 klein takes at most 2 references')
  })

  it('makes a video with the first ref as its start frame, at the default length', () => {
    const video = (refs: string[]) =>
      routeCreate({ ...base, choice: pick('higgsfield:kling3_0'), refs }, BACKENDS, REFS)
    expect(video(['a1'])).toEqual({
      spec: {
        mode: 'video',
        backend: 'higgsfield',
        model: 'kling3_0',
        prompt: 'A lighthouse',
        aspect: '1:1',
        resolution: '1mp',
        seconds: 5,
        frames: { start: 'a1' },
      },
      parent: { asset: 'a1', how: 'video' },
    })
    expect(video(['a1', 'a2'])).toBe('Kling 3.0 takes a start frame')
  })

  it('sends an edit model the references itself, and asks for one without', () => {
    const edit = (refs: string[]) =>
      routeCreate({ ...base, choice: pick('comfyui:character'), refs }, BACKENDS, REFS)
    expect(edit(['a1'])).toMatchObject({
      spec: { backend: 'comfyui', model: 'character', refs: ['a1'] },
      parent: { asset: 'a1', how: 'character' },
    })
    expect(edit([])).toBe('Add a reference image with @ to edit')
  })

  it('says why it cannot run', () => {
    expect(
      routeCreate({ ...base, prompt: '  ', choice: pick('codex-image') }, BACKENDS, REFS),
    ).toBe('Write a prompt first')
  })
})

describe('OpenRouter images', () => {
  const openrouter = backend('openrouter-image', {
    label: 'OpenRouter images',
    paid: true,
    unit: 'usd',
    refs: 4,
    resolutions: [],
    models: [
      {
        ...model('google/nano', 'Google: Nano'),
        refs: 4,
        minRefs: 0,
        description: 'About $0.0387 per image',
      },
      { ...model('acme/edit-only', 'Acme: Edit only'), refs: 2, minRefs: 1 },
      { ...model('acme/plain', 'Acme: Plain'), refs: 0 },
    ],
  })
  const list = createChoices([openrouter])
  const nano = list.find((c) => c.key === 'openrouter-image:google/nano')!
  const input = { choice: nano, prompt: 'make it night', aspect: '1:1' as const }

  it('lists each model under its lab with its price, edit-capable ones under Edit too', () => {
    expect(list.map((c) => [c.key, c.name, c.lab.name, c.where, c.modalities.join('+')])).toEqual([
      ['openrouter-image:google/nano', 'Nano', 'Google', '$0.0387', 'image+edit'],
      ['openrouter-image:acme/edit-only', 'Edit only', 'Acme', 'Paid', 'edit'],
      ['openrouter-image:acme/plain', 'Plain', 'Acme', 'Paid', 'image'],
    ])
  })

  it('edits references with its own model (never FLUX.2 klein) and records them as an edit', () => {
    const routed = routeCreate({ ...input, refs: ['a1', 'a2'] }, [openrouter], [])
    expect(routed).toMatchObject({
      spec: { backend: 'openrouter-image', model: 'google/nano', refs: ['a1', 'a2'] },
      parent: { asset: 'a1', how: 'edit' },
    })
    expect(refsUseKlein(nano, ['a1'])).toBe(false)
  })

  it('stops at the references the model takes', () => {
    const plain = list.find((c) => c.model === 'acme/plain')!
    expect(routeCreate({ ...input, choice: plain, refs: ['a1'] }, [openrouter], [])).toBe(
      'Acme: Plain takes no reference images',
    )
    expect(routeCreate({ ...input, refs: ['a', 'b', 'c', 'd', 'e'] }, [openrouter], [])).toBe(
      'Google: Nano takes at most 4 reference images',
    )
  })
})
