import { expect, test } from '@playwright/test'
import { eq } from 'drizzle-orm'
import { user } from '../db/schema/auth'
import { seedNewAccount, withDb } from './fixtures'

// This server runs with the Apple settings unset, so Google is the only sign-in method.
test('Settings lists no sign-in methods when there is only one, and no empty heading for an account without a name', async ({ page, context, baseURL }) => {
  const account = await seedNewAccount(context, baseURL ?? '')
  await withDb((db) => db.update(user).set({ name: '' }).where(eq(user.id, account.userId)))
  await page.goto('/settings')
  await expect(page.getByLabel('Display name')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Sign-in methods' })).toHaveCount(0)
  await expect(page.locator('h2:empty')).toHaveCount(0)
})
