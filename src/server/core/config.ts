// Every setting of the server process, read and checked once at start
// (server.ts). A missing or malformed setting stops the server with its name.
// DEPLOYMENT.md lists them.
import { isIPv4 } from 'node:net'
import { isAbsolute } from 'node:path'
import { createPrivateKey } from 'node:crypto'
import { EMAIL, normalizeEmail } from '../../shared/groups'
import { parseReviewerPasswordHash, type ReviewerLoginSettings } from './reviewer'

/** What sign-in and Better Auth need (auth/auth.ts). */
export type AuthSettings = {
  readonly baseUrl: string
  /** BETTER_AUTH_SECRET: it signs the session cookies and encrypts the signing keys; at least 32 characters. */
  readonly secret: string
  readonly googleClientId: string
  readonly googleClientSecret: string
  /** GOOGLE_IOS_CLIENT_ID: the iPhone app's OAuth client, whose ID tokens sign in too; unset, only the web client signs in. */
  readonly googleIosClientId: string | undefined
  /** The verified email that may claim the groups created before accounts existed. */
  readonly bootstrapEmail: string | undefined
  /** Sign in with Apple (auth/apple.ts); unset, the app has no Apple sign-in. */
  readonly apple: AppleSettings | undefined
}

/** The five APPLE_* settings, all set or all unset, and an optional relay. */
export type AppleSettings = {
  /** APPLE_TEAM_ID: the issuer of each client secret. */
  readonly teamId: string
  /** APPLE_KEY_ID: the ID of the Sign in with Apple key. */
  readonly keyId: string
  /** APPLE_PRIVATE_KEY: that key's PKCS #8 PEM text. It signs the client secrets. */
  readonly privateKey: string
  /** APPLE_SERVICES_ID: the web client, and the audience of Apple's notifications for a web-only sign-in. */
  readonly servicesId: string
  /** APPLE_APP_BUNDLE_ID: the iPhone app's client, and the audience of Apple's other notifications. */
  readonly bundleId: string
  /** APPLE_PROXY_URL and APPLE_PROXY_SECRET: the server reaches Apple's endpoints through this relay (auth/apple-fetch.ts); unset, it reaches them directly. */
  readonly relay?: AppleRelay
}

/** Sign in with Apple's server origin: the issuer of its ID tokens, and the host of its keys, token and revoke endpoints. */
export const APPLE_ORIGIN = 'https://appleid.apple.com'
const APPLE_HOST = new URL(APPLE_ORIGIN).hostname

/** A relay that sends Apple's three server endpoints on to appleid.apple.com, for a host that cannot reach Apple. */
export type AppleRelay = {
  /** The relay's https origin. */
  readonly url: string
  /** The shared secret that the relay requires in each request: at least 32 printable ASCII characters, without spaces. */
  readonly secret: string
}

const APPLE_SETTINGS = {
  teamId: 'APPLE_TEAM_ID',
  keyId: 'APPLE_KEY_ID',
  privateKey: 'APPLE_PRIVATE_KEY',
  servicesId: 'APPLE_SERVICES_ID',
  bundleId: 'APPLE_APP_BUNDLE_ID',
} as const satisfies Record<Exclude<keyof AppleSettings, 'relay'>, string>

/** What the request handler uses (app.ts). */
export type AppSettings = AuthSettings & {
  /** Report each request's database work in its headers (perf.ts). */
  readonly perfInstrumentation: boolean
  /** AGENTSPLIT_MAINTENANCE: answer 503 (maintenance.ts) and pause the hourly job. */
  readonly maintenance: boolean
  /**
   * RECEIPT_DOWNLOADS: `stream` sends each receipt image through the server;
   * `redirect` sends the reader to a presigned URL on the bucket's `origin`,
   * which the page's img-src then allows (receipt-routes.ts, headers.ts).
   */
  readonly receiptDownloads: { readonly mode: 'stream' } | { readonly mode: 'redirect'; readonly origin: string }
  /** OPENAI_APPS_CHALLENGE: plain-text token served at /.well-known/openai-apps-challenge for OpenAI domain verification; unset, that path answers 404. */
  readonly openaiAppsChallenge: string | undefined
  /**
   * REVIEWER_LOGIN_EMAIL and REVIEWER_LOGIN_PASSWORD_HASH: off-by-default
   * directory review sign-in. Undefined unless both variables are set and valid.
   */
  readonly reviewerLogin: ReviewerLoginSettings | undefined
}

export type DecoySettings = { directory: string; listen: string; reader: string }

export type ServerSettings = {
  readonly decoys: DecoySettings | undefined
  readonly app: AppSettings
  readonly databaseUrl: string
  readonly poolSize: number
  /** Set in the image, so each start applies new migrations before it takes requests. */
  readonly migrationsDir: string | undefined
  readonly s3: { readonly endpoint: string; readonly region: string; readonly bucket: string; readonly accessKeyId: string; readonly secretAccessKey: string }
  /** CLIENT_DIR: the client build, which the image sets; unset on the dev server (assets.ts). */
  readonly clientDir: string | undefined
  readonly host: string
  readonly port: number
}

type Env = Readonly<Record<string, string | undefined>>

/**
 * True for a PKCS #8 P-256 key, the kind that signs Apple's ES256 client secrets. The PEM label
 * matters too: Node parses a SEC1 "EC PRIVATE KEY", but jose's importPKCS8 (apple.ts) refuses it.
 */
function isAppleKey(pem: string): boolean {
  if (!pem.startsWith('-----BEGIN PRIVATE KEY-----')) return false
  try {
    const key = createPrivateKey({ key: pem, format: 'pem' })
    return key.asymmetricKeyType === 'ec' && key.asymmetricKeyDetails?.namedCurve === 'prime256v1'
  } catch {
    return false
  }
}

/**
 * The relay, or undefined when neither of its settings is set. Its URL must be
 * https://, a DNS name other than Apple's without a final dot, an optional port and an optional
 * slash: the server adds Apple's paths to its origin and sends the secret
 * there, and check-egress adds them to the text as written. The secret goes
 * into a header, so it must be printable ASCII without spaces.
 */
function readAppleRelay(optional: (name: string) => string | undefined): AppleRelay | undefined {
  const url = optional('APPLE_PROXY_URL')
  const secret = optional('APPLE_PROXY_SECRET')
  if (url === undefined && secret === undefined) return undefined
  if (url === undefined || secret === undefined) throw new Error('Set APPLE_PROXY_URL and APPLE_PROXY_SECRET, or unset both')
  const parsed = /^https:\/\/[a-z0-9.-]+(:\d{1,5})?\/?$/i.test(url) && URL.canParse(url) ? new URL(url) : undefined
  // A trailing dot would name Apple's host in another spelling.
  const origin = parsed !== undefined && !parsed.hostname.endsWith('.') && parsed.hostname !== APPLE_HOST ? parsed.origin : undefined
  if (origin === undefined) throw new Error('Set APPLE_PROXY_URL to the https origin of the relay, such as https://apple-relay.example')
  if (!/^[\x21-\x7e]{32,}$/.test(secret)) throw new Error('Set APPLE_PROXY_SECRET to at least 32 printable ASCII characters, without spaces')
  return { url: origin, secret }
}

/**
 * The Apple settings, or undefined when none is set. One set without the
 * others stops the start, so a half-done setup never hides the Apple button.
 * A settings file holds one line per value, so the key may write each line
 * break as the two characters \ and n. systemd keeps them only inside double
 * quotes, so the key must parse here, or the first Apple sign-in would fail.
 */
function readApple(optional: (name: string) => string | undefined): AppleSettings | undefined {
  const names = Object.values(APPLE_SETTINGS)
  const set = names.filter((name) => optional(name) !== undefined)
  const relay = readAppleRelay(optional)
  if (set.length === 0) {
    if (relay) throw new Error('Unset APPLE_PROXY_URL and APPLE_PROXY_SECRET, or set the Apple settings: the relay serves Sign in with Apple only')
    return undefined
  }
  const missing = names.filter((name) => optional(name) === undefined)
  if (missing.length > 0) throw new Error(`Set ${missing.join(', ')}, or unset ${set.join(', ')}: the Apple settings are all set or all unset`)
  const value = (key: keyof typeof APPLE_SETTINGS) => optional(APPLE_SETTINGS[key]) ?? ''
  const privateKey = value('privateKey').replaceAll('\\n', '\n')
  if (!isAppleKey(privateKey)) throw new Error('Set APPLE_PRIVATE_KEY to the PEM text of the Sign in with Apple key, in double quotes in a settings file')
  return { teamId: value('teamId'), keyId: value('keyId'), privateKey, servicesId: value('servicesId'), bundleId: value('bundleId'), ...(relay ? { relay } : {}) }
}

const optionalIn = (env: Env) => (name: string) => env[name]?.trim() || undefined

/**
 * Reads the off-by-default reviewer login settings. Fails closed to undefined
 * when either variable is unset or malformed so both reviewer routes return 404.
 * Never logs the email or password hash.
 */
function readReviewerLogin(optional: (name: string) => string | undefined): ReviewerLoginSettings | undefined {
  const rawEmail = optional('REVIEWER_LOGIN_EMAIL')
  const rawHash = optional('REVIEWER_LOGIN_PASSWORD_HASH')
  if (rawEmail === undefined && rawHash === undefined) return undefined
  if (rawEmail === undefined || rawHash === undefined) {
    console.warn('Reviewer sign-in disabled: set both REVIEWER_LOGIN_EMAIL and REVIEWER_LOGIN_PASSWORD_HASH, or unset both.')
    return undefined
  }
  const email = normalizeEmail(rawEmail)
  const passwordHash = parseReviewerPasswordHash(rawHash)
  if (!EMAIL.test(email) || passwordHash === null) {
    console.warn('Reviewer sign-in disabled: REVIEWER_LOGIN_EMAIL or REVIEWER_LOGIN_PASSWORD_HASH is malformed.')
    return undefined
  }
  return { email, passwordHash }
}

/**
 * Checks BETTER_AUTH_SECRET for the server and the operator commands alike.
 * Better Auth would encrypt with BETTER_AUTH_SECRETS instead, and the app's own
 * token code (stored-tokens.ts) uses BETTER_AUTH_SECRET.
 */
function checkedSecret(data: { secret: string; optional: (name: string) => string | undefined }) {
  if (data.secret.length < 32) throw new Error('Set BETTER_AUTH_SECRET to at least 32 characters')
  if (data.optional('BETTER_AUTH_SECRETS')) throw new Error('Unset BETTER_AUTH_SECRETS: the server encrypts stored tokens with BETTER_AUTH_SECRET')
  return data.secret
}

/**
 * What the operator commands read besides DATABASE_URL (main/admin.ts): the
 * auth secret, which decrypts the stored tokens, the Apple settings, which
 * revoke them, and optional S3 settings, which purge deleted receipts. Each
 * may be unset; the Apple settings need the secret.
 */
export function readOperatorSettings(env: Env): {
  readonly secret: string | undefined
  readonly apple: AppleSettings | undefined
  readonly s3: ServerSettings['s3'] | undefined
  readonly reviewerLoginEmail: string | undefined
} {
  const optional = optionalIn(env)
  const apple = readApple(optional)
  const secret = optional('BETTER_AUTH_SECRET')
  if (apple && !secret) throw new Error('Set BETTER_AUTH_SECRET: it decrypts the Apple tokens to revoke')
  const endpoint = optional('S3_UPLOAD_ENDPOINT')
  const accessKeyId = optional('S3_UPLOAD_KEY')
  const secretAccessKey = optional('S3_UPLOAD_SECRET')
  const s3 =
    endpoint && accessKeyId && secretAccessKey
      ? {
          endpoint,
          region: optional('S3_UPLOAD_REGION') ?? 'garage',
          bucket: optional('S3_UPLOAD_BUCKET') ?? 'agentsplit-receipts',
          accessKeyId,
          secretAccessKey,
        }
      : undefined
  const rawReviewerEmail = optional('REVIEWER_LOGIN_EMAIL')
  const reviewerLoginEmail = rawReviewerEmail && EMAIL.test(normalizeEmail(rawReviewerEmail)) ? normalizeEmail(rawReviewerEmail) : undefined
  return { secret: secret === undefined ? undefined : checkedSecret({ secret, optional }), apple, s3, reviewerLoginEmail }
}

function privateAddress(value: string) {
  return isIPv4(value) && /^100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\./.test(value)
}

export function decoySettings(env: Env): DecoySettings | undefined {
  const optional = optionalIn(env)
  if (optional('AGENTSPLIT_DECOYS') !== '1') return undefined
  const directory = optional('STATE_DIRECTORY') ?? ''
  const listen = optional('DECOY_LISTEN_IP') ?? ''
  const reader = optional('DECOY_READER_IP') ?? ''
  if (!isAbsolute(directory) || !privateAddress(listen) || !privateAddress(reader) || listen === reader) {
    console.error('Decoys disabled: check STATE_DIRECTORY, DECOY_LISTEN_IP and DECOY_READER_IP')
    return undefined
  }
  return { directory, listen, reader }
}

/** The settings in `env`. Throws on the first missing or malformed one. */
export function readSettings(env: Env): ServerSettings {
  const optional = optionalIn(env)
  const required = (name: string) => {
    const value = optional(name)
    if (!value) throw new Error(`Set ${name}`)
    return value
  }
  const whole = (name: string, fallback: number, what: string) => {
    const text = optional(name)
    if (text === undefined) return fallback
    if (!/^\d+$/.test(text)) throw new Error(`Set ${name} to a whole number of ${what}`)
    return Number(text)
  }
  /** On for true, yes, 1 or on, in any case. */
  const flag = (name: string) => /^(true|yes|1|on)$/i.test(optional(name) ?? '')

  const baseUrl = required('BASE_URL')
  if (!URL.canParse(baseUrl)) throw new Error('Set BASE_URL to the public URL of the app, such as https://agentsplit.example')
  const secret = checkedSecret({ secret: required('BETTER_AUTH_SECRET'), optional })
  const endpoint = required('S3_UPLOAD_ENDPOINT')
  // Streaming stays the default: it works when browsers cannot reach the storage, such as a Garage on an internal network.
  const downloads = optional('RECEIPT_DOWNLOADS') ?? 'stream'
  if (downloads !== 'stream' && downloads !== 'redirect') throw new Error('Set RECEIPT_DOWNLOADS to stream or redirect')
  if (downloads === 'redirect' && !URL.canParse(endpoint)) throw new Error('Set S3_UPLOAD_ENDPOINT to the URL of the S3 API, such as https://<account ID>.r2.cloudflarestorage.com')
  return {
    decoys: decoySettings(env),
    app: {
      baseUrl,
      secret,
      googleClientId: required('GOOGLE_CLIENT_ID'),
      googleClientSecret: required('GOOGLE_CLIENT_SECRET'),
      googleIosClientId: optional('GOOGLE_IOS_CLIENT_ID'),
      bootstrapEmail: optional('AUTH_BOOTSTRAP_EMAIL'),
      apple: readApple(optional),
      // Off in every deployment; only performance runs set it, as in the current app.
      perfInstrumentation: flag('PERF_INSTRUMENTATION'),
      maintenance: flag('AGENTSPLIT_MAINTENANCE'),
      // Path-style presigned URLs are on the endpoint's origin (s3.ts).
      receiptDownloads: downloads === 'redirect' ? { mode: 'redirect', origin: new URL(endpoint).origin } : { mode: 'stream' },
      openaiAppsChallenge: optional('OPENAI_APPS_CHALLENGE'),
      reviewerLogin: readReviewerLogin(optional),
    },
    databaseUrl: required('DATABASE_URL'),
    poolSize: whole('DATABASE_POOL_SIZE', 10, 'connections'),
    migrationsDir: optional('MIGRATIONS_DIR'),
    s3: {
      endpoint,
      region: optional('S3_UPLOAD_REGION') ?? 'garage',
      bucket: optional('S3_UPLOAD_BUCKET') ?? 'agentsplit-receipts',
      accessKeyId: required('S3_UPLOAD_KEY'),
      secretAccessKey: required('S3_UPLOAD_SECRET'),
    },
    clientDir: optional('CLIENT_DIR'),
    host: optional('HOST') ?? '0.0.0.0',
    port: whole('PORT', 3000, 'the port'),
  }
}
