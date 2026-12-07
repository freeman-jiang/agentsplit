import { createFileRoute, Link } from '@tanstack/react-router'
import { AUTHOR, CONTACT_EMAIL } from '~/client/components/landing-free'

// Public: no sign-in check. Freeman decided on 2026-12-07 to keep these terms
// short and plain: no governing law or courts, and no promise that the
// service stays free or available.
export const Route = createFileRoute('/terms')({
  component: Terms,
})

function Terms() {
  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-12">
      <h1 className="font-display text-4xl">Terms of use</h1>
      <p className="text-sm text-muted-foreground">Last changed on 7 December 2026.</p>
      <p>When you use AgentSplit, on the website or through an agent, you agree to these terms.</p>
      <ul className="list-disc space-y-3 ps-5">
        <li>
          <strong>What it is.</strong> AgentSplit is a free, open-source tool that{' '}
          <a href={AUTHOR.url} className="underline underline-offset-4">
            {AUTHOR.name}
          </a>{' '}
          runs as a private person. You must be 13 or older to use it.
        </li>
        <li>
          <strong>No guarantees.</strong> AgentSplit is given as it is, without any warranty. I am not liable for lost data, lost money or other
          damage from its use. Its balances are records of what people enter, not financial, tax or legal advice.
        </li>
        <li>
          <strong>Use it fairly.</strong> Do not abuse or attack the service, and do not try to get data that you have no access to. You are
          responsible for what you and your agents do in it.
        </li>
        <li>
          <strong>Changes.</strong> I can change AgentSplit or these terms, or shut it down. Before I shut it down, I give notice so that you can
          export your data.
        </li>
        <li>
          <strong>Contact.</strong> Write to{' '}
          <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-4">
            {CONTACT_EMAIL}
          </a>
          .
        </li>
      </ul>
      <p>
        The{' '}
        <Link to="/privacy" className="underline underline-offset-4">
          Privacy page
        </Link>{' '}
        says what AgentSplit stores, who can see it, and how to export or delete it.
      </p>
    </main>
  )
}
