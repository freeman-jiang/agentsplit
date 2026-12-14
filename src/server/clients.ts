// Which app builds call the server (docs/CLIENT-COMPATIBILITY.md, "Version
// gate"): the one reader of the client headers, the refusal of an iPhone build
// below the minimum, and the census of builds in use that the hourly job logs.
import { BUILD_NUMBER, CLIENT_HEADERS, isBelow, type Builds } from '../shared/clients'
import { CLIENT_PLATFORMS, type ClientPlatform } from '../shared/vocabulary'

export type ClientBuild = { readonly platform: ClientPlatform; readonly version: string; readonly build: string }

const isPlatform = (value: string | undefined): value is ClientPlatform => CLIENT_PLATFORMS.some((p) => p === value)

/**
 * The app that sent `headers`, or null: a browser, an agent, or headers that do
 * not name a known platform and two build numbers. The headers are the caller's
 * word, so they only pick the update answer and count in the census.
 */
export function clientOf(headers: Readonly<Record<string, string | undefined>>): ClientBuild | null {
  const platform = headers[CLIENT_HEADERS.platform.toLowerCase()]
  const version = headers[CLIENT_HEADERS.version.toLowerCase()]
  const build = headers[CLIENT_HEADERS.build.toLowerCase()]
  if (!isPlatform(platform) || !version || !build || !BUILD_NUMBER.test(version) || !BUILD_NUMBER.test(build)) return null
  return { platform, version, build }
}

/** True when the server refuses the signed-in calls of `client`: an iPhone build below the minimum. */
export const mustUpdate = (data: { client: ClientBuild | null; builds: Builds }) =>
  data.client?.platform === 'ios' && isBelow({ build: data.client.build, bound: data.builds.minimum })

/** The most builds that one census names; the rest count together, so made-up headers cannot grow it. */
export const CENSUS_BUILDS = 50

/** The RPC calls of each app build since the last report. */
export function clientCensus() {
  let calls = new Map<string, number>()
  let others = 0
  return {
    count(client: ClientBuild) {
      const name = `${client.platform} ${client.version} (${client.build})`
      if (calls.has(name) || calls.size < CENSUS_BUILDS) calls.set(name, (calls.get(name) ?? 0) + 1)
      else others += 1
    },
    /** The calls of each build since the last report, most first, and a new count; null when no app called. */
    report(): string | null {
      const lines = [...calls].sort(([a, x], [b, y]) => y - x || a.localeCompare(b)).map(([name, count]) => `${name}: ${count}`)
      if (others) lines.push(`other builds: ${others}`)
      calls = new Map()
      others = 0
      return lines.length ? lines.join(', ') : null
    },
  }
}

export type ClientCensus = ReturnType<typeof clientCensus>
