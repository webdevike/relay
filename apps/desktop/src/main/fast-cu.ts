import { execFile } from 'node:child_process'
import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { promisify } from 'node:util'

const run = promisify(execFile)
const cli = join(homedir(), 'Eva', 'work', 'fast-cu', 'fast-cu')
const available = () => process.platform === 'darwin' && existsSync(cli)

async function command(op: 'status' | 'on' | 'off') {
  const { stdout } = await run(cli, ['--json', op], {
    env: { ...process.env, PATH: [join(homedir(), '.bun/bin'), process.env.PATH].join(':') },
    timeout: 8000,
  })
  const result = JSON.parse(stdout)
  if (!result.ok) throw new Error('Fast CU unavailable')
  return result.status?.voice
}

// Read the current session on each click. Dock and menu can change it independently.
export async function fastCu(toggle: boolean) {
  if (!available()) return { available: false, active: false }
  const active = (await command('status')) !== 'off'
  if (toggle) await command(active ? 'off' : 'on')
  return { available: true, active: toggle ? !active : active }
}
