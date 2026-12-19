// The public answers that need no session: robots.txt, the sitemap, and the health checks.
import { SITEMAP_PATH } from '../shared/paths'

const TEXT = { 'Cache-Control': 'public, max-age=0, s-maxage=300, stale-while-revalidate=60' }

/**
 * Only public pages are crawlable. Group pages live at top-level slugs, which
 * cannot be listed here, so everything else is disallowed. They need sign-in
 * in any case.
 */
export const robotsTxt = (baseUrl: string) =>
  new Response(
    ['User-agent: *', 'Allow: /$', 'Allow: /privacy', 'Allow: /terms', 'Allow: /sign-in', 'Disallow: /', `Sitemap: ${new URL(SITEMAP_PATH, baseUrl).href}`, ''].join('\n'),
    { headers: { ...TEXT, 'Content-Type': 'text/plain; charset=utf-8' } },
  )

export const sitemapXml = (baseUrl: string) =>
  new Response(
    `<?xml version="1.0" encoding="UTF-8"?>\n<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">\n<url>\n<loc>${new URL('/', baseUrl).href}</loc>\n<changefreq>yearly</changefreq>\n<priority>1</priority>\n</url>\n</urlset>\n`,
    { headers: { ...TEXT, 'Content-Type': 'application/xml; charset=utf-8' } },
  )

/** The health path that answers without the database. */
export const LIVENESS_PATH = '/api/health/liveness'
/** The health paths; the others check the database. Maintenance mode lets them through (maintenance.ts). */
export const HEALTH_PATHS = new Set(['/api/health', '/api/health/readiness', LIVENESS_PATH])

const HEALTH_HEADERS = { 'Cache-Control': 'no-cache, no-store, must-revalidate' }

/** Readiness runs `checkDatabase`. The cause of a failure goes to the log, never to the caller. */
export async function readinessResponse(checkDatabase: () => Promise<void>): Promise<Response> {
  try {
    await checkDatabase()
    return Response.json({ status: 'healthy', services: { database: { status: 'healthy' } } }, { headers: HEALTH_HEADERS })
  } catch (error) {
    console.error('Readiness check failed', error)
    return Response.json({ status: 'unhealthy', services: { database: { status: 'unhealthy' } } }, { status: 503, headers: HEALTH_HEADERS })
  }
}

export const livenessResponse = () => Response.json({ status: 'healthy' }, { headers: HEALTH_HEADERS })

/** OpenAI Plugins Directory domain-verification challenge path. */
export const OPENAI_APPS_CHALLENGE_PATH = '/.well-known/openai-apps-challenge'

const NO_STORE_TEXT = { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' }

/**
 * Serves the plain-text OpenAI domain-verification token when configured.
 * Answers 404 when unset so requests never fall through to the SPA page.
 */
export function openaiAppsChallengeResponse(data: { request: Request; token: string | undefined }): Response {
  const { request, token } = data
  if (request.method !== 'GET' && request.method !== 'HEAD')
    return new Response(null, { status: 405, headers: { Allow: 'GET, HEAD', 'Cache-Control': 'no-store' } })
  const value = token?.trim()
  if (!value) return new Response(request.method === 'HEAD' ? null : 'Not found', { status: 404, headers: NO_STORE_TEXT })
  return new Response(request.method === 'HEAD' ? null : value, { status: 200, headers: NO_STORE_TEXT })
}
