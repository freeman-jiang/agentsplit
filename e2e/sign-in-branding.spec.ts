import { expect, test, type Locator } from '@playwright/test'
import { offerApple } from './providers'

// The sign-in buttons follow Google's branding guidelines and Apple's Human
// Interface Guidelines, on both sign-in surfaces, in both color schemes, and with
// a mouse and a touch screen.
// The checks read the rendered styles and boxes, so a theme or token change that
// breaks a rule fails here. They are soft, so a failure reports every broken rule.

const PAGES = ['/', '/sign-in'] as const
const PHONE = { width: 390, height: 844 }
const DESKTOP = { width: 1280, height: 800 }
// Google's 2026 gradient Super G core palette stops (red, orange, green, teal, yellow, blue).
const G_GRADIENT_STOPS = ['#FF4641', '#FF6A2B', '#0EBC5F', '#00A5B7', '#FFD314', '#FFCC00', '#3186FF']

/** A button's box, its computed styles, its mark (the SVG's square and the drawn glyph) and its label as rendered. */
function measure(button: Locator) {
  return button.evaluate((element) => {
    const style = getComputedStyle(element)
    // Google's G fills its square, so the SVG's box places it. Apple's glyph is one path inside a larger square.
    const mark = element.querySelector('svg')
    const glyph = element.querySelector('svg > path') ?? element.querySelector('svg path')
    const texts = [...element.childNodes].filter((node) => node.nodeType === Node.TEXT_NODE)
    const range = document.createRange()
    const [first, last] = [texts[0], texts.at(-1)]
    if (!mark || !glyph || !first || !last) throw new Error('a sign-in button lacks its mark or its label')
    range.setStartBefore(first)
    range.setEndAfter(last)
    // Two decimals, so subpixel noise cannot tip a check that sits on its limit.
    const round = (value: number) => Math.round(value * 100) / 100
    const rect = (box: DOMRect) => ({ left: round(box.left), right: round(box.right), top: round(box.top), bottom: round(box.bottom), width: round(box.width), height: round(box.height) })
    const sides = ['Top', 'Right', 'Bottom', 'Left'] as const
    const maskId = mark.querySelector('mask')?.getAttribute('id') ?? ''
    const maskedGroup = mark.querySelector('g[mask]')?.getAttribute('mask') ?? ''
    const gradIds = new Set([...mark.querySelectorAll('radialGradient')].map((g) => g.getAttribute('id') ?? '').filter(Boolean))
    const gradUrls = [...mark.querySelectorAll('g[mask] [fill^="url(#"]')].map((el) => el.getAttribute('fill')?.slice(5, -1) ?? '')
    const fullBase = [...mark.querySelectorAll('g[mask] rect')].some((r) => r.getAttribute('width') === '20' && r.getAttribute('height') === '20' && !r.getAttribute('x') && !r.getAttribute('y') && r.getAttribute('fill') === '#3186FF')
    const stops = [...new Set([...mark.querySelectorAll('radialGradient stop')].map((stop) => (stop.getAttribute('stop-color') ?? '').toUpperCase()))]
    return {
      box: rect(element.getBoundingClientRect()),
      mark: rect(mark.getBoundingClientRect()),
      glyph: { ...rect(glyph.getBoundingClientRect()), fill: getComputedStyle(glyph).fill },
      maskLinked: maskId.length > 0 && maskedGroup === `url(#${maskId})` && fullBase && gradUrls.length === 4 && new Set(gradUrls).size === 4 && gradUrls.every((id) => gradIds.has(id)),
      gradientStops: stops,
      // The invisible touch target that hit-area adds on a touch screen; 0 without one.
      targetHeight: parseFloat(getComputedStyle(element, '::after').height) || 0,
      label: rect(range.getBoundingClientRect()),
      background: style.backgroundColor,
      color: style.color,
      borders: sides.map((side) => ({ width: style.getPropertyValue(`border-${side.toLowerCase()}-width`), color: style.getPropertyValue(`border-${side.toLowerCase()}-color`) })),
      fontFamily: style.fontFamily,
      fontSize: parseFloat(style.fontSize),
      lineHeight: style.lineHeight,
      fontWeight: style.fontWeight,
      paddingLeft: style.paddingLeft,
      paddingRight: style.paddingRight,
      gap: style.columnGap,
    }
  })
}

for (const pointer of ['mouse', 'touch'] as const) {
  const viewports = pointer === 'mouse' ? [PHONE, DESKTOP] : [PHONE]
  test.describe(`with a ${pointer}`, () => {
    // A touch screen matches (pointer: coarse), where the app sets a minimum height on buttons.
    test.use({ hasTouch: pointer === 'touch' })
    for (const size of viewports) {
      for (const path of PAGES) {
        for (const colorScheme of ['light', 'dark'] as const) {
          test(`the sign-in buttons on ${path} follow Google's and Apple's branding with visual parity, ${size.width}×${size.height}, ${colorScheme}, ${pointer}`, async ({ page }) => {
            await offerApple(page)
            await page.setViewportSize(size)
            await page.emulateMedia({ colorScheme })
            await page.goto(path)
            const apple = page.getByRole('button', { name: 'Continue with Apple' })
            await expect(apple).toBeVisible()
            await expect(page.locator('html')).toHaveClass(colorScheme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/)
            expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the pointer emulation').toBe(pointer === 'touch')
            const [g, a] = await Promise.all([measure(page.getByRole('button', { name: 'Continue with Google' })), measure(apple)])

            // Both buttons share one visual style so only the logos differ.
            expect.soft(g.fontFamily, 'same font family').toBe(a.fontFamily)
            expect.soft(g.fontSize, 'same font size').toBe(a.fontSize)
            expect.soft(g.fontWeight, 'same font weight').toBe(a.fontWeight)
            expect.soft(g.lineHeight, 'same line height').toBe(a.lineHeight)
            expect.soft(g.color, 'same text color').toBe(a.color)
            expect.soft(g.background, 'same background fill').toBe(a.background)
            expect.soft(g.borders, 'same border').toEqual(a.borders)
            expect.soft([g.paddingLeft, g.paddingRight], 'same horizontal padding').toEqual([a.paddingLeft, a.paddingRight])
            expect.soft(g.gap, 'same icon-to-label gap').toBe(a.gap)

            // Shared white pill: white fill, black 14/20 medium text, 1 px #747775 stroke in light mode and no visible outline in dark mode.
            for (const [name, button] of [
              ['Google', g],
              ['Apple', a],
            ] as const) {
              expect.soft(button.background, `${name} fill`).toBe('rgb(255, 255, 255)')
              expect.soft(button.color, `${name} text`).toBe('rgb(0, 0, 0)')
              expect.soft(button.fontSize, `${name} font size`).toBe(14)
              expect.soft(button.lineHeight, `${name} line height`).toBe('20px')
              expect.soft(button.fontWeight, `${name} font weight`).toBe('500')
              for (const border of button.borders) {
                if (colorScheme === 'light') expect.soft(border, `${name} stroke on a light page`).toEqual({ width: '1px', color: 'rgb(116, 119, 117)' })
                else expect.soft(border.width === '0px' || border.color === button.background || border.color === 'rgba(0, 0, 0, 0)', `${name} has no visible outline on a dark page (${border.width} ${border.color})`).toBe(true)
              }
            }

            // Google: 2026 gradient Super G at 20 px, full-coverage radial gradients (no gaps or crossbar bleed), at least 12 px outer padding, 10 px from G to text, centred.
            expect.soft(g.maskLinked, 'the G gradient mask and full-coverage radial fills are wired to unique ids').toBe(true)
            expect.soft(g.gradientStops, 'the G gradient palette stops').toEqual(G_GRADIENT_STOPS)
            const gPixels = await page.getByRole('button', { name: 'Continue with Google' }).evaluate(async (button) => {
              const svg = button.querySelector('svg')!
              const clone = svg.cloneNode(true) as SVGSVGElement
              clone.setAttribute('xmlns', 'http://www.w3.org/2000/svg')
              clone.setAttribute('width', '200')
              clone.setAttribute('height', '200')
              const img = new Image()
              img.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(new XMLSerializer().serializeToString(clone))}`
              await img.decode()
              const canvas = document.createElement('canvas')
              canvas.width = 200
              canvas.height = 200
              const ctx = canvas.getContext('2d')!
              ctx.drawImage(img, 0, 0, 200, 200)
              const px = (x: number, y: number) => [...ctx.getImageData(x, y, 1, 1).data]
              // Sample the upper-left arc (where the old polygon gap sat) and the inner-left crossbar corner (where green bled).
              return { upperLeftArc: px(28, 60), crossbarCorner: px(103, 117) }
            })
            expect.soft(gPixels.upperLeftArc[3], 'upper-left G arc is opaque (no transparent wedge)').toBe(255)
            expect.soft(gPixels.upperLeftArc[0], 'upper-left G arc has warm red/orange channel').toBeGreaterThan(200)
            expect.soft(gPixels.crossbarCorner[3], 'G crossbar inner-left corner is opaque').toBe(255)
            expect.soft(gPixels.crossbarCorner[2], 'G crossbar inner-left corner is solid Google blue (no green bleed)').toBeGreaterThan(220)
            expect.soft(gPixels.crossbarCorner[1], 'G crossbar inner-left corner green channel stays blue').toBeLessThan(150)
            expect.soft([g.mark.width, g.mark.height], 'the G size').toEqual([20, 20])
            expect.soft(g.mark.left - g.box.left, 'the G at least 12 px from the leading edge').toBeGreaterThanOrEqual(12)
            expect.soft(Math.abs(g.mark.left - g.box.left - (g.box.right - g.label.right)), 'the G and the text centred').toBeLessThanOrEqual(1)
            expect.soft(Math.abs(g.label.left - g.mark.right - 10), 'the G 10 px from the text').toBeLessThanOrEqual(1)
            expect.soft(g.box.right - g.label.right, 'Google space after the text').toBeGreaterThanOrEqual(12)

            // Apple: official black logo in a 20 px box (aspect ratio ~0.8137), at least 8% of the width after the title.
            // Both buttons keep Google's 40 px height with matched 14/20 text (35% ratio rather than Apple's 43%).
            expect.soft(a.glyph.fill, 'Apple logo').toBe('rgb(0, 0, 0)')
            expect.soft([a.mark.width, a.mark.height], 'Apple mark size').toEqual([20, 20])
            expect.soft(Math.abs(a.glyph.width / a.glyph.height - 0.8137), 'Apple official logo aspect ratio').toBeLessThanOrEqual(0.003)
            expect.soft(a.glyph.height, 'Apple logo height').toBeGreaterThanOrEqual(16)
            expect.soft(a.glyph.height, 'Apple logo height').toBeLessThanOrEqual(19)
            expect.soft(a.box.right - a.label.right, 'Apple space after the title').toBeGreaterThanOrEqual(0.08 * a.box.width)

            // The same size and rank for both, Apple's minimum size, and both in view without a scroll.
            expect.soft(g.box.height, 'Google height').toBe(40)
            expect.soft(a.box.height, 'Apple height').toBe(40)
            expect.soft(Math.abs(g.box.width - a.box.width), 'equal widths').toBeLessThanOrEqual(1)
            expect.soft(a.box.width, 'Apple minimum width').toBeGreaterThanOrEqual(140)
            expect.soft(a.box.height, 'Apple minimum height').toBeGreaterThanOrEqual(30)
            // On a touch screen each button keeps its 40 px pill inside a 44 px touch target without overlapping its neighbour.
            // The exact height also shows the button positions the target: without that, it covers the viewport.
            if (pointer === 'touch') {
              for (const button of [g, a]) expect.soft(button.targetHeight, 'touch target height').toBe(44)
              const gTargetBottom = g.box.bottom + (g.targetHeight - g.box.height) / 2
              const aTargetTop = a.box.top - (a.targetHeight - a.box.height) / 2
              expect.soft(aTargetTop, 'stacked touch targets do not overlap').toBeGreaterThanOrEqual(gTargetBottom)
            }
            const viewport = await page.evaluate(() => ({ width: document.documentElement.clientWidth, height: window.innerHeight, scrolled: window.scrollY }))
            expect.soft(viewport.scrolled, 'no scroll').toBe(0)
            for (const box of [g.box, a.box]) {
              expect.soft(box.left).toBeGreaterThanOrEqual(0)
              expect.soft(box.top).toBeGreaterThanOrEqual(0)
              expect.soft(box.right).toBeLessThanOrEqual(viewport.width)
              expect.soft(box.bottom).toBeLessThanOrEqual(viewport.height)
            }
          })
        }
      }
    }
  })
}
