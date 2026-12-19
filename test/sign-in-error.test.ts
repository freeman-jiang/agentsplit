import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { describe, expect, test } from 'vitest'
import { SignInError, signInErrorMessage } from '../src/client/routes/-sign-in-error'

describe('signInErrorMessage and SignInError', () => {
  test.each(['state_mismatch', 'state_security_mismatch'] as const)(
    'maps %s to the actionable recovery message',
    (code) => {
      const expected = "Sign-in didn't finish. This can happen when it moves between browsers. Try Continue with Google again here."
      expect(signInErrorMessage(code)).toBe(expected)

      const html = renderToStaticMarkup(createElement(SignInError, { error: code }))
      expect(html).toContain('role="alert"')
      expect(html).toContain("Sign-in didn&#x27;t finish. This can happen when it moves between browsers. Try Continue with Google again here.")
    },
  )

  test('formats other error codes cleanly', () => {
    expect(signInErrorMessage('access_denied')).toBe('Sign-in failed (access_denied). Try again.')

    const html = renderToStaticMarkup(createElement(SignInError, { error: 'access_denied' }))
    expect(html).toContain('role="alert"')
    expect(html).toContain('Sign-in failed (access_denied). Try again.')
  })

  test('renders nothing when no error is present', () => {
    expect(renderToStaticMarkup(createElement(SignInError, { error: undefined }))).toBe('')
    expect(renderToStaticMarkup(createElement(SignInError, { error: '' }))).toBe('')
  })
})
