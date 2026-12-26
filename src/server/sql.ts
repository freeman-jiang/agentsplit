// SQL helpers that belong to no one area.
import { sql, type SQL } from 'drizzle-orm'

/** A timestamp as ISO 8601 text in UTC, with milliseconds. */
export const iso = (column: SQL) => sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.MS"Z"')`

/** A timestamp as ISO 8601 text in UTC, with PostgreSQL's full microseconds, for a page cursor. */
export const isoMicro = (column: SQL) => sql`to_char(${column} AT TIME ZONE 'UTC', 'YYYY-MM-DD"T"HH24:MI:SS.US"Z"')`

// ILIKE must lowercase Unicode even in a database with the C locale.
const pattern = (value: string) => sql`${value}::text COLLATE pg_catalog.pg_unicode_fast`
const literal = (text: string) => text.replace(/[\\%_]/g, (c) => `\\${c}`)

/** Match text anywhere or as a whole value, with \, % and _ taken literally. */
export const escapeLike = (text: string) => pattern(`%${literal(text)}%`)
export const exactLike = (text: string) => pattern(literal(text))

/** A list of text values for `IN (...)`. */
export const textList = (values: readonly string[]) => sql.join(values.map((v) => sql`${v}`), sql`, `)
