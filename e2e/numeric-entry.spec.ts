import { expect, test, type Locator } from '@playwright/test'
import { addExpense, draft, seedHousehold } from './fixtures'

test('editing the note on a saved negative payment keeps its signed amount', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  const id = `${h.groupId}-payment`
  await addExpense(h, id, {
    ...draft(h, { title: 'Payment', amount: '-12.34', date: '2026-11-02' }),
    kind: 'payment',
    shares: [{ participantId: h.people[1]!.id, weight: '1' }],
  })
  const edit = `/${h.slug}/payments/${id}/edit`
  await page.goto(edit)
  await page.locator('#note').fill('Returned deposit')
  const save = page.getByRole('button', { name: 'Save changes' })
  await expect(save).toBeEnabled()
  await save.click()
  await expect(page).toHaveURL(new RegExp(`/${h.slug}/payments$`))
  await page.goto(edit)
  await expect(page.locator('#note')).toHaveValue('Returned deposit')
  await expect(page.locator('#amount')).toHaveValue('-12.34')
  await expect(page.locator('form')).toContainText('pays Bob Example −$12.34')
})

test('starting with the sign button keeps the refund negative when the amount gains focus', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await page.goto(`/${h.slug}/expenses/create`)
  const amount = page.locator('#amount')
  await page.getByRole('button', { name: 'Negative amount', exact: true }).click()
  await expect(amount).toHaveValue('-')
  await amount.click()
  await amount.pressSequentially('12.30')
  await expect(amount).toHaveValue('-12.30')
  await expect(page.getByTestId('share-preview')).toHaveText(['−$4.10', '−$4.10', '−$4.10'])
})

test('the payment summary shows accepted decimal and localized digits', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await page.goto(`/${h.slug}/payments/create`)
  await page.locator('#to').selectOption({ label: 'Bob Example' })
  for (const text of ['.50', '٠.٥٠', ' 0.50']) {
    await page.locator('#amount').fill(text)
    await expect(page.locator('form')).toContainText('pays Bob Example $0.50')
  }
})

// Check while the field still has focus, before a blur or a submit can reveal the error.
async function invalid({ field, value }: { field: Locator; value: string }) {
  await field.fill(value)
  await expect(field).toBeFocused()
  await expect(field).toHaveAttribute('aria-invalid', 'true')
}

test('the amount rejects invalid text and excess precision before save, including a trailing zero', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await page.goto(`/${h.slug}/expenses/create`)
  await page.getByLabel('Description').fill('Train tickets')
  const amount = page.getByLabel('Amount', { exact: true })
  await expect(amount).toHaveAttribute('inputmode', 'decimal')
  for (const text of ['12e3', '1.2.3', '0', '10000000.01', '12.340']) await invalid({ field: amount, value: text })
  await expect(page.getByText(/USD.*2 decimal/).first()).toBeVisible()
  // Keyboard submission has to check the amount even when the button is disabled.
  const writes: string[] = []
  page.on('request', (request) => {
    if (request.postData()?.includes('"expenses.create"')) writes.push(request.url())
  })
  await amount.evaluate((input: HTMLInputElement) => input.form?.requestSubmit())
  await expect(amount).toHaveAttribute('aria-invalid', 'true')
  await amount.fill('12.34')
  await expect(amount).not.toHaveAttribute('aria-invalid', 'true')
  await page.getByRole('button', { name: 'Add expense' }).click()
  await expect(page).toHaveURL(new RegExp(`/${h.slug}/expenses$`))
  await expect(page.getByTestId('expense-list')).toContainText('$12.34')
  expect(writes).toHaveLength(1)
})

test('changing to yen rechecks the amount and switches all money fields to whole numbers', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await page.goto(`/expenses/create?group=${h.groupId}`)
  const amount = page.locator('#amount')
  await amount.fill('300.50')
  await page.locator('#currency').selectOption('JPY')
  await expect(amount).toHaveAttribute('inputmode', 'numeric')
  await expect(amount).toHaveAttribute('placeholder', '0')
  await expect(amount).toHaveAttribute('aria-invalid', 'true')
  await amount.fill('300')
  await page.getByRole('button', { name: 'Several people paid' }).click()
  const payer = page.locator('input[id^="payer-"]').first()
  await expect(payer).toHaveAttribute('inputmode', 'numeric')
  await invalid({ field: payer, value: '300.0' })
  await payer.fill('300')
  await page.locator('#split-mode').selectOption('amount')
  const part = page.getByLabel('Alice Example amount')
  await expect(part).toHaveAttribute('inputmode', 'numeric')
  await invalid({ field: part, value: '100.0' })
  await part.fill('100')
  await expect(page.getByTestId('share-preview')).toHaveText(['¥100', '¥100', '¥100'])
})

test('fractional shares and percentages remain valid while a bad row is marked immediately', async ({ page, context, baseURL }) => {
  const h = await seedHousehold(context, baseURL ?? '')
  await page.goto(`/${h.slug}/expenses/create`)
  await page.locator('#amount').fill('100')
  await page.locator('#split-mode').selectOption('shares')
  const shares = page.getByLabel('Alice Example shares')
  await expect(shares).toHaveAttribute('inputmode', 'decimal')
  for (const text of ['a', '-1', '0', '9'.repeat(33)]) await invalid({ field: shares, value: text })
  await shares.fill('0.5')
  await expect(page.getByTestId('share-preview')).toHaveText(['$20.00', '$40.00', '$40.00'])
  await page.locator('#split-mode').selectOption('percentage')
  const percent = page.getByLabel('Alice Example percentage')
  await invalid({ field: percent, value: '12.3.4' })
  await percent.fill('25.5')
  await page.getByLabel('Bob Example percentage').fill('24.5')
  await page.getByLabel('Cara Example percentage').fill('50')
  await expect(page.getByTestId('share-preview')).toHaveText(['$25.50', '$24.50', '$50.00'])
})

test.describe('comma decimal keypad', () => {
  test.use({ locale: 'de-DE' })

  test('a refund keeps its sign and cents across several payers and exact splits', async ({ page, context, baseURL }) => {
    const h = await seedHousehold(context, baseURL ?? '')
    await page.goto(`/${h.slug}/expenses/create`)
    await page.locator('#title').fill('Deposit returned')
    await page.locator('#amount').fill('-12,30')
    await expect(page.getByTestId('share-preview')).toHaveText(['−$4.10', '−$4.10', '−$4.10'])
    await page.getByRole('button', { name: 'Several people paid' }).click()
    const payers = page.locator('input[id^="payer-"]')
    await payers.nth(0).fill('-11,30')
    await expect(page.getByText('Left to assign: $1.00')).toBeVisible()
    await payers.nth(0).fill('-13,30')
    await expect(page.getByText('Assigned $1.00 more than the amount')).toBeVisible()
    await payers.nth(0).fill('-10,00')
    await invalid({ field: payers.nth(1), value: '2,30' })
    await payers.nth(1).fill('-2,30')
    await page.locator('#split-mode').selectOption('amount')
    const part = page.getByLabel('Alice Example amount')
    await invalid({ field: part, value: '-4,1,0' })
    await part.fill('-4,30')
    await expect(page.getByTestId('share-preview')).toHaveText(['−$4.30', '−$4.00', '−$4.00'])
    await page.locator('form button[type=submit]').click()
    await expect(page).toHaveURL(new RegExp(`/${h.slug}/expenses$`))
    await expect(page.getByTestId('expense-list')).toContainText('Deposit returned')
  })

  test('a payment rejects a sign, letters and extra cents, then saves the local decimal', async ({ page, context, baseURL }) => {
    const h = await seedHousehold(context, baseURL ?? '')
    await page.goto(`/${h.slug}/payments/create`)
    await page.locator('#to').selectOption({ label: 'Bob Example' })
    const amount = page.locator('#amount')
    await page.locator('#currency').selectOption('JPY')
    await expect(amount).toHaveAttribute('inputmode', 'numeric')
    await expect(amount).toHaveAttribute('placeholder', '0')
    await invalid({ field: amount, value: '1,1' })
    await page.locator('#currency').selectOption('USD')
    await expect(amount).toHaveAttribute('inputmode', 'decimal')
    for (const text of ['-5', '4k', '4,501', '4,50,1']) await invalid({ field: amount, value: text })
    await amount.fill('4,50')
    await page.getByRole('button', { name: 'Record payment' }).click()
    await expect(page).toHaveURL(new RegExp(`/${h.slug}/payments$`))
    await expect(page.getByRole('region', { name: 'Payment history' })).toContainText('$4.50')
  })
})
