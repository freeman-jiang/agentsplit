import { Database } from 'bun:sqlite'
import assert from 'node:assert/strict'
import { chmodSync, mkdtempSync, rmSync, statSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { openDecoyLog, type DecoyHit } from '../src/server/main/decoy-log'

const directory = mkdtempSync(join(tmpdir(), 'decoy-log-'))
const file = join(directory, 'decoy.sqlite')
const at = Math.floor(Date.now() / 1000)
const hit: DecoyHit = Object.freeze({
  at, path: '/.env', source: '192.0.2.4', agent: "test's agent",
  marker: true, authorization: true, cookies: false, query: true, body: false, capped: true,
})

try {
  chmodSync(directory, 0o755)
  assert.throws(() => openDecoyLog(directory), { message: 'Cannot open decoy log' })
  chmodSync(directory, 0o700)
  const log = openDecoyLog(directory)
  const { generation } = log.summary()
  assert.match(generation, /^[a-f0-9-]{36}$/)
  assert.deepEqual(log.summary(), { generation, hits: 0, markers: 0, latest: null })
  for (const invalid of [
    { at: -1 }, { at: 1.5 }, { at: Date.now() }, { path: '/.env?private' },
    { source: '192.0.2.1, 192.0.2.2' }, { source: 'fe80::1%private' },
    { agent: 'x'.repeat(201) }, { agent: 'private\r\n' }, { cookies: 'private' },
  ]) {
    assert.throws(() => log.append({ ...hit, ...invalid } as DecoyHit), { message: 'Cannot append to decoy log' })
  }
  log.append(hit)
  log.close()

  const reopened = openDecoyLog(directory)
  const latest = { id: 1, at, path: hit.path }
  assert.deepEqual(reopened.summary(), { generation, hits: 1, markers: 1, latest })
  const db = new Database(file, { strict: true })
  assert.deepEqual(db.query('SELECT * FROM hits').get(), {
    id: 1, at, path: hit.path, source: hit.source, source_status: 'unverified', agent: hit.agent,
    marker: 1, authorization: 1, cookies: 0, query: 1, body: 0, capped: 1,
  })

  // A failed audit write must also roll back the counters and marker.
  db.run("CREATE TRIGGER reject BEFORE INSERT ON hits BEGIN SELECT raise(ABORT, 'private'); END")
  assert.throws(() => reopened.append(hit), { message: 'Cannot append to decoy log' })
  db.run('DROP TRIGGER reject')
  assert.deepEqual(reopened.summary(), { generation, hits: 1, markers: 1, latest })

  const ordinary: DecoyHit = { ...hit, path: '/.git/config', source: '2001:db8::2', agent: '界'.repeat(200), marker: false }
  for (let i = 0; i < 10_000; i++) reopened.append(ordinary)
  assert.deepEqual(db.query('SELECT count(*) AS n, min(id) AS first, max(id) AS last FROM hits').get(),
    { n: 10_000, first: 2, last: 10_001 })
  assert.ok(statSync(file).size <= 16 * 1024 * 1024)
  reopened.close()

  db.run('UPDATE hits SET at = ? WHERE id = 3', [at - 8 * 86400])
  const pruned = openDecoyLog(directory)
  assert.deepEqual(db.query('SELECT count(*) AS n FROM hits').get(), { n: 9999 })
  assert.deepEqual(pruned.summary(), { generation, hits: 10_001, markers: 1, latest })
  pruned.append({ ...hit, path: '/.aws/credentials', source: 'unknown' })
  assert.deepEqual(pruned.summary(), {
    generation, hits: 10_002, markers: 2, latest: { id: 10_002, at, path: '/.aws/credentials' },
  })
  // Force a write past the page limit on a fresh connection.
  db.run(`
    CREATE TABLE filler (data BLOB);
    CREATE TRIGGER overflow BEFORE INSERT ON hits BEGIN
      INSERT INTO filler VALUES (zeroblob(16777216));
    END;
  `)
  assert.throws(() => pruned.append(hit), { message: 'Cannot append to decoy log' })
  assert.equal(pruned.summary().hits, 10_002)
  assert.ok(statSync(file).size <= 16 * 1024 * 1024)
  db.run("UPDATE totals SET path = 'private'")
  assert.throws(() => pruned.summary(), { message: 'Cannot read decoy log' })
  pruned.close()
  db.close()
  console.log('Decoy log checks passed')
} finally {
  rmSync(directory, { recursive: true })
}
