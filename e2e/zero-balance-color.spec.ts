import { expect, test, type Page } from '@playwright/test'
import { addExpense, seedHousehold } from './fixtures'

type Palette = { muted: string; owe: string; owed: string }

/** Resolves the page's active semantic text color tokens as computed RGB strings. */
async function semanticColors(page: Page): Promise<Palette> {
  return page.evaluate(() => {
    const probe = (token: string) => {
      const el = document.createElement('span')
      el.style.color = `hsl(var(${token}))`
      document.body.appendChild(el)
      const color = getComputedStyle(el).color
      el.remove()
      return color
    }
    return { muted: probe('--muted-foreground'), owe: probe('--owe'), owed: probe('--owed') }
  })
}

for (const colorScheme of ['light', 'dark'] as const) {
  test(`zero balances render in the muted color in ${colorScheme} mode`, async ({ page, context, baseURL }) => {
    if (!baseURL) throw new Error('no baseURL')
    const h = await seedHousehold(context, baseURL)
    const [alice, bob] = h.people
    if (!alice || !bob) throw new Error('missing seeded people')

    // Alice pays $60 split between Alice and Bob: Alice gets back $30, Bob owes $30, Cara is $0.00.
    await addExpense(h, `${h.groupId}-dinner`, {
      kind: 'expense',
      title: 'Dinner',
      vendor: null,
      notes: '',
      categoryId: 0,
      expenseDate: '2026-11-02',
      currency: 'USD',
      amount: '60.00',
      payers: [{ participantId: alice.id, amount: '60.00' }],
      splitMode: 'evenly',
      shares: [
        { participantId: alice.id, weight: '1' },
        { participantId: bob.id, weight: '1' },
      ],
      recurrence: 'none',
    })

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.emulateMedia({ colorScheme })
    await page.goto(`/${h.slug}/balances`)

    const rows = page.getByTestId('balance-row')
    await expect(rows).toHaveCount(3)
    const palette = await semanticColors(page)
    expect(palette.muted).not.toBe(palette.owe)
    expect(palette.muted).not.toBe(palette.owed)

    const colorOf = async (name: string) => {
      const row = rows.filter({ hasText: name })
      const amount = row.locator('.num')
      await expect(amount).toBeVisible()
      return {
        text: await amount.innerText(),
        color: await amount.evaluate((el) => getComputedStyle(el).color),
      }
    }

    // Positive is green, negative is red, and zero is muted gray.
    const aliceRow = await colorOf('Alice Example')
    expect(aliceRow.text).toBe('$30.00')
    expect(aliceRow.color).toBe(palette.owed)

    const bobRow = await colorOf('Bob Example')
    expect(bobRow.text).toBe('−$30.00')
    expect(bobRow.color).toBe(palette.owe)

    const caraRow = await colorOf('Cara Example')
    expect(caraRow.text).toBe('$0.00')
    expect(caraRow.color).toBe(palette.muted)
    expect(caraRow.color).not.toBe(palette.owe)
    expect(caraRow.color).not.toBe(palette.owed)

    // Bob settles up with Alice: every balance in the group and on the Dashboard is now $0.00.
    await addExpense(h, `${h.groupId}-settle`, {
      kind: 'payment',
      title: 'Payment',
      vendor: null,
      notes: '',
      categoryId: 0,
      expenseDate: '2026-11-03',
      currency: 'USD',
      amount: '30.00',
      payers: [{ participantId: bob.id, amount: '30.00' }],
      splitMode: 'amount',
      shares: [{ participantId: alice.id, weight: '30.00' }],
      recurrence: 'none',
    })

    await page.reload()
    await expect(rows).toHaveCount(3)
    for (const person of ['Alice Example', 'Bob Example', 'Cara Example']) {
      const entry = await colorOf(person)
      expect(entry.text, person).toBe('$0.00')
      expect(entry.color, person).toBe(palette.muted)
    }

    const railNet = page.getByTestId('summary-personal-net').filter({ visible: true })
    await expect(railNet).toHaveText('$0.00')
    expect(await railNet.evaluate((el) => getComputedStyle(el).color)).toBe(palette.muted)

    // Dashboard total for the settled USD currency is also muted gray, not red or green.
    await page.goto('/')
    const usdTotal = page.getByTestId('dashboard-balance').locator('[data-currency="USD"] .num')
    await expect(usdTotal).toHaveText('$0.00')
    expect(await usdTotal.evaluate((el) => getComputedStyle(el).color)).toBe(palette.muted)
  })

  test(`stats zero personal total renders in the muted color in ${colorScheme} mode`, async ({ page, context, baseURL }) => {
    if (!baseURL) throw new Error('no baseURL')
    const h = await seedHousehold(context, baseURL)
    const [alice, bob] = h.people
    if (!alice || !bob) throw new Error('missing seeded people')

    // Bob pays $60 split with Alice: Alice's "You paid" is $0.00 and "Your share" is $30.00.
    await addExpense(h, `${h.groupId}-bob-paid`, {
      kind: 'expense',
      title: 'Groceries',
      vendor: null,
      notes: '',
      categoryId: 0,
      expenseDate: '2026-11-02',
      currency: 'USD',
      amount: '60.00',
      payers: [{ participantId: bob.id, amount: '60.00' }],
      splitMode: 'evenly',
      shares: [
        { participantId: alice.id, weight: '1' },
        { participantId: bob.id, weight: '1' },
      ],
      recurrence: 'none',
    })

    await page.setViewportSize({ width: 1280, height: 800 })
    await page.emulateMedia({ colorScheme })
    await page.goto(`/${h.slug}/stats`)

    const palette = await semanticColors(page)
    const youPaid = page.getByText('You paid', { exact: true }).locator('..').locator('.num')
    const yourShare = page.getByText('Your share', { exact: true }).locator('..').locator('.num')
    await expect(youPaid).toHaveText('$0.00')
    await expect(yourShare).toHaveText('$30.00')
    expect(await youPaid.evaluate((el) => getComputedStyle(el).color)).toBe(palette.muted)
    expect(await yourShare.evaluate((el) => getComputedStyle(el).color)).toBe(palette.owe)
  })
}
