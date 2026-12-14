import { expect, test, type Locator, type Page } from '@playwright/test'
import { RPC_PATH } from '../src/shared/paths'
import { seedHousehold } from './fixtures'

// The landing page's layout at phone, tablet and desktop widths, in both themes,
// and the dashboard header on the narrowest phone.
// Geometry, not image snapshots: the sign-in buttons share the hero's centre and
// width, the agent demo starts with messages in view, and nothing scrolls sideways.
// The checks are soft, so a failure reports every broken rule.

const SIZES = [
  { width: 320, height: 568 },
  { width: 375, height: 667 },
  { width: 393, height: 852 },
  { width: 430, height: 932 },
  { width: 768, height: 1024 },
  { width: 1280, height: 800 },
] as const

/** No horizontal scroll: the page is no wider than the viewport. */
async function expectNoSideScroll(page: Page) {
  const { scroll, client } = await page.evaluate(() => ({ scroll: document.documentElement.scrollWidth, client: document.documentElement.clientWidth }))
  expect.soft(scroll).toBeLessThanOrEqual(client)
}

/**
 * Adds Apple to the sign-in providers that the server reports. This server has
 * the Apple settings unset (settings.spec.ts needs a single provider), but
 * production offers both, and one button would hide the layout of two.
 */
async function offerApple(page: Page) {
  await page.route(`**${RPC_PATH}`, async (route) => {
    const response = await route.fetch()
    // The RPC batch answer, as src/client/rpc.ts reads it; only the reference read has the providers.
    const messages = (await response.json()) as Array<{ exit?: { value?: { signInProviders?: readonly string[] } } }>
    for (const message of messages) {
      const value = message.exit?.value
      if (value?.signInProviders) value.signInProviders = ['google', 'apple']
    }
    await route.fulfill({ response, json: messages })
  })
}

/**
 * Opens the landing page on a held clock and moves it in small steps until the
 * Apple button shows (the RPC client sends the providers read on a timer). The
 * demo, which also runs on timers, is then still at its first moments.
 */
async function openAtFirstPaint(data: { page: Page; apple: Locator }) {
  await offerApple(data.page)
  await data.page.clock.install({ time: 0 })
  await data.page.clock.pauseAt(1000)
  await data.page.goto('/')
  for (let step = 0; step < 50 && !(await data.apple.isVisible()); step++) await data.page.clock.runFor(20)
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test(`the landing hero is centred at ${size.width}×${size.height}, ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize(size)
      await page.emulateMedia({ colorScheme })
      const google = page.getByRole('button', { name: 'Continue with Google' })
      const apple = page.getByRole('button', { name: 'Continue with Apple' })
      await openAtFirstPaint({ page, apple })
      // Both providers, as production has them: Google alone would hide the layout of two.
      await expect(apple).toBeVisible()
      await expect(google).toBeVisible()

      const center = await page.evaluate(() => document.documentElement.clientWidth / 2)
      const boxes = await Promise.all([google.boundingBox(), apple.boundingBox()])
      for (const box of boxes) {
        if (!box) throw new Error('a sign-in button has no box')
        expect.soft(box.x).toBeGreaterThanOrEqual(0)
        expect.soft(box.x + box.width).toBeLessThanOrEqual(center * 2)
      }
      const [g, a] = boxes
      if (!g || !a) throw new Error('a sign-in button has no box')
      expect.soft(Math.abs(g.width - a.width)).toBeLessThanOrEqual(1)
      // One button's span or the pair's span, whether they stack or sit side by side.
      const left = Math.min(g.x, a.x)
      const right = Math.max(g.x + g.width, a.x + a.width)
      expect.soft(Math.abs((left + right) / 2 - center)).toBeLessThanOrEqual(1)

      // The demo's chat area holds messages from the first paint: at most the top fade is empty.
      const demo = page.getByRole('figure', { name: 'An agent adds and looks up shared expenses with AgentSplit' })
      const gap = await demo.evaluate((figure) => {
        const area = figure.children[1]
        const first = area?.firstElementChild?.firstElementChild
        if (!area || !first) return Number.POSITIVE_INFINITY
        return first.getBoundingClientRect().top - area.getBoundingClientRect().top
      })
      expect.soft(gap).toBeLessThanOrEqual(64)

      await expectNoSideScroll(page)
    })
  }
}

test('the dashboard’s Add expense button stays inside the page at 320 px', async ({ page, context, baseURL }) => {
  if (!baseURL) throw new Error('no baseURL')
  await seedHousehold(context, baseURL)
  await page.setViewportSize(SIZES[0])
  await page.goto('/')
  await expect(page.getByRole('heading', { name: 'Dashboard' })).toBeVisible()
  const add = await page.getByRole('link', { name: 'Add expense' }).boundingBox()
  const main = await page.getByRole('main').evaluate((element) => {
    const box = element.getBoundingClientRect()
    const style = getComputedStyle(element)
    return { left: box.left + parseFloat(style.paddingLeft), right: box.right - parseFloat(style.paddingRight) }
  })
  if (!add) throw new Error('Add expense has no box')
  expect.soft(add.x).toBeGreaterThanOrEqual(main.left)
  expect.soft(add.x + add.width).toBeLessThanOrEqual(main.right)
  await expectNoSideScroll(page)
})
