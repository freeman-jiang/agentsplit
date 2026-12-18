import { expect, test, type Locator, type Page } from '@playwright/test'
import { seedHousehold, seedNewAccount } from './fixtures'

// A new expense starts on the viewer's calendar day, on the web and in the
// iPhone app's bundle. Each zone gets instants on both sides of UTC midnight
// and of local midnight; the middle instant of each zone is the one where the
// UTC day and the local day differ.
const ZONES = [
  {
    zone: 'America/Los_Angeles',
    days: [
      { at: '2026-12-17T23:30:00Z', local: '2026-12-17' },
      { at: '2026-12-18T00:30:00Z', local: '2026-12-17' },
      { at: '2026-12-18T08:30:00Z', local: '2026-12-18' },
    ],
  },
  {
    zone: 'Asia/Tokyo',
    days: [
      { at: '2026-12-17T14:30:00Z', local: '2026-12-17' },
      { at: '2026-12-17T15:30:00Z', local: '2026-12-18' },
      { at: '2026-12-18T00:30:00Z', local: '2026-12-18' },
    ],
  },
] as const

/** The new-expense state of the iPhone app's Ledger.js, run in this page's time zone and clock. */
async function bundleDate(page: Page): Promise<string> {
  // A blank page on its own origin, so the bundle can read localStorage.
  await page.route('http://ledger.test/', (route) => route.fulfill({ contentType: 'text/html', body: '<!doctype html><title>Ledger</title>' }))
  await page.goto('http://ledger.test/')
  await page.addScriptTag({ path: 'ios/AgentSplit/Ledger.js' })
  return page.evaluate(() => {
    // The bundle defines AgentSplit on the global object; the page's types do not know it.
    const entry = (window as unknown as { AgentSplit: { call: (name: string, argument: string) => string } }).AgentSplit
    const input = { groupId: 'g', viewer: 'a', defaultCurrency: 'USD', people: [{ id: 'a', name: 'Ana', deletedAt: null }] }
    const state = JSON.parse(entry.call('newExpense', JSON.stringify(input))) as { expenseDate: string }
    return state.expenseDate
  })
}

for (const { zone, days } of ZONES) {
  test.describe(zone, () => {
    test.use({ timezoneId: zone })

    test(`a new expense starts on the local day in ${zone}, on the web and in the iPhone bundle`, async ({ page, context, baseURL }) => {
      const h = await seedHousehold(context, baseURL ?? '')
      for (const { at, local } of days) {
        await page.clock.setFixedTime(at)
        await page.goto(`/${h.slug}/expenses/create`)
        await expect.soft(page.getByLabel('Expense date'), `group form at ${at}`).toHaveValue(local)
        await page.goto('/expenses/create')
        await page.getByLabel('Group', { exact: true }).selectOption(h.groupId)
        await expect.soft(page.getByLabel('Expense date'), `home form at ${at}`).toHaveValue(local)
        expect.soft(await bundleDate(page), `Ledger.js at ${at}`).toBe(local)
      }
      // A date in the URL wins over today.
      await page.goto(`/${h.slug}/expenses/create?date=2026-12-25`)
      await expect(page.getByLabel('Expense date')).toHaveValue('2026-12-25')
    })
  })
}

test.describe('saved in the evening west of UTC', () => {
  test.use({ timezoneId: 'America/Los_Angeles' })

  test('an expense saved after UTC midnight stays under This week, not Upcoming', async ({ page, context, baseURL }) => {
    const h = await seedHousehold(context, baseURL ?? '')
    // 16:30 on Thursday, 17 December in Los Angeles; already 18 December in UTC.
    await page.clock.setFixedTime('2026-12-18T00:30:00Z')
    await page.goto(`/${h.slug}/expenses/create`)
    await page.getByLabel('Description').fill('Late dinner')
    await page.getByLabel('Amount', { exact: true }).fill('30')
    await page.getByRole('button', { name: 'Add expense' }).click()
    await expect(page).toHaveURL(new RegExp(`/${h.slug}/expenses$`))
    const list = page.getByTestId('expense-list')
    await expect(list.getByText('Late dinner')).toBeVisible()
    await expect(list.getByRole('heading', { name: 'Upcoming' })).toHaveCount(0)
    const thisWeek = list.locator('> div').filter({ has: page.getByRole('heading', { name: 'This week' }) })
    await expect(thisWeek).toContainText('Late dinner')
  })
})

const WIDTHS = [320, 375, 768, 1280] as const

/** The element's box lies inside the container's content box, and the page does not scroll sideways. */
async function expectInside(data: { page: Page; container: Locator; box: { x: number; width: number } | null }) {
  if (!data.box) throw new Error('no box')
  const main = await data.container.evaluate((element) => {
    const box = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) }
  })
  expect.soft(data.box.x).toBeGreaterThanOrEqual(main.left)
  expect.soft(data.box.x + data.box.width).toBeLessThanOrEqual(main.right)
  const { scroll, client } = await data.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect.soft(scroll).toBeLessThanOrEqual(client)
}

test('the Export button shows its label at every width', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await page.goto(`/${h.slug}/expenses`)
  const button = page.getByRole('button', { name: 'Export' })
  for (const width of WIDTHS) {
    await page.setViewportSize({ width, height: 800 })
    // The word itself is on screen, not only in the accessible name.
    await expect(button, `${width} px`).toHaveText('Export')
    await expect(button.getByText('Export', { exact: true }), `${width} px`).toBeVisible()
    expect.soft(await button.evaluate((element) => element.scrollWidth <= element.clientWidth), `${width} px: the label fits`).toBe(true)
    // The group pages have no main landmark; the Expenses section is the column.
    await expectInside({ page, container: page.locator('section').filter({ has: button }), box: await button.boundingBox() })
  }
  await button.click()
  await expect(page.getByRole('menuitem', { name: 'Export to CSV' })).toBeVisible()
})

test('the first steps say that an agent and email invitations are optional, at phone and desktop widths', async ({ page, context, baseURL }) => {
  await seedNewAccount(context, baseURL ?? '')
  await page.goto('/')
  const start = page.getByRole('region', { name: 'Start here' })
  for (const width of [320, 1280]) {
    await page.setViewportSize({ width, height: 800 })
    await expect(start).toBeVisible()
    await expect(start).not.toContainText('Do these two steps first')
    await expect(start.getByRole('link', { name: /Create a group/ })).toContainText('Invitations by email are optional.')
    await expect(start.getByRole('link', { name: /Connect an agent/ })).toContainText('Optional.')
    await expectInside({ page, container: page.getByRole('main'), box: await start.boundingBox() })
  }
})
