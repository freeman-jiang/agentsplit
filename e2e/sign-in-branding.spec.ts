import { expect, test, type Locator } from '@playwright/test'
import { offerApple } from './providers'

// The sign-in buttons follow Google's branding guidelines and Apple's Human
// Interface Guidelines, on both sign-in surfaces, in both color schemes, and with
// a mouse and a touch screen.
// The checks read the rendered styles and boxes, so a theme or token change that
// breaks a rule fails here. They are soft, so a failure reports every broken rule.

const PAGES = ['/', '/sign-in'] as const
const PHONE = { width: 390, height: 844 }
// Google's standard G: red, blue, yellow and green, as Google draws it.
const G_COLORS = ['rgb(234, 67, 53)', 'rgb(66, 133, 244)', 'rgb(251, 188, 5)', 'rgb(52, 168, 83)']

/** A button's box, its computed styles, its mark (the SVG's square and the drawn glyph) and its label as rendered. */
function measure(button: Locator) {
  return button.evaluate((element) => {
    const style = getComputedStyle(element)
    // Google's G fills its square, so the SVG's box places it. Apple's glyph is one path inside a larger square.
    const mark = element.querySelector('svg')
    const glyph = element.querySelector('svg path')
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
    return {
      box: rect(element.getBoundingClientRect()),
      mark: rect(mark.getBoundingClientRect()),
      glyph: { ...rect(glyph.getBoundingClientRect()), fill: getComputedStyle(glyph).fill },
      fills: [...mark.querySelectorAll('path')].map((part) => getComputedStyle(part).fill),
      // The invisible touch target that hit-area adds on a touch screen; 0 without one.
      targetHeight: parseFloat(getComputedStyle(element, '::after').height) || 0,
      label: rect(range.getBoundingClientRect()),
      background: style.backgroundColor,
      color: style.color,
      borders: sides.map((side) => ({ width: style.getPropertyValue(`border-${side.toLowerCase()}-width`), color: style.getPropertyValue(`border-${side.toLowerCase()}-color`) })),
      fontSize: parseFloat(style.fontSize),
      lineHeight: style.lineHeight,
      fontWeight: style.fontWeight,
      paddingLeft: style.paddingLeft,
      paddingRight: style.paddingRight,
    }
  })
}

for (const pointer of ['mouse', 'touch'] as const) {
  test.describe(`with a ${pointer}`, () => {
    // A touch screen matches (pointer: coarse), where the app sets a minimum height on buttons.
    test.use({ hasTouch: pointer === 'touch' })
    for (const path of PAGES) {
      for (const colorScheme of ['light', 'dark'] as const) {
        test(`the sign-in buttons on ${path} follow Google's and Apple's branding, ${colorScheme}, ${pointer}`, async ({ page }) => {
          await offerApple(page)
          await page.setViewportSize(PHONE)
          await page.emulateMedia({ colorScheme })
          await page.goto(path)
          const apple = page.getByRole('button', { name: 'Continue with Apple' })
          await expect(apple).toBeVisible()
          await expect(page.locator('html')).toHaveClass(colorScheme === 'dark' ? /\bdark\b/ : /^(?!.*\bdark\b)/)
          expect(await page.evaluate(() => matchMedia('(pointer: coarse)').matches), 'the pointer emulation').toBe(pointer === 'touch')
          const [g, a] = await Promise.all([measure(page.getByRole('button', { name: 'Continue with Google' })), measure(apple)])

          // Google's Light theme: white fill, a 1 px #747775 stroke, #1F1F1F text at 14/20 medium.
          expect.soft(g.background, 'Google fill').toBe('rgb(255, 255, 255)')
          for (const border of g.borders) expect.soft(border, 'Google stroke').toEqual({ width: '1px', color: 'rgb(116, 119, 117)' })
          expect.soft(g.color, 'Google text').toBe('rgb(31, 31, 31)')
          expect.soft(g.fontSize, 'Google font size').toBe(14)
          expect.soft(g.lineHeight, 'Google line height').toBe('20px')
          expect.soft(g.fontWeight, 'Google font weight').toBe('500')
          // The standard G, in its four colors, at 20 px.
          expect.soft(g.fills, 'the G in its four colors').toEqual(G_COLORS)
          expect.soft([g.mark.width, g.mark.height], 'the G size').toEqual([20, 20])
          // Google's web padding: 12 px before the G, 10 px from the G to the text, 12 px after the text,
          // from the outer edge. A button wider than its content centres the G and the text.
          expect.soft([g.paddingLeft, g.paddingRight], 'Google padding inside the 1 px border').toEqual(['11px', '11px'])
          expect.soft(g.mark.left - g.box.left, 'the G at least 12 px from the leading edge').toBeGreaterThanOrEqual(12)
          expect.soft(Math.abs(g.mark.left - g.box.left - (g.box.right - g.label.right)), 'the G and the text centred').toBeLessThanOrEqual(1)
          expect.soft(Math.abs(g.label.left - g.mark.right - 10), 'the G 10 px from the text').toBeLessThanOrEqual(1)
          expect.soft(g.box.right - g.label.right, 'Google space after the text').toBeGreaterThanOrEqual(12)

          // Apple's white style: white fill, black logo and title.
          expect.soft(a.background, 'Apple fill').toBe('rgb(255, 255, 255)')
          expect.soft(a.color, 'Apple title').toBe('rgb(0, 0, 0)')
          expect.soft(a.glyph.fill, 'Apple logo').toBe('rgb(0, 0, 0)')
          for (const border of a.borders) {
            if (colorScheme === 'light') expect.soft(border, 'Apple outline on a light page').toEqual({ width: '1px', color: 'rgb(0, 0, 0)' })
            else expect.soft(border.width === '0px' || border.color === a.background || border.color === 'rgba(0, 0, 0, 0)', `Apple has no visible outline on a dark page (${border.width} ${border.color})`).toBe(true)
          }
          // A custom Apple button: the title at 43% of the height, the logo glyph about as tall, and at least 8% of the width after the title.
          expect.soft(Math.abs(a.fontSize - Math.round(0.43 * a.box.height)), `Apple title ${a.fontSize}px on a ${a.box.height}px button`).toBeLessThanOrEqual(0.5)
          expect.soft(a.glyph.height, 'Apple logo height').toBeGreaterThanOrEqual(15)
          expect.soft(a.glyph.height, 'Apple logo height').toBeLessThanOrEqual(19)
          expect.soft(a.box.right - a.label.right, 'Apple space after the title').toBeGreaterThanOrEqual(0.08 * a.box.width)

          // The same size and rank for both, Apple's minimum size, and both in view without a scroll.
          expect.soft(g.box.height, 'Google height').toBe(40)
          expect.soft(a.box.height, 'Apple height').toBe(40)
          expect.soft(Math.abs(g.box.width - a.box.width), 'equal widths').toBeLessThanOrEqual(1)
          expect.soft(a.box.width, 'Apple minimum width').toBeGreaterThanOrEqual(140)
          expect.soft(a.box.height, 'Apple minimum height').toBeGreaterThanOrEqual(30)
          // On a touch screen each button keeps its 40 px pill inside a 44 px touch target. The exact
          // height also shows the button positions the target: without that, it covers the viewport.
          if (pointer === 'touch') for (const button of [g, a]) expect.soft(button.targetHeight, 'touch target height').toBe(44)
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
  })
}
