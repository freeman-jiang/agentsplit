import { useQuery } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useId, useState, type ReactNode } from 'react'
import { IN_APP_BROWSER_NOTICE, isInAppBrowser } from '~/client/in-app-browser'
import { referenceQuery } from '~/client/queries/expenses'
import { signInProvidersOf } from '~/shared/account'
import { SIGN_IN_PROVIDER_LABELS, type SignInProvider } from '~/shared/vocabulary'

const failed = (provider: SignInProvider) => `Could not start ${SIGN_IN_PROVIDER_LABELS[provider]} sign-in. Try again.`

/**
 * Google's 2026 standard color gradient "G" (from Google's Sign in with Google
 * branding assets), rendered with full-coverage SVG radial gradients and
 * per-instance IDs so it renders cleanly across browsers without foreignObject
 * or polygon seams. The shared white button (BUTTON) frames it with the
 * approved label "Continue with Google".
 */
function GoogleMark() {
  const id = useId()
  const maskId = `${id}-m`
  const redId = `${id}-r`
  const greenId = `${id}-g`
  const yellowId = `${id}-y`
  const blueId = `${id}-b`
  return (
    <svg aria-hidden="true" viewBox="0 0 20 20" className="size-5 shrink-0">
      <defs>
        <mask id={maskId} maskUnits="userSpaceOnUse" x="0" y="0" width="20" height="20">
          <path
            fill="#fff"
            d="M19.3987 8.1814H9.9849V12.0445H15.3598C15.1286 13.294 14.4294 14.3596 13.3676 15.0712C12.4746 15.6716 11.3266 16.0211 9.9849 16.0211C7.3864 16.0211 5.1823 14.2666 4.3947 11.9004C4.1952 11.2989 4.0853 10.6599 4.0853 9.9983C4.0853 9.3367 4.1952 8.6966 4.3947 8.0962C5.1823 5.7311 7.3864 3.9755 9.9849 3.9755C11.4524 3.9755 12.767 4.4816 13.8039 5.4713L16.6653 2.6057C14.936 0.9908 12.6786 0 9.9849 0C6.0832 0 2.705 2.2414 1.0618 5.5076C0.383 6.8592 0 8.3834 0 9.9994C0 11.6155 0.383 13.1396 1.0618 14.4913C2.705 17.7597 6.0832 20 9.9849 20C12.6797 20 14.9485 19.1137 16.6018 17.5861C18.4887 15.8452 19.5732 13.2702 19.5732 10.2275C19.5732 9.5182 19.5131 8.835 19.3987 8.1825V8.1814Z"
          />
        </mask>
        <radialGradient id={redId} cx="11.0" cy="-0.4" r="11.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FF4641" />
          <stop offset="56%" stopColor="#FF4641" />
          <stop offset="78%" stopColor="#FF6A2B" stopOpacity="0.92" />
          <stop offset="100%" stopColor="#FF6A2B" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={greenId} cx="8.0" cy="19.8" r="10.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#0EBC5F" />
          <stop offset="50%" stopColor="#0EBC5F" />
          <stop offset="76%" stopColor="#00A5B7" stopOpacity="0.72" />
          <stop offset="100%" stopColor="#00A5B7" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={yellowId} cx="0.6" cy="10.8" r="9.4" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#FFD314" />
          <stop offset="48%" stopColor="#FFCC00" />
          <stop offset="76%" stopColor="#FFCC00" stopOpacity="0.5" />
          <stop offset="100%" stopColor="#FFCC00" stopOpacity="0" />
        </radialGradient>
        <radialGradient id={blueId} cx="16.4" cy="11.8" r="6.8" gradientUnits="userSpaceOnUse">
          <stop offset="0%" stopColor="#3186FF" />
          <stop offset="70%" stopColor="#3186FF" />
          <stop offset="100%" stopColor="#3186FF" stopOpacity="0" />
        </radialGradient>
      </defs>
      <g mask={`url(#${maskId})`}>
        <rect width="20" height="20" fill="#3186FF" />
        <rect width="20" height="20" fill={`url(#${redId})`} />
        <rect width="20" height="20" fill={`url(#${greenId})`} />
        <rect width="20" height="20" fill={`url(#${yellowId})`} />
        <rect width="20" height="20" fill={`url(#${blueId})`} />
        <rect x="9.5" y="7.8" width="10.5" height="4.8" fill="#3186FF" />
      </g>
    </svg>
  )
}

/**
 * Apple's official Sign in with Apple logo path (from Apple's Sign in with
 * Apple JS / Design Resources, aspect ratio 0.8137) in the text color. Apple's
 * guidelines require official Apple logo artwork on custom buttons.
 */
function AppleMark() {
  return (
    <svg aria-hidden="true" viewBox="4.48 9 22 22" className="size-5 shrink-0" fill="currentColor">
      <path d="M15.7099491,14.8846154 C16.5675461,14.8846154 17.642562,14.3048315 18.28274,13.5317864 C18.8625238,12.8312142 19.2852829,11.852829 19.2852829,10.8744437 C19.2852829,10.7415766 19.2732041,10.6087095 19.2490464,10.5 C18.2948188,10.5362365 17.1473299,11.140178 16.4588366,11.9494596 C15.9152893,12.56548 15.4200572,13.5317864 15.4200572,14.5222505 C15.4200572,14.6671964 15.4442149,14.8121424 15.4562937,14.8604577 C15.5166879,14.8725366 15.6133185,14.8846154 15.7099491,14.8846154 Z M12.6902416,29.5 C13.8618881,29.5 14.3812778,28.714876 15.8428163,28.714876 C17.3285124,28.714876 17.6546408,29.4758423 18.9591545,29.4758423 C20.2395105,29.4758423 21.0971074,28.292117 21.9063891,27.1325493 C22.8123013,25.8038779 23.1867451,24.4993643 23.2109027,24.4389701 C23.1263509,24.4148125 20.6743484,23.4122695 20.6743484,20.5979021 C20.6743484,18.1579784 22.6069612,17.0588048 22.7156707,16.974253 C21.4353147,15.1382708 19.490623,15.0899555 18.9591545,15.0899555 C17.5217737,15.0899555 16.3501271,15.9596313 15.6133185,15.9596313 C14.8161157,15.9596313 13.7652575,15.1382708 12.521138,15.1382708 C10.1536872,15.1382708 7.75,17.0950413 7.75,20.7911634 C7.75,23.0861411 8.64383344,25.513986 9.74300699,27.0842339 C10.6851558,28.4129053 11.5065162,29.5 12.6902416,29.5 Z" />
    </svg>
  )
}

/**
 * What every sign-in button shares: a 40 px white pill so both providers have
 * the same size, typography, border, padding and visual weight, and only the
 * logos differ.
 * - Height is 40 px with 20 px marks, matching Google's standard web button.
 * - Light pages use a 1 px #747775 stroke (Google's Light stroke and Apple's
 *   white-with-outline bezel); dark pages drop the visible outline (Apple's
 *   white style) with a transparent border so hover draws no ring.
 * - Text is 14 px (0.875 rem, 20 px line height) medium black: Google's
 *   standard 14/20 medium label, strictly black for Apple's logo/title rule,
 *   and matched across both buttons for Google's equal-prominence rule.
 * - Logos sit in a 20 px square (Google's 2026 gradient Super G and an
 *   optically balanced ~17.3 px official Apple glyph).
 * - Padding and gap (16 px horizontal inside the 1 px border, 10 px gap) keep
 *   at least 12 px outer padding and 10 px after the G for Google, and at
 *   least 8% trailing space after the title for Apple.
 * - On a touch screen the pill stays 40 px tall inside an invisible 44 px
 *   touch target (hit-area).
 */
const BUTTON =
  'relative hit-area inline-flex h-10 items-center justify-center gap-2.5 rounded-full whitespace-nowrap border border-[#747775] bg-white px-4 text-sm leading-5 font-medium text-black transition-colors duration-150 ring-offset-background hover:bg-[#F2F2F2] active:bg-[#E6E6E6] focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring focus-visible:ring-offset-2 disabled:opacity-60 dark:border-transparent'

/**
 * Each provider's mark and its own parameters for a sign-in that must let the
 * person pick an account.
 */
const PROVIDERS: Record<SignInProvider, { readonly mark: () => ReactNode; readonly selectAccount: Record<string, string> }> = {
  google: {
    mark: GoogleMark,
    selectAccount: { prompt: 'select_account' },
  },
  apple: {
    mark: AppleMark,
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
  const noticeId = useId()
  const inApp = typeof navigator !== 'undefined' && isInAppBrowser(navigator.userAgent)
  async function start(provider: SignInProvider) {
    setPending(provider)
    setError('')
    try {
      // Load the Better Auth client on demand so visitors do not download it before clicking sign-in.
      const { authCall, authClient } = await import('~/client/auth-client')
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
    } catch (cause) {
      console.error('Could not load sign-in client', cause)
      setError(failed(provider))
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
            aria-describedby={provider === 'google' && inApp ? noticeId : undefined}
            disabled={pending !== null}
            onClick={() => void start(provider)}
            className={BUTTON}
          >
            <ProviderMark provider={provider} />
            Continue with {SIGN_IN_PROVIDER_LABELS[provider]}
          </button>
        ))}
      </div>
      {inApp && (
        <p id={noticeId} className="max-w-lg rounded-xl border bg-muted/50 p-4 text-sm text-foreground">
          {IN_APP_BROWSER_NOTICE}
        </p>
      )}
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
