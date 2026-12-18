import { createFileRoute } from '@tanstack/react-router'
import { CONTACT_EMAIL } from '~/client/components/landing-free'

// Public: no sign-in check. The page says as little as possible: what is
// stored, how it is used, who processes it, and how to export or delete it.
// PRIVACY.md is the detailed version for developers; keep the two consistent.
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
      <p className="text-sm text-muted-foreground">Last changed on 18 December 2026.</p>
      <ul className="list-disc space-y-3 ps-5">
        <li>
          <strong>What we store.</strong> Your name, email address and account ID from Google or Apple sign-in, your Google profile image,
          and the groups, expenses and receipts that you add, with a history of who changed what, so that members can review changes.
          With each session we record your IP address or network prefix and browser or app details, when available. We encrypt the Google
          and Apple sign-in tokens that we store.
        </li>
        <li>
          <strong>How we use it.</strong> Only to run AgentSplit. A session cookie keeps you signed in, and the server counts sign-in
          requests per IP address or network prefix to limit abuse. Each hour, the server logs counts of signed-in requests by app
          version without account or device IDs. Members of your groups see your name, email address and what you add to those
          groups. We never sell your data or use it for ads.
        </li>
        <li>
          <strong>Who processes it.</strong> Google Cloud runs the server and its database. Cloudflare carries every request and stores the
          receipt images. Cloudflare also forwards messages sent to our contact address. Cloudflare uses network data to secure and improve
          its service. Group members can connect AI agents that read the group data available to them, including other members’
          names and email addresses. Each agent’s provider applies its own privacy terms.
        </li>
        <li>
          <strong>Export or delete.</strong> On the web, export a group’s expenses and receipts from its Export menu, and revoke an
          agent’s access on the Account page. Delete your account on the Account page, or write to {contact} if you cannot sign in.
          When it can, deletion also asks Apple to end Sign in with Apple. Expenses, receipts and history stay, so that balances stay
          correct. Balances show you as “Deleted person”, but other members can still see your original name in some activity records
          and exports. Invitations can keep your name and email address. Ungrouped expenses keep participant email addresses.
          Another member who retries a request can get a saved response with your earlier details.
          Deleted data can stay in encrypted backups for up to about five months.
        </li>
        <li>
          <strong>Contact.</strong> {contact}
        </li>
      </ul>
    </main>
  )
}
