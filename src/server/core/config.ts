// Every setting of the server process, read and checked once at start
// (server.ts). A missing or malformed setting stops the server with its name.
// DEPLOYMENT.md lists them.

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
}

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
}

export type ServerSettings = {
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

/** The settings in `env`. Throws on the first missing or malformed one. */
export function readSettings(env: Env): ServerSettings {
  const optional = (name: string) => env[name]?.trim() || undefined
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
  const secret = required('BETTER_AUTH_SECRET')
  if (secret.length < 32) throw new Error('Set BETTER_AUTH_SECRET to at least 32 characters')
  const endpoint = required('S3_UPLOAD_ENDPOINT')
  // Streaming stays the default: it works when browsers cannot reach the storage, such as a Garage on an internal network.
  const downloads = optional('RECEIPT_DOWNLOADS') ?? 'stream'
  if (downloads !== 'stream' && downloads !== 'redirect') throw new Error('Set RECEIPT_DOWNLOADS to stream or redirect')
  if (downloads === 'redirect' && !URL.canParse(endpoint)) throw new Error('Set S3_UPLOAD_ENDPOINT to the URL of the S3 API, such as https://<account ID>.r2.cloudflarestorage.com')
  return {
    app: {
      baseUrl,
      secret,
      googleClientId: required('GOOGLE_CLIENT_ID'),
      googleClientSecret: required('GOOGLE_CLIENT_SECRET'),
      googleIosClientId: optional('GOOGLE_IOS_CLIENT_ID'),
      bootstrapEmail: optional('AUTH_BOOTSTRAP_EMAIL'),
      // Off in every deployment; only performance runs set it, as in the current app.
      perfInstrumentation: flag('PERF_INSTRUMENTATION'),
      maintenance: flag('AGENTSPLIT_MAINTENANCE'),
      // Path-style presigned URLs are on the endpoint's origin (s3.ts).
      receiptDownloads: downloads === 'redirect' ? { mode: 'redirect', origin: new URL(endpoint).origin } : { mode: 'stream' },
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
