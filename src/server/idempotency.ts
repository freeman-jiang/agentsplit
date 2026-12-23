// Idempotency keys: a write runs once per (principal, key).
import { and, eq, sql } from 'drizzle-orm'
import { idempotencyKeys } from '../../db/schema/app'
import { IDEMPOTENCY_KEY_LENGTH, Invalid } from '../shared/api'
import { LIMITS } from '../shared/limits'
import { myMemberships, type Principal } from './core/access'
import type { Db } from './core/db'
import { sha256Hex } from './core/ids'

/**
 * Days a used key is kept. A client retries a write within minutes, so a key
 * older than this is history that only takes disk. The hourly job removes
 * them (removeExpiredIdempotencyKeys).
 */
export const IDEMPOTENCY_KEY_DAYS = 7

/** The principal column of a key: a person on the web and each of their agent credentials keep separate keys. */
const idempotencyPrincipal = (principal: Principal) => `${principal.userId}:${principal.agentKeyId ?? 'web'}`

/** A used idempotency key: the hash of its request, and the stored result (any JSON value). */
export type StoredRequest = { readonly requestHash: string; readonly response: unknown }

/** The stored request of `key` as one JSON value, or NULL, for a statement that reads it with other rows. */
export const storedRequestJson = (data: { principal: Principal; key: string }) =>
  sql`(SELECT json_build_object('requestHash', k.request_hash, 'response', k.response) FROM idempotency_keys k
    WHERE k.principal = ${idempotencyPrincipal(data.principal)} AND k.key = ${data.key})`

/**
 * Runs a write once per (principal, key). A retry with the same request gets
 * the stored result; the same key with a different request is refused. A
 * write without a key (null) skips the lookup and the stored row: its revision
 * or its rules already refuse a second run, or its caller never retries.
 * `previous` is the lookup, when the caller already read it.
 */
export async function idempotent<A>(
  tx: Db,
  data: { principal: Principal; key: string | null; request: unknown; previous?: StoredRequest | null },
  write: () => Promise<A>,
): Promise<A> {
  if (data.key === null) return write()
  const principal = idempotencyPrincipal(data.principal)
  const requestHash = sha256Hex(JSON.stringify(data.request))
  const [previous] =
    data.previous === undefined
      ? await tx.select().from(idempotencyKeys).where(and(eq(idempotencyKeys.principal, principal), eq(idempotencyKeys.key, data.key)))
      : data.previous
        ? [data.previous]
        : []
  if (previous) {
    if (previous.requestHash !== requestHash) throw new Invalid({ message: 'This idempotency key was used for a different request', field: 'idempotencyKey' })
    return previous.response as A
  }
  const result = await write()
  await tx.insert(idempotencyKeys).values({ principal, key: data.key, requestHash, response: result as object })
  return result
}

/**
 * The key of a create that an agent sent without one: the request itself. So a
 * retry after a lost answer finds the first result, also from an agent that
 * knows nothing about keys. `repeats` says that it will.
 *
 * Two equal requests can also be two equal purchases. So a request repeats only
 * within LIMITS.repeatMinutes, unless it names the ID of what it creates
 * (`named`). What the first one made must still be as it was created, and the
 * caller's to see: after an edit or a delete, an equal request creates again.
 */
export async function requestKey(
  tx: Db,
  data: { principal: Principal; creates: 'expense' | 'group'; request: object; named: boolean },
): Promise<{ key: string; repeats: boolean }> {
  const principal = idempotencyPrincipal(data.principal)
  // Longer than a caller's key can be, so a caller never sends this one.
  const key = `request:${sha256Hex(JSON.stringify([data.creates, data.request]))}`.padEnd(IDEMPOTENCY_KEY_LENGTH.max + 1, '.')
  const stands =
    data.creates === 'group'
      ? sql`SELECT 1 FROM groups g JOIN ${myMemberships(data.principal.userId)} m ON m.group_id = g.id WHERE g.id = k.response->>'id' AND g.revision = 1`
      : // An ungrouped create stores expenseId, a grouped one the expense itself.
        sql`SELECT 1 FROM expenses e WHERE e.id = coalesce(k.response->>'expenseId', k.response->>'id') AND e.revision = 1 AND e.deleted_at IS NULL`
  const found = await tx.execute<{ repeats: boolean }>(sql`
    SELECT (${data.named} OR k.created_at > now() - make_interval(mins => ${LIMITS.repeatMinutes})) AND EXISTS (${stands}) AS repeats
    FROM idempotency_keys k WHERE k.principal = ${principal} AND k.key = ${key}`)
  const [first] = found.rows
  if (!first) return { key, repeats: false }
  // The key is free again, and the write stores its own result under it.
  if (!first.repeats) await tx.delete(idempotencyKeys).where(and(eq(idempotencyKeys.principal, principal), eq(idempotencyKeys.key, key)))
  return { key, repeats: first.repeats }
}

/** Deletes the keys used more than IDEMPOTENCY_KEY_DAYS ago. Runs from the hourly job; returns the number of rows deleted. */
export async function removeExpiredIdempotencyKeys(db: Db): Promise<number> {
  const result = await db.execute(sql`DELETE FROM idempotency_keys WHERE created_at < now() - make_interval(days => ${IDEMPOTENCY_KEY_DAYS})`)
  return result.rowCount ?? 0
}
