import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { afterAll, beforeAll, describe, expect, test } from 'vitest'
import { SignInError } from '~/client/routes/-sign-in-error'
import { testSettings } from '../kit/config'
import { testDatabase, type TestDatabase } from '../kit/database'
import { testApp } from './harness'

const HTTPS_BASE = 'https://agentsplit.example'

let database: TestDatabase

beforeAll(async () => {
  database = await testDatabase()
})

afterAll(async () => {
  await database.close()
})

describe('Better Auth OAuth state cookie-jar mismatch', () => {
  test('redirects /api/auth/callback/google without the state cookie to /sign-in?error=state_mismatch and renders recovery copy', async () => {
    const app = testApp({ pool: database.pool, settings: testSettings({ baseUrl: HTTPS_BASE }) })

    // 1. Start Google sign-in as an in-app browser would: creates a real DB verification row and sets the state cookie.
    const startResponse = await app.fetch(
      new Request(`${HTTPS_BASE}/api/auth/sign-in/social`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Origin: HTTPS_BASE },
        body: JSON.stringify({ provider: 'google', callbackURL: '/', errorCallbackURL: '/sign-in' }),
      }),
    )
    expect(startResponse.status).toBe(200)
    expect(startResponse.headers.get('set-cookie')).toContain('__Secure-better-auth.state=')
    const startBody = (await startResponse.json()) as { url?: string }
    expect(startBody.url).toBeTruthy()
    const state = new URL(startBody.url!).searchParams.get('state')
    expect(state).toBeTruthy()

    // 2. Complete the callback in a separate browser jar (no state cookie).
    const callbackResponse = await app.fetch(
      new Request(`${HTTPS_BASE}/api/auth/callback/google?state=${encodeURIComponent(state!)}&code=dummy`, {
        method: 'GET',
      }),
    )
    expect(callbackResponse.status).toBe(302)
    const location = callbackResponse.headers.get('location')
    expect(location).toBeTruthy()
    const redirectUrl = new URL(location!, HTTPS_BASE)
    expect(redirectUrl.pathname).toBe('/sign-in')
    expect(redirectUrl.searchParams.get('error')).toBe('state_mismatch')

    // 3. Render the `/sign-in` error component with the exact redirected error query param.
    const html = renderToStaticMarkup(createElement(SignInError, { error: redirectUrl.searchParams.get('error') ?? undefined }))
    expect(html).toContain('role="alert"')
    expect(html).toContain("Sign-in didn&#x27;t finish. This can happen when it moves between browsers. Try Continue with Google again here.")
  })
})
