// Relay Dictation (apps/dictation) ships inside the packaged app as `Contents/Helpers/Relay
// Dictation.app` and runs as Relay's plain-spawned child, so macOS charges its Microphone and
// Accessibility use to Relay (as with Relay Assist, assist.ts). JSON lines: commands to its stdin,
// events from its stdout; the protocol is in apps/dictation/README.md.
import { spawn, type ChildProcess } from 'node:child_process'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { createInterface } from 'node:readline'
import { z } from 'zod'
import { MAX_QUICK_CRASHES, RESTART_MS, SHORT_RUN_MS } from '../assist'

/** The helper in a packaged Relay.app, from its `Contents/Resources`. */
export function dictationExecutable(resourcesPath: string): string {
  return path.join(
    resourcesPath,
    '..',
    'Helpers',
    'Relay Dictation.app',
    'Contents',
    'MacOS',
    'RelayDictation',
  )
}

export const HelperEvent = z.discriminatedUnion('event', [
  z.object({ event: z.literal('fn'), down: z.boolean() }),
  z.object({ event: z.literal('chord') }),
  z.object({ event: z.literal('level'), value: z.number() }),
  /** The live transcript so far, while the mic is open: for the indicator only. */
  z.object({ event: z.literal('partial'), text: z.string() }),
  z.object({ event: z.literal('transcript'), text: z.string() }),
  z.object({ event: z.literal('pasted') }),
  z.object({
    event: z.literal('error'),
    stage: z.enum(['record', 'transcribe', 'paste']),
    message: z.string(),
  }),
  z.object({
    event: z.literal('permissions'),
    accessibility: z.boolean(),
    microphone: z.enum(['granted', 'denied', 'undetermined']),
  }),
  z.object({
    event: z.literal('model'),
    state: z.enum(['downloading', 'ready', 'failed']),
    /** 0..1 while downloading. */
    fraction: z.number().optional(),
  }),
])
export type HelperEvent = z.infer<typeof HelperEvent>

export type HelperCommand =
  | { cmd: 'monitor'; on: boolean }
  | { cmd: 'start' }
  | { cmd: 'stop' }
  | { cmd: 'cancel' }
  | { cmd: 'paste'; text: string; submit: boolean }
  | { cmd: 'permissions'; prompt: boolean }

export interface DictationHelper {
  send(command: HelperCommand): void
  stop(): Promise<void>
}

/**
 * Keeps the helper running while Relay runs; a crash restarts it (as Assist: five quick crashes in
 * a row leave it down). `onStart` runs after every (re)start, to replay state such as the fn
 * monitor; `onExit` runs when it ends, so a dictation in flight can fail instead of waiting.
 */
export function startDictationHelper(opts: {
  executable: string
  onEvent: (e: HelperEvent) => void
  onStart: (send: (command: HelperCommand) => void) => void
  onExit: () => void
  log: (msg: string) => void
}): DictationHelper | null {
  if (!existsSync(opts.executable)) return null
  let child: ChildProcess | null = null
  let stopped = false
  let quickCrashes = 0
  let timer: NodeJS.Timeout | undefined

  const launch = (): void => {
    const started = Date.now()
    const c = spawn(opts.executable, [], { stdio: ['pipe', 'pipe', 'pipe'] })
    child = c
    createInterface({ input: c.stdout! }).on('line', (line) => {
      let parsed: unknown
      try {
        parsed = JSON.parse(line)
      } catch {
        return
      }
      const event = HelperEvent.safeParse(parsed)
      if (event.success) opts.onEvent(event.data)
    })
    createInterface({ input: c.stderr! }).on('line', (line) => opts.log(line))
    c.on('error', (e) => opts.log(`dictation helper: ${e.message}`))
    c.on('exit', (code, signal) => {
      child = null
      opts.onExit()
      if (stopped) return
      quickCrashes = Date.now() - started < SHORT_RUN_MS ? quickCrashes + 1 : 1
      if (quickCrashes >= MAX_QUICK_CRASHES) {
        opts.log(`dictation helper ended ${quickCrashes} times in a row; leaving it down`)
        return
      }
      opts.log(`dictation helper ended (${signal ?? code}); restarting in ${RESTART_MS / 1000} s`)
      timer = setTimeout(launch, RESTART_MS)
    })
    opts.onStart(send)
  }
  const send = (command: HelperCommand): void => {
    if (child?.stdin?.writable) child.stdin.write(`${JSON.stringify(command)}\n`)
  }
  launch()

  return {
    send,
    stop() {
      stopped = true
      clearTimeout(timer)
      const c = child
      if (!c) return Promise.resolve()
      const { promise, resolve } = Promise.withResolvers<void>()
      const cap = setTimeout(resolve, 3_000)
      c.once('exit', () => {
        clearTimeout(cap)
        resolve()
      })
      // Closing stdin ends it (Channel.listen exits on EOF); TERM covers a stuck one.
      c.stdin?.end()
      c.kill('SIGTERM')
      return promise
    },
  }
}
