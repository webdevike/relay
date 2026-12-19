import * as fs from 'node:fs'
import * as path from 'node:path'
import { test as base, expect } from './fixtures'

// The panel toggle with no tool tab opens an empty pane whose launcher filter takes the focus on
// its own. That focus is not Isaac typing: an agent's tool action lands there at once. Once he
// typed in the filter, it waits like any other text field in a tool pane.

const test = base.extend({ launchEnv: { EVAOS_AGENT_CONTROL: '1' } })
test.use({ toolPanes: false })

type Hooks = { __evaosShell: { setPanel(open: boolean): void } }

async function controlApi(configDir: string) {
  const file = path.join(configDir, 'agent-control.json')
  await expect.poll(() => fs.existsSync(file), { timeout: 15_000 }).toBe(true)
  const { port, token } = JSON.parse(fs.readFileSync(file, 'utf8')) as {
    port: number
    token: string
  }
  return async (action: string, params: Record<string, unknown>) => {
    const res = await fetch(`http://127.0.0.1:${port}/actions/${action}`, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ params }),
    })
    return { status: res.status, body: (await res.json()) as { ok: boolean; queued?: boolean } }
  }
}

test("an agent's tool tab opens in the empty pane's launcher at once, and waits once Isaac typed there", async ({
  shell,
  configDir,
}) => {
  const run = await controlApi(configDir)
  const launcher = shell.locator('[data-testid^=pane-launcher-]')
  const filter = shell.locator('[data-testid^=pane-launch-filter-]')

  await shell.evaluate(() => (window as unknown as Hooks).__evaosShell.setPanel(true))
  await expect(launcher).toBeVisible()
  await expect(filter).toBeFocused()
  const opened = await run('tab.open', { kind: 'files' })
  expect(opened).toMatchObject({ status: 200, body: { ok: true } })
  await expect(shell.locator('[data-pane-kind=tool] [data-testid=pane-tab-files]')).toBeVisible()
  await expect(launcher).toHaveCount(0)

  // Files gone, the toggle opens the launcher again; Isaac starts filtering.
  await shell.locator('[data-testid=pane-tab-close-files]').click()
  await expect(shell.locator('[data-pane-kind=tool]')).toHaveCount(0)
  await shell.evaluate(() => (window as unknown as Hooks).__evaosShell.setPanel(true))
  await expect(filter).toBeFocused()
  await shell.keyboard.type('ter')
  const waiting = await run('tab.open', { kind: 'files' })
  expect(waiting).toMatchObject({ status: 202, body: { ok: true, queued: true } })
  await expect(shell.getByText('Eva is waiting for you to finish typing')).toBeVisible()
  await expect(filter).toHaveValue('ter')
  await expect(shell.locator('[data-testid=pane-tab-files]')).toHaveCount(0)
})
