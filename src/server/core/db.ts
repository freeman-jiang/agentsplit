import { createTableRelationsHelpers, extractTablesRelationalConfig, sql, type ExtractTablesWithRelations, type RelationalSchemaConfig, type SQL } from 'drizzle-orm'
import { NodePgDatabase, NodePgSession } from 'drizzle-orm/node-postgres'
import { PgDialect } from 'drizzle-orm/pg-core'
import { Duration, Effect, Random, Result, Schedule } from 'effect'
import pg from 'pg'
import * as app from '../../../db/schema/app'
import * as auth from '../../../db/schema/auth'

export const schema = { ...app, ...auth }
export type Db = NodePgDatabase<typeof schema>

// Expense dates are calendar dates: keep DATE as text, never a local Date.
pg.types.setTypeParser(1082, (value: string) => value)

/** The schema's relational config, as drizzle() builds it from `schema`. */
const relational: RelationalSchemaConfig<ExtractTablesWithRelations<typeof schema>> = (() => {
  const tables = extractTablesRelationalConfig<ExtractTablesWithRelations<typeof schema>>(schema, createTableRelationsHelpers)
  return { fullSchema: schema, schema: tables.tables, tableNamesMap: tables.tableNamesMap }
})()
/** One dialect for the process: it caches the snake_case name of each column. */
const dialect = new PgDialect({ casing: 'snake_case' })

/**
 * What drizzle({ client, schema, casing: 'snake_case' }) returns, from the
 * relational config and the dialect above. drizzle() builds both again on
 * each call, by walking the whole schema: once per request, that was the
 * largest CPU cost of a request in the capacity profile (docs/CAPACITY.md).
 */
export const makeDb = (client: pg.Client | pg.PoolClient | pg.Pool): Db => new NodePgDatabase(dialect, new NodePgSession(client, dialect, relational), relational)

/** The app's advisory lock keys (the owner bootstrap takes one key, a quota decision two), one per kind of decision; no two may be equal. */
export const ADVISORY_LOCKS = { ownerBootstrap: 170031011, receiptQuota: 170031012, groupActivity: 170031013 } as const

/** Roll back before waiting for this advisory lock, then retry the whole write. */
export class BusyAdvisoryLock {
  constructor(readonly key: SQL) {}
}

/** Writes that conflict with a concurrent write (serialization failure or deadlock) are retried. */
const RETRYABLE = new Set(['40001', '40P01'])
/** The SQLSTATE of a failed statement, or undefined for anything else. */
export const sqlState = (error: unknown): string | undefined => {
  if (typeof error !== 'object' || error === null) return undefined
  const { code, cause } = error as { code?: unknown; cause?: unknown }
  // Drizzle wraps the driver's error, so the SQLSTATE is on its cause.
  return typeof code === 'string' ? code : sqlState(cause)
}
/** True for a write conflict with a concurrent write. The transaction rolled back, so nothing changed. */
export const retryable = (cause: unknown) => cause instanceof BusyAdvisoryLock || RETRYABLE.has(sqlState(cause) ?? '')

/** The attempts of one SERIALIZABLE transaction. */
const ATTEMPTS = 10
/**
 * The pause before retry `n` (0 for the first retry): a random time up to
 * 8 ms × 2^n, at most 320 ms ("full jitter"). Without a pause, the
 * transactions that collided start again together and collide again. The
 * pauses of all 9 retries add up to at most 1.5 s.
 */
const backoff = Schedule.exponential('8 millis').pipe(
  Schedule.modifyDelay(({ duration }) => Random.nextBetween(0, Math.min(320, Duration.toMillis(duration)))),
)

/** An interruption may cancel a pause, but must never detach an open transaction. */
export const retryTransaction = <A, E, R>(attempt: Effect.Effect<A, E, R>) =>
  Effect.retry(Effect.uninterruptible(attempt), { while: retryable, times: ATTEMPTS - 1, schedule: backoff })

/**
 * Runs `work` in one SERIALIZABLE transaction on `db`, in up to 10 attempts on
 * serialization failures, with a random pause before each retry. After the
 * last attempt the error goes to the caller (calls.ts answers it as busy).
 */
export function serializable<A>(db: Db, work: (tx: Db) => Promise<A>): Promise<A> {
  return serializableAttempts(db, () => work)
}

/** Start a fresh attempt before acquiring a connection. Even BEGIN can fail. */
export async function serializableAttempts<A>(db: Db, begin: () => (tx: Db) => Promise<A>): Promise<A> {
  const attempt = Effect.tryPromise({
    try: async () => {
      try {
        return await db.transaction(begin(), { isolationLevel: 'serializable' })
      } catch (cause) {
        // The rollback released all row locks. Wait in a separate statement so a long
        // batch cannot use up the retries, then take a fresh snapshot on the next attempt.
        if (cause instanceof BusyAdvisoryLock) await db.execute(sql`SELECT pg_advisory_xact_lock(${cause.key})`)
        throw cause
      }
    },
    catch: (cause) => cause,
  })
  // Keep the original driver or domain error at the Promise boundary.
  const result = await Effect.runPromise(Effect.result(retryTransaction(attempt)))
  if (Result.isFailure(result)) throw result.failure
  return result.success
}
