import { expect, test as base } from './fixtures'
import { startBoardThrowawayHost, type BoardThrowawayHost } from './helpers/board-throwaway-host'

const test = base.extend<{ host: BoardThrowawayHost; permission: 'discussion' | 'full' }>({
  permission: ['full', { option: true }],
  host: async ({ configDir, permission }, use) => {
    const host = await startBoardThrowawayHost(configDir, permission)
    try {
      await use(host)
    } finally {
      await host.stop()
    }
  },
  launchEnv: async ({ host }, use) => use(host.env),
})
test.use({ startOnChat: false, toolPanes: false })

test('add a sub-issue, resource, label and reaction; reopen with provider data', async ({
  app,
  shell,
  host,
}) => {
  await app.evaluate(({ BaseWindow }) => BaseWindow.getAllWindows()[0]!.setContentSize(1440, 900))
  const card = shell.getByTestId('agents-card-ENG-7752')
  await shell.getByTestId('nav-board').click()
  await card.click({ timeout: 30000 })
  const ticket = shell.getByTestId('ticket-page')
  await ticket.getByRole('button', { name: 'Add sub-issues' }).click()
  const dialog = shell.getByRole('dialog')
  await dialog.getByLabel('Title', { exact: true }).fill('Boundary regression')
  await dialog.getByLabel('Status').click()
  await shell.getByRole('option', { name: 'Backlog' }).click()
  await dialog.getByRole('button', { name: 'Review change' }).click()
  await expect(dialog).toContainText('a sub-issue of ENG-7752 assigned to you')
  await dialog.getByRole('button', { name: 'Confirm in Linear' }).click()
  await expect(ticket.getByTestId('ticket-subs')).toContainText('Boundary regression')
  await ticket.getByRole('button', { name: 'Add resource' }).click()
  await dialog.getByLabel('Resource title').fill('Acceptance notes')
  await dialog.getByLabel('HTTPS link').fill('https://example.invalid/acceptance')
  await dialog.getByRole('button', { name: 'Review change' }).click()
  await expect(dialog.getByTestId('approval-summary')).toContainText('Add resource to ENG-7752')
  await dialog.getByRole('button', { name: 'Confirm in Linear' }).click()
  const linked = ticket.getByRole('link', { name: 'Acceptance notes' })
  await expect(linked).toHaveAttribute('href', 'https://example.invalid/acceptance')
  await ticket.getByRole('button', { name: 'Add label' }).click()
  await shell.getByRole('menuitem', { name: 'Reporting UX' }).click()
  await expect(ticket.getByTestId('ticket-sidebar')).toContainText('Reporting UX')
  const react = ticket.locator('.eva-tk-desc-actions')
  await react.getByRole('button', { name: 'Add reaction' }).click()
  await shell
    .getByRole('button', { name: /^React / })
    .first()
    .click()
  await expect(react.getByTestId('comment-reaction')).toHaveAttribute('aria-pressed', 'true')
  await ticket.getByTestId('ticket-crumb-board').click()
  await card.click()
  await expect(linked).toBeVisible()
  await expect(ticket.getByTestId('ticket-subs')).toContainText('ENG-8000')
  await expect(ticket.getByTestId('ticket-sidebar')).toContainText('Reporting UX')
  await expect(react.getByTestId('comment-reaction')).toHaveAttribute('aria-pressed', 'true')
  expect(
    host
      .readProvider()
      .events.filter((e) => e.result === 'committed')
      .map((e) => e.operation),
  ).toEqual(['issueCreate', 'attachmentCreate', 'issueAddLabel', 'reactionCreate'])
})

test.describe('synced host with only discussion writes', () => {
  test.use({ permission: 'discussion' })
  test('posts to the provider without granting creation, label or check permissions', async ({
    shell,
    host,
  }) => {
    await shell.getByTestId('nav-board').click()
    await shell.getByTestId('agents-card-ENG-7752').click({ timeout: 30000 })
    const ticket = shell.getByTestId('ticket-page')
    await expect(ticket.getByTestId('ticket-description')).toContainText('quarters')
    await expect(ticket.getByRole('button', { name: 'Add sub-issues' })).toHaveCount(0)
    await expect(ticket.getByRole('button', { name: 'Add label' })).toHaveCount(0)
    const body = 'Discussion permission only, no issue management.'
    await ticket.getByTestId('ticket-composer').fill(body)
    await ticket.getByTestId('ticket-composer-send').click()
    await shell.getByTestId('review-confirm-post').click()
    await expect(ticket.getByTestId('ticket-comment-body').getByText(body)).toBeVisible()
    expect(host.readProvider().linear.map((c) => c.body)).toEqual([body])
    await ticket.getByTestId('ticket-prlist-board-fixture-268').click()
    await shell.getByTestId('review-tab-comments').click()
    await expect(shell.getByTestId('review-composer')).toBeVisible()
    await expect(shell.getByTestId('pr-check-rerun')).toHaveCount(0)
  })
})
