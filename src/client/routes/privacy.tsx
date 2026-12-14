import { createFileRoute, Link } from '@tanstack/react-router'
import { CONTACT_EMAIL } from '~/client/components/landing-free'

// Public: no sign-in check. The page says as little as possible: what is
// stored, how it is used, and how to export or delete it. PRIVACY.md is the
// detailed version for developers; keep the two consistent.
export const Route = createFileRoute('/privacy')({
  component: Privacy,
})

const contact = (
  <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-4">
    {CONTACT_EMAIL}
  </a>
)

function Privacy() {
  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-12">
      <h1 className="font-display text-4xl">Privacy</h1>
      <p className="text-sm text-muted-foreground">Last changed on 13 December 2026.</p>
      <ul className="list-disc space-y-3 ps-5">
        <li>
          <strong>What we store.</strong> Your name and email address from Google or Apple sign-in, your Google profile image, and the
          groups, expenses and receipts that you add. Apple can give a private relay address in place of your email, and it can give no
          name. For Apple sign-in we also keep Apple’s ID for your sign-in and an encrypted Apple token, so that deleting your account can
          ask Apple to stop the sign-in. Where an earlier Google sign-in left a Google token, we keep it encrypted and never use it.
        </li>
        <li>
          <strong>How we use it.</strong> Only to run AgentSplit. Members of your groups see your name, email address and what you add to
          those groups. We never sell your data or use it for ads.
        </li>
        <li>
          <strong>Export or delete.</strong> Export a group’s expenses and receipts from its Export menu. Delete your account at any time
          on the Account page, or write to {contact} if you cannot sign in. Expenses that you were part of stay in their groups as
          “Deleted person”, so that the other members’ balances stay correct. If you signed in with Apple, deletion asks Apple to stop
          Sign in with Apple for AgentSplit. If Apple does not confirm, we tell you how to stop it in your Apple Account settings.
        </li>
        <li>
          <strong>Contact.</strong> {contact}
        </li>
      </ul>
      <p>
        See also the{' '}
        <Link to="/terms" className="underline underline-offset-4">
          Terms of use
        </Link>
        .
      </p>
    </main>
  )
}
