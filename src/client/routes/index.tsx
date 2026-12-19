import { useQuery } from '@tanstack/react-query'
import { createFileRoute } from '@tanstack/react-router'
import { lazy, Suspense } from 'react'
import { AgentDemo } from '~/client/components/agent-demo'
import { LoginButton } from '~/client/components/login-button'
import { accountBalancesQuery, feedOptionsQuery, feedQuery } from '~/client/queries/feed'
import { meQuery } from '~/client/queries/session'
import type { Me } from '~/shared/api'
import { getLoadedDashboard, LazyDashboard, loadDashboard } from './-dashboard-loader'
import { parseSearch, text, type SearchParams } from './-dashboard-search'

const LandingSections = lazy(() => import('./-landing-sections').then((m) => ({ default: m.LandingSections })))

export const Route = createFileRoute('/')({
  validateSearch: parseSearch,
  loader: async ({ context, location }) => {
    const { queryClient } = context
    const me = await queryClient.ensureQueryData(meQuery)
    if (!me) return
    // Start the dashboard's reads and its code chunk together; the RPC client batches the reads into one request.
    void queryClient.prefetchQuery(accountBalancesQuery)
    void queryClient.prefetchQuery(feedOptionsQuery)
    // Unfiltered visits prefetch the default feed in the same batch without pulling filter validators into the entry chunk.
    const search = parseSearch(location.search)
    const hasFilters = Object.values(search).some((value) => text(value) !== '')
    if (!hasFilters) {
      const defaultFeed = feedQuery({ involvingMe: true })
      if (!queryClient.getQueryData(defaultFeed.queryKey)) void queryClient.prefetchInfiniteQuery(defaultFeed)
    }
    await loadDashboard()
  },
  component: Home,
})

function Home() {
  const { data: me } = useQuery(meQuery)
  if (me === undefined) return null
  if (!me) return <Landing />
  return <SignedInHome me={me} />
}

function SignedInHome({ me }: { me: typeof Me.Type }) {
  const params = Route.useSearch()
  const navigate = Route.useNavigate()
  const setSearch = (updater: (prev: SearchParams) => SearchParams) =>
    void navigate({ to: '/', search: updater, replace: true, resetScroll: false })
  const Dashboard = getLoadedDashboard()
  return Dashboard ? (
    <Dashboard me={me} params={params} setSearch={setSearch} />
  ) : (
    <Suspense fallback={null}>
      <LazyDashboard me={me} params={params} setSearch={setSearch} />
    </Suspense>
  )
}

function Landing() {
  return (
    <main className="flex flex-1 flex-col">
      <section className="w-full py-16 sm:py-24">
        <div className="mx-auto flex w-full max-w-screen-md flex-col items-center gap-6 px-4 text-center">
          <a href="#free" className="rounded-full border px-3 py-1 text-xs text-muted-foreground transition-colors duration-150 hover:bg-accent hover:text-foreground">
            Free · Open source
          </a>
          <h1 className="py-2 font-display text-4xl leading-none! sm:text-5xl md:text-6xl">
            Split expenses <span className="block text-muted-foreground">using your agent.</span>
          </h1>
          <p className="max-w-lg leading-normal text-pretty text-muted-foreground sm:text-xl sm:leading-8">
            Tell Claude or ChatGPT what you paid. AgentSplit splits it and keeps track of who owes whom.
          </p>
          <LoginButton selectAccount={false} callbackURL="/" errorCallbackURL="/sign-in" />
          <div className="mt-6 flex w-full justify-center">
            <AgentDemo />
          </div>
        </div>
      </section>
      <Suspense fallback={null}>
        <LandingSections />
      </Suspense>
    </main>
  )
}
