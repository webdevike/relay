import { app, shell } from 'electron'
import * as fs from 'node:fs'
import * as net from 'node:net'
import * as os from 'node:os'
import * as path from 'node:path'
import {
  SetupDetectSchema,
  SetupStateSchema,
  type LoginProvider,
  type SetupDetect,
  type SetupState,
} from '@evaos/contract'
import type { MainContext } from '../context'
import { writeHome } from '../env'
import { buildCommand, childPathFor, runCapture } from '../eva/spawn'
import { emit, handle } from '../ipc/handle'
import { ONBOARDING_FILE, readOnboarding } from '../onboarding'
import {
  installHindsight,
  hindsightStatus,
  realDeps,
  reloginHindsight,
  removeHindsight,
  restartHindsight,
  updateHindsight,
  type HindsightDeps,
} from './hindsight'
import { HindsightError } from './hindsight-util'
import {
  checkRoot,
  missingScripts,
  planRun,
  resolveAgentDir,
  resolveHostApp,
  resolveSetupDir,
  runScript,
  type ScriptOutcome,
  type ScriptRun,
} from './runner'

const PROGRESS_FILE = 'setup-progress.json'

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

/** `omp auth-broker list`: `  <id>  <label>` rows under "Available providers:", in omp's order. */
export function parseLoginProviders(out: string): LoginProvider[] {
  const seen = new Set<string>()
  const list: LoginProvider[] = []
  for (const line of out.split('\n')) {
    const m = /^\s+([a-z0-9][a-z0-9._-]*)\s+(\S.*?)\s*$/.exec(line)
    if (!m || seen.has(m[1]!)) continue
    seen.add(m[1]!)
    list.push({ id: m[1]!, label: m[2]! })
  }
  return list
}

/** What the onboarding tools (main/onboarding.ts) run through the wizard's own machinery. */
export interface SetupTools {
  /** Runs one setup script to its end; `onLine` hears its progress lines. */
  script(run: ScriptRun, onLine?: (percent: number | null, line: string) => void): Promise<ScriptOutcome>
  detect(): Promise<SetupDetect>
  hindsightDeps(): Promise<HindsightDeps>
  /** The home base's assistant count and the port of a Relay Host that answers. */
  health(root: string): Promise<{ assistants: number; hostPort: number | null }>
  computerName(): Promise<string>
  /** Relay.app's onboarding resources (resources/agent): the MCP server and the skill. */
  agentDir: string | null
}

/** First-run wizard: runs resources/setup scripts and streams their lines to the renderer. */
export function registerSetup(ctx: MainContext): SetupTools {
  const home = os.homedir()
  const dir = resolveSetupDir({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    override: process.env.RELAY_SETUP_DIR,
  })
  const hostApp = resolveHostApp({
    packaged: app.isPackaged,
    resourcesPath: process.resourcesPath,
    appPath: app.getAppPath(),
    override: process.env.RELAY_HOST_APP,
  })
  const running = new Map<
    string,
    { task: string; cancel: () => void; send: (text: string) => boolean; done: Promise<unknown> }
  >()

  const commandFor = async (script: string, args: string[]) => {
    if (dir === null || !fs.existsSync(path.join(dir, script))) {
      fail(
        'setup-scripts-missing',
        `Setup script ${script} was not found (looked in ${dir ?? 'resources/setup'}).`,
      )
    }
    return buildCommand('/bin/bash', [path.join(dir, script), ...args], {
      pathEnv: await childPathFor(ctx.env.live, home),
      homedir: home,
      execPath: process.execPath,
      baseEnv: {
        ...process.env,
        RELAY_SETUP_DIR: dir,
        RELAY_RESOURCES: process.resourcesPath,
        ...(hostApp !== null ? { RELAY_HOST_APP: hostApp } : {}),
      },
    })
  }

  const computerName = async (): Promise<string> => {
    const name = await runCapture(
      buildCommand('/usr/sbin/scutil', ['--get', 'ComputerName'], {
        pathEnv: process.env.PATH ?? '',
        homedir: home,
        execPath: process.execPath,
        baseEnv: process.env,
      }),
      home,
      3000,
    )
    return name.stdout.trim() || os.hostname().replace(/\.local$/, '')
  }

  handle(ctx, 'setup.info', async () => {
    const parsed = SetupStateSchema.safeParse(ctx.config.readJson<unknown>(PROGRESS_FILE, {}))
    return {
      computerName: await computerName(),
      defaultRoot: ctx.env.profile === 'starter' ? ctx.env.homeRoot : path.join(home, 'Relay'),
      setupDir: dir,
      missing: missingScripts(dir),
      state: parsed.success ? parsed.data : ({ done: [] } satisfies SetupState),
    }
  })

  const detect = async (): Promise<SetupDetect> => {
    const r = await runCapture(await commandFor('detect.sh', []), home, 60_000)
    const start = r.stdout.indexOf('{')
    const end = r.stdout.lastIndexOf('}')
    if (start < 0 || end < start) {
      fail('detect-failed', r.stderr.trim().split('\n').pop() || 'detect.sh printed no result')
    }
    const parsed = SetupDetectSchema.safeParse(JSON.parse(r.stdout.slice(start, end + 1)))
    if (!parsed.success) fail('detect-failed', 'detect.sh printed an unexpected result')
    return parsed.data
  }
  handle(ctx, 'setup.detect', async () => ({ detect: await detect() }))

  handle(ctx, 'setup.providers', async () => {
    const [listed, found] = await Promise.all([
      runCapture(
        buildCommand(ctx.env.ompBin, ['auth-broker', 'list'], {
          pathEnv: await childPathFor(ctx.env.live, home),
          homedir: home,
          execPath: process.execPath,
          baseEnv: process.env,
        }),
        home,
        30_000,
      ),
      detect(),
    ])
    const providers = parseLoginProviders(listed.stdout)
    if (providers.length === 0) {
      fail('providers-failed', listed.stderr.trim().split('\n').pop() || 'omp listed no providers')
    }
    return { providers, connected: found.omp.providers }
  })

  handle(ctx, 'setup.openUrl', async ({ url }) => {
    if (!url.startsWith('https://')) fail('bad-url', 'Only https links open from setup.')
    await shell.openExternal(url)
    return {}
  })

  /**
   * Hindsight's deps. RELAY_HINDSIGHT_NAME / PORT / DIR / LABEL / LAUNCH_AGENTS / UV / RAM_GB let a
   * smoke run or e2e use throwaway names, ports, folders, a LaunchAgent label, a stand-in uv and a
   * pretend amount of memory.
   */
  const hindsightDeps = async () => {
    const name = process.env.RELAY_HINDSIGHT_NAME
    const port = Number.parseInt(process.env.RELAY_HINDSIGHT_PORT ?? '', 10)
    const nativeDir = process.env.RELAY_HINDSIGHT_DIR
    const label = process.env.RELAY_HINDSIGHT_LABEL
    const launchAgentsDir = process.env.RELAY_HINDSIGHT_LAUNCH_AGENTS
    const uv = process.env.RELAY_HINDSIGHT_UV
    const ramGb = Number.parseInt(process.env.RELAY_HINDSIGHT_RAM_GB ?? '', 10)
    return realDeps({
      homedir: home,
      agentDir: ctx.env.agentDir,
      configDir: ctx.config.dir,
      pathEnv: await childPathFor(ctx.env.live, home),
      ...(name ? { names: { container: name, volume: `${name}-data` } } : {}),
      ...(Number.isFinite(port) ? { apiBasePort: port, uiBasePort: port + 1000 } : {}),
      ...(nativeDir ? { nativeDir } : {}),
      ...(label ? { label } : {}),
      ...(launchAgentsDir ? { launchAgentsDir } : {}),
      ...(uv ? { uvCandidates: [uv] } : {}),
      ...(Number.isFinite(ramGb) ? { ramBytes: ramGb * 1024 ** 3 } : {}),
    })
  }

  handle(ctx, 'setup.hindsight.status', async () => hindsightStatus(await hindsightDeps()))

  handle(ctx, 'setup.run', async ({ runId, run }) => {
    if (running.has(runId)) fail('setup-busy', 'That step is already running.')
    if (run.task === 'hindsight') {
      if (ctx.env.profile === 'eva')
        fail('hindsight-eva', 'Eva already has long-term memory set up.')
      const root = checkRoot(run.root, home)
      const deps = await hindsightDeps()
      const say = (percent: number | null, line: string): void => {
        emit(ctx, 'setup.progress', { runId, percent, line })
      }
      const job = (async () => {
        try {
          if (run.action === 'install') {
            const r = await installHindsight(
              deps,
              {
                root,
                ...(run.engine ? { engine: run.engine } : {}),
                ...(run.llm ? { llm: run.llm } : {}),
                ...(run.userName ? { userName: run.userName } : {}),
              },
              say,
            )
            return { ok: true, version: r.apiUrl, message: `Running at ${r.apiUrl}` }
          }
          if (run.action === 'update') {
            const r = await updateHindsight(deps, say)
            return {
              ok: true,
              version: r.to,
              message:
                r.from === r.to
                  ? `Already on the newest version (${r.to})`
                  : `Updated ${r.from} to ${r.to}`,
            }
          }
          if (run.action === 'restart') {
            await restartHindsight(deps, say)
            return { ok: true }
          }
          if (run.action === 'relogin') {
            await reloginHindsight(deps, say)
            return { ok: true }
          }
          await removeHindsight(deps, run.action, say)
          return { ok: true }
        } catch (e) {
          if (e instanceof HindsightError) return { ok: false, message: e.message }
          throw e
        }
      })()
      running.set(runId, { task: run.task, cancel: () => {}, send: () => false, done: job })
      try {
        return await job
      } finally {
        running.delete(runId)
      }
    }
    if (run.task === 'ai-login') {
      // One browser sign-in at a time: a second `omp login` could not bind the callback port the
      // first still holds, so a retry ends the earlier one first.
      const earlier = [...running.values()].filter((r) => r.task === 'ai-login')
      for (const r of earlier) r.cancel()
      await Promise.all(earlier.map((r) => r.done))
    }
    const plan = planRun(run, home)
    try {
      const cmd = await commandFor(plan.script, plan.args)
      const job = runScript(cmd, home, plan, (line) => {
        if (line.kind === 'progress') {
          emit(ctx, 'setup.progress', { runId, percent: line.percent, line: line.message })
        } else if (line.kind === 'text') {
          emit(ctx, 'setup.progress', { runId, percent: null, line: line.text })
        }
      })
      running.set(runId, { task: run.task, cancel: job.cancel, send: job.send, done: job.done })
      return await job.done
    } finally {
      running.delete(runId)
      plan.cleanup?.()
    }
  })

  handle(ctx, 'setup.cancel', ({ runId }) => {
    running.get(runId)?.cancel()
    return {}
  })

  handle(ctx, 'setup.input', ({ runId, text }) => {
    if (running.get(runId)?.send(text) !== true) {
      fail('setup-not-running', 'That sign-in is no longer running. Start it again.')
    }
    return {}
  })

  handle(ctx, 'setup.state.save', ({ state }) => {
    ctx.config.writeJson(PROGRESS_FILE, state)
    return {}
  })

  handle(ctx, 'setup.openTailscale', async () => {
    const err = await shell.openPath('/Applications/Tailscale.app')
    if (err !== '') fail('tailscale-missing', 'Tailscale is not installed yet.')
    return {}
  })

  const health = async (root: string): Promise<{ assistants: number; hostPort: number | null }> => {
    const base = checkRoot(root, home)
    let assistants = 0
    try {
      const reg = JSON.parse(
        fs.readFileSync(path.join(base, '.omp/assistant/agents.json'), 'utf8'),
      ) as { agents?: unknown[] }
      assistants = Array.isArray(reg.agents) ? reg.agents.length : 0
    } catch {
      // not scaffolded yet
    }
    let hostPort: number | null = null
    try {
      const serve = JSON.parse(
        fs.readFileSync(path.join(home, '.config/relay/serve.json'), 'utf8'),
      ) as { port?: unknown }
      if (typeof serve.port === 'number') {
        const port = serve.port
        const probe = Promise.withResolvers<boolean>()
        const s = net.connect({ host: '127.0.0.1', port })
        s.setTimeout(2000)
        s.once('connect', () => probe.resolve(true))
        s.once('timeout', () => probe.resolve(false))
        s.once('error', () => probe.resolve(false))
        const up = await probe.promise
        s.destroy()
        if (up) hostPort = port
      }
    } catch {
      // host not started
    }
    return { assistants, hostPort }
  }
  handle(ctx, 'setup.health', ({ root }) => health(root))

  handle(ctx, 'setup.complete', ({ root, profile, hostName }) => {
    const base = checkRoot(root, home)
    writeHome(ctx.env.configDir, {
      root: base,
      profile,
      setupComplete: true,
      ...(hostName !== '' ? { hostName } : {}),
    })
    ctx.config.writeJson(PROGRESS_FILE, { done: [] })
    // The step-by-step wizard (the onboarding chat's fallback) finished the setup the chat would have.
    const onboarding = readOnboarding(ctx.config)
    if (onboarding.status === 'started') {
      ctx.config.writeJson(ONBOARDING_FILE, { ...onboarding, status: 'done', fallback: false })
    }
    // The reply must reach the page before the process goes away.
    setTimeout(() => {
      app.relaunch()
      app.exit(0)
    }, 150)
    return {}
  })

  ctx.onBeforeQuit(async () => {
    for (const r of running.values()) r.cancel()
  })

  return {
    async script(run, onLine) {
      const plan = planRun(run, home)
      try {
        const job = runScript(await commandFor(plan.script, plan.args), home, plan, (line) => {
          if (line.kind === 'progress') onLine?.(line.percent, line.message)
          else if (line.kind === 'text') onLine?.(null, line.text)
        })
        return await job.done
      } finally {
        plan.cleanup?.()
      }
    },
    detect,
    hindsightDeps,
    health,
    computerName,
    agentDir: resolveAgentDir({
      packaged: app.isPackaged,
      resourcesPath: process.resourcesPath,
      appPath: app.getAppPath(),
      override: process.env.RELAY_AGENT_DIR,
    }),
  }
}
