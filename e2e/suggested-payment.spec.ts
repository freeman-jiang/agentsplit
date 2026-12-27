import { expect, test, type Response } from '@playwright/test'
import { listBalances } from '../src/server/balances'
import { draft } from '../test/kit/drafts'
import { addExpense, seedHousehold, withDb } from './fixtures'
import { refocusUntil } from './refocus'

test('only a new payment suggests the remaining debt', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  const payer = h.people[0]!.id
  const debtor = h.people[1]!.id
  const paymentId = `${h.groupId}-payment`
  await addExpense(h, `${h.groupId}-bill`, draft({ payer, people: [debtor], amount: '10.00' }))
  await addExpense(h, paymentId, draft({ kind: 'payment', title: 'Payment', payer: debtor, people: [payer], amount: '4.00' }))

  await page.goto(`/${h.slug}/payments/${paymentId}/edit`)
  const amount = page.locator('#amount')
  await expect(amount).toHaveValue('4.00')
  await expect(page.getByTestId('group-balance-summary')).toContainText('$6.00')
  await expect(page.getByRole('button', { name: /Use suggested amount/ })).toHaveCount(0)

  await page.goto(`/${h.slug}/payments`)
  await page.getByTestId('suggestion').getByRole('link', { name: 'Record payment' }).click()
  await expect(amount).toHaveValue('6.00')
  await amount.fill('1')
  await expect(page.getByRole('button', { name: 'Use suggested amount: 6.00 USD' })).toBeVisible()
})

for (const { currency, symbol, limit, above, last, cents, zero } of [
  { currency: 'IDR', symbol: 'Rp', limit: '10000000', above: '10000001', last: '5000000', cents: '', zero: '0' },
  { currency: 'INR', symbol: 'Rs', limit: '10000000.00', above: '10000000.01', last: '5000000.01', cents: '.01', zero: '0.00' },
] as const) {
  test(`three suggested payments settle a large ${currency} debt exactly`, async ({ page, context, baseURL }) => {
    const h = await seedHousehold(context, baseURL ?? '')
    const payer = h.people[0]!.id
    const debtor = h.people[1]!.id
    for (const [i, amount] of [limit, limit, last].entries()) {
      await addExpense(h, `${h.groupId}-bill-${i}`, draft({ payer, people: [debtor], currency, amount }))
    }
    await page.goto(`/${h.slug}/payments`)
    const suggestion = page.getByTestId('suggestion')
    const amount = page.locator('#amount')
    const save = page.getByRole('button', { name: 'Record payment' })
    const hint = page.getByText('One payment can be at most')
    for (const [i, total] of ['25,000,000', '15,000,000', '5,000,000'].entries()) {
      await expect(suggestion).toContainText(symbol + total + cents)
      await suggestion.getByRole('link', { name: 'Record payment' }).click()
      await expect(amount).toHaveValue(i === 2 ? last : limit)
      if (i === 0) {
        await expect(hint).toContainText(`After this payment, ${symbol}15,000,000${cents} of ${symbol}25,000,000${cents} is left to record.`)
        await amount.fill(above)
        await expect(save).toBeDisabled()
        await expect(hint).toHaveText(`One payment can be at most ${symbol}10,000,000${currency === 'INR' ? '.00' : ''}.`)
        await amount.clear()
        await expect(hint).toContainText('One payment can be at most')
        await page.setViewportSize({ width: 320, height: 900 })
        await amount.fill('4000000')
        await expect(hint).toContainText(`${symbol}21,000,000${cents} of ${symbol}25,000,000${cents} is left`)
        expect(await page.locator('form').evaluate((form) => form.scrollWidth <= form.clientWidth)).toBe(true)
        await page.locator('#note').fill('Part payment')
        await page.locator('#date').fill('2026-11-05')
        await refocusUntil(page, (r) => r.ok() && !!r.request().postData()?.includes('"balances.list"'))
        await expect(amount).toHaveValue('4000000')

        // Send one minor unit too much to the server without changing the field.
        await page.route('**/api/rpc', (route) => {
          const body = route.request().postData()
          if (!body?.includes('"expenses.create"')) return route.continue()
          return route.continue({ postData: body.replaceAll(/"4000000(?:\.00)?"/g, JSON.stringify(above)) })
        })
        await save.click()
        await expect(page.getByRole('alert')).toContainText('The amount must be at most 10,000,000.')
        await page.unroute('**/api/rpc')
        await expect(amount).toHaveValue('4000000')
        await expect(hint).toContainText(`${symbol}21,000,000${cents} of ${symbol}25,000,000${cents} is left`)
        await page.getByRole('button', { name: `Use suggested amount: ${limit} ${currency}` }).click()
        await expect(amount).toHaveValue(limit)
      } else if (i === 1) {
        await expect(hint).toContainText(`${symbol}5,000,000${cents} of ${symbol}15,000,000${cents} is left`)
      } else {
        await amount.fill('1')
        await expect(hint).toHaveCount(0)
        await page.getByRole('button', { name: `Use suggested amount: ${last} ${currency}` }).click()
      }
      await save.click()
      const payments = page.getByTestId('payment-list').getByRole('link')
      await expect(payments).toHaveCount(i + 1)
      if (i === 0) {
        // The balances already include a saved payment, so its editor names no rest.
        await payments.click()
        await amount.fill('4000000')
        await expect(page.getByRole('button', { name: /Use suggested amount/ })).toHaveCount(0)
        await expect(hint).toHaveCount(0)
        await page.goto(`/${h.slug}/payments`)
      }
    }
    await expect(page.getByText('No payments needed.')).toBeVisible()
    const result = await withDb((db) => listBalances(db, { principal: h.owner, groupId: h.groupId }))
    expect(result.currencies[0]?.balances.map((b) => b.net)).toEqual([zero, zero, zero])
  })
}

test.describe('the rest of a large debt', () => {
  const LEFT = /After this payment/
  const reads = (name: string) => (body: string | null) => !!body?.includes(`"${name}"`)
  const balancesAnswer = (status: number) => (r: Response) => r.status() === status && reads('balances.list')(r.request().postData())

  test.beforeEach(async ({ page, context, baseURL }) => {
    const h = await seedHousehold(context, baseURL ?? '')
    for (const i of [0, 1, 2]) {
      await addExpense(h, `${h.groupId}-bill-${i}`, draft({ payer: h.people[0]!.id, people: [h.people[1]!.id], amount: '10000000.00' }))
    }
    await page.goto(`/${h.slug}/payments`)
    await page.getByTestId('suggestion').getByRole('link', { name: 'Record payment' }).click()
    await expect(page.getByText(LEFT)).toContainText('$20,000,000.00 of $30,000,000.00 is left')
  })

  test('is not named while a save runs or stays unanswered', async ({ page }) => {
    const save = page.getByRole('button', { name: 'Record payment' })
    const limit = page.getByText('One payment can be at most $10,000,000.00.')
    let commit = () => {}
    const committed = new Promise<void>((resolve) => (commit = resolve))
    let lose = () => {}
    const lost = new Promise<void>((resolve) => (lose = resolve))
    // The server saves the payment, but the browser gets neither that answer nor the check that follows.
    await page.route('**/api/rpc', async (route) => {
      const body = route.request().postData()
      if (reads('expenses.detail')(body)) return route.fulfill({ status: 503, body: 'offline' })
      if (!reads('expenses.create')(body)) return route.continue()
      await route.fetch()
      commit()
      await lost
      await route.fulfill({ status: 500, body: 'lost response' })
    })
    await save.click()
    await committed
    // These balances already include the payment.
    const included = page.waitForResponse(async (r) => balancesAnswer(200)(r) && (await r.text()).includes('"20000000.00"'))
    await refocusUntil(page, balancesAnswer(200))
    await included
    await expect(limit).toBeVisible()
    await expect(page.getByText(LEFT)).toHaveCount(0)

    lose()
    await expect(page.getByRole('alert')).toBeVisible()
    await refocusUntil(page, balancesAnswer(200))
    await expect(limit).toBeVisible()
    await expect(page.getByText(LEFT)).toHaveCount(0)

    await page.unroute('**/api/rpc')
    await save.click()
    await expect(page.getByTestId('payment-list').getByRole('link')).toHaveCount(1)
    await expect(page.getByTestId('suggestion')).toContainText('$20,000,000.00')
  })

  test('is not named from balances that failed to load again', async ({ page }) => {
    await page.locator('#amount').fill('1.50')
    await expect(page.getByText(LEFT)).toContainText('$29,999,998.50 of')
    await page.route('**/api/rpc', (route) => (reads('balances.list')(route.request().postData()) ? route.fulfill({ status: 503, body: 'offline' }) : route.continue()))
    await refocusUntil(page, balancesAnswer(503))
    await expect(page.getByText(LEFT)).toHaveCount(0)
    await expect(page.locator('#amount')).toHaveValue('1.50')

    await page.unroute('**/api/rpc')
    await refocusUntil(page, balancesAnswer(200))
    await expect(page.getByText(LEFT)).toContainText('$29,999,998.50 of')
    await expect(page.locator('#amount')).toHaveValue('1.50')
  })
})
