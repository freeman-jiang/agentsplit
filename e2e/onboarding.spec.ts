import { expect, test } from '@playwright/test'
import { seedNewAccount, seedUnsluggedGroup } from './fixtures'

test('a visitor sees the agent setup collapsed by default on the landing page, with this server’s endpoint', async ({ page, baseURL }) => {
  await page.goto('/')
  const connect = page.locator('#connect')
  await expect(page.getByRole('region', { name: 'Connect your agent.' })).toBeVisible()
  await expect(connect.locator('p', { hasText: /^MCP server URL$/ }).locator('+ code')).toHaveText(`${baseURL}/mcp`)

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

  const claudeCodeCommand = connect.getByText(`claude mcp add --transport http agentsplit ${baseURL}/mcp`)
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
  await expect(chatGpt.getByText('Needs ChatGPT Plus or higher. Add it on the web.', { exact: true })).toBeVisible()
  await expect(chatGpt.locator('div > p').first()).toHaveText('Needs ChatGPT Plus or higher. Add it on the web.')
  await expect(chatGpt.getByRole('link', { name: 'Official ChatGPT setup guide' })).toBeVisible()
  await page.keyboard.press('Enter')
  await expect(chatGpt).toHaveJSProperty('open', false)

  // Toggle with Space key on Claude.
  const claude = rows.nth(2)
  const claudeSummary = claude.locator(':scope > summary')
  await claudeSummary.focus()
  await page.keyboard.press('Space')
  await expect(claude).toHaveJSProperty('open', true)
  await expect(claude.locator('div > p').first()).toHaveText('Add it on Claude web or desktop. It also appears in the Claude mobile app.')
  await expect(claude.getByText('Plugins → Add → Add custom connector', { exact: true })).toBeVisible()
  const claudeInstall = claude.getByRole('link', { name: 'Add custom connector' })
  await expect(claudeInstall).toHaveAttribute('href', new RegExp(`connectorUrl=${encodeURIComponent(`${baseURL}/mcp`).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`))
  await expect(claude.locator('dt', { hasText: /^Server URL$/ })).toBeVisible()
  await expect(claude.getByText('Customize → Connectors')).toHaveCount(0)
  await expect(claude.getByRole('link', { name: 'Official Claude setup guide' })).toBeVisible()
  await page.keyboard.press('Space')
  await expect(claude).toHaveJSProperty('open', false)
})

test('the home page links to the GitHub repository with the Octocat mark and lowercase agentsplit label', async ({ page }) => {
  await page.goto('/')
  const free = page.locator('#free')
  const repoLink = free.getByRole('link', { name: 'agentsplit', exact: true })
  await expect(repoLink).toBeVisible()
  await expect(repoLink).toHaveAttribute('href', 'https://github.com/freeman-jiang/agentsplit')
  await expect(repoLink).toHaveText('agentsplit')

  const icon = repoLink.locator('svg')
  await expect(icon).toHaveCount(1)
  await expect(icon).toBeVisible()
  await expect(icon).toHaveAttribute('aria-hidden', 'true')
  await expect(icon).toHaveAttribute('fill', 'currentColor')
  await expect(icon).toHaveAttribute('viewBox', '0 0 16 16')
  await expect(icon.locator('path')).toHaveCount(1)

  const iconMetrics = await repoLink.evaluate((el) => {
    const svg = el.querySelector('svg')
    if (!svg) return null
    const rect = svg.getBoundingClientRect()
    return {
      linkColor: getComputedStyle(el).color,
      iconFill: getComputedStyle(svg).fill,
      width: rect.width,
      height: rect.height,
    }
  })
  expect(iconMetrics).not.toBeNull()
  expect(iconMetrics?.iconFill).toBe(iconMetrics?.linkColor)
  expect(iconMetrics?.width).toBe(16)
  expect(iconMetrics?.height).toBe(16)
  await expect(page.getByRole('link', { name: /see the code/i })).toHaveCount(0)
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
