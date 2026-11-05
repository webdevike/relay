import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { beforeEach, describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, ipcMain: {} }))

import { OnboardingStateSchema } from '@evaos/contract'
import { createConfigStore, type ConfigStore } from './config-store'
import { hasOpenAiKey, markStep, nextStep, ONBOARDING_FILE, readOnboarding } from './onboarding'

const fresh = OnboardingStateSchema.parse({})

describe('markStep', () => {
  it('moves a step between skipped and done without duplicating it', () => {
    const skipped = markStep(fresh, 'memory', 'skipped')
    const done = markStep(markStep(skipped, 'memory', 'done'), 'memory', 'done')
    expect(done.done).toEqual(['memory'])
    expect(done.skipped).toEqual([])
    expect(markStep(done, 'memory', 'skipped')).toMatchObject({ done: [], skipped: ['memory'] })
  })
})

describe('resume', () => {
  let config: ConfigStore
  beforeEach(() => {
    config = createConfigStore(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-onb-')))
  })

  it('picks up at the first step neither done nor skipped, in order, whatever order they were marked in', () => {
    const s = markStep(
      markStep(markStep(fresh, 'host', 'done'), 'home', 'done'),
      'assistant',
      'skipped',
    )
    expect(nextStep(s)).toBe('memory')
    const all = ['memory', 'phone', 'theme'] as const
    expect(nextStep(all.reduce((acc, step) => markStep(acc, step, 'done'), s))).toBeNull()
  })

  it('reads a saved chat with the lists it lacks as empty, and an unreadable file as not started', () => {
    fs.writeFileSync(
      path.join(config.dir, ONBOARDING_FILE),
      JSON.stringify({ status: 'started', chat: '/s/a.jsonl' }),
    )
    expect(readOnboarding(config)).toMatchObject({
      status: 'started',
      chat: '/s/a.jsonl',
      done: [],
    })
    fs.writeFileSync(path.join(config.dir, ONBOARDING_FILE), '{"status": "started", "done": [')
    expect(readOnboarding(config).status).toBe('none')
  })
})

describe('hasOpenAiKey', () => {
  it("finds a pasted OpenAI key in omp's .env, not a ChatGPT sign-in, an empty value or another key", () => {
    const home = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-onb-key-'))
    expect(hasOpenAiKey(home)).toBe(false)
    fs.mkdirSync(path.join(home, '.omp/agent'), { recursive: true })
    const env = (text: string) => fs.writeFileSync(path.join(home, '.omp/agent/.env'), text)
    env('ANTHROPIC_API_KEY=sk-ant\nOPENAI_API_KEY=\n')
    expect(hasOpenAiKey(home)).toBe(false)
    env('ANTHROPIC_API_KEY=sk-ant\nexport OPENAI_API_KEY="sk-1"\n')
    expect(hasOpenAiKey(home)).toBe(true)
  })
})
