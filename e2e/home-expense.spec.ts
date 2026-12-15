import { expect, test, type Page } from '@playwright/test'
import { randomId } from '../src/shared/ids'
import { seedGroup } from '../test/kit/seed'
import { seedHousehold, seedNewAccount, seedUnsluggedGroup, withDb } from './fixtures'

async function addFromHome(page: Page) {
  await page.goto('/')
  await expect(page.getByTestId('dashboard-balance')).toBeVisible()
  await page.getByRole('link', { name: 'Add expense', exact: true }).click()
  await expect(page).toHaveURL(/\/expenses\/create(\?|$)/)
}

test('without a named group Home still offers a private expense', async ({ page, context, baseURL }) => {
  await seedNewAccount(context, baseURL ?? '')
  await addFromHome(page)
  await expect(page.getByText('Invite someone new by email')).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue to expense' })).toBeDisabled()
})

test('one group opens its form directly and Cancel returns home', async ({ page, context, baseURL }) => {
  const { groupId } = await seedHousehold(context, baseURL ?? '')
  await addFromHome(page)
  await expect(page.getByLabel('Description')).toBeVisible()
  await expect(page.getByLabel('Group', { exact: true })).toHaveValue(groupId)
  await expect(page.getByRole('button', { name: 'Continue to expense' })).toHaveCount(0)
  await page.getByRole('link', { name: 'Cancel' }).click()
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
})

test('switching the group replaces all split and payer details, then refreshes Home', async ({ page, context, baseURL }) => {
  const { owner, groupId } = await seedHousehold(context, baseURL ?? '')
  const trip = randomId()
  const me = randomId()
  const solo = await seedUnsluggedGroup(owner)
  await withDb((db) => seedGroup(db, {
    groupId: trip, slug: null, name: 'Weekend', currency: 'EUR', creator: owner,
    people: [{ id: me, name: 'Alice Trip' }, { id: randomId(), name: 'Robin' }],
    members: [{ userId: owner.userId, participantId: me, role: 'admin' }],
  }))
  await addFromHome(page)
  const group = page.getByLabel('Group', { exact: true })
  await expect(group).toHaveValue(groupId)
  await page.getByLabel('Description').fill('Museum')
  await page.getByLabel('Amount', { exact: true }).fill('24')
  await page.getByLabel('Paid by', { exact: true }).selectOption({ label: 'Bob Example' })
  await page.getByLabel('Cara Example').uncheck()
  await group.selectOption(solo)
  await expect(page.getByText(/only person/i)).toBeVisible()
  await group.selectOption(trip)
  await expect(page.getByLabel('Paid by', { exact: true })).toHaveValue(me)
  await expect(page.locator('#currency')).toHaveValue('EUR')
  await expect(page.getByText('Bob Example')).toHaveCount(0)
  await expect(page.getByLabel('Robin')).toBeChecked()
  await expect(page.getByLabel('Description')).toHaveValue('Museum')
  await expect(page.getByTestId('share-preview')).toHaveText(['€12.00', '€12.00'])
  await page.getByRole('button', { name: 'Add expense' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByTestId('dashboard-balance')).toContainText('€12.00')
  await expect(page.getByText('Museum', { exact: true })).toBeVisible()
  await page.getByRole('link', { name: 'Add expense', exact: true }).click()
  await expect(group).toHaveValue(trip)
  await expect(page.getByLabel('Description')).toHaveValue('')
})

test('a slow group cannot replace the selected group or accept a save for it', async ({ page, context, baseURL }) => {
  const { groupId, owner } = await seedHousehold(context, baseURL ?? '')
  const slow = await seedUnsluggedGroup(owner)
  await addFromHome(page)
  const group = page.getByLabel('Group', { exact: true })
  await expect(page.getByLabel('Description')).toBeVisible()
  let release = () => {}
  const blocked = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/rpc', async (route) => {
    const body = route.request().postData() ?? ''
    if (!body.includes('"groups.get"') || !body.includes(slow)) return route.continue()
    await blocked
    await route.continue()
  })
  const response = page.waitForResponse((r) => r.request().postData()?.includes(slow) === true)
  await group.selectOption(slow)
  await expect(page.getByRole('button', { name: 'Add expense' })).toHaveCount(0)
  await expect(page.getByLabel('Paid by', { exact: true })).toHaveCount(0)
  await group.selectOption(groupId)
  release()
  await response
  await expect(group).toHaveValue(groupId)
  await expect(page.getByLabel('Bob Example')).toBeChecked()
})

test('Home starts the member and reference reads together and a lost save returns Home once', async ({ page, context, baseURL }) => {
  const { groupId } = await seedHousehold(context, baseURL ?? '')
  const reads: string[] = []
  let writes = 0
  await page.route('**/api/rpc', async (route) => {
    const body = route.request().postData() ?? ''
    if (body.includes('"reference.get"') || body.includes('"groups.get"')) reads.push(body)
    if (!body.includes('"expenses.create"')) return route.continue()
    writes++
    await route.fetch()
    await route.fulfill({ status: 500, body: 'lost response' })
  })
  await addFromHome(page)
  await expect(page.getByLabel('Description')).toBeVisible()
  expect(reads).toHaveLength(1)
  expect(reads[0]).toContain(groupId)
  expect(reads[0]).toContain('"reference.get"')
  await page.getByLabel('Description').fill('Tickets')
  await page.getByLabel('Amount', { exact: true }).fill('30')
  await page.getByRole('button', { name: 'Add expense' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(page.getByTestId('dashboard-balance')).toContainText('$20.00')
  await expect(page.getByText('Tickets', { exact: true })).toHaveCount(1)
  expect(writes).toBe(1)
})

test('invalid input cannot unlock the group of a save with two lost responses', async ({ page, context, baseURL }) => {
  await seedHousehold(context, baseURL ?? '')
  await addFromHome(page)
  const description = page.getByLabel('Description')
  const save = page.getByRole('button', { name: 'Add expense' })
  await description.fill('Dinner')
  await page.getByLabel('Amount', { exact: true }).fill('30')
  await page.route('**/api/rpc', async (route) => {
    const body = route.request().postData() ?? ''
    if (body.includes('"expenses.create"')) await route.fetch()
    else if (!body.includes('"expenses.detail"')) return route.continue()
    await route.fulfill({ status: 500, body: 'lost' })
  })
  await save.click()
  await expect(page.getByText(/server did not confirm/)).toBeVisible()
  const group = page.getByLabel('Group', { exact: true })
  await expect(group).toBeDisabled()
  await description.fill('')
  await save.click()
  await expect(description).toHaveAttribute('aria-invalid', 'true')
  await expect(group).toBeDisabled()
  await page.unroute('**/api/rpc')
  await description.fill('Dinner')
  await save.click()
  await expect(page.getByTestId('dashboard-balance')).toContainText('$20.00')
  await expect(page.getByText('Dinner', { exact: true })).toHaveCount(1)
})

test('the private filter starts a private expense even with memberships', async ({ page, context, baseURL }) => {
  await seedHousehold(context, baseURL ?? '')
  await page.goto('/?group=ungrouped')
  await expect(page.getByText('No balance yet.')).toBeVisible()
  await page.getByRole('link', { name: 'Add expense', exact: true }).click()
  await expect(page.getByLabel('Group', { exact: true })).toHaveValue('')
  await expect(page.getByRole('region', { name: 'People' })).toBeVisible()
})

test('a cold Home tap waits for options and uses the only group', async ({ page, context, baseURL }) => {
  const { groupId } = await seedHousehold(context, baseURL ?? '')
  let release = () => {}
  const blocked = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/rpc', async (route) => {
    if (route.request().postData()?.includes('"feed.options"')) await blocked
    await route.continue()
  })
  await page.goto('/')
  await page.getByRole('link', { name: 'Add expense', exact: true }).click()
  release()
  await expect(page.getByLabel('Group', { exact: true })).toHaveValue(groupId)
  await expect(page.getByLabel('Description')).toBeVisible()
})

test('a failed focus refresh keeps the draft while the group is rechecked', async ({ page, context, baseURL }) => {
  await seedHousehold(context, baseURL ?? '')
  await page.clock.install()
  await addFromHome(page)
  await page.getByLabel('Description').fill('Keep this draft')
  await page.clock.fastForward(31_000)
  await page.route('**/api/rpc', (route) => route.fulfill({ status: 503, body: 'offline' }))
  const failed = page.waitForResponse((r) => r.status() === 503 && !!r.request().postData()?.includes('"groups.get"'))
  await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
  await failed
  await expect(page.getByRole('alert')).toBeVisible()
  await expect(page.getByLabel('Description')).toHaveValue('Keep this draft')
  await page.unroute('**/api/rpc')
  await page.getByRole('button', { name: 'Try again' }).click()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(page.getByLabel('Description')).toHaveValue('Keep this draft')
})

test('a pending receipt locks the group until the image is removed', async ({ page, context, baseURL }) => {
  await seedHousehold(context, baseURL ?? '')
  await addFromHome(page)
  await page.getByText('Notes and receipts').click()
  let release = () => {}
  const blocked = new Promise<void>((resolve) => { release = resolve })
  await page.route('**/api/receipts', async (route) => {
    await blocked
    await route.continue()
  })
  const upload = page.waitForRequest((r) => r.url().endsWith('/api/receipts'))
  const buffer = await page.getByLabel('Description').screenshot()
  await page.locator('input[type=file]').setInputFiles({ name: 'test.png', mimeType: 'image/png', buffer })
  await upload
  const group = page.getByLabel('Group', { exact: true })
  try {
    await expect(group).toBeDisabled()
    await expect(page.getByRole('button', { name: 'Add expense' })).toBeDisabled()
  } finally {
    release()
  }
  await page.getByRole('button', { name: 'Open receipt 1' }).click()
  await page.getByRole('button', { name: /Remove/ }).click()
  await expect(group).toBeEnabled()
})

test('a switch to a private split carries the same details without the group members', async ({ page, context, baseURL }) => {
  await seedHousehold(context, baseURL ?? '')
  await addFromHome(page)
  await page.getByLabel('Description').fill('Picnic')
  await page.getByLabel('Amount', { exact: true }).fill('42')
  await page.getByLabel('Group', { exact: true }).selectOption('')
  await page.getByText('Invite someone new by email').click()
  await page.getByLabel('Name', { exact: true }).fill('Dana Guest')
  await page.getByLabel('Email', { exact: true }).fill('dana@example.com')
  await page.getByRole('button', { name: 'Add person' }).click()
  await page.getByRole('button', { name: 'Continue to expense' }).click()
  await expect(page.getByLabel('Description')).toHaveValue('Picnic')
  await expect(page.getByLabel('Amount', { exact: true })).toHaveValue('42')
  await expect(page.getByLabel('Bob Example')).toHaveCount(0)
})
