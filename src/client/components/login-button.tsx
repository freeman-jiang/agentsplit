import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState, type ReactNode } from 'react'
import { authCall, authClient } from '~/client/auth-client'
import { cn } from '~/client/cn'
import { referenceQuery } from '~/client/queries/expenses'
import { signInProvidersOf } from '~/shared/account'
import { SIGN_IN_PROVIDER_LABELS, type SignInProvider } from '~/shared/vocabulary'

const failed = (provider: SignInProvider) => `Could not start ${SIGN_IN_PROVIDER_LABELS[provider]} sign-in. Try again.`

/**
 * Google's standard "G" in its four colors, unchanged, as Google's own
 * rendered button draws it. The button around it follows Google's Light theme
 * (PROVIDERS), with the approved label "Continue with Google".
 */
function GoogleMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 48 48" className="size-5 shrink-0">
      <path fill="#EA4335" d="M24 9.5c3.54 0 6.71 1.22 9.21 3.6l6.85-6.85C35.9 2.38 30.47 0 24 0 14.62 0 6.51 5.38 2.56 13.22l7.98 6.19C12.43 13.72 17.74 9.5 24 9.5z" />
      <path fill="#4285F4" d="M46.98 24.55c0-1.57-.15-3.09-.38-4.55H24v9.02h12.94c-.58 2.96-2.26 5.48-4.78 7.18l7.73 6c4.51-4.18 7.09-10.36 7.09-17.65z" />
      <path fill="#FBBC05" d="M10.53 28.59c-.48-1.45-.76-2.99-.76-4.59s.27-3.14.76-4.59l-7.98-6.19C.92 16.46 0 20.12 0 24c0 3.88.92 7.54 2.56 10.78l7.97-6.19z" />
      <path fill="#34A853" d="M24 48c6.48 0 11.93-2.13 15.89-5.81l-7.73-6c-2.15 1.45-4.92 2.3-8.16 2.3-6.26 0-11.57-4.22-13.47-9.91l-7.98 6.19C6.51 42.62 14.62 48 24 48z" />
    </svg>
  )
}

/**
 * The Apple logo in the text color, as Apple's white button with an outline
 * shows it. Apple's guidelines allow a custom button of the same size as the
 * other sign-in buttons, with the logo and "Continue with Apple".
 */
function AppleMark() {
  return (
    <svg aria-hidden="true" viewBox="0 0 24 24" className="size-5 shrink-0" fill="currentColor">
      <path d="M16.365 1.43c0 1.14-.493 2.27-1.177 3.08-.744.9-1.99 1.57-2.987 1.57-.12 0-.23-.02-.3-.03-.01-.06-.04-.22-.04-.39 0-1.15.572-2.27 1.206-2.98.804-.94 2.142-1.64 3.248-1.68.03.13.05.28.05.43zm4.565 15.71c-.03.07-.463 1.58-1.518 3.12-.945 1.34-1.94 2.71-3.43 2.71-1.517 0-1.9-.88-3.63-.88-1.698 0-2.302.91-3.67.91-1.377 0-2.332-1.26-3.428-2.8-1.287-1.82-2.323-4.63-2.323-7.28 0-4.28 2.797-6.55 5.552-6.55 1.448 0 2.675.95 3.6.95.865 0 2.222-1.01 3.902-1.01.613 0 2.886.06 4.374 2.19-.13.09-2.383 1.37-2.383 4.19 0 3.26 2.854 4.42 2.955 4.45z" />
    </svg>
  )
}

/**
 * What every sign-in button shares: a 40 px pill with a white fill, so the
 * buttons have the same size and rank. Google's and Apple's rules allow a pill.
 * The hover layer stays near-white, as both rules keep the fill white.
 * On a touch screen the pill stays 40 px tall, so Apple's title stays at 43% of
 * the height, and an invisible 44 px touch target surrounds it (hit-area).
 */
const BUTTON =
  'relative hit-area inline-flex h-10 items-center justify-center rounded-full whitespace-nowrap border bg-white font-medium transition-colors duration-150 ring-offset-background hover:bg-[#F2F2F2] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-60'

/**
 * Each provider's mark, the class of its sign-in button, and its own parameters
 * for a sign-in that must let the person pick an account.
 */
const PROVIDERS: Record<SignInProvider, { readonly mark: () => ReactNode; readonly button: string; readonly selectAccount: Record<string, string> }> = {
  google: {
    mark: GoogleMark,
    // Google's Light theme: fill #FFFFFF, a 1 px stroke #747775, text #1F1F1F.
    // The white fill keeps the G on white, as the guidelines require.
    // Google's web padding: 12 px before the G, 10 px from the G to the text, 12 px after the text,
    // from the outer edge, as Google draws the stroke inside the shape: 11 px inside the 1 px border.
    // The grid widens the button to match Apple's, so the G and the text sit in the middle, as Apple's do.
    // The font is Google Sans Medium 14/20. Google Fonts does not serve Google Sans,
    // so the button uses the app's sans at the same weight, size and line height.
    button: 'gap-2.5 border-[#747775] px-[11px] text-sm leading-5 text-[#1F1F1F]',
    selectAccount: { prompt: 'select_account' },
  },
  apple: {
    mark: AppleMark,
    // Apple's white style: a white fill with a black logo and title. On a light
    // page it has a black outline (white with outline); on a dark page the
    // border is transparent, so no outline shows (white), also over the hover fill.
    // The title is 43% of the button height (17 px of 40 px). The glyph is about
    // as tall: the path fills about 0.9 of its square, so a 19 px square draws it at about 17 px.
    // The margins are 24 px, more than Apple's 8% of the width after the title.
    button: 'gap-1.5 border-black px-6 text-[17px] text-black dark:border-transparent [&_svg]:size-[19px]',
    // Apple's sheet always shows the Apple ID it signs in with.
    selectAccount: {},
  },
}

export function ProviderMark(props: { provider: SignInProvider }) {
  const Mark = PROVIDERS[props.provider].mark
  return <Mark />
}

/**
 * A button per sign-in provider of this deployment. Each starts sign-in at
 * once, as the current app's login button does (P-AUTH-59, P-AUTH-60).
 * Google shows until the providers are read, and alone if the read fails.
 */
export function LoginButton(props: { selectAccount: boolean; callbackURL: string; errorCallbackURL: string }) {
  const providers = signInProvidersOf(useQuery(referenceQuery).data)
  const [pending, setPending] = useState<SignInProvider | null>(null)
  const [error, setError] = useState('')
  async function start(provider: SignInProvider) {
    setPending(provider)
    setError('')
    // Better Auth checks the callback on the server too: only this origin's paths pass.
    const result = await authCall({
      run: () =>
        authClient.signIn.social({
          provider,
          callbackURL: props.callbackURL,
          errorCallbackURL: props.errorCallbackURL,
          ...(props.selectAccount ? { additionalParams: PROVIDERS[provider].selectAccount } : {}),
        }),
      refused: failed(provider),
      failed: failed(provider),
    })
    if ('error' in result) {
      setError(result.error)
      setPending(null)
    }
  }
  return (
    <div className="space-y-3">
      {/* Equal widths, stacked on a phone and side by side from sm. An inline grid is as wide as its buttons, so it follows the text alignment of the page. */}
      <div className="inline-grid gap-3 align-top sm:auto-cols-fr sm:grid-flow-col">
        {providers.map((provider) => (
          <button
            key={provider}
            type="button"
            aria-busy={pending === provider}
            disabled={pending !== null}
            onClick={() => void start(provider)}
            className={cn(BUTTON, PROVIDERS[provider].button)}
          >
            <ProviderMark provider={provider} />
            Continue with {SIGN_IN_PROVIDER_LABELS[provider]}
          </button>
        ))}
      </div>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      {/* Sign-in creates the account, so the agreement sits next to the only way in. */}
      <p className="text-xs text-muted-foreground">
        By continuing, you agree to the{' '}
        <Link to="/terms" className="underline underline-offset-4">
          Terms of use
        </Link>{' '}
        and the{' '}
        <Link to="/privacy" className="underline underline-offset-4">
          Privacy page
        </Link>
        .
      </p>
    </div>
  )
}
