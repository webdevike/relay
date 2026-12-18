import { spawn, type ChildProcess } from 'node:child_process'
import * as fs from 'node:fs'
import * as http from 'node:http'
import * as path from 'node:path'
import { test as base, expect } from './fixtures'
import { pickScheme } from './helpers/appearance'
import { makeChatFixture, type ChatFixture } from './helpers/chat-fixture'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { EVA_FIXTURE_ROOT, REPO_ROOT } from './helpers/paths'

// An assistant's avatar menu has its call voice: Default or a GPT-Live voice, each with a sample to
// play first. Picking one writes the registry's `liveVoice` the way `relay-linux assistant set
// --live-voice` does: the host's real registry route (apps/linux test/registry-throwaway-host.ts,
// behind the fake host's origin and bearer token) writes agents.json, and the menu reads it back.
// VOICE_PICKER_PROOF=<dir> writes screenshots there.
const PROOF = process.env.VOICE_PICKER_PROOF ?? ''
const TOKEN = 'b'.repeat(64)

let fx: ChatFixture
let host: FakeRelayHost
let registryHost: ChildProcess
let evaRoot: string
const registryFile = (): string => path.join(evaRoot, '.omp/assistant/agents.json')

/** Starts the host's registry routes over `home`; resolves with their port. */
async function startRegistryHost(home: string): Promise<number> {
  registryHost = spawn(
    'bun',
    ['test/registry-throwaway-host.ts', '--home', home, '--token', TOKEN],
    {
      cwd: path.join(REPO_ROOT, 'apps/linux'),
      stdio: ['ignore', 'pipe', 'pipe'],
    },
  )
  let output = ''
  const ready = Promise.withResolvers<number>()
  const onData = (chunk: Buffer): void => {
    output += chunk.toString()
    const m = /READY (\d+)/.exec(output)
    if (m) ready.resolve(Number(m[1]))
  }
  registryHost.stdout?.on('data', onData)
  registryHost.stderr?.on('data', onData)
  registryHost.once('exit', (code) => {
    ready.reject(new Error(`registry host exited ${String(code)}:\n${output}`))
  })
  return ready.promise
}

const test = base.extend({
  launchEnv: async ({}, use) => {
    fx = makeChatFixture()
    evaRoot = path.join(fx.root, 'eva-root')
    fs.cpSync(EVA_FIXTURE_ROOT, evaRoot, { recursive: true })
    fs.mkdirSync(path.dirname(registryFile()), { recursive: true })
    fs.writeFileSync(
      registryFile(),
      JSON.stringify({
        agents: [
          { id: 'nova', title: 'Nova', avatar: { style: 'micah', seed: 'nova-17' } },
          {
            id: 'mint',
            title: 'Mint',
            liveVoice: 'cedar',
            avatar: { style: 'micah', seed: 'mint', colors: { paper: '#d0ebff' } },
          },
        ],
      }),
    )
    const port = await startRegistryHost(evaRoot)
    const relayDir = path.join(fx.root, 'relay')
    host = await FakeRelayHost.start(relayDir)
    // The registry routes are the real host's; the fake host passes them through like one origin.
    host.extra.http = (req, res) => {
      if (!req.url?.startsWith('/assistant/registry')) return false
      req.pipe(
        http.request(
          { host: '127.0.0.1', port, path: req.url, method: req.method, headers: req.headers },
          (answer) => {
            res.writeHead(answer.statusCode ?? 502, answer.headers)
            answer.pipe(res)
          },
        ),
      )
      return true
    }
    const serve = path.join(relayDir, 'serve.json')
    fs.writeFileSync(
      serve,
      JSON.stringify({ ...JSON.parse(fs.readFileSync(serve, 'utf8')), controlToken: TOKEN }),
    )
    await use({ ...fx.launchEnv, EVAOS_EVA_ROOT: evaRoot, EVAOS_RELAY_DIR: relayDir })
    await host.close()
    registryHost.kill('SIGTERM')
    fx.cleanup()
  },
})
test.use({ startOnChat: false, toolPanes: false })

const sel = (id: string): string => `[data-testid="${id}"]`
const line = (entry: unknown): string => JSON.stringify(entry)
/** Mint's `liveVoice` as agents.json holds it now (the file this spec wrote, so its shape is known). */
function mintVoice(): unknown {
  const registry = JSON.parse(fs.readFileSync(registryFile(), 'utf8')) as {
    agents: Record<string, unknown>[]
  }
  return registry.agents.find((a) => a['id'] === 'mint')?.['liveVoice']
}

test("the avatar menu picks an assistant's call voice, with a sample of each, into the registry", async ({
  app,
  shell,
}) => {
  // Never out loud: the fixture launches with --mute-audio and every web contents muted.
  expect(
    await app.evaluate(({ webContents }) =>
      webContents.getAllWebContents().every((w) => w.isAudioMuted()),
    ),
  ).toBe(true)
  const shot = async (name: string): Promise<void> => {
    if (PROOF !== '') await shell.screenshot({ path: path.join(PROOF, `${name}.png`) })
  }
  const openMenu = async (): Promise<void> => {
    await shell.locator(sel('rail-agent-mint')).click({ button: 'right' })
    await expect(shell.locator(sel('agent-voice-select'))).toBeVisible()
  }

  // And a sample "plays" without decoding at all (the UI still shows it playing).
  await shell.evaluate(() => {
    HTMLMediaElement.prototype.play = () => Promise.resolve()
  })

  // The menu shows Mint's registry voice.
  await openMenu()
  const select = shell.locator(sel('agent-voice-select'))
  await expect(select).toHaveValue('Cedar')
  await shot('1-menu')

  // The list: Default and every GPT-Live voice, each with a play button; playing one picks nothing.
  await select.click()
  const list = shell.getByRole('listbox')
  await expect(list.getByRole('option')).toHaveCount(11)
  await expect(list.getByRole('option').first()).toContainText('Default (marin)')
  await list.getByRole('button', { name: 'Play Ballad' }).click()
  await expect(list.getByRole('button', { name: 'Stop Ballad' })).toBeVisible()
  await expect(list).toBeVisible()
  expect(mintVoice()).toBe('cedar')
  await shot('2-voice-list-light')
  await pickScheme(shell, 'dark')
  await shot('3-voice-list-dark')
  await pickScheme(shell, 'light')

  // Picking one writes the registry through the host; the menu reads it back.
  await list.getByRole('option', { name: /Ballad/ }).click()
  await expect.poll(mintVoice).toBe('ballad')
  await expect(select).toHaveValue('Ballad')
  await shot('4-saved-ballad')
  if (PROOF !== '') fs.copyFileSync(registryFile(), path.join(PROOF, '4-registry-after-save.json'))

  // Default clears it, and the host's default (marin) is what the menu shows.
  await select.click()
  await shell
    .getByRole('listbox')
    .getByRole('option', { name: /Default/ })
    .click()
  await expect.poll(mintVoice).toBeUndefined()
  await expect(select).toHaveValue('Default (marin)')
  await shot('5-saved-default')
  await shell.keyboard.press('Escape')

  // The same choice sits in the pencil menu on the thread's header portrait.
  fs.writeFileSync(
    path.join(fx.sessionsDir, '2026-12-18T00-00-00-000Z_mint-1.jsonl'),
    [
      line({ type: 'session', version: 3, id: 'mint-1', timestamp: new Date().toISOString() }),
      line({ type: 'message', id: 'u1', parentId: null, message: { role: 'user', content: 'Hi' } }),
      line({
        type: 'message',
        id: 'a1',
        parentId: 'u1',
        timestamp: new Date().toISOString(),
        message: { role: 'assistant', content: [{ type: 'text', text: 'Hi Isaac!' }] },
      }),
    ].join('\n') + '\n',
  )
  host.upsert({ id: 'mint-1', status: 'idle', kind: 'assistant', assistant: 'mint', title: 'Mint' })
  await shell.locator(sel('rail-agent-mint')).click()
  await expect(shell.locator(sel('chat-log'))).toContainText('Hi Isaac!', { timeout: 10_000 })
  await shell.locator(`${sel('agent-notch')} ${sel('agent-portrait-mint')}`).hover()
  await shell.locator(sel('agent-edit-pencil')).click()
  const header = shell.locator(`${sel('agent-voice-settings')} ${sel('agent-voice-select')}`)
  await expect(header).toHaveValue('Default (marin)')
  await header.click()
  await expect(shell.getByRole('listbox').getByRole('option')).toHaveCount(11)
  await shot('6-header-pencil-menu')
})
