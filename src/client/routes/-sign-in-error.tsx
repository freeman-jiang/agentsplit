/** Maps Better Auth callback error codes on `/sign-in` to user-facing copy. */
export function signInErrorMessage(error: string): string {
  // Better Auth 1.7 rewrites internal `state_security_mismatch` to `state_mismatch`
  // on redirect (oauth2/state.ts); match both so either code shows the recovery copy.
  if (error === 'state_mismatch' || error === 'state_security_mismatch') {
    return "Sign-in didn't finish. This can happen when it moves between browsers. Try Continue with Google again here."
  }
  return `Sign-in failed (${error}). Try again.`
}

export function SignInError(props: { readonly error: string | undefined }) {
  if (!props.error) return null
  return (
    <p role="alert" className="rounded-xl border border-destructive/40 bg-destructive/5 p-4 text-sm">
      {signInErrorMessage(props.error)}
    </p>
  )
}
