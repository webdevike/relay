import * as fs from 'node:fs'
import * as path from 'node:path'
import type { Page } from '@playwright/test'
import { SESSIONS_FIXTURE_DIR } from './helpers/paths'
import { proofShot } from './helpers/proofShot'
import { test as base, expect } from './fixtures'

let logFile: string
const test = base.extend({
  launchEnv: async ({ configDir }, use) => {
    const sessions = path.join(configDir, 'sessions')
    logFile = path.join(configDir, 'fake-omp.log')
    fs.cpSync(SESSIONS_FIXTURE_DIR, sessions, { recursive: true })
    // A recent session would ask about an active writer before opening the question.
    const old = new Date(Date.now() - 60 * 60_000)
    for (const n of fs.readdirSync(sessions))
      if (n.endsWith('.jsonl')) fs.utimesSync(path.join(sessions, n), old, old)
    await use({
      EVAOS_SESSIONS_DIR: sessions,
      FAKE_OMP_SESSIONS_DIR: sessions,
      FAKE_OMP_LOG: logFile,
      FAKE_OMP_DELAY_MS: '10',
    })
  },
})

type Ev = { event: string; detail: Record<string, unknown> | null }
const readLog = (): Ev[] =>
  fs.existsSync(logFile)
    ? fs
        .readFileSync(logFile, 'utf8')
        .split('\n')
        .filter(Boolean)
        .map((l) => JSON.parse(l) as Ev)
    : []
const uiResponses = (): Array<Record<string, unknown>> =>
  readLog()
    .filter((e) => e.event === 'ui-response')
    .map((e) => e.detail ?? {})

// The open card over the composer: a question card (ask, select) or an extension card.
const card = (shell: Page) => shell.locator('[data-testid=card-stack]')
const badges = (shell: Page) => shell.locator('[data-testid=ask-badge]')
const composer = (shell: Page) => shell.locator('[data-testid=composer-input]')
const logOf = (shell: Page) => shell.locator('[data-testid=chat-log]')

async function ask(shell: Page, text: string): Promise<void> {
  const box = composer(shell)
  await box.fill(text)
  await box.press('Enter')
}

test.describe('question cards and extension UI', () => {
  test.beforeEach(async ({ shell }) => {
    await shell.getByTestId('nav-chat').click()
    await shell
      .getByTestId('chat-tree')
      .getByRole('link', {
        name: /^Fixture chat(?:,|$)/,
      })
      .click()
    await expect(logOf(shell)).toContainText('Please sketch a tiny greeter.')
  })

  test('[ask] opens its card with no field of its own; a click answers at once', async ({
    app,
    shell,
  }) => {
    await ask(shell, '[ask] q')
    const group = card(shell).getByRole('radiogroup', { name: 'Which database?' })
    await expect(group.getByRole('radio')).toHaveCount(4)
    await expect(group.getByRole('radio', { name: /SQLite/ })).toContainText('Recommended')
    await expect(badges(shell)).toHaveText(['Which database?'])
    // One text input: the composer under the card is its typed answer.
    await expect(card(shell).getByRole('textbox')).toHaveCount(0)
    await expect(composer(shell)).toHaveAttribute('placeholder', 'Or type your own answer')
    await proofShot(app, shell, 'question-card', { phase: 'phase-4' })
    await group.getByRole('radio', { name: /SQLite/ }).click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({
      answers: [{ id: 'q1', selectedOptions: ['SQLite'] }],
    })
    await expect(logOf(shell)).toContainText('Answered: SQLite')
    await expect(logOf(shell)).toContainText('Answer received')
    await expect(card(shell)).toHaveCount(0)
    await expect(badges(shell)).toHaveCount(0)
  })

  test('[ask] the composer sends the typed answer ("Other")', async ({ shell }) => {
    await ask(shell, '[ask] q')
    await expect(card(shell)).toBeVisible()
    await ask(shell, 'Turso')
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({
      answers: [{ id: 'q1', selectedOptions: [], customInput: 'Turso' }],
    })
    await expect(composer(shell)).toHaveValue('')
    await expect(logOf(shell)).toContainText('Answered: Turso')
    await expect(card(shell)).toHaveCount(0)
  })

  test('[ask] Skip cancels, collapses to Skipped and the agent carries on', async ({
    app,
    shell,
  }) => {
    await ask(shell, '[ask] q')
    await expect(card(shell)).toBeVisible()
    await card(shell).getByRole('button', { name: 'Skip this question' }).click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ cancelled: true })
    await expect(logOf(shell)).toContainText('Answer received: cancelled')
    await expect(logOf(shell).getByText('Skipped', { exact: true })).toBeVisible()
    await expect(card(shell)).toHaveCount(0)
    await proofShot(app, shell, 'question-skipped', { phase: 'phase-4' })
  })

  test('[ask] Escape closes the card, the question stays open and its badge brings it back', async ({
    shell,
  }) => {
    await ask(shell, '[ask] q')
    await expect(card(shell)).toBeVisible()
    await composer(shell).focus()
    await shell.keyboard.press('Escape')
    await expect(card(shell)).toHaveCount(0)
    expect(uiResponses()).toHaveLength(0)
    await badges(shell).first().click()
    await expect(card(shell).getByRole('radiogroup', { name: 'Which database?' })).toBeVisible()
    expect(uiResponses()).toHaveLength(0)
  })

  test('digits type into the composer while it is focused', async ({ shell }) => {
    await ask(shell, '[ask] q')
    await expect(card(shell)).toBeVisible()
    const box = composer(shell)
    await box.focus()
    await box.press('1')
    await expect(box).toHaveValue('1')
    expect(uiResponses()).toHaveLength(0)
    await expect(card(shell)).toBeVisible()
    // Clicking an option still answers.
    await card(shell)
      .getByRole('radio', { name: /Postgres/ })
      .click()
    await expect.poll(() => uiResponses().length).toBe(1)
  })

  test('[ask-multi] sends one frame once every question is answered', async ({ shell }) => {
    await ask(shell, '[ask-multi] q')
    await expect(card(shell)).toBeVisible()
    // One badge for the session's question, its page count beside the label.
    await expect(badges(shell)).toHaveCount(1)
    await expect(badges(shell)).toContainText('· 2')
    // One page per question: a single choice moves on, Send waits for every page.
    await expect(card(shell).getByText('1 of 2')).toBeVisible()
    await card(shell)
      .getByRole('radio', { name: /SQLite/ })
      .click()
    expect(uiResponses()).toHaveLength(0)
    await expect(card(shell).getByText('2 of 2')).toBeVisible()
    const send = card(shell).getByRole('button', { name: 'Send 2 answers' })
    await expect(send).toBeDisabled()
    await card(shell).getByRole('button', { name: 'Previous question' }).click()
    await expect(card(shell).getByRole('radio', { name: /SQLite/ })).toHaveAttribute(
      'aria-checked',
      'true',
    )
    await card(shell).getByRole('button', { name: 'Next question' }).click()
    await card(shell).getByRole('checkbox', { name: /Auth/ }).click()
    await card(shell)
      .getByRole('checkbox', { name: /Export/ })
      .click()
    await send.click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({
      answers: [
        { id: 'db', selectedOptions: ['SQLite'] },
        { id: 'f', selectedOptions: ['Auth', 'Export'] },
      ],
    })
    await expect(logOf(shell)).toContainText('Answered: SQLite, Auth, Export')
  })

  test('[select] lists every option with its description; a click answers', async ({ shell }) => {
    await ask(shell, '[select] q')
    const group = card(shell).getByRole('radiogroup', { name: 'Pick one' })
    await expect(group.getByRole('radio')).toHaveCount(5)
    await expect(group.getByRole('radio', { name: /Beta/ })).toContainText('second option')
    await group.getByRole('radio', { name: /Epsilon/ }).click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ value: 'Epsilon' })
    await expect(logOf(shell)).toContainText('Answered: Epsilon')
  })

  test('[confirm] leaves the keys in the composer; Decline cancels', async ({ app, shell }) => {
    await ask(shell, '[confirm] q')
    const decline = card(shell).getByRole('button', { name: 'Decline' })
    await expect(decline).toBeVisible()
    // The card arrives while Isaac may still be typing: it never takes the composer's focus.
    await expect(composer(shell)).toBeFocused()
    await expect(card(shell).getByRole('button', { name: 'Confirm' })).toBeVisible()
    await proofShot(app, shell, 'question-confirm', { phase: 'phase-4' })
    await decline.click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ cancelled: true })
    await expect(logOf(shell)).toContainText('Answered: Declined')
  })

  test('[confirm] Confirm sends confirmed true', async ({ shell }) => {
    await ask(shell, '[confirm] q')
    await card(shell).getByRole('button', { name: 'Confirm' }).click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ confirmed: true })
  })

  test('[input] sends the typed value', async ({ shell }) => {
    await ask(shell, '[input] q')
    await card(shell).getByRole('textbox').fill('abc')
    await card(shell).getByRole('button', { name: 'Send answer' }).click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ value: 'abc' })
  })

  test('[editor] Discard input cancels', async ({ shell }) => {
    await ask(shell, '[editor] q')
    await expect(card(shell).getByRole('textbox')).toBeVisible()
    await expect(composer(shell)).toBeFocused()
    await card(shell).getByRole('button', { name: 'Discard input' }).click()
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ cancelled: true })
  })

  test('[ask-bad] is cancelled with a notice', async ({ shell }) => {
    await ask(shell, '[ask-bad] q')
    await expect(logOf(shell)).toContainText(
      "omp asked a question Relay couldn't read, so it was cancelled.",
    )
    await expect.poll(() => uiResponses().length).toBe(1)
    expect(uiResponses()[0]).toMatchObject({ cancelled: true })
    await expect(card(shell)).toHaveCount(0)
  })

  test('a question left when omp exits leaves no card to answer', async ({ shell }) => {
    await ask(shell, '[select] q')
    await expect(card(shell)).toBeVisible()
    // The session is blocked on it: the stack opened on the question.
    await expect(shell.getByTestId('card-stack')).toHaveAttribute('data-state', 'expanded')
    const r = await shell.evaluate(() =>
      (
        window as unknown as { eva: { invoke(c: string, i: unknown): Promise<{ ok: boolean }> } }
      ).eva.invoke('chat.close', { paneId: 'pane-1' }),
    )
    expect(r.ok).toBe(true)
    await expect(card(shell)).toHaveCount(0)
    await expect(shell.getByTestId('card-stack')).toHaveCount(0)
  })
})
