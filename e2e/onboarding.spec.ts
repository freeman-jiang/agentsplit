import { expect, test } from '@playwright/test'
import { seedNewAccount, seedUnsluggedGroup } from './fixtures'

test('a visitor sees the agent setup collapsed by default on the landing page, with this server’s endpoint', async ({ page, baseURL }) => {
  await page.goto('/')
  const connect = page.locator('#connect')
  await expect(page.getByRole('region', { name: 'Connect your agent.' })).toBeVisible()
  await expect(connect.locator('p', { hasText: /^MCP server URL$/ }).locator('+ code')).toHaveText(`${baseURL}/api/mcp`)

  const rows = connect.locator('details')
  const expectedTitles = ['Claude Code', 'ChatGPT', 'Claude']
  await expect(rows).toHaveCount(expectedTitles.length)

  const initialStates = await rows.evaluateAll((elements) =>
    elements.map((element) => ({
      title: element.querySelector(':scope > summary')?.textContent?.trim() ?? '',
      open: (element as HTMLDetailsElement).open,
    })),
  )
  expect(initialStates).toEqual(expectedTitles.map((title) => ({ title, open: false })))

  const claudeCodeCommand = connect.getByText(`claude mcp add --transport http agentsplit ${baseURL}/api/mcp`)
  await expect(claudeCodeCommand).toBeHidden()

  // Toggle with pointer click on Claude Code.
  const claudeCode = rows.nth(0)
  const claudeCodeSummary = claudeCode.locator(':scope > summary')
  await claudeCodeSummary.click()
  await expect(claudeCode).toHaveJSProperty('open', true)
  await expect(claudeCodeCommand).toBeVisible()
  await claudeCodeSummary.click()
  await expect(claudeCode).toHaveJSProperty('open', false)
  await expect(claudeCodeCommand).toBeHidden()

  // Toggle with Enter key on ChatGPT.
  const chatGpt = rows.nth(1)
  const chatGptSummary = chatGpt.locator(':scope > summary')
  await chatGptSummary.focus()
  await page.keyboard.press('Enter')
  await expect(chatGpt).toHaveJSProperty('open', true)
  await expect(chatGpt.getByRole('link', { name: 'Official ChatGPT setup guide' })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(chatGpt).toHaveJSProperty('open', false)

  // Toggle with Space key on Claude.
  const claude = rows.nth(2)
  const claudeSummary = claude.locator(':scope > summary')
  await claudeSummary.focus()
  await page.keyboard.press('Space')
  await expect(claude).toHaveJSProperty('open', true)
  await expect(claude.getByRole('link', { name: 'Official Claude setup guide' })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(claude).toHaveJSProperty('open', false)
})

test('signed-in /agents keeps all three OAuth setup rows collapsed by default', async ({ page, context, baseURL }) => {
  await seedNewAccount(context, baseURL ?? '')
  await page.goto('/agents')
  const oauth = page.locator('#oauth')
  const rows = oauth.locator('details')
  const expectedTitles = ['Claude Code', 'ChatGPT', 'Claude']
  await expect(rows).toHaveCount(expectedTitles.length)
  const initialStates = await rows.evaluateAll((elements) =>
    elements.map((element) => ({
      title: element.querySelector(':scope > summary')?.textContent?.trim() ?? '',
      open: (element as HTMLDetailsElement).open,
    })),
  )
  expect(initialStates).toEqual(expectedTitles.map((title) => ({ title, open: false })))
})

test('a new account sees its first steps until it has a group, and Reset filters shows only with a filter', async ({ page, context, baseURL }) => {
  const account = await seedNewAccount(context, baseURL ?? '')
  const start = page.getByRole('region', { name: 'Start here' })
  const reset = page.getByRole('button', { name: 'Reset filters' })

  await page.goto('/')
  await expect(start).toBeVisible()
  await expect(start.getByRole('link', { name: /Create a group/ })).toHaveAttribute('href', '/groups/create')
  await expect(start.getByRole('link', { name: /Connect an agent/ })).toHaveAttribute('href', '/agents')
  await expect(reset).toHaveCount(0)

  // An empty result under a filter is not a new account: the list says so and offers the reset.
  await page.goto('/?type=expense')
  await expect(page.getByRole('heading', { name: 'No expenses' })).toBeVisible()
  await expect(start).toHaveCount(0)
  await reset.click()
  await expect(start).toBeVisible()
  await expect(reset).toHaveCount(0)

  await seedUnsluggedGroup(account)
  await page.reload()
  await expect(page.getByRole('heading', { name: 'No expenses' })).toBeVisible()
  await expect(page.getByText('Add an expense.', { exact: true })).toBeVisible()
  await expect(start).toHaveCount(0)
})
