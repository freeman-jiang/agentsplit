import { expect, test } from '@playwright/test'
import { seedNewAccount, seedUnsluggedGroup } from './fixtures'

test('a visitor sees the agent setup on the landing page, with this server’s endpoint', async ({ page, baseURL }) => {
  await page.goto('/')
  const connect = page.getByRole('region', { name: 'Connect your agent.' })
  await expect(connect.getByText(`claude mcp add --transport http agentsplit ${baseURL}/api/mcp`)).toBeVisible()
  await expect(connect.getByText('ChatGPT', { exact: true })).toBeVisible()
  await expect(connect.getByText('Claude', { exact: true })).toBeVisible()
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
