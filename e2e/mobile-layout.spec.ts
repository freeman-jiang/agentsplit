import { expect, test, type Locator, type Page } from '@playwright/test'
import { seedHousehold } from './fixtures'
import { offerApple } from './providers'

// The landing page's layout at phone, tablet and desktop widths, in both themes,
// the sign-in page's buttons, and the dashboard header on the narrowest phone.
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
 * Opens the landing page on a held clock, so the check sees the demo as it first
 * paints. The RPC client sends each batch on a timer, so the clock moves 10 ms
 * at a time, with a short real wait for the server between steps, until the Apple
 * button shows. A slow server only adds steps; it cannot leave a batch unsent.
 */
async function openAtFirstPaint(data: { page: Page; apple: Locator }) {
  await offerApple(data.page)
  await data.page.clock.install({ time: 0 })
  await data.page.clock.pauseAt(1000)
  await data.page.goto('/')
  // Both providers, as production has them: Google alone would hide the layout of two.
  await expect(async () => {
    await data.page.clock.runFor(10)
    await expect(data.apple).toBeVisible({ timeout: 50 })
  }).toPass({ intervals: [50] })
}

/** The two sign-in buttons: equal widths, stacked below sm (640 px) and side by side from it, inside the viewport, labels on one line. */
async function expectButtonPair(data: { page: Page; google: Locator; apple: Locator; width: number }) {
  const [g, a] = await Promise.all([data.google.boundingBox(), data.apple.boundingBox()])
  if (!g || !a) throw new Error('a sign-in button has no box')
  const viewport = await data.page.evaluate(() => document.documentElement.clientWidth)
  for (const box of [g, a]) {
    expect.soft(box.x).toBeGreaterThanOrEqual(0)
    expect.soft(box.x + box.width).toBeLessThanOrEqual(viewport)
  }
  expect.soft(Math.abs(g.width - a.width)).toBeLessThanOrEqual(1)
  if (data.width < 640) {
    expect.soft(Math.abs(g.x - a.x)).toBeLessThanOrEqual(1)
    expect.soft(a.y).toBeGreaterThanOrEqual(g.y + g.height)
  } else {
    expect.soft(Math.abs(g.y - a.y)).toBeLessThanOrEqual(1)
    expect.soft(a.x).toBeGreaterThanOrEqual(g.x + g.width)
  }
  for (const button of [data.google, data.apple]) {
    const label = await button.evaluate((element) => {
      // The label's text nodes, measured as rendered: one line has one top.
      const texts = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE)
      const range = document.createRange()
      const [first, last] = [texts[0], texts.at(-1)]
      if (first && last) {
        range.setStartBefore(first)
        range.setEndAfter(last)
      }
      const lines = new Set([...range.getClientRects()].map((rect) => Math.round(rect.top))).size
      return { scroll: element.scrollWidth, client: element.clientWidth, height: element.getBoundingClientRect().height, lines }
    })
    expect.soft(label.scroll).toBeLessThanOrEqual(label.client)
    expect.soft(label.height).toBe(32)
    expect.soft(label.lines).toBe(1)
  }
  return { g, a, viewport }
}

for (const colorScheme of ['light', 'dark'] as const) {
  for (const size of SIZES) {
    test(`the landing hero is centred at ${size.width}×${size.height}, ${colorScheme}`, async ({ page }) => {
      await page.setViewportSize(size)
      await page.emulateMedia({ colorScheme })
      const google = page.getByRole('button', { name: 'Continue with Google' })
      const apple = page.getByRole('button', { name: 'Continue with Apple' })
      await openAtFirstPaint({ page, apple })

      const { g, a, viewport } = await expectButtonPair({ page, google, apple, width: size.width })
      // One button's span or the pair's span, whether they stack or sit side by side.
      const left = Math.min(g.x, a.x)
      const right = Math.max(g.x + g.width, a.x + a.width)
      expect.soft(Math.abs((left + right) / 2 - viewport / 2)).toBeLessThanOrEqual(1)

      // The demo's chat area holds messages from the first paint: at most the top fade is empty,
      // the Dumpling Time example stays exact, and no row or label clips horizontally.
      const demo = page.getByRole('figure', { name: 'An agent adds and looks up shared expenses with AgentSplit' })
      const chat = await demo.evaluate((figure) => {
        const area = figure.children[1]
        const list = area?.firstElementChild
        const first = list?.firstElementChild
        if (!area || !list || !first || first.getBoundingClientRect().height === 0) {
          return { gap: Number.POSITIVE_INFINITY, texts: [] as string[], clipped: ['missing chat'] }
        }
        const areaBox = area.getBoundingClientRect()
        const clipped: string[] = []
        for (const element of list.querySelectorAll('*')) {
          const box = element.getBoundingClientRect()
          const truncated = element instanceof HTMLElement && element.scrollWidth > element.clientWidth
          if (truncated || box.left < areaBox.left - 1 || box.right > areaBox.right + 1) {
            clipped.push(`${element.tagName}:${element.textContent?.trim() ?? ''}`)
          }
        }
        return {
          gap: first.getBoundingClientRect().top - areaBox.top,
          texts: [...list.children].map((row) => row.textContent ?? ''),
          clipped,
        }
      })
      expect.soft(chat.gap).toBeLessThanOrEqual(64)
      expect.soft(chat.texts).toContain('Add dinner at Dumpling Time, $84. I paid, split it with Sam and Alex.')
      expect.soft(chat.texts.some((text) => text.includes('Dinner at Dumpling Time · $84.00 · split evenly'))).toBe(true)
      expect.soft(chat.texts).toContain('Added Dinner at Dumpling Time for $84.00. Sam and Alex each owe you $28.00.')
      expect.soft(chat.clipped).toEqual([])

      await expectNoSideScroll(page)
    })
  }
}

for (const size of SIZES) {
  test(`the sign-in page keeps both buttons whole at ${size.width}×${size.height}`, async ({ page }) => {
    await offerApple(page)
    await page.setViewportSize(size)
    await page.goto('/sign-in')
    const google = page.getByRole('button', { name: 'Continue with Google' })
    const apple = page.getByRole('button', { name: 'Continue with Apple' })
    await expect(apple).toBeVisible()
    await expectButtonPair({ page, google, apple, width: size.width })
    await expectNoSideScroll(page)
  })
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
