import { Database } from 'bun:sqlite'
import { lstatSync, statSync } from 'node:fs'
import { isIP } from 'node:net'
import { isAbsolute, join } from 'node:path'

const paths = ['/.env', '/.git/config', '/.aws/credentials'] as const
const maxBytes = 16 * 1024 * 1024
const maxHits = 10_000
const retentionSeconds = 7 * 86400

export type DecoyHit = {
  readonly at: number
  readonly path: typeof paths[number]
  readonly source: string
  readonly agent: string
  readonly marker: boolean
  readonly authorization: boolean
  readonly cookies: boolean
  readonly query: boolean
  readonly body: boolean
  readonly capped: boolean
}

type Totals = {
  generation: string
  hits: number
  markers: number
  id: number | null
  at: number | null
  path: DecoyHit['path'] | null
}

function epochSeconds(at: number) {
  return Number.isSafeInteger(at) && at >= 0 && at <= 253402300799 // End of year 9999.
}

// Snapshot only the fields we store. Bind the same values we checked.
function parameters({ at, path, source, agent, marker, authorization, cookies, query, body, capped }: DecoyHit) {
  if (!epochSeconds(at) || !paths.includes(path)
    || typeof source !== 'string' || (source !== 'unknown' && (source.length > 45 || source.includes('%') || !isIP(source)))
    || typeof agent !== 'string' || agent.length > 200 || /[\p{Cc}\p{Cf}\p{Cs}\p{Zl}\p{Zp}]/u.test(agent)
    || ![marker, authorization, cookies, query, body, capped].every((flag) => typeof flag === 'boolean')) {
    throw new Error('Invalid decoy hit')
  }
  return Object.freeze({ at, path, source, agent, marker, authorization, cookies, query, body, capped })
}

function readTotals({ generation, hits, markers, id, at, path }: Totals) {
  if (typeof generation !== 'string' || !/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(generation)
    || !Number.isSafeInteger(hits) || hits < 0 || !Number.isSafeInteger(markers) || markers < 0 || markers > hits) {
    throw new Error('Invalid decoy totals')
  }
  if (markers === 0 && id === null && at === null && path === null) return { generation, hits, markers, latest: null }
  if (!markers || id === null || !Number.isSafeInteger(id) || id < markers || id > hits
    || at === null || !epochSeconds(at) || path === null || !paths.includes(path)) {
    throw new Error('Invalid decoy marker')
  }
  return { generation, hits, markers, latest: { id, at, path } }
}

function initialize(db: Database) {
  // SQLite resets the page limit on each connection. Avoid a separate, growing WAL.
  const size = db.query<{ page_size: number }, []>('PRAGMA page_size').get()
  if (!size) throw new Error('Missing page size')
  const pages = Math.floor(maxBytes / size.page_size)
  const limit = db.query<{ max_page_count: number }, []>(`PRAGMA max_page_count = ${pages}`).get()
  if (limit?.max_page_count !== pages) throw new Error('Decoy log exceeds size limit')
  db.run(`
    PRAGMA journal_mode = DELETE;
    PRAGMA secure_delete = ON;
    PRAGMA trusted_schema = OFF;
    CREATE TABLE IF NOT EXISTS hits (
      id INTEGER PRIMARY KEY, at INTEGER NOT NULL, path TEXT NOT NULL,
      source TEXT NOT NULL, source_status TEXT NOT NULL CHECK (source_status = 'unverified'),
      agent TEXT NOT NULL, marker INTEGER NOT NULL, authorization INTEGER NOT NULL,
      cookies INTEGER NOT NULL, query INTEGER NOT NULL, body INTEGER NOT NULL, capped INTEGER NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS hits_at ON hits(at);
    CREATE TABLE IF NOT EXISTS totals (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1), generation TEXT NOT NULL,
      hits INTEGER NOT NULL, markers INTEGER NOT NULL, id INTEGER, at INTEGER, path TEXT
    ) STRICT;
  `)
  db.run('INSERT INTO totals (singleton, generation, hits, markers) VALUES (1, ?, 0, 0) ON CONFLICT DO NOTHING', [crypto.randomUUID()])

  const totals = db.query<Totals, []>('SELECT generation, hits, markers, id, at, path FROM totals WHERE singleton = 1')
  const expire = db.query('DELETE FROM hits WHERE at <= unixepoch() - ?')
  const trim = db.query('DELETE FROM hits WHERE id <= (SELECT hits FROM totals) - ?')
  const insert = db.query(`
    INSERT INTO hits (id, at, path, source, source_status, agent, marker, authorization, cookies, query, body, capped)
    SELECT hits, $at, $path, $source, 'unverified', $agent, $marker, $authorization, $cookies, $query, $body, $capped
    FROM totals WHERE singleton = 1
  `)
  // The lifetime count is the next row id, even after every audit row expires.
  const increment = db.query('UPDATE totals SET hits = hits + 1 WHERE singleton = 1')
  const mark = db.query('UPDATE totals SET markers = markers + 1, id = hits, at = ?, path = ? WHERE singleton = 1')
  const write = db.transaction((hit: DecoyHit) => {
    if (increment.run().changes !== 1) throw new Error('Missing decoy totals')
    if (hit.marker) mark.run(hit.at, hit.path)
    insert.run(hit)
    expire.run(retentionSeconds)
    trim.run(maxHits)
  })

  function summary() {
    try {
      expire.run(retentionSeconds)
      const row = totals.get()
      if (!row) throw new Error('Missing decoy totals')
      return readTotals(row)
    } catch {
      throw new Error('Cannot read decoy log')
    }
  }
  summary()
  return {
    append(hit: DecoyHit): void {
      try {
        write.immediate(parameters(hit))
      } catch {
        throw new Error('Cannot append to decoy log')
      }
    },
    summary,
    close(): void {
      try {
        db.close(true)
      } catch {
        throw new Error('Cannot close decoy log')
      }
    },
  }
}

export function openDecoyLog(directory: string) {
  let db: Database | undefined
  try {
    const dir = statSync(directory)
    if (!isAbsolute(directory) || !dir.isDirectory() || (dir.mode & 0o077) !== 0) throw new Error('Expected private directory')
    const file = join(directory, 'decoy.sqlite')
    const existing = lstatSync(file, { throwIfNoEntry: false })
    if (existing && (!existing.isFile() || existing.nlink !== 1 || existing.size > maxBytes)) throw new Error('Invalid decoy file')
    db = new Database(file, { create: true, strict: true })
    return initialize(db)
  } catch {
    try {
      db?.close()
    } finally {
      throw new Error('Cannot open decoy log')
    }
  }
}
