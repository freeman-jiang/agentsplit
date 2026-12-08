import { expect, test } from '@playwright/test'
import { addExpense, draft, joinAs, seedHousehold, signInAs } from './fixtures'

test('an admin deletes a placeholder and a joined member with expenses; the ledger keeps them as deleted', async ({ page, context, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  const bob = household.people[1]!
  await joinAs(household, 1)
  // Alice pays 90.00 and Bob 30.00, each split three ways: Bob owes 10.00, Cara 40.00.
  await addExpense(household, `groceries-${household.groupId}`, draft(household, { title: 'Groceries', amount: '90.00', date: '2026-11-01' }))
  await addExpense(household, `dinner-${household.groupId}`, draft(household, { title: 'Dinner', amount: '30.00', date: '2026-11-02', payer: 1 }))

  await page.goto(`/${household.slug}/edit`)
  const people = page.getByRole('list', { name: 'People' })
  await expect(people.getByRole('listitem', { name: bob.name }).getByText('Joined · Member')).toBeVisible()

  // A placeholder whose invitation was revoked can be renamed and deleted.
  await page.getByLabel("New person's name").fill('Dee Example')
  await page.getByRole('button', { name: 'Add person' }).click()
  const dee = people.getByRole('listitem', { name: 'Dee Example' })
  await dee.getByRole('button', { name: 'Invite' }).click()
  await dee.getByLabel('Google email for Dee Example').fill('dee@example.com')
  await dee.getByRole('button', { name: 'Create invitation' }).click()
  await expect(dee.getByText('Invited', { exact: true })).toBeVisible()
  await dee.getByRole('button', { name: 'Revoke invitation' }).click()
  await expect(dee.getByText('Not joined', { exact: true })).toBeVisible()
  await dee.getByRole('button', { name: 'Edit name' }).click()
  await dee.getByLabel('Name for Dee Example').fill('Dee Renamed')
  await dee.getByRole('button', { name: 'Save name' }).click()
  const renamed = people.getByRole('listitem', { name: 'Dee Renamed' })
  await renamed.getByRole('button', { name: 'Delete person' }).click()
  const deleteDee = page.getByRole('dialog', { name: 'Delete Dee Renamed from this group?' })
  await expect(deleteDee.getByText('They are in no expenses.')).toBeVisible()
  await deleteDee.getByRole('button', { name: 'Delete person' }).click()
  await expect(renamed).toHaveCount(0)

  // A joined member with expenses: the dialog says what ends and what stays.
  await people.getByRole('listitem', { name: bob.name }).getByRole('button', { name: `Manage access for ${bob.name}` }).click()
  await page.getByRole('menuitem', { name: 'Delete person' }).click()
  const deleteBob = page.getByRole('dialog', { name: `Delete ${bob.name} from this group?` })
  await expect(deleteBob.getByText(/Their access to the group ends now\. Their expenses, balance and history stay, marked as deleted/)).toBeVisible()
  await deleteBob.getByRole('button', { name: 'Delete person' }).click()
  await expect(people.getByRole('listitem', { name: bob.name })).toHaveCount(0)
  // Nobody can delete themselves; they leave instead.
  await expect(people.getByRole('listitem', { name: household.owner.name }).getByRole('button', { name: 'Delete person' })).toHaveCount(0)

  // Expenses and balances keep naming them, marked as deleted.
  await page.goto(`/${household.slug}/expenses`)
  await expect(page.getByText(`${bob.name} (deleted) paid`).first()).toBeVisible()
  await page.goto(`/${household.slug}/balances`)
  const suggestion = page.getByTestId('suggestion').filter({ hasText: `${bob.name} (deleted)` })
  await expect(suggestion).toContainText(`${bob.name} (deleted) owes You`)
  await expect(suggestion).toContainText('$10.00')

  // The log names the deletion.
  await page.goto(`/${household.slug}/activity`)
  await expect(page.getByText(`${bob.name} deleted from the group by ${household.owner.name}.`)).toBeVisible()
  await expect(page.getByText(`Dee Renamed deleted from the group by ${household.owner.name}.`)).toBeVisible()
  // A saved revision keeps the name it was saved with, marked as deleted.
  const dinner = page.getByTestId('revision').first()
  await dinner.locator('summary').click()
  await expect(dinner).toContainText(`${bob.name} (deleted)`)
  // So does the expense log under the editor.
  await page.goto(`/${household.slug}/expenses/dinner-${household.groupId}/edit`)
  await page.getByTestId('expense-log').locator('summary').first().click()
  const saved = page.getByTestId('expense-log').getByTestId('revision').first()
  await saved.locator('summary').click()
  await expect(saved).toContainText(`${bob.name} (deleted)`)

  // A new expense cannot include them.
  await page.goto(`/${household.slug}/expenses/create`)
  const form = page.locator('form')
  await expect(form.getByLabel(household.people[2]!.name, { exact: true })).toBeVisible()
  await expect(form.getByText(bob.name)).toHaveCount(0)
  await expect(form.getByText('Dee Renamed')).toHaveCount(0)

  // A payment still settles their balance.
  await page.goto(`/${household.slug}/balances`)
  await suggestion.getByRole('link', { name: 'Record payment' }).click()
  await expect(page.getByLabel('From')).toHaveValue(bob.id)
  await expect(page.getByLabel('From').locator('option:checked')).toHaveText(`${bob.name} (deleted)`)
  await page.getByRole('button', { name: 'Record payment' }).click()
  await expect(page).toHaveURL(/\/payments$/)
  await page.goto(`/${household.slug}/balances`)
  await expect(page.getByTestId('suggestion').filter({ hasText: bob.name })).toHaveCount(0)
})

test('a member who is not an admin sees no Delete person', async ({ browser, page, context, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  const cara = await joinAs(household, 2)
  const memberContext = await browser.newContext()
  await signInAs(memberContext, baseURL ?? '', cara)
  const member = await memberContext.newPage()
  await member.goto(`/${household.slug}/edit`)
  await expect(member.getByRole('list', { name: 'People' }).getByRole('listitem', { name: household.people[1]!.name })).toBeVisible()
  await expect(member.getByRole('button', { name: 'Delete person' })).toHaveCount(0)
  await memberContext.close()
  // The admin's page still offers it.
  await page.goto(`/${household.slug}/edit`)
  await expect(page.getByRole('list', { name: 'People' }).getByRole('button', { name: 'Delete person' })).toHaveCount(1)
})
