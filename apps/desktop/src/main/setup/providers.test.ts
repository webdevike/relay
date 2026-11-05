import { describe, expect, it, vi } from 'vitest'

vi.mock('electron', () => ({ app: {}, ipcMain: {}, shell: {} }))

import { parseLoginProviders } from './index'

describe('parseLoginProviders', () => {
  it("keeps omp's rows in order, once each, and skips headings, blank lines and prose", () => {
    const out = [
      'Available providers:',
      '',
      '  openai-codex         ChatGPT Plus/Pro (Codex Subscription)  ',
      '  zai-coding-plan      Z.AI (GLM Coding Plan · Sign in)',
      '  anthropic            Anthropic (Claude Pro/Max)',
      '  openai-codex         ChatGPT again',
      '  Run `omp login <id>` to sign in.',
      'Note: some providers need a browser.',
    ].join('\n')
    expect(parseLoginProviders(out)).toEqual([
      { id: 'openai-codex', label: 'ChatGPT Plus/Pro (Codex Subscription)' },
      { id: 'zai-coding-plan', label: 'Z.AI (GLM Coding Plan · Sign in)' },
      { id: 'anthropic', label: 'Anthropic (Claude Pro/Max)' },
    ])
  })
})
