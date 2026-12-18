import { expect, test } from '@playwright/test'
import { E2E_GOOGLE_CLIENT_ID } from './fixtures'

test('the landing page’s Continue with Google starts Google sign-in at once (P-AUTH-59, P-AUTH-60)', async ({ page }) => {
  // Google is not reached: the test answers for it and checks the authorization request.
  await page.route('https://accounts.google.com/**', (route) => route.fulfill({ status: 200, contentType: 'text/html', body: '<title>Google</title>' }))
  await page.goto('/')
  const google = page.waitForRequest((request) => request.url().startsWith('https://accounts.google.com/'))
  await page.getByRole('button', { name: 'Continue with Google' }).click()
  const authorize = new URL((await google).url())
  expect(authorize.searchParams.get('client_id')).toBe(E2E_GOOGLE_CLIENT_ID)
  expect(authorize.searchParams.get('redirect_uri')).toMatch(/\/api\/auth\/callback\/google$/)
  await expect(page).toHaveTitle('Google')
})

test('/sign-in still serves the redirects that need it, with the requested page kept (P-AUTH-49)', async ({ page }) => {
  await page.goto('/sign-in?next=%2Fgroups')
  await expect(page.getByRole('heading', { name: 'Sign in to AgentSplit' })).toBeVisible()
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
})

test('a visitor reads the Terms and the Privacy page without an account, and sign-in links to both', async ({ page }) => {
  // Before the Terms page existed, /terms was a group URL and sent a visitor to sign-in.
  await page.goto('/sign-in')
  const agreement = page.getByText('By continuing, you agree to the')
  await agreement.getByRole('link', { name: 'Terms of use' }).click()
  await expect(page).toHaveURL(/\/terms$/)
  await expect(page.getByRole('heading', { name: 'Terms of use' })).toBeVisible()
  const contact = page.getByRole('link', { name: 'freeman@agentsplit.net', exact: true })
  await expect(contact).toHaveAttribute('href', 'mailto:freeman@agentsplit.net')
  await page.getByRole('contentinfo').getByRole('link', { name: 'Privacy' }).click()
  await expect(page.getByRole('heading', { name: 'Privacy', exact: true })).toBeVisible()
  await expect(contact).toHaveCount(2)
  for (const link of await contact.all()) await expect(link).toHaveAttribute('href', 'mailto:freeman@agentsplit.net')
  await expect(page.getByText('We never sell your data or use it for ads.')).toBeVisible()
  for (const disclosure of [
    'We encrypt the Google and Apple sign-in tokens that we store.',
    'Members of your groups see your name, email address and what you add to those groups.',
    'Google Cloud runs the server and its database.',
    'Cloudflare carries every request and stores the receipt images.',
    'Cloudflare also forwards messages sent to our contact address.',
    'Group members can connect AI agents that read the group data available to them, including other members’ names and email addresses.',
    'Each agent’s provider applies its own privacy terms.',
    'When it can, deletion also asks Apple to end Sign in with Apple.',
    'Balances show you as “Deleted person”, but other members can still see your original name in some activity records and exports.',
    'Invitations can keep your name and email address. Ungrouped expenses keep participant email addresses.',
    'Another member who retries a request can get a saved response with your earlier details.',
    'Deleted data can stay in encrypted backups for up to about five months.',
  ])
    await expect(page.getByText(disclosure)).toBeVisible()
})
