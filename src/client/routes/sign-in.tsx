import { createFileRoute, redirect } from '@tanstack/react-router'
import { LoginButton } from '~/client/components/login-button'
import { signInProvidersQuery } from '~/client/queries/account'
import { meQuery } from '~/client/queries/session'
import { searchParams, stringParam } from '~/client/search'
import { isInvitationPath, safeNextPath } from '~/shared/account'

/** `error` is the code Better Auth adds when sign-in fails and returns here. */
const parseSearch = searchParams({ next: stringParam, error: stringParam })

export const Route = createFileRoute('/sign-in')({
  validateSearch: parseSearch,
  beforeLoad: async ({ context, search }) => {
    // An agent's authorize request with prompt=login or select_account sends a
    // signed-in user here on purpose; that sign-in must happen.
    if (new URLSearchParams(window.location.search).has('sig')) return
    if (await context.queryClient.ensureQueryData(meQuery)) throw redirect({ href: safeNextPath(search.next) ?? '/' })
  },
  // Read before the page shows, so the Apple button does not appear late. A failed read leaves Google alone.
  loader: ({ context }) => context.queryClient.ensureQueryData(signInProvidersQuery).catch(() => undefined),
  component: SignIn,
})

/** This page without the error of the last attempt: Better Auth comes back here, with the code, when sign-in fails. */
function errorReturnPath() {
  const here = new URL(window.location.href)
  here.searchParams.delete('error')
  here.searchParams.delete('error_description')
  return here.pathname + here.search
}

function SignIn() {
  const { next, error } = Route.useSearch()
  const destination = safeNextPath(next)
  const invitation = destination !== null && isInvitationPath(destination)
  return (
    <main className="mx-auto w-full max-w-lg space-y-6 px-4 py-16">
      <h1 className="font-display text-4xl">{invitation ? 'You have an invitation to AgentSplit' : 'Sign in to AgentSplit'}</h1>
      <p className="text-muted-foreground">
        {invitation
          ? 'AgentSplit tracks shared expenses, payments and balances. Sign in with the account whose email got the invitation.'
          : 'Sign in to see your groups and expenses.'}
      </p>
      {invitation && (
        <ol className="list-decimal space-y-3 ps-5 text-sm">
          <li>
            <strong>Sign in.</strong> This creates your account if you do not have one. There is no password.
          </li>
          <li>
            <strong>Accept the invitation.</strong> You come back here to check the group and your name.
          </li>
          <li>
            <strong>Use the group.</strong> See expenses, record payments and check balances. An AI agent is optional.
          </li>
        </ol>
      )}
      {error && (
        <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm">
          {`Sign-in failed (${error}). Try again.`}
        </p>
      )}
      <LoginButton
        selectAccount={invitation}
        callbackURL={destination ?? '/'}
        errorCallbackURL={errorReturnPath()}
      />
    </main>
  )
}
