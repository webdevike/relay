import { app } from 'electron'
import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import { setTimeout as sleep } from 'node:timers/promises'
import { z } from 'zod'
import {
  ONBOARDING_STEPS,
  OnboardingStateSchema,
  TESTFLIGHT_URL,
  type AgentParams,
  type OnboardingState,
  type OnboardingStep,
} from '@evaos/contract'
import { withEvaFsWrite } from '@evaos/eva-core'
import { CONTROL_FILE } from './agent-control/control-file'
import { assistantIdFrom, REGISTRY_FILE } from './assistants/assistants'
import type { ConfigStore } from './config-store'
import type { MainContext } from './context'
import { writeHome } from './env'
import { buildCommand, childPathFor, runCapture } from './eva/spawn'
import { handle } from './ipc/handle'
import type { SetupTools } from './setup'
import { hindsightStatus, installHindsight } from './setup/hindsight'
import { HindsightError } from './setup/hindsight-util'
import { checkRoot } from './setup/runner'

/** The agent-led first run's state (contract OnboardingStateSchema). */
export const ONBOARDING_FILE = 'onboarding.json'
/** The skill that runs the onboarding chat, as Relay.app ships it in resources/agent/skills. */
export const ONBOARDING_SKILL = 'relay-onboarding'

const DEFAULT_ASSISTANT = 'Assistant'
const HOST_WAIT_MS = 30_000
/** How long memory.setup waits for the install before answering `running`. */
const MEMORY_WAIT_MS = 45_000
const INSTRUCTIONS_START = '<!-- relay:instructions -->'
const INSTRUCTIONS_END = '<!-- /relay:instructions -->'

function fail(code: string, message: string): never {
  throw Object.assign(new Error(message), { code })
}

export function readOnboarding(config: ConfigStore): OnboardingState {
  const parsed = OnboardingStateSchema.safeParse(config.readJson<unknown>(ONBOARDING_FILE, {}))
  return parsed.success ? parsed.data : OnboardingStateSchema.parse({})
}

function writeOnboarding(config: ConfigStore, next: OnboardingState): OnboardingState {
  config.writeJson(ONBOARDING_FILE, next)
  return next
}

/** Adds `step` to the state's `done` (or `skipped`) list, out of the other one. */
export function markStep(
  s: OnboardingState,
  step: OnboardingStep,
  as: 'done' | 'skipped',
): OnboardingState {
  const other = as === 'done' ? 'skipped' : 'done'
  return {
    ...s,
    [as]: s[as].includes(step) ? s[as] : [...s[as], step],
    [other]: s[other].filter((x) => x !== step),
  }
}

/** Where a resumed onboarding chat picks up: the first step neither done nor skipped, in order. */
export function nextStep(s: OnboardingState): OnboardingStep | null {
  return (
    ONBOARDING_STEPS.find((step) => !s.done.includes(step) && !s.skipped.includes(step)) ?? null
  )
}

export interface AgentFiles {
  /** Relay.app's resources/agent: relay-mcp.mjs and skills/. */
  agentDir: string
  /** Runs relay-mcp.mjs as Node: Relay's own executable (ELECTRON_RUN_AS_NODE). */
  execPath: string
  /** The app's agent-control.json. */
  controlFile: string
}

/**
 * Puts what an omp session in the home base needs to drive Relay into `<root>/.omp`: the `relay`
 * MCP server (Relay's own copy, run by Relay's executable as Node, so the Mac needs no Node or
 * Bun) in mcp.json, keeping every other server, and the onboarding skill. Runs on every launch:
 * Relay.app may have moved.
 */
export function installAgentFiles(root: string, f: AgentFiles): void {
  const omp = path.join(root, '.omp')
  const skillSrc = path.join(f.agentDir, 'skills', ONBOARDING_SKILL, 'SKILL.md')
  const skillDir = path.join(omp, 'skills', ONBOARDING_SKILL)
  fs.mkdirSync(skillDir, { recursive: true })
  fs.copyFileSync(skillSrc, path.join(skillDir, 'SKILL.md'))

  const file = path.join(omp, 'mcp.json')
  let doc: McpConfig = {}
  try {
    const parsed = McpConfigSchema.safeParse(JSON.parse(fs.readFileSync(file, 'utf8')))
    if (parsed.success) doc = parsed.data
  } catch {
    // none yet (or unreadable: Relay's entry replaces it)
  }
  const relay = {
    type: 'stdio',
    command: f.execPath,
    args: [path.join(f.agentDir, 'relay-mcp.mjs')],
    env: { ELECTRON_RUN_AS_NODE: '1', RELAY_CTL_FILE: f.controlFile },
    // host.install and a memory install wait on real work.
    timeout: 180_000,
  }
  const next = { ...doc, mcpServers: { ...(doc.mcpServers ?? {}), relay } }
  const text = `${JSON.stringify(next, null, 2)}\n`
  if (fs.existsSync(file) && fs.readFileSync(file, 'utf8') === text) return
  fs.writeFileSync(file, text)
}

/** omp's mcp.json: Relay owns only `mcpServers.relay` and keeps the rest as it is. */
const McpConfigSchema = z
  .object({ mcpServers: z.record(z.string(), z.unknown()).optional() })
  .passthrough()
type McpConfig = z.infer<typeof McpConfigSchema>

/** agents.json as Relay Host reads it; fields Relay does not know are kept. */
const RegistrySchema = z
  .object({
    agents: z.array(
      z
        .object({
          id: z.string(),
          title: z.string().optional(),
          scope: z.string().optional(),
          avatar: z.unknown().optional(),
        })
        .passthrough(),
    ),
  })
  .passthrough()
type Registry = z.infer<typeof RegistrySchema>

function readRegistry(root: string): Registry {
  try {
    const parsed = RegistrySchema.safeParse(
      JSON.parse(fs.readFileSync(path.join(root, REGISTRY_FILE), 'utf8')),
    )
    return parsed.success ? parsed.data : { agents: [] }
  } catch {
    return { agents: [] }
  }
}

/** `~/.config/relay/host.json`, as install-host.sh writes it. */
const HostConfigSchema = z.object({ name: z.string().optional() }).passthrough()

/** `# Sam's home base`, the first line scaffold-home.sh writes into AGENTS.md. */
function userNameOf(root: string): string | null {
  try {
    const first = fs.readFileSync(path.join(root, 'AGENTS.md'), 'utf8').split('\n')[0] ?? ''
    return /^# (.+)'s home base$/.exec(first)?.[1] ?? null
  } catch {
    return null
  }
}

/**
 * What runs on OpenAI directly, not through omp, and so needs an OpenAI API key in omp's
 * `~/.omp/agent/.env` (where the Connect screen saves a pasted key). A ChatGPT sign-in has no key.
 */
export const OPENAI_KEY_FEATURES = [
  'Voice calls from the iPhone: without a key they use a basic voice call, not GPT-Live',
  'Relay Assist on the Mac (quick asks and voice): off without a key',
] as const

/** An `OPENAI_API_KEY=` line with a value in `<home>/.omp/agent/.env`. */
export function hasOpenAiKey(home: string): boolean {
  try {
    const text = fs.readFileSync(path.join(home, '.omp/agent/.env'), 'utf8')
    return /^(?:export\s+)?OPENAI_API_KEY=["']?[^\s"']/m.test(text)
  } catch {
    return false
  }
}

/** Replaces the name as a whole word (the id, in backticks, stays). */
function renamed(text: string, from: string, to: string): string {
  const esc = from.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  return text.replace(new RegExp(`(?<![\\w\`])${esc}(?![\\w\`])`, 'g'), to)
}

/**
 * The names a starter home base gives the person and their first assistant, for what Relay shows
 * them ("Juno changed the theme", "Sam is typing"). Null while onboarding has not set them.
 */
export function starterNames(root: string): {
  userName: string | null
  assistantName: string | null
} {
  const first = readRegistry(root).agents[0]
  return { userName: userNameOf(root), assistantName: first ? (first.title ?? first.id) : null }
}

/** prime.md with the person's standing instructions in Relay's marked section (replaced, never stacked). */
export function withInstructions(prime: string, instructions: string): string {
  const start = prime.indexOf(INSTRUCTIONS_START)
  const end = prime.indexOf(INSTRUCTIONS_END)
  const base =
    start >= 0 && end > start
      ? `${prime.slice(0, start).trimEnd()}${prime.slice(end + INSTRUCTIONS_END.length)}`
      : prime
  if (instructions.trim() === '') return `${base.trimEnd()}\n`
  return `${base.trimEnd()}\n\n${INSTRUCTIONS_START}\nStanding instructions, in their words:\n${instructions.trim()}\n${INSTRUCTIONS_END}\n`
}

export interface Onboarding {
  runners: {
    [
      K in
        | 'onboarding.status'
        | 'home.create'
        | 'assistant.update'
        | 'memory.setup'
        | 'host.install'
        | 'onboarding.step'
        | 'onboarding.finish'
    ]: (params: AgentParams<K>) => Promise<unknown> | unknown
  }
}

/**
 * The agent-led first run. The Connect screen ends with `onboarding.begin`: the default home base
 * gets Relay's MCP server and onboarding skill, home.json and onboarding.json are written, and the
 * app relaunches into it, where the renderer opens the onboarding chat (`/skill:relay-onboarding`)
 * and reopens it on every launch until the chat calls onboarding.finish. The chat sets Relay up
 * through the agent actions below; `announce` shows the person a toast for each change.
 */
export function registerOnboarding(
  ctx: MainContext,
  setup: SetupTools,
  announce: (scope: string | undefined, text: string) => Promise<unknown>,
): Onboarding {
  const home = os.homedir()
  const files = (): AgentFiles | null =>
    setup.agentDir === null
      ? null
      : {
          agentDir: setup.agentDir,
          execPath: process.execPath,
          controlFile: path.join(ctx.env.configDir, CONTROL_FILE),
        }
  const state = (): OnboardingState => readOnboarding(ctx.config)
  const save = (next: OnboardingState): OnboardingState => writeOnboarding(ctx.config, next)
  /** The home base the chat set up: the one it picked, else the one the app runs in. */
  const root = (): string => state().root ?? ctx.env.homeRoot

  // Keep the MCP server's paths current for a starter home base (Relay.app may have moved). The
  // home base is protected by the write trap once it exists; Relay's own files in it are its writes.
  if (ctx.env.profile === 'starter' && ctx.env.live && fs.existsSync(ctx.env.homeRoot)) {
    const f = files()
    if (f) {
      void withEvaFsWrite(async () => installAgentFiles(ctx.env.homeRoot, f)).catch((e: unknown) =>
        console.warn('[onboarding] could not refresh the agent files:', e),
      )
    }
  }

  handle(ctx, 'onboarding.state', () => state())

  handle(ctx, 'onboarding.begin', async () => {
    if (ctx.env.profile !== 'starter') fail('not-starter', 'This Mac already has a home base.')
    const f = files()
    if (f === null)
      fail('agent-files-missing', 'This build has no onboarding files (resources/agent).')
    const base = checkRoot(ctx.env.homeRoot, home)
    await withEvaFsWrite(async () => {
      fs.mkdirSync(base, { recursive: true })
      installAgentFiles(base, f)
    })
    // omp's own first-run wizard would wait for keys nobody presses in a headless session.
    const ompCmd = buildCommand(ctx.env.ompBin, ['config', 'set', 'startup.setupWizard', 'false'], {
      pathEnv: await childPathFor(ctx.env.live, home),
      homedir: home,
      execPath: process.execPath,
      baseEnv: process.env,
    })
    await runCapture(ompCmd, home, 20_000).catch(() => null)
    writeHome(ctx.env.configDir, { root: base, profile: 'starter', setupComplete: true })
    save({ ...state(), status: 'started', fallback: false })
    // The reply must reach the page before the process goes away.
    setTimeout(() => {
      app.relaunch()
      app.exit(0)
    }, 150)
    return {}
  })

  handle(ctx, 'onboarding.chat', ({ file, fallback }) =>
    save({
      ...state(),
      ...(file !== undefined ? { chat: file } : {}),
      ...(fallback !== undefined ? { fallback } : {}),
    }),
  )

  let memoryJob: {
    done: Promise<void>
    line: string
    result: { ok: boolean; message: string } | null
  } | null = null

  const status = async () => {
    const s = state()
    const base = root()
    const [detect, health, memory] = await Promise.all([
      setup.detect(),
      fs.existsSync(base) ? setup.health(base) : Promise.resolve({ assistants: 0, hostPort: null }),
      setup.hindsightDeps().then(hindsightStatus),
    ])
    const reg = readRegistry(base)
    const theme = ctx.config.readJson<{ preset?: unknown }>('theme.json', {})
    let hostName: string | null = null
    try {
      const parsed = HostConfigSchema.safeParse(
        JSON.parse(fs.readFileSync(path.join(home, '.config/relay/host.json'), 'utf8')),
      )
      hostName = parsed.success ? (parsed.data.name ?? null) : null
    } catch {
      // no host yet
    }
    const ts = detect.tailscale
    const port = health.hostPort ?? detect.relayHost.port ?? null
    const openaiKey = hasOpenAiKey(home)
    return {
      onboarding: s.status,
      done: s.done,
      skipped: s.skipped,
      next: nextStep(s),
      ai: {
        connected: detect.omp.providers,
        openaiKey,
        offWithoutOpenaiKey: openaiKey ? [] : [...OPENAI_KEY_FEATURES],
      },
      home: {
        root: base,
        exists: fs.existsSync(path.join(base, 'AGENTS.md')),
        userName: userNameOf(base),
        restartsInto: s.root !== null && s.root !== ctx.env.homeRoot ? s.root : null,
        assistants: reg.agents.map((a) => ({
          id: a.id,
          name: a.title ?? a.id,
          purpose: a.scope ?? null,
          avatar: a.avatar ?? null,
        })),
      },
      memory: {
        service: memory.service,
        healthy: memory.healthy,
        configured: memory.configured,
        problem: memory.problem?.message ?? null,
        install:
          memoryJob === null
            ? null
            : memoryJob.result === null
              ? { running: true, line: memoryJob.line }
              : { running: false, ...memoryJob.result },
      },
      host: {
        installed: detect.relayHost.installed,
        running: health.hostPort !== null,
        port,
        name: hostName,
      },
      phone: {
        testflight: TESTFLIGHT_URL,
        tailscale: {
          installed: ts.installed,
          signedIn: ts.loggedIn,
          ip: ts.tailnetIp ?? null,
        },
        address: ts.tailnetIp && port ? `${ts.tailnetIp}:${port}` : null,
      },
      theme: { preset: typeof theme.preset === 'string' ? theme.preset : null },
    }
  }

  const runners: Onboarding['runners'] = {
    'onboarding.status': status,

    'home.create': async ({ userName, assistant, workspace, root: picked, scope }) => {
      const base = checkRoot(picked ?? root(), home)
      const name = assistant?.name ?? DEFAULT_ASSISTANT
      const id = assistantIdFrom(name) || 'assistant'
      const out = await setup.script({
        task: 'scaffold',
        root: base,
        answers: {
          userName,
          assistants: [
            {
              id,
              name,
              purpose: assistant?.purpose ?? `A general assistant for anything ${userName} asks.`,
            },
          ],
          ...(workspace
            ? { firstWorkspace: { name: workspace.name, description: workspace.description ?? '' } }
            : {}),
        },
      })
      if (!out.ok) fail('scaffold-failed', out.message ?? 'The home base could not be created.')
      const f = files()
      if (f && base !== ctx.env.homeRoot)
        await withEvaFsWrite(async () => installAgentFiles(base, f))
      save(markStep({ ...state(), root: base === ctx.env.homeRoot ? null : base }, 'home', 'done'))
      await announce(scope, `created your home base in ${base.replace(home, '~')}`)
      return {
        root: base,
        result: out.version ?? 'created',
        assistants: readRegistry(base).agents.map((a) => ({ id: a.id, name: a.title ?? a.id })),
        ...(base !== ctx.env.homeRoot
          ? { note: 'Relay restarts into this folder when onboarding finishes.' }
          : {}),
      }
    },

    'assistant.update': async ({ id, name, purpose, instructions, avatar, scope }) => {
      const base = root()
      const reg = readRegistry(base)
      const agent = id === undefined ? reg.agents[0] : reg.agents.find((a) => a.id === id)
      if (!agent) {
        fail(
          'not-found',
          reg.agents.length === 0
            ? 'There is no assistant yet: create the home base first (home.create).'
            : `No assistant ${id}; there is ${reg.agents.map((a) => a.id).join(', ')}`,
        )
      }
      const oldName = agent.title ?? agent.id
      if (name !== undefined) agent.title = name
      if (purpose !== undefined) agent.scope = purpose
      if (avatar !== undefined) agent.avatar = avatar
      const registry = path.join(base, REGISTRY_FILE)
      const primeFile = path.join(base, '.omp/assistant/agents', agent.id, 'prime.md')
      const agentsMd = path.join(base, 'AGENTS.md')
      // The home base is under the write trap; the person asked for these changes in the chat.
      await withEvaFsWrite(async () => {
        fs.writeFileSync(registry, `${JSON.stringify(reg, null, 2)}\n`)
        if (fs.existsSync(primeFile) && (name !== undefined || instructions !== undefined)) {
          let prime = fs.readFileSync(primeFile, 'utf8')
          if (name !== undefined && name !== oldName) prime = renamed(prime, oldName, name)
          if (instructions !== undefined) prime = withInstructions(prime, instructions)
          fs.writeFileSync(primeFile, prime)
        }
        if (name !== undefined && name !== oldName && fs.existsSync(agentsMd)) {
          fs.writeFileSync(agentsMd, renamed(fs.readFileSync(agentsMd, 'utf8'), oldName, name))
        }
      })
      save(markStep(state(), 'assistant', 'done'))
      await announce(scope, `changed ${agent.title ?? agent.id}`)
      return { assistant: agent }
    },

    'memory.setup': async ({ action, scope }) => {
      if (ctx.env.profile !== 'starter')
        fail('hindsight-eva', 'This Mac already has its own memory set up.')
      if (action === 'install' && (memoryJob === null || memoryJob.result?.ok === false)) {
        const base = root()
        const deps = await setup.hindsightDeps()
        const job: NonNullable<typeof memoryJob> = {
          line: 'Starting',
          result: null,
          done: Promise.resolve(),
        }
        job.done = installHindsight(
          deps,
          { root: base, ...(userNameOf(base) ? { userName: userNameOf(base)! } : {}) },
          (_percent, line) => {
            job.line = line
          },
        ).then(
          async (r) => {
            job.result = { ok: true, message: `Running at ${r.apiUrl}` }
            save(markStep(state(), 'memory', 'done'))
            await announce(scope, 'turned on long-term memory')
          },
          (e: unknown) => {
            job.result = {
              ok: false,
              message: e instanceof HindsightError || e instanceof Error ? e.message : String(e),
            }
          },
        )
        memoryJob = job
      }
      // Both actions wait on a running install, so the chat checks a few times, not in a tight loop.
      if (memoryJob !== null && memoryJob.result === null) {
        await Promise.race([memoryJob.done, sleep(MEMORY_WAIT_MS)])
      }
      const s = await hindsightStatus(await setup.hindsightDeps())
      const job = memoryJob
      return {
        install:
          job === null
            ? null
            : job.result === null
              ? { running: true, line: job.line }
              : { running: false, done: job.result.ok, message: job.result.message },
        service: s.service,
        healthy: s.healthy,
        configured: s.configured,
        problem: s.problem?.message ?? null,
      }
    },

    'host.install': async ({ name, scope }) => {
      const base = root()
      if (!fs.existsSync(path.join(base, REGISTRY_FILE))) {
        fail('no-home', 'Create the home base first (home.create): Relay Host runs its assistants.')
      }
      const hostName = name ?? (await setup.computerName())
      const out = await setup.script({ task: 'install-host', root: base, hostName })
      if (!out.ok) fail('host-failed', out.message ?? 'Relay Host did not start.')
      let port: number | null = null
      for (const until = Date.now() + HOST_WAIT_MS; Date.now() < until;) {
        port = (await setup.health(base)).hostPort
        if (port !== null) break
        await sleep(1000)
      }
      if (port === null) fail('host-failed', 'Relay Host was installed but does not answer yet.')
      save(markStep(state(), 'host', 'done'))
      await announce(scope, `started Relay Host as ${hostName}`)
      return { running: true, port, name: hostName, version: out.version ?? null }
    },

    'onboarding.step': ({ step, state: as }) => {
      const next = save(markStep(state(), step, as))
      return { done: next.done, skipped: next.skipped }
    },

    'onboarding.finish': async () => {
      const summary = await status()
      const s = save({ ...state(), status: 'done' })
      const target = s.root
      if (target !== null && target !== ctx.env.homeRoot) {
        writeHome(ctx.env.configDir, { root: target, profile: 'starter', setupComplete: true })
        setTimeout(() => {
          app.relaunch()
          app.exit(0)
        }, 1500)
        return { ...summary, onboarding: 'done', restarting: true }
      }
      return { ...summary, onboarding: 'done' }
    },
  }

  return { runners }
}
