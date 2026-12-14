import type { Page } from '@playwright/test'
import { RPC_PATH } from '../src/shared/paths'

/**
 * Adds Apple to the sign-in providers that the server reports. The e2e server has
 * the Apple settings unset (settings.spec.ts needs a single provider), but
 * production offers both, and one button would hide the layout of two.
 */
export async function offerApple(page: Page) {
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
