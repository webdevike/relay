import * as fs from 'node:fs'
import * as os from 'node:os'
import * as path from 'node:path'
import type { ElectronApplication, Page } from '@playwright/test'
import { test as base, expect, launchApp } from './fixtures'
import { FakeRelayHost } from './helpers/fake-relay-host'
import { z } from 'zod'
import { REPO_ROOT } from './helpers/paths'

const SavedSchema = z.object({
  host: z.string(),
  paired: z.object({ id: z.string(), secretHex: z.string(), deviceId: z.string() }),
})

// Managed Relay: signing in to a customer's Relay server from Settings > Connections, and the
// consumer nav (only Assistants and Settings) a `profile.consumer` host asks for.
//
// The first tests need no network (a fake local host lists the features). The last one runs
// against a real server only when MANAGED_URL, MANAGED_USER and MANAGED_PASS are set:
//   MANAGED_URL=https://relay.example.com MANAGED_USER=bob MANAGED_PASS=... \
//     [MANAGED_AGENT=meals] [MANAGED_PROMPT="..."] pnpm e2e:run e2e/managed-login.spec.ts
// It saves its screenshots under proof/managed-relay/ and prints the assistant's reply.

const PROOF_DIR = path.join(REPO_ROOT, 'proof/managed-relay')

/**
 * The app on a fake local host listing `features` in its welcome. `test.use` outside a `describe`
 * applies to the whole file, so each group sets its launch env inside its own.
 */
function onHost(features: string[]) {
  return async ({}, use: (env: Record<string, string>) => Promise<void>): Promise<void> => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-managed-'))
    const relayDir = path.join(root, 'relay')
    const host = await FakeRelayHost.start(relayDir)
    host.features = features
    await use({ EVAOS_RELAY_DIR: relayDir })
    await host.close()
    fs.rmSync(root, { recursive: true, force: true })
  }
}

async function openSettings(shell: Page, section: 'connections' | 'about'): Promise<void> {
  await shell.getByTestId('nav-setting').click()
  await shell.getByTestId(`settings-item-${section}`).click()
}

type Hooks = {
  __evaosShell: {
    openPlace(key: string, newTab?: boolean): void
    tabs(): { active: number; list: { page: string }[] }
  }
}

base.describe('consumer host', () => {
  base.use({ startOnChat: false, launchEnv: onHost(['profile.consumer']) })

  base(
    'shows only Assistants and Settings; hidden pages fall back to Assistants',
    async ({ shell }) => {
      await expect(shell.getByTestId('nav-assistants')).toBeVisible()
      // The host's welcome (and its features) arrives a moment after the window.
      await expect(shell.getByTestId('nav-skills')).toHaveCount(0, { timeout: 20_000 })
      await expect(shell.getByTestId('nav-test-bench')).toHaveCount(0)
      await expect(shell.getByTestId('nav-chat')).toHaveCount(0)
      await expect(shell.getByTestId('nav-setting')).toBeVisible()
      // A link to a hidden page shows Assistants instead.
      await shell.evaluate(() => (window as unknown as Hooks).__evaosShell.openPlace('skills'))
      await expect
        .poll(() =>
          shell.evaluate(() => {
            const t = (window as unknown as Hooks).__evaosShell.tabs()
            return t.list[t.active]?.page
          }),
        )
        .toBe('assistants')
      await openSettings(shell, 'about')
      await expect(shell.getByTestId('about-build')).toBeVisible()
      // Not offered by this host: no switch at all.
      await expect(shell.getByTestId('settings-show-advanced')).toHaveCount(0)
    },
  )
})

base.describe('consumer host with advanced pages allowed', () => {
  base.use({
    startOnChat: false,
    launchEnv: onHost(['profile.consumer', 'profile.consumer.advanced']),
  })

  base('Show advanced pages brings the full nav back and hides it again', async ({ shell }) => {
    await expect(shell.getByTestId('nav-skills')).toHaveCount(0, { timeout: 20_000 })
    await openSettings(shell, 'about')
    const toggle = shell.getByTestId('settings-show-advanced')
    await expect(toggle).not.toBeChecked()
    await toggle.click({ force: true })
    await expect(toggle).toBeChecked()
    // The sidebar shows Settings' sections now; the main rows are back in it, just not drawn here.
    await expect(shell.getByTestId('nav-skills')).toHaveCount(1)
    await expect(shell.getByTestId('nav-test-bench')).toHaveCount(1)
    await toggle.click({ force: true })
    await expect(toggle).not.toBeChecked()
    await expect(shell.getByTestId('nav-skills')).toHaveCount(0)
  })
})

// Off by default: Isaac's Relay shows Connections exactly as before, with no sign-in form.
base.describe('managed sign-in off (default)', () => {
  base.use({ startOnChat: false })

  base('without the opt-in, Connections has no sign-in form', async ({ shell }) => {
    await openSettings(shell, 'connections')
    const row = shell.getByTestId('connection-relay-host')
    await expect(row.getByTestId('connection-relay-host-setup')).toHaveText('Run setup')
    await expect(shell.getByTestId('relay-remote-form')).toHaveCount(0)
    await expect(shell.getByTestId('relay-remote-signed-in')).toHaveCount(0)
  })
})

base.describe('managed sign-in on', () => {
  base.use({ startOnChat: false, launchEnv: { EVAOS_MANAGED_LOGIN: '1' } })

  base(
    'with no Relay Host, Connections offers a sign-in that explains a bad address',
    async ({ shell }) => {
      await openSettings(shell, 'connections')
      const form = shell.getByTestId('relay-remote-form')
      await expect(form).toBeVisible()
      await expect(shell.getByTestId('connection-relay-host-setup')).toHaveCount(0)
      await expect(shell.getByTestId('relay-remote-sign-in')).toBeDisabled()
      await shell.getByTestId('relay-remote-server').fill('http://relay.example.com')
      await shell.getByTestId('relay-remote-username').fill('bob')
      await shell.getByTestId('relay-remote-password').fill('not-a-real-password')
      await shell.getByTestId('relay-remote-sign-in').click()
      await expect(shell.getByTestId('relay-remote-error')).toHaveText(
        'Use the https:// address of your Relay server.',
      )
      await expect(form).toBeVisible()
    },
  )
})

// --- Against a real managed server -------------------------------------------------------------

const MANAGED_URL = process.env.MANAGED_URL ?? ''
const MANAGED_USER = process.env.MANAGED_USER ?? ''
const MANAGED_PASS = process.env.MANAGED_PASS ?? ''
const MANAGED_AGENT = process.env.MANAGED_AGENT || 'meals'
const MANAGED_PROMPT =
  process.env.MANAGED_PROMPT || 'What could we make for dinner tonight? Keep it short.'
const REPLY_TIMEOUT_MS = 180_000
/** The opt-in that shows the managed sign-in (off by default). */
const MANAGED_ENV = { EVAOS_MANAGED_LOGIN: '1' }

async function windowOf(app: ElectronApplication): Promise<Page> {
  const page = await app.firstWindow()
  await page.waitForSelector('[data-testid=rail]')
  return page
}

async function shot(page: Page, name: string): Promise<void> {
  fs.mkdirSync(PROOF_DIR, { recursive: true })
  await page.screenshot({ path: path.join(PROOF_DIR, name) })
}

base('signs in to a managed Relay server and an assistant answers', async () => {
  base.skip(
    !MANAGED_URL || !MANAGED_USER || !MANAGED_PASS,
    'Set MANAGED_URL, MANAGED_USER and MANAGED_PASS to run against a real server',
  )
  base.setTimeout(REPLY_TIMEOUT_MS + 120_000)
  const configDir = fs.mkdtempSync(path.join(os.tmpdir(), 'evaos-managed-login-'))
  try {
    // 1. Sign in from Settings > Connections.
    const first = await launchApp(configDir, MANAGED_ENV)
    try {
      const shell = await windowOf(first)
      await openSettings(shell, 'connections')
      await expect(shell.getByTestId('relay-remote-form')).toBeVisible()
      await shell.getByTestId('relay-remote-server').fill(MANAGED_URL)
      await shell.getByTestId('relay-remote-username').fill(MANAGED_USER)
      await shell.getByTestId('relay-remote-password').fill(MANAGED_PASS)
      await shot(shell, '1-login-form.png')
      await shell.getByTestId('relay-remote-sign-in').click()
      await expect(shell.getByTestId('relay-remote-signed-in')).toBeVisible({ timeout: 30_000 })
      await expect(shell.getByTestId('relay-remote-restart')).toBeVisible()
      await shot(shell, '2-signed-in.png')
    } finally {
      await first.close()
    }
    const saved = SavedSchema.parse(
      JSON.parse(fs.readFileSync(path.join(configDir, 'relay-remote.json'), 'utf8')),
    )
    expect(saved.host).toMatch(/^https:\/\//)
    expect(saved.paired.deviceId).toMatch(/^acct-/)
    expect(fs.statSync(path.join(configDir, 'relay-remote.json')).mode & 0o777).toBe(0o600)

    // 2. Relaunch on the same config: it connects to the server with the issued device.
    const second = await launchApp(configDir, MANAGED_ENV)
    try {
      const shell = await windowOf(second)
      await expect(shell.getByTestId('nav-assistants')).toBeVisible()
      // The consumer nav, once the server's welcome arrives.
      await expect(shell.getByTestId('nav-skills')).toHaveCount(0, { timeout: 60_000 })
      await expect(shell.getByTestId('nav-test-bench')).toHaveCount(0)
      await shot(shell, '3-consumer-nav.png')

      // 3. The assistant's thread: send the prompt and wait for the reply.
      await shell.getByTestId('nav-assistants').click()
      await shell.getByTestId(`sidebar-agent-${MANAGED_AGENT}`).click({ timeout: 60_000 })
      const log = shell.locator('[data-testid=chat-pane] [data-testid=chat-log]')
      await expect(log).toBeVisible({ timeout: 60_000 })
      const replies = log.locator('[data-role=assistant]')
      const before = await replies.count()
      const box = shell.locator('[data-testid=chat-pane] [data-testid=composer-input]')
      // The household's model is the server's: no picker for the family.
      await expect(box).toBeVisible()
      await expect(shell.locator('[data-testid=chat-pane] [data-testid=composer-model]')).toHaveCount(0)
      await box.fill(MANAGED_PROMPT)
      await box.press('Enter')
      await expect(log).toContainText(MANAGED_PROMPT, { timeout: 30_000 })
      await expect
        .poll(() => replies.count(), { timeout: REPLY_TIMEOUT_MS })
        .toBeGreaterThan(before)
      // Streamed: wait until the reply stops changing.
      let text = ''
      await expect
        .poll(
          async () => {
            const now = (await replies.last().innerText()).trim()
            const settled = now !== '' && now === text
            text = now
            return settled
          },
          { timeout: REPLY_TIMEOUT_MS, intervals: [3000] },
        )
        .toBe(true)
      console.log(`MANAGED_REPLY: ${text}`)
      await shot(shell, '4-chat-reply.png')
    } finally {
      await second.close()
    }
  } finally {
    fs.rmSync(configDir, { recursive: true, force: true })
  }
})
