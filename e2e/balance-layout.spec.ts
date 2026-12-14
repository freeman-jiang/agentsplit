import { expect, test, type Locator, type Page } from '@playwright/test'
import { addExpense, draft, seedHousehold } from './fixtures'

// The caller's totals on the Dashboard and on Groups lead with the amount: each
// figure starts at the left edge of its total, on one line, and its label sits
// under it. On a phone the label came first and pushed the amount to the middle
// of the card. Two currencies, at phone and desktop widths, in both themes.

const SIZES = [
  { width: 320, height: 568 },
  { width: 390, height: 844 },
  { width: 1280, height: 800 },
] as const

/** Each total of `totals`: its amount first, at its left edge, on one line, and its label under it. */
async function expectAmountFirst(data: { page: Page; totals: Locator; labels: readonly string[] }) {
  await expect(data.totals).toHaveCount(data.labels.length)
  for (const [index, label] of data.labels.entries()) {
    const total = await data.totals.nth(index).evaluate((element) => {
      const [first, second] = [...element.children]
      const box = (node: Element | undefined) => node?.getBoundingClientRect()
      const lines = (node: Element | undefined) => {
        if (!node) return 0
        const range = document.createRange()
        range.selectNodeContents(node)
        return new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size
      }
      return { item: box(element), first: box(first), second: box(second), firstText: first?.textContent ?? '', secondText: second?.textContent ?? '', firstLines: lines(first) }
    })
    if (!total.item || !total.first || !total.second) throw new Error('a total has no amount or label')
    expect.soft(total.firstText).toMatch(/^[$€]/)
    expect.soft(total.secondText).toBe(label)
    expect.soft(Math.abs(total.first.left - total.item.left)).toBeLessThanOrEqual(1)
    expect.soft(Math.abs(total.second.left - total.item.left)).toBeLessThanOrEqual(1)
    expect.soft(total.second.top).toBeGreaterThanOrEqual(total.first.bottom - 1)
    expect.soft(total.firstLines).toBe(1)
  }
  const { scroll, client } = await data.page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect.soft(scroll).toBeLessThanOrEqual(client)
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test(`the totals lead with their amounts at ${size.width} px, ${colorScheme}`, async ({ page, context, baseURL }) => {
      if (!baseURL) throw new Error('no baseURL')
      const h = await seedHousehold(context, baseURL)
      await addExpense(h, `${h.groupId}-usd`, draft(h, { title: 'Dinner', amount: '90.00', date: '2026-11-02' }))
      await addExpense(h, `${h.groupId}-eur`, { ...draft(h, { title: 'Museum', amount: '1234.56', date: '2026-11-03' }), currency: 'EUR' })
      await page.setViewportSize(size)
      await page.emulateMedia({ colorScheme })
      const labels = ['You are owed · EUR', 'You are owed · USD']

      await page.goto('/')
      const dashboard = page.getByTestId('dashboard-balance')
      await expect(dashboard.locator('[data-currency]').first()).toBeVisible()
      // The two totals arrive in currency order; read the order from the page.
      const order = await dashboard.locator('[data-currency]').evaluateAll((items) => items.map((item) => item.getAttribute('data-currency')))
      const expected = order.map((currency) => labels.find((label) => label.endsWith(currency ?? '')) ?? '')
      await expectAmountFirst({ page, totals: dashboard.locator('[data-currency]'), labels: expected })

      await page.goto('/groups')
      const groups = page.locator('[data-currency]')
      await expect(groups.first()).toBeVisible()
      await expectAmountFirst({ page, totals: groups, labels: expected })
    })
  }
}
