// Which coding harness runs a session. Relay lists Codex and Claude Code runs as normal agent
// sessions (protocol `provider`, or the transcript header's `harness`); omp is the default and
// stays unlabelled.

/** "Codex" or "Claude Code" for a harness id, null for omp, absent or unknown. */
export function harnessLabel(provider: string | null | undefined): string | null {
  if (provider === 'codex') return 'Codex'
  if (provider === 'claude-code') return 'Claude Code'
  return null
}

/** The vendor mark for a harness id, null when it has no label. */
export function harnessVendor(provider: string | null | undefined): 'openai' | 'anthropic' | null {
  if (provider === 'codex') return 'openai'
  if (provider === 'claude-code') return 'anthropic'
  return null
}
