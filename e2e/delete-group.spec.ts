import { expect, test } from '@playwright/test'
import { joinAs, seedHousehold, seedUnsluggedGroup } from './fixtures'

const householdName = (groupId: string) => `Household ${groupId.slice(2)}`

test('multi-member groups keep Archive and Leave, and hide Delete group', async ({ page, context, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  const name = householdName(household.groupId)
  await joinAs(household, 1)

  await page.goto('/groups')
  await page.getByRole('button', { name: `More actions for ${name}` }).click()
  await expect(page.getByRole('menuitem', { name: 'Archive group' })).toBeVisible()
  await expect(page.getByRole('menuitem', { name: 'Delete group' })).toHaveCount(0)
  // Archive still works in localStorage as before.
  await page.getByRole('menuitem', { name: 'Archive group' }).click()
  await expect(page.getByRole('heading', { name: 'Archived groups' })).toBeVisible()

  await page.goto(`/${household.slug}/edit`)
  await expect(page.getByRole('button', { name: 'Leave group' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Delete group' })).toHaveCount(0)
})

test('the sole active member can delete a group from Group Settings or the /groups menu, clearing local marks and revoking old URLs', async ({ page, context, baseURL }) => {
  // Household starts with 1 active member (owner) and 2 unlinked placeholder participants.
  const household = await seedHousehold(context, baseURL ?? '')
  const name = householdName(household.groupId)
  const secondGroupId = await seedUnsluggedGroup(household.owner)

  // Star the first group and archive the second in localStorage.
  await page.goto('/groups')
  await page.getByRole('button', { name: `Star ${name}` }).click()
  await page.getByRole('button', { name: `More actions for Trip ${secondGroupId}` }).click()
  await page.getByRole('menuitem', { name: 'Archive group' }).click()
  await expect(page.getByRole('heading', { name: 'Archived groups' })).toBeVisible()

  // Delete the second (archived) group from the /groups card overflow menu.
  await page.getByRole('button', { name: `More actions for Trip ${secondGroupId}` }).click()
  await expect(page.getByRole('menuitem', { name: 'Unarchive group' })).toBeVisible()
  await page.getByRole('menuitem', { name: 'Delete group' }).click()
  const menuDialog = page.getByRole('dialog', { name: `Delete Trip ${secondGroupId}?` })
  await expect(menuDialog.getByText(/disappears from the app for good/)).toBeVisible()
  await expect(menuDialog.getByText(/receipt images in this group are permanently deleted from storage/)).toBeVisible()
  await menuDialog.getByRole('button', { name: 'Delete group' }).click()
  await expect(menuDialog).toHaveCount(0)
  await expect(page.getByText('Group deleted')).toBeVisible()
  await expect(page.getByRole('link', { name: `Trip ${secondGroupId}` })).toHaveCount(0)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('archivedGroups') ?? '[]'))).not.toContain(secondGroupId)

  // Delete the first (starred) group from /$group/edit.
  await page.goto(`/${household.slug}/edit`)
  await expect(page.getByRole('button', { name: 'Leave group' })).toHaveCount(0)
  await page.getByRole('button', { name: 'Delete group' }).click()
  const settingsDialog = page.getByRole('dialog', { name: `Delete ${name}?` })
  await expect(settingsDialog.getByText(/The group’s expenses and history stay in our database and backups/)).toBeVisible()
  await settingsDialog.getByRole('button', { name: 'Delete group' }).click()
  await expect(page).toHaveURL(/\/groups$/)
  await expect(page.getByRole('link', { name })).toHaveCount(0)
  expect(await page.evaluate(() => JSON.parse(localStorage.getItem('starredGroups') ?? '[]'))).not.toContain(household.groupId)

  // Old slug and ID URLs are no longer accessible.
  await page.goto(`/${household.slug}/expenses`)
  await expect(page).toHaveURL(/\/groups\?access=denied/)
  await page.goto(`/groups/${household.groupId}/expenses`)
  await expect(page).toHaveURL(/\/groups\?access=denied/)
})
