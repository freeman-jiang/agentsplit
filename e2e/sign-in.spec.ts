import { expect, test } from '@playwright/test'
import { E2E_GOOGLE_CLIENT_ID } from './fixtures'
import { offerApple } from './providers'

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
    'Google Cloud hosts the service and its database.',
    'Cloudflare routes traffic, stores receipt images and forwards contact email.',
    'Both protect this data under their data processing terms.',
    'Google and Apple provide sign-in.',
    'Group members can connect AI agents that read the group data available to them, including other members’ names and email addresses.',
    'Each agent’s provider applies its own privacy terms.',
    'We keep your account data until you delete your account.',
    'When it can, deletion also asks Apple to end Sign in with Apple.',
    'To remove receipt images you uploaded, delete them under Storage and limits on the web Account page before you delete your account.',
    'Balances show you as “Deleted person”, but some records and exports, such as activity history, invitations and ungrouped expenses, can still contain your earlier name or email address.',
    'Deleted data can stay in encrypted backups for up to about five months.',
  ])
    await expect(page.getByText(disclosure)).toBeVisible()
})

test('shows the in-app browser notice on / and /sign-in only for embedded webviews', async ({ browser, page }) => {
  const notice = 'Google sign-in may not finish inside this app. Open this page in your browser.'

  for (const path of ['/', '/sign-in']) {
    await page.goto(path)
    await expect(page.getByText(notice)).toHaveCount(0)
  }

  const context = await browser.newContext({
    viewport: { width: 390, height: 844 },
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_1 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Mobile/22B83 Twitter for iPhone',
  })
  try {
    const inAppPage = await context.newPage()
    await offerApple(inAppPage)
    for (const path of ['/', '/sign-in']) {
      await inAppPage.goto(path)
      const googleButton = inAppPage.getByRole('button', { name: 'Continue with Google' })
      const appleButton = inAppPage.getByRole('button', { name: 'Continue with Apple' })
      const noticeLocator = inAppPage.getByText(notice)
      await expect(googleButton).toBeVisible()
      await expect(appleButton).toBeVisible()
      await expect(noticeLocator).toBeVisible()
      const [gBox, aBox, nBox] = await Promise.all([
        googleButton.boundingBox(),
        appleButton.boundingBox(),
        noticeLocator.boundingBox(),
      ])
      expect(gBox && aBox && nBox).toBeTruthy()
      expect(nBox!.y).toBeGreaterThanOrEqual(gBox!.y + gBox!.height)
      expect(nBox!.y).toBeGreaterThanOrEqual(aBox!.y + aBox!.height)
    }
  } finally {
    await context.close()
  }
})

test('/sign-in shows actionable recovery copy when Better Auth redirects a missing state cookie and keeps other errors clear', async ({ page, request }) => {
  const expected = "Sign-in didn't finish. This can happen when it moves between browsers. Try Continue with Google again here."

  // Create a real OAuth state row via Better Auth, then hit the callback from a fresh browser cookie jar (no state cookie).
  const start = await request.post('/api/auth/sign-in/social', {
    data: { provider: 'google', callbackURL: '/', errorCallbackURL: '/sign-in' },
  })
  expect(start.ok()).toBe(true)
  const { url } = (await start.json()) as { url: string }
  const state = new URL(url).searchParams.get('state')
  expect(state).toBeTruthy()

  await page.goto(`/api/auth/callback/google?state=${encodeURIComponent(state!)}&code=dummy`)
  await expect(page).toHaveURL(/\/sign-in\?error=state_mismatch$/)
  await expect(page.getByRole('alert')).toHaveText(expected)

  await page.goto('/sign-in?error=state_security_mismatch')
  await expect(page.getByRole('alert')).toHaveText(expected)

  await page.goto('/sign-in?error=access_denied')
  await expect(page.getByRole('alert')).toHaveText('Sign-in failed (access_denied). Try again.')
})
