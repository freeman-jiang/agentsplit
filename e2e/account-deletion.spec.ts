import { expect, test } from '@playwright/test'
import { seedHousehold } from './fixtures'

test('a person deletes their account in Settings and is signed out everywhere', async ({ page, context, baseURL }) => {
  await seedHousehold(context, baseURL ?? '')
  await page.goto('/settings')
  await page.getByRole('button', { name: 'Delete account' }).click()
  const dialog = page.getByRole('dialog', { name: 'Delete your account?' })
  await dialog.getByRole('button', { name: 'Delete account' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByRole('button', { name: 'Continue with Google' }).first()).toBeVisible()
  // The old session cookie no longer signs in.
  await page.goto('/settings')
  await expect(page).toHaveURL(/\/sign-in/)
})
