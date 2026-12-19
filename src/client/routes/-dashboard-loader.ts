import { lazy, type ComponentType } from 'react'
import type { Me } from '~/shared/api'
import type { SearchParams } from './-dashboard-filter'

export type DashboardProps = {
  readonly me: typeof Me.Type
  readonly params: SearchParams
  readonly setSearch: (updater: (prev: SearchParams) => SearchParams) => void
}

type DashboardComponent = ComponentType<DashboardProps>

let loaded: DashboardComponent | null = null
let pending: Promise<DashboardComponent> | null = null

/** Loads the signed-in dashboard chunk once and caches the component for synchronous rendering. */
export function loadDashboard(): Promise<DashboardComponent> {
  if (!pending) {
    pending = import('./-dashboard').then(
      (module) => {
        loaded = module.Dashboard
        return module.Dashboard
      },
      (error: unknown) => {
        pending = null
        throw error
      },
    )
  }
  return pending
}

/** Returns the dashboard component if `loadDashboard` has already resolved, else null. */
export const getLoadedDashboard = (): DashboardComponent | null => loaded

/** Fallback lazy wrapper for renders where `loadDashboard` did not finish beforehand. */
export const LazyDashboard = lazy(() => loadDashboard().then((Dashboard) => ({ default: Dashboard })))
