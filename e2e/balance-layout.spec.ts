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

/**
 * Each total of `totals`: its amount over its label, both starting at the list's left
 * edge in the first column, the amount on one line, and the label first in the
 * document, so a screen reader names the direction before the unsigned amount.
 */
async function expectAmountFirst(data: { page: Page; totals: Locator; labels: readonly string[] }) {
  await expect(data.totals).toHaveCount(data.labels.length)
  for (const [index, label] of data.labels.entries()) {
    const total = await data.totals.nth(index).evaluate((element) => {
      const text = (node: Element) => {
        const range = document.createRange()
        range.selectNodeContents(node)
        const rects = [...range.getClientRects()]
        return { left: Math.min(...rects.map((r) => r.left)), top: Math.min(...rects.map((r) => r.top)), bottom: Math.max(...rects.map((r) => r.bottom)), lines: new Set(rects.map((r) => Math.round(r.top))).size, content: node.textContent ?? '' }
      }
      const parts = [...element.children].map(text)
      const list = element.parentElement?.getBoundingClientRect()
      const own = element.getBoundingClientRect()
      return { parts, listLeft: list?.left ?? Number.NaN, ownLeft: own.left }
    })
    const amount = total.parts.find((part) => /^[$€]|^CA\$/.test(part.content))
    const labelPart = total.parts.find((part) => part.content === label)
    if (!amount || !labelPart) throw new Error(`a total lacks its amount or its label "${label}"`)
    expect.soft(total.parts[0]?.content, 'the label comes first in the document').toBe(label)
    // The first total starts at the list's left edge; each total's text starts at its own left edge.
    if (index === 0) expect.soft(Math.abs(total.ownLeft - total.listLeft)).toBeLessThanOrEqual(1)
    expect.soft(Math.abs(amount.left - total.ownLeft)).toBeLessThanOrEqual(1)
    expect.soft(Math.abs(labelPart.left - total.ownLeft)).toBeLessThanOrEqual(1)
    expect.soft(labelPart.top).toBeGreaterThanOrEqual(amount.bottom - 1)
    expect.soft(amount.lines).toBe(1)
  }
  await expectNoSideScroll(data.page)
}

async function expectNoSideScroll(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect.soft(scroll).toBeLessThanOrEqual(client)
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test(`the totals lead with their amounts at ${size.width} px, ${colorScheme}`, async ({ page, context, baseURL }) => {
      if (!baseURL) throw new Error('no baseURL')
      const h = await seedHousehold(context, baseURL)
      await addExpense(h, `${h.groupId}-usd`, draft(h, { title: 'Dinner', amount: '90.00', date: '2026-11-02' }))
      // The other person paid in EUR, so the caller owes in EUR and is owed in USD: both tones show.
      await addExpense(h, `${h.groupId}-eur`, { ...draft(h, { title: 'Museum', amount: '1234.56', date: '2026-11-03', payer: 1 }), currency: 'EUR' })
      await page.setViewportSize(size)
      await page.emulateMedia({ colorScheme })
      const labels = ['You owe · EUR', 'You are owed · USD']

      await page.goto('/')
      const dashboard = page.getByTestId('dashboard-balance')
      await expect(dashboard.locator('[data-currency]').first()).toBeVisible()
      // The two totals arrive in currency order; read the order from the page.
      const order = await dashboard.locator('[data-currency]').evaluateAll((items) => items.map((item) => item.getAttribute('data-currency')))
      expect(order).toHaveLength(labels.length)
      const expected = order.map((currency) => labels.find((label) => label.endsWith(currency ?? '')) ?? '')
      await expectAmountFirst({ page, totals: dashboard.locator('[data-currency]'), labels: expected })

      await page.goto('/groups')
      const groups = page.locator('[data-currency]')
      await expect(groups.first()).toBeVisible()
      await expectAmountFirst({ page, totals: groups, labels: expected })
    })
  }
}

test('large figures fit the stats, balances and payment suggestions at 320 px', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await addExpense(h, `${h.groupId}-large`, draft(h, { title: 'House', amount: '10000000.00', date: '2026-11-02' }))
  await page.setViewportSize(SIZES[0])
  await page.goto(`/${h.slug}/stats`)
  const figures = page.locator('div.num').filter({ hasText: /^\$10,000,000(\.00)?$/ })
  await expect(figures.first()).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  // Include the rounded monthly bar as well as the summary and totals.
  expect(await figures.count()).toBeGreaterThanOrEqual(5)
  for (const figure of await figures.all()) {
    expect.soft(await figure.evaluate((el) => el.scrollWidth - el.clientWidth)).toBeLessThanOrEqual(1)
  }
  await expectNoSideScroll(page)

  for (const tab of ['balances', 'payments']) {
    await page.goto(`/${h.slug}/${tab}`)
    const suggestion = page.getByTestId('suggestion').first()
    await expect(suggestion).toBeVisible()
    await page.evaluate(() => document.fonts.ready)
    const link = suggestion.getByRole('link', { name: 'Record payment' })
    expect.soft(await link.evaluate((el) => el.getBoundingClientRect().right - el.closest('li')!.getBoundingClientRect().right)).toBeLessThanOrEqual(1)
    if (tab === 'balances') {
      await expect(page.getByTestId('balance-row')).toHaveCount(3)
      for (const row of await page.getByTestId('balance-row').all()) {
        const fits = await row.evaluate((el) => {
          const amount = el.querySelector('.num')!.getBoundingClientRect()
          const name = el.firstElementChild!.getBoundingClientRect()
          return amount.right <= el.getBoundingClientRect().right + 1 && (amount.left >= name.right || amount.top >= name.bottom)
        })
        expect.soft(fits).toBe(true)
      }
    }
    await expectNoSideScroll(page)
  }
})

// The link shrinks to its least width before it goes below the amount: three-digit amounts fit beside it.
test('an ordinary payment suggestion stays on one line at 320 px', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await addExpense(h, `${h.groupId}-cabin`, draft(h, { title: 'Cabin', amount: '1284.33', date: '2026-11-02' }))
  await page.setViewportSize(SIZES[0])
  for (const tab of ['balances', 'payments']) {
    await page.goto(`/${h.slug}/${tab}`)
    const suggestions = page.getByTestId('suggestion')
    await expect(suggestions).toHaveCount(2)
    await page.evaluate(() => document.fonts.ready)
    for (const suggestion of await suggestions.all()) {
      const amount = await suggestion.getByText('$428.11').boundingBox()
      const payment = suggestion.getByRole('link', { name: 'Record payment' })
      const link = await payment.boundingBox()
      const plus = await payment.locator('svg').boundingBox()
      if (!amount || !link || !plus) throw new Error('a suggestion lacks its amount, link or plus sign')
      const label = await payment.evaluate((element) => {
        const range = document.createRange()
        range.selectNodeContents(element.lastChild!)
        return range.getBoundingClientRect().right
      })
      expect.soft(plus).toMatchObject({ width: 16, height: 16 })
      expect.soft(plus.x).toBeGreaterThanOrEqual(link.x)
      expect.soft(label).toBeLessThanOrEqual(link.x + link.width)
      expect.soft(link.x).toBeGreaterThanOrEqual(amount.x + amount.width)
      expect.soft(link.y).toBeLessThan(amount.y + amount.height)
    }
    await expectNoSideScroll(page)
  }
})

test('a nine-digit balance fits the group summary at 320 px', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  const expense = draft(h, { title: 'House', amount: '10000000.00', date: '2026-11-02' })
  for (let i = 0; i < 12; i++) {
    await addExpense(h, `${h.groupId}-mkd-${i}`, { ...expense, currency: 'MKD', shares: expense.shares.slice(1, 2) })
  }
  await page.setViewportSize(SIZES[0])
  await page.goto(`/${h.slug}/expenses`)
  const summary = page.getByTestId('group-balance-summary').locator('summary')
  const amount = summary.getByTestId('summary-personal-net')
  await expect(amount).toHaveText('MKD120,000,000.00')
  await expect(amount).toBeVisible()
  await page.evaluate(() => document.fonts.ready)
  await expectNoSideScroll(page)
  const fits = await amount.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    const text = range.getBoundingClientRect()
    const box = element.getBoundingClientRect()
    return text.left >= box.left && text.right <= box.right && range.getClientRects().length === 1
  })
  expect.soft(fits).toBe(true)
})

// Two expenses at the largest amount that one expense allows, in a three-character symbol, at the
// narrowest phone: the amount may wrap, but it stays inside the card's padding and the page does not scroll sideways.
test('a very large total stays inside the card at 320 px', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('no baseURL')
  const h = await seedHousehold(context, baseURL)
  for (const n of [1, 2]) await addExpense(h, `${h.groupId}-cad-${n}`, { ...draft(h, { title: 'House', amount: '10000000.00', date: '2026-11-02' }), currency: 'CAD' })
  await page.setViewportSize(SIZES[0])
  await page.goto('/')
  const card = page.getByTestId('dashboard-balance')
  const amount = card.getByText(/^CA\$13,333,333\.3\d$/)
  await expect(amount).toBeVisible()
  // The rendered text, not the paragraph's box: overflowing text runs past its box.
  const { textRight, cardRight } = await amount.evaluate((element) => {
    const range = document.createRange()
    range.selectNodeContents(element)
    const card = element.closest('[data-testid="dashboard-balance"]')
    const style = card ? getComputedStyle(card) : null
    const contentRight = (card?.getBoundingClientRect().right ?? 0) - parseFloat(style?.borderRightWidth ?? '0') - parseFloat(style?.paddingRight ?? '0')
    return { textRight: Math.max(...[...range.getClientRects()].map((r) => r.right)), cardRight: contentRight }
  })
  expect.soft(textRight).toBeLessThanOrEqual(cardRight)
  await expectNoSideScroll(page)
})
