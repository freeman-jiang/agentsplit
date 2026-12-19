// Hashes a reviewer password from stdin into the scrypt$<saltHex>$<hashHex>
// format expected by REVIEWER_LOGIN_PASSWORD_HASH. Never accepts the password
// as a command-line argument so it stays out of shell history and process lists.
//
// Usage:
//   printf '%s' "$PASSWORD" | bun scripts/hash-reviewer-password.ts
import { hashReviewerPassword } from '../src/server/core/reviewer'

if (process.argv.length > 2) {
  console.error('Refusing arguments: pass the password on stdin only.')
  console.error('Usage: printf "%s" "$PASSWORD" | bun scripts/hash-reviewer-password.ts')
  process.exit(2)
}

const raw = await new Response(Bun.stdin.stream()).text()
const password = raw.replace(/[\r\n]+$/, '')
const bytes = Buffer.byteLength(password, 'utf8')
if (bytes < 12) {
  console.error('Password must be at least 12 bytes.')
  process.exit(1)
}
if (bytes > 1024) {
  console.error('Password must be at most 1024 bytes.')
  process.exit(1)
}

console.log(hashReviewerPassword(password))
