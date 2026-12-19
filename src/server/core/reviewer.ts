// Constants, password hashing and verification, and invitation containment
// rules for the off-by-default directory review sign-in account.
import { createHash, randomBytes, scryptSync, timingSafeEqual } from 'node:crypto'
import { EMAIL, normalizeEmail } from '../../shared/groups'
import { AUTH_PATH } from '../../shared/paths'

/** Off-by-default directory review sign-in page and POST endpoint (404 when unset). */
export const REVIEWER_SIGN_IN_PAGE_PATH = '/reviewer-sign-in'
export const REVIEWER_SIGN_IN_API_PATH = `${AUTH_PATH}/reviewer-sign-in`

/** Deterministic user ID of the one synthetic directory review account. */
export const REVIEWER_USER_ID = 'reviewer-demo-account'

/** Deterministic group ID of the seeded synthetic group for the review account. */
export const REVIEWER_DEMO_GROUP_ID = 'reviewer-demo-trip'

/** Display name of the synthetic directory review account. */
export const REVIEWER_DISPLAY_NAME = 'Demo Reviewer'

/** Maximum password length accepted for scrypt verification (UTF-8 bytes). */
const MAX_PASSWORD_BYTES = 1024

/** Strong OWASP-recommended scrypt parameters (32 MiB work memory). */
export const REVIEWER_SCRYPT = {
  N: 32_768,
  r: 8,
  p: 1,
  keylen: 64,
  maxmem: 64 * 1024 * 1024,
} as const

/** Format: scrypt$<saltHex (16..32 bytes)>$<hashHex (64 bytes)>. */
const HASH_PATTERN = /^scrypt\$([0-9a-f]{32,64})\$([0-9a-f]{128})$/

export type ParsedScryptHash = {
  readonly salt: Buffer
  readonly hash: Buffer
}

export type ReviewerLoginSettings = {
  readonly email: string
  readonly passwordHash: ParsedScryptHash
}

/** Fixed dummy target hashed on email mismatch so timing does not reveal email validity. */
const DUMMY_HASH: ParsedScryptHash = {
  salt: Buffer.alloc(16, 0x5a),
  hash: Buffer.alloc(REVIEWER_SCRYPT.keylen, 0xa5),
}

/** Parses `scrypt$<saltHex>$<hashHex>`, or returns null for any other string. */
export function parseReviewerPasswordHash(text: string): ParsedScryptHash | null {
  const match = HASH_PATTERN.exec(text)
  const saltHex = match?.[1]
  const hashHex = match?.[2]
  if (!saltHex || !hashHex || saltHex.length % 2 !== 0) return null
  return { salt: Buffer.from(saltHex, 'hex'), hash: Buffer.from(hashHex, 'hex') }
}

/** Hashes `password` with a random 16-byte salt into `scrypt$<saltHex>$<hashHex>`. */
export function hashReviewerPassword(password: string): string {
  const salt = randomBytes(16)
  const derived = scryptSync(password, salt, REVIEWER_SCRYPT.keylen, {
    N: REVIEWER_SCRYPT.N,
    r: REVIEWER_SCRYPT.r,
    p: REVIEWER_SCRYPT.p,
    maxmem: REVIEWER_SCRYPT.maxmem,
  })
  return `scrypt$${salt.toString('hex')}$${derived.toString('hex')}`
}

/** Constant-time equality over SHA-256 digests so string length does not leak. */
function constantTimeTextEqual(a: string, b: string): boolean {
  const digestA = createHash('sha256').update(a).digest()
  const digestB = createHash('sha256').update(b).digest()
  return timingSafeEqual(digestA, digestB)
}

/**
 * Verifies the submitted email and password against the configured reviewer
 * credentials. Always runs scrypt and timingSafeEqual (using a dummy target on
 * email mismatch or invalid password input) so timing never reveals email validity.
 */
export function verifyReviewerCredentials(data: {
  email: string
  password: string
  configured: ReviewerLoginSettings
}): boolean {
  const normalizedSubmitted = normalizeEmail(data.email)
  const emailValid = EMAIL.test(normalizedSubmitted)
  const emailMatches = emailValid && constantTimeTextEqual(normalizedSubmitted, data.configured.email)
  const passwordBytes = Buffer.byteLength(data.password, 'utf8')
  const passwordUsable = passwordBytes > 0 && passwordBytes <= MAX_PASSWORD_BYTES

  const target = emailMatches && passwordUsable ? data.configured.passwordHash : DUMMY_HASH
  const input = passwordUsable ? data.password : 'dummy-password'
  const derived = scryptSync(input, target.salt, REVIEWER_SCRYPT.keylen, {
    N: REVIEWER_SCRYPT.N,
    r: REVIEWER_SCRYPT.r,
    p: REVIEWER_SCRYPT.p,
    maxmem: REVIEWER_SCRYPT.maxmem,
  })
  const hashMatches = timingSafeEqual(derived, target.hash)
  return emailMatches && passwordUsable && hashMatches
}

const ALLOWED_INVITE_DOMAINS: ReadonlySet<string> = new Set(['@example.com', '@agentsplit.test'])

/** True when the reviewer account may invite `email` (strictly @example.com or @agentsplit.test). */
export function isReviewerInviteEmailAllowed(email: string): boolean {
  const normalized = normalizeEmail(email)
  if (!EMAIL.test(normalized)) return false
  const at = normalized.lastIndexOf('@')
  if (at <= 0 || normalized.indexOf('@') !== at) return false
  return ALLOWED_INVITE_DOMAINS.has(normalized.slice(at))
}
