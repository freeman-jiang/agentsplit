// The native apps that call the server, and the iPhone builds that it still
// supports (docs/CLIENT-COMPATIBILITY.md, "Version gate"). The app names its
// build in request headers; every RPC answer names the minimum and the
// recommended build. The values are constants, like the limits in limits.ts:
// raising the minimum is a reviewed change, and test/ios-compat.test.ts
// checks it against the frozen builds in ios/contracts/.
// No Effect import: the app's bundle (scripts/ios-ledger.ts) uses this module.

/** The request headers with which a native app names its platform, version and build. A browser and an agent send none. */
export const CLIENT_HEADERS = {
  platform: 'AgentSplit-Client-Platform',
  version: 'AgentSplit-Client-Version',
  build: 'AgentSplit-Client-Build',
} as const

/** The headers of every RPC answer that publish the supported iPhone builds; each is absent while its value is null. */
export const BUILD_HEADERS = {
  minimum: 'AgentSplit-Minimum-Build',
  recommended: 'AgentSplit-Recommended-Build',
  storeUrl: 'AgentSplit-Update-URL',
} as const

export type Builds = { readonly minimum: string | null; readonly recommended: string | null; readonly storeUrl: string | null }

/**
 * The iPhone builds that the server supports. A build below `minimum` must update:
 * the app shows only the update screen, and the server refuses its signed-in calls.
 * A build below `recommended` offers the update once. Each must be a build with a
 * frozen contract. Every frozen contract stays checked, also below `minimum`, until a
 * reviewed change deletes its file from ios/contracts.
 * `storeUrl` is the app's App Store page.
 */
export const IOS_BUILDS: Builds = { minimum: null, recommended: null, storeUrl: null }

/** A build number as Apple writes CFBundleVersion: one to three integers with dots, such as 1.261213.2200. */
export const BUILD_NUMBER = /^\d{1,9}(\.\d{1,9}){0,2}$/

/** The integers of a build number, or null for any other text. */
export function buildParts(text: string): readonly number[] | null {
  return BUILD_NUMBER.test(text) ? text.split('.').map(Number) : null
}

/** Negative when build `a` is older than `b`, zero when they are the same, positive when it is newer. A missing part counts as 0. */
export function compareBuilds(a: readonly number[], b: readonly number[]): number {
  for (let i = 0; i < Math.max(a.length, b.length); i++) {
    const difference = (a[i] ?? 0) - (b[i] ?? 0)
    if (difference !== 0) return difference
  }
  return 0
}

/** True when `build` is a build number below `bound`, which is also one. Anything unreadable is never below. */
export function isBelow(data: { build: string; bound: string | null }): boolean {
  const build = buildParts(data.build)
  const bound = data.bound === null ? null : buildParts(data.bound)
  return build !== null && bound !== null && compareBuilds(build, bound) < 0
}

export const UPDATE_REQUIRED = 'This version of AgentSplit is no longer supported. Update AgentSplit from the App Store to keep using it.'
export const UPDATE_RECOMMENDED = 'A new version of AgentSplit is available in the App Store.'

export type UpdatePrompt = { readonly prompt: 'required' | 'recommended' | 'none'; readonly message: string | null }

/**
 * What an app of `build` shows, from the builds that the server published. A missing,
 * unreadable or unreachable value gates nothing, so the gate cannot lock an app out
 * by mistake; the server's own refusal (Invalid with reason `update`) is the backstop.
 */
export function updatePrompt(data: { build: string; minimum: string | null; recommended: string | null }): UpdatePrompt {
  if (isBelow({ build: data.build, bound: data.minimum })) return { prompt: 'required', message: UPDATE_REQUIRED }
  if (isBelow({ build: data.build, bound: data.recommended })) return { prompt: 'recommended', message: UPDATE_RECOMMENDED }
  return { prompt: 'none', message: null }
}
