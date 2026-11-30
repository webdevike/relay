import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { REPO_ROOT } from './paths'

interface ProviderReview {
  id: number
  body: string
  head: string
  decision: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED'
}

export interface ProviderEvent {
  provider: 'linear' | 'github'
  operation: string
  result: 'read' | 'committed' | 'rejected'
  body?: string
  bodies?: string[]
  id?: string | number
  credentialPinned?: boolean
  decision?: ProviderReview['decision']
  head?: string
  reviews?: ProviderReview[]
}

interface ProviderState {
  linear: { id: string; body: string }[]
  github: { id: number; body: string }[]
  githubReviews: ProviderReview[]
  runAttempt: number
  events: ProviderEvent[]
}

export interface BoardThrowawayHost {
  env: Record<string, string>
  readProvider(): ProviderState
  stop(): Promise<void>
}

/** No inherited environment except PATH and TMPDIR, and specifically no provider credentials. */
export async function startBoardThrowawayHost(
  configDir: string,
  permission: 'full' | 'discussion' = 'full',
): Promise<BoardThrowawayHost> {
  const temp = fs.realpathSync(os.tmpdir())
  const root = fs.mkdtempSync(path.join(temp, 'relay-board-proof-'))
  const relayDir = path.join(root, 'relay')
  const home = path.join(root, 'home')
  // Bun can create files under HOME before the host entry point runs. Keep its runtime home
  // separate so the provider's guarded state directory is truly empty on arrival.
  const runtimeHome = fs.mkdtempSync(path.join(configDir, 'host-runtime-'))
  const child = spawn('bun', ['--no-env-file', 'test/board-throwaway-host.ts', root], {
    cwd: path.join(REPO_ROOT, 'apps/linux'),
    env: {
      PATH: process.env.PATH,
      TMPDIR: temp,
      HOME: runtimeHome,
      XDG_CONFIG_HOME: runtimeHome,
      BOARD_PROOF_PERMISSION: permission,
    },
    stdio: ['ignore', 'pipe', 'pipe'],
  })
  const ready = Promise.withResolvers<number>()
  const exited = Promise.withResolvers<void>()
  let output = ''
  const onData = (chunk: Buffer): void => {
    output += chunk.toString()
    const match = /^READY (\d+)$/m.exec(output)
    if (match) ready.resolve(Number(match[1]))
  }
  child.stdout.on('data', onData)
  child.stderr.on('data', onData)
  child.once('error', (error) => {
    ready.reject(error)
    exited.resolve()
  })
  child.once('exit', (code, signal) => {
    ready.reject(new Error(`Disposable host exited (${code ?? signal}):\n${output}`))
    exited.resolve()
  })
  const startTimer = setTimeout(() => {
    ready.reject(new Error(`Disposable host not ready:\n${output}`))
  }, 15_000)
  const stop = async (): Promise<void> => {
    child.kill('SIGTERM')
    const killTimer = setTimeout(() => child.kill('SIGKILL'), 2_000)
    await exited.promise.finally(() => clearTimeout(killTimer))
    fs.rmSync(root, { recursive: true, force: true })
  }
  try {
    const port = await ready.promise.finally(() => clearTimeout(startTimer))
    const authority = `127.0.0.1:${port}`
    // Thin-client routing keeps Guide, discussion and PR actions on the same disposable host.
    // Pre-pair only the ephemeral profile; the real Relay authentication still runs on connect.
    const secretHex = randomBytes(32).toString('hex')
    fs.writeFileSync(
      path.join(configDir, 'relay-remote.json'),
      JSON.stringify({
        host: authority,
        paired: { id: authority, secretHex },
      }),
      { mode: 0o600 },
    )
    fs.writeFileSync(
      path.join(relayDir, 'devices.json'),
      JSON.stringify({
        [`relay-desktop-${os.hostname()}`]: {
          secretHex,
          name: 'Board proof',
          pairedAt: Date.now(),
        },
      }),
      { mode: 0o600 },
    )
  } catch (error) {
    await stop()
    throw error
  }
  return {
    env: {
      HOME: home,
      XDG_CONFIG_HOME: home,
      ELECTRON_RENDERER_URL: '',
      LINEAR_API_KEY: '',
      GH_TOKEN: '',
      GITHUB_TOKEN: '',
    },
    readProvider: (): ProviderState =>
      JSON.parse(fs.readFileSync(path.join(root, 'provider.json'), 'utf8')),
    stop,
  }
}
