import { createFileRoute, Link } from '@tanstack/react-router'
import { AUTHOR, CONTACT_EMAIL } from '~/client/components/landing-free'

// Public: no sign-in check. PRIVACY.md says the same for developers; change
// both together.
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
      <p className="text-sm text-muted-foreground">Last changed on 7 December 2026.</p>
      <p>This page says what AgentSplit stores about you, who can see it, and what you can do about it.</p>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Who is responsible</h2>
        <p>
          <a href={AUTHOR.url} className="underline underline-offset-4">
            {AUTHOR.name}
          </a>{' '}
          runs AgentSplit as a private person and is responsible for your data. Write to {contact} about your data or this page. AgentSplit
          is not for children under 13.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Your Google account</h2>
        <p>
          Google sign-in gives AgentSplit your account ID, name, email address, whether the email is verified, and your profile image.
          AgentSplit uses them to create your account and to check invitations. It does not ask for access to Gmail, Drive, Calendar or
          your contacts.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Groups and agents</h2>
        <p>
          Only the members of a group can see it. Members see its expenses, payments, receipts, log, and the other members’ names and
          email addresses. Group admins manage invitations and members. A group URL alone does not give access. An API key or a
          connected agent acts with its owner’s group permissions. You can revoke it on the Account page.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Storage and history</h2>
        <p>
          The log keeps every edit and deletion of an expense, with who made it and which receipts it had. Deleting an expense or leaving
          a group does not erase the log. The operator has admin access to the stored data.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Services that process your data</h2>
        <ul className="list-disc space-y-1 ps-5">
          <li>Google Cloud runs the server and its database, in the western United States.</li>
          <li>Cloudflare carries every request to the server, stores the receipt images, and forwards mail to {CONTACT_EMAIL}.</li>
          <li>Google handles sign-in under its own privacy policy.</li>
        </ul>
        <p>
          This server has no analytics and does not send receipts to an AI. If you connect an agent, its provider also gets the data
          that you ask the agent to read.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Your rights</h2>
        <ul className="list-disc space-y-1 ps-5">
          <li>
            <strong>See and export.</strong> Each group’s Export menu downloads its expenses as CSV or JSON, and its receipts as one ZIP
            file. Write to {contact} for a copy of everything about you.
          </li>
          <li>
            <strong>Correct.</strong> Change your display name on the Account page.
          </li>
          <li>
            <strong>Delete.</strong> Delete your account on the Account page. If you cannot sign in, write to {contact} from the email address of your account, and your account is deleted within 30 days.
          </li>
        </ul>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">What deletion does</h2>
        <p>
          Your name, email address, profile image, sign-in link, sessions, API keys and agent connections are deleted. You leave every
          group. The expenses that you were part of stay, because the other members’ balances depend on them. They show you as “Deleted
          person”, with the same amounts. Receipts stay in their groups. Backups keep the deleted data for up to 60 days, and encrypted
          copies of those backups for up to five months. If you sign in again later, you get a new, empty account.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Browser storage</h2>
        <p>
          AgentSplit uses a session cookie to keep you signed in, and browser storage for display settings. The service worker saves the
          app’s code files, not group pages or receipts.
        </p>
      </section>
      <p>
        The{' '}
        <Link to="/terms" className="underline underline-offset-4">
          Terms of use
        </Link>{' '}
        say who can use AgentSplit and how.
      </p>
    </main>
  )
}
