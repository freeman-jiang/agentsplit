import { expect, test, type Page } from '@playwright/test'
import { seedNewAccount } from './fixtures'

/** True when the page scrolls sideways. */
const scrollsSideways = (page: Page) => page.evaluate(() => document.documentElement.scrollWidth > document.documentElement.clientWidth)

async function addPerson(page: Page, data: { name: string; email?: string }) {
  await page.getByRole('button', { name: 'Add person' }).click()
  const row = page.getByRole('listitem').last()
  await row.getByPlaceholder('Name').fill(data.name)
  if (data.email !== undefined) await row.getByPlaceholder('Email (optional)').fill(data.email)
  return row
}

test('a group created with an email shows its invitation link once, and a bad email gets a clear error', async ({ page, context, browser, baseURL }) => {
  const account = await seedNewAccount(context, baseURL ?? '')
  await page.goto('/groups/create')
  await page.getByLabel('Group name').fill('Flat with invitations')
  const kimRow = await addPerson(page, { name: 'Kim Example', email: 'Kim@Example.com' })
  // On a wide screen the name comes first, then the email, on one line.
  const nameBox = await kimRow.getByPlaceholder('Name').boundingBox()
  const emailBox = await kimRow.getByPlaceholder('Email (optional)').boundingBox()
  expect(nameBox!.x).toBeLessThan(emailBox!.x)
  expect(emailBox!.y).toBe(nameBox!.y)
  const lee = await addPerson(page, { name: 'Lee Example' })
  const leeEmail = lee.getByPlaceholder('Email (optional)')

  // The form checks each email before it saves, as an invite would.
  for (const [email, problem] of [
    ['kim@', 'Enter a valid email.'],
    [account.email, 'This is your email. You are already in the group.'],
    ['kim@example.com', 'Another person has this email.'],
  ] as const) {
    await leeEmail.fill(email)
    await leeEmail.blur()
    await expect(lee.getByText(problem)).toBeVisible()
  }
  // An email needs a name, or its invitation would be lost with the empty row.
  await lee.getByPlaceholder('Name').fill('')
  await expect(lee.getByText('Enter a name for this person.')).toBeVisible()
  await lee.getByPlaceholder('Name').fill('Lee Example')
  await page.getByRole('button', { name: 'Create group' }).click()
  await expect(page.getByText('Check the emails under People.')).toBeVisible()
  await expect(page).toHaveURL(/\/groups\/create$/)
  await leeEmail.fill('')
  await expect(lee.getByText('Another person has this email.')).toHaveCount(0)

  await page.getByRole('button', { name: 'Create group' }).click()
  await expect(page.getByText('Flat with invitations is ready')).toBeVisible()
  const invitations = page.getByRole('list', { name: 'Invitations' })
  await expect(invitations.getByRole('listitem')).toHaveCount(1)
  const kim = invitations.getByRole('listitem', { name: 'Kim Example' })
  await expect(kim.getByText('kim@example.com', { exact: true })).toBeVisible()
  await expect(kim.locator('code')).toHaveText(new RegExp(`^${baseURL}/invite/[A-Za-z0-9_-]{43}$`))
  await expect(kim.getByRole('button', { name: 'Copy link' })).toBeVisible()
  // One thing to copy: the link.
  await expect(kim.getByRole('button')).toHaveCount(1)

  // Another account learns why the link does not work for it, and not the invited address.
  const other = await browser.newContext()
  await seedNewAccount(other, baseURL ?? '')
  const otherPage = await other.newPage()
  await otherPage.goto((await kim.locator('code').textContent()) ?? '')
  await expect(otherPage.getByText('It is for another email address, or it expired, or an admin revoked it.')).toBeVisible()
  await expect(otherPage.getByText('kim@example.com')).toHaveCount(0)
  await other.close()

  await page.getByRole('link', { name: 'Open group' }).click()
  await expect(page).toHaveURL(/\/expenses$/)
  // Settings shows the person as invited; the link is not shown again.
  await page.goto(page.url().replace(/\/expenses$/, '/edit'))
  const people = page.getByRole('list', { name: 'People' })
  await expect(people.getByRole('listitem', { name: 'Kim Example' }).getByText('Invited', { exact: true })).toBeVisible()
  await expect(people.getByRole('listitem', { name: 'Lee Example' }).getByText('Not joined', { exact: true })).toBeVisible()
  await expect(page.locator('code')).toHaveCount(0)

  // An invite from Settings shows the same panel: the link and one button to copy it.
  const leeSettings = people.getByRole('listitem', { name: 'Lee Example' })
  await leeSettings.getByRole('button', { name: 'Invite' }).click()
  await leeSettings.getByLabel('Email for Lee Example').fill('lee@example.com')
  await leeSettings.getByRole('button', { name: 'Create invitation' }).click()
  await expect(leeSettings.locator('code')).toHaveText(new RegExp(`^${baseURL}/invite/[A-Za-z0-9_-]{43}$`))
  await expect(leeSettings.getByRole('button', { name: 'Copy link' })).toBeVisible()
  await expect(leeSettings.getByRole('button', { name: /Copy/ })).toHaveCount(1)
})

test('a group created without emails opens at once, as before', async ({ page, context, baseURL }) => {
  await seedNewAccount(context, baseURL ?? '')
  await page.goto('/groups/create')
  await page.getByLabel('Group name').fill('Flat without invitations')
  await addPerson(page, { name: 'Kim Example' })
  await page.getByRole('button', { name: 'Create group' }).click()
  await expect(page).toHaveURL(/\/expenses$/)
})

test('the create form and the invitation links fit a 375 px screen without sideways scrolling', async ({ page, context, baseURL }) => {
  await page.setViewportSize({ width: 375, height: 812 })
  await seedNewAccount(context, baseURL ?? '')
  await page.goto('/groups/create')
  await page.getByLabel('Group name').fill('Small screen flat')
  const long = `${'a-very-long-google-account-name'.repeat(3)}@example.com`
  const row = await addPerson(page, { name: 'Kim Example', email: long })
  await addPerson(page, { name: 'Lee Example', email: 'lee@example.com' })
  await row.getByPlaceholder('Email (optional)').blur()
  expect(await scrollsSideways(page)).toBe(false)
  // The name and the email each take the row's width on a phone.
  const name = await row.getByPlaceholder('Name').boundingBox()
  const email = await row.getByPlaceholder('Email (optional)').boundingBox()
  expect(email!.y).toBeGreaterThan(name!.y)

  await page.getByRole('button', { name: 'Create group' }).click()
  await expect(page.getByText('Small screen flat is ready')).toBeInViewport()
  await expect(page.getByRole('list', { name: 'Invitations' }).getByRole('listitem')).toHaveCount(2)
  expect(await scrollsSideways(page)).toBe(false)
})
