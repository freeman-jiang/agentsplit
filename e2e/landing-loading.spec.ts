import { expect, test } from '@playwright/test'
import { addExpense, draft, seedHousehold } from './fixtures'

const DASHBOARD_ONLY_OR_AUTH = [
  /\/assets\/-dashboard-/,
  /\/assets\/row-/,
  /\/assets\/name-form-/,
  /\/assets\/currency-select-/,
  /\/assets\/native-select-/,
  /\/assets\/useInfiniteQuery-/,
  /\/assets\/totals-/,
  /\/assets\/net-/,
  /\/assets\/category-icon-/,
  /\/assets\/auth-client-/,
]

test('signed-out / renders the landing page without fetching Dashboard chunks, auth-client or get-session', async ({ page }) => {
  const jsRequests: string[] = []
  const authRefreshRequests: string[] = []
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname
    if (/^\/assets\/.+\.js$/.test(pathname)) jsRequests.push(pathname)
    if (pathname === '/api/auth/get-session') authRefreshRequests.push(pathname)
  })

  await page.goto('/')
  await expect(page.getByRole('button', { name: 'Continue with Google' })).toBeVisible()
  await expect(page.getByRole('region', { name: 'Connect your agent.' })).toBeVisible()
  await expect(page.locator('#free')).toBeVisible()

  for (const forbidden of DASHBOARD_ONLY_OR_AUTH) {
    expect(jsRequests.filter((path) => forbidden.test(path)), `must not fetch ${forbidden}`).toEqual([])
  }
  expect(authRefreshRequests, 'signed-out visitors must not call /api/auth/get-session').toEqual([])
})

test('signed-in / renders Dashboard directly with zero flash of the landing page', async ({ page, context, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  await addExpense(household, 'exp-zero-flash', draft(household, { title: 'Groceries run', amount: '42.00', date: '2026-06-15' }))

  await page.addInitScript(() => {
    // Track any DOM mount of landing-page content across mutations and animation frames.
    const key = '__landingMounts'
    Reflect.set(window, key, 0)
    const inspect = () => {
      const root = document.getElementById('root')
      if (!root) return
      const text = root.textContent ?? ''
      if (
        text.includes('Continue with Google') ||
        text.includes('Split expenses') ||
        text.includes('Free · Open source') ||
        root.querySelector('a[href="#free"]') !== null ||
        root.querySelector('#connect') !== null
      ) {
        const count = Number(Reflect.get(window, key) ?? 0)
        Reflect.set(window, key, count + 1)
      }
    }
    const observer = new MutationObserver(inspect)
    observer.observe(document.documentElement, { childList: true, subtree: true, characterData: true })
    const tick = () => {
      inspect()
      requestAnimationFrame(tick)
    }
    requestAnimationFrame(tick)
  })

  const jsRequests: string[] = []
  page.on('request', (request) => {
    const pathname = new URL(request.url()).pathname
    if (/^\/assets\/.+\.js$/.test(pathname)) jsRequests.push(pathname)
  })

  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
  await expect(page.getByText('Groceries run')).toBeVisible()

  const landingMounts = await page.evaluate(() => Number(Reflect.get(window, '__landingMounts') ?? -1))
  expect(landingMounts, 'Dashboard load must never mount landing content').toBe(0)
  expect(jsRequests.filter((path) => /\/assets\/(-landing-sections|auth-client)-/.test(path))).toEqual([])
})

test('signed-in filtered dashboard (/?view=all) batches balances, options and feed list in one RPC request', async ({ page, context, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  await addExpense(household, 'exp-filtered-batch', draft(household, { title: 'Filtered dinner', amount: '24.00', date: '2026-06-16' }))

  const rpcBatches: string[][] = []
  page.on('request', (request) => {
    if (request.method() === 'POST' && new URL(request.url()).pathname === '/api/rpc') {
      const parsed = JSON.parse(request.postData() ?? '[]') as Array<{ tag?: string }>
      rpcBatches.push(parsed.map((item) => item.tag ?? ''))
    }
  })

  await page.goto('/?view=all')
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
  await expect(page.getByText('Filtered dinner')).toBeVisible()

  const dashboardBatch = rpcBatches.find((tags) => tags.includes('feed.balances'))
  expect(dashboardBatch).toBeDefined()
  expect(dashboardBatch).toEqual(expect.arrayContaining(['feed.balances', 'feed.options', 'feed.list']))
})
