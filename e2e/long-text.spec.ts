import { expect, test } from '@playwright/test'
import { LIMITS } from '../src/shared/limits'
import { addExpense, draft, seedHousehold } from './fixtures'

test('long names and expense descriptions wrap within a phone screen', async ({ page, context, baseURL }) => {
  const group = await seedHousehold(context, baseURL ?? '')
  const name = 'W'.repeat(LIMITS.nameMax)
  const title = 'T'.repeat(LIMITS.titleMax)
  const id = `${group.groupId}-purchase`
  await addExpense(group, id, draft(group, { title, amount: '12.00', date: '2026-11-02' }))
  await page.setViewportSize({ width: 320, height: 640 })
  await page.goto('/settings')
  await page.getByLabel('Display name').fill(name)
  await page.getByRole('button', { name: 'Save name' }).click()
  await expect(page.getByRole('heading', { name })).toBeVisible()

  const fits = async () => {
    await page.evaluate(() => document.fonts.ready)
    const width = await page.evaluate(() => document.documentElement.scrollWidth)
    expect.soft(width, new URL(page.url()).pathname).toBeLessThanOrEqual(320)
  }
  await fits()
  await page.goto('/groups/create')
  await expect(page.getByTestId('creator-identity')).toContainText(name)
  await fits()
  await page.goto(`/${group.slug}/expenses/${id}/edit`)
  await expect(page.getByLabel('Description')).toHaveValue(title)
  await fits()
  await page.goto(`/${group.slug}/activity`)
  await expect(page.getByTestId('log-item').first()).toContainText(title)
  await fits()
})
