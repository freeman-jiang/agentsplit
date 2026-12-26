import { expect, type Page, type Response } from '@playwright/test'

/**
 * Gives the window focus again until the page has got a response that `matches`.
 * The listener stays on between the tries: on a busy machine an answer can take
 * longer than one try, and right after it the data is fresh, so nothing is read again.
 */
export async function refocusUntil(page: Page, matches: (response: Response) => boolean) {
  let answered = false
  const listen = (response: Response) => {
    if (matches(response)) answered = true
  }
  page.on('response', listen)
  await expect
    .poll(async () => {
      if (!answered) await page.evaluate(() => window.dispatchEvent(new Event('visibilitychange')))
      return answered
    })
    .toBe(true)
  page.off('response', listen)
}
