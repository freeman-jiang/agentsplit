import { createFileRoute, Link } from '@tanstack/react-router'
import { AUTHOR, CONTACT_EMAIL } from '~/client/components/landing-free'

// Public: no sign-in check. Freeman decided on 2026-12-07 the operator, the
// minimum age, and that no official text promises the service stays free.
export const Route = createFileRoute('/terms')({
  component: Terms,
})

const contact = (
  <a href={`mailto:${CONTACT_EMAIL}`} className="underline underline-offset-4">
    {CONTACT_EMAIL}
  </a>
)

function Terms() {
  return (
    <main className="mx-auto w-full max-w-3xl space-y-6 px-4 py-12">
      <h1 className="font-display text-4xl">Terms of use</h1>
      <p className="text-sm text-muted-foreground">Last changed on 7 December 2026.</p>
      <p>
        These terms apply when you use AgentSplit at agentsplit.net, on the website or through an agent. When you sign in, you agree to
        them.
      </p>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Who runs AgentSplit</h2>
        <p>
          <a href={AUTHOR.url} className="underline underline-offset-4">
            {AUTHOR.name}
          </a>{' '}
          runs AgentSplit as a private person, not as a company. In these terms, “I” and “me” mean him. Write to {contact} with any
          question.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Who can use it</h2>
        <p>
          You must be 13 or older, or older than the minimum age to consent to online services in your country if that age is higher. You
          sign in with a Google account.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Your account and your agents</h2>
        <p>
          Keep your Google account and your API keys secure. An API key or a connected agent acts as you, with your access to your groups.
          You are responsible for what you and your agents do in AgentSplit. Revoke a key or a connection when you stop using it.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Your data</h2>
        <p>
          What you enter stays yours. You allow me to store it, process it and show it to the people that you share it with, only to run
          AgentSplit. The{' '}
          <Link to="/privacy" className="underline underline-offset-4">
            Privacy page
          </Link>{' '}
          says what is stored, who can see it, and how to export or delete it.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Acceptable use</h2>
        <p>
          Do not use AgentSplit to break the law or to harm other people. Do not try to get data that you have no access to, and do not
          attack, overload or scrape the service. Upload only receipts and text that you have the right to share. The fair-use limits on
          the Account page apply to everyone.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Balances are records</h2>
        <p>
          AgentSplit calculates balances from what the members of a group enter. It does not hold or move money, and it is not financial,
          tax or legal advice. Check the amounts before you pay or ask for money.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Changes and the end of the service</h2>
        <p>
          AgentSplit costs nothing to use today. I make no promise that it stays free or that it stays available. I can change its
          features, its limits and these terms. For a change that affects you, I give notice on the site before it applies. If I close
          AgentSplit, I give at least 30 days of notice when I can, so that you can export your groups and receipts.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Ending your account</h2>
        <p>
          You can stop using AgentSplit at any time and ask for your account to be deleted, as the Privacy page says. I can suspend or
          close an account that breaks these terms. If the problem is not serious, I tell you first.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">No warranty</h2>
        <p>
          AgentSplit is given as it is and as available, without any warranty. As far as the law allows, I am not liable for lost data,
          lost money or indirect damage, and my total liability to you is at most 50 US dollars. The laws of your country that protect
          consumers still apply.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Law</h2>
        <p>
          The laws of the State of California, USA, apply to these terms. The courts of San Francisco County, California, decide disputes,
          unless the law of your country gives you the right to go to your own courts.
        </p>
      </section>
      <section className="space-y-2">
        <h2 className="text-xl font-medium">Open source</h2>
        <p>
          The code of AgentSplit is open source under the MIT license. These terms apply to the service at agentsplit.net, not to a copy
          that someone else runs.
        </p>
      </section>
    </main>
  )
}
