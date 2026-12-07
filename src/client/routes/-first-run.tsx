import { Link } from '@tanstack/react-router'
import { ArrowRight, Bot, Users } from 'lucide-react'

const STEPS = [
  { to: '/groups/create', icon: Users, title: 'Create a group', text: 'Share costs with a home, a trip or a partner. Invite people by their Google email.' },
  { to: '/agents', icon: Bot, title: 'Connect an agent', text: 'Let Claude, ChatGPT or another agent add expenses and read balances for you.' },
] as const

/** The dashboard's empty state for an account with no group and no expense: the two first steps. */
export function FirstRun() {
  return (
    <section aria-labelledby="first-run-title" className="rounded-2xl border border-dashed p-4 sm:p-6">
      <h2 id="first-run-title" className="text-xl font-semibold tracking-tight">
        Start here
      </h2>
      <p className="mt-1 text-sm text-muted-foreground">You have no groups or expenses yet. Do these two steps first.</p>
      <div className="mt-4 grid gap-4 sm:grid-cols-2">
        {STEPS.map(({ to, icon: Icon, title, text }) => (
          <Link key={to} to={to} className="relative space-y-2 rounded-2xl border bg-card p-4 transition-colors hover:bg-accent">
            <Icon aria-hidden="true" className="size-5 text-muted-foreground" strokeWidth={1.75} />
            <h3 className="pe-6 font-medium">{title}</h3>
            <ArrowRight aria-hidden="true" className="absolute top-4 right-4 h-4 w-4 text-muted-foreground" />
            <p className="text-sm text-muted-foreground">{text}</p>
          </Link>
        ))}
      </div>
    </section>
  )
}
