// Bounds for JSON/CSV exports and receipt ZIP downloads: paginated export queries
// (no single giant json_agg row), export and archive size caps, concurrency caps,
// and per-user rate limits across HTTP exports, MCP export_group and receipt ZIPs.
import type { QueryConfig } from 'pg'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { receipts } from '../../db/schema/app'
import { makeDb } from '~/server/core/db'
import { createDownloadLimiter } from '~/server/download-limits'
import { exportCsv, exportJson, EXPORTS } from '~/server/export'
import { createExpense, patchExpense } from '~/server/ledger'
import { downloadReceiptArchive } from '~/server/receipt-routes'
import { receiptUrl } from '~/server/receipts'
import { receiptArchive } from '~/server/storage'
import { draft } from '../kit/drafts'
import { counter } from '../kit/ids'
import { png } from '../kit/images'
import { mcpClient } from '../kit/mcp'
import { principal } from '../kit/people'
import { receiptUpload } from '../kit/upload'
import { BASE, startHarness, testApp, type Harness } from './harness'

let h: Harness
let aliceCookie = ''
let bobCookie = ''
let carolCookie = ''
let aliceKey = ''
const key = counter('key-exp-bounds')

beforeAll(async () => {
  h = await startHarness()
  aliceCookie = (await h.account('alice', { name: 'Alice' })).cookie
  bobCookie = (await h.account('bob', { name: 'Bob' })).cookie
  carolCookie = (await h.account('carol', { name: 'Carol' })).cookie
  aliceKey = await h.apiKey('alice')
  await h.group({
    id: 'g-exp',
    name: 'Export Bounds',
    people: ['pa', 'pb', 'pc'],
    members: [
      ['alice', 'pa', 'admin'],
      ['bob', 'pb', 'member'],
      ['carol', 'pc', 'member'],
    ],
  })
  for (let i = 1; i <= 5; i++) {
    await h.tx((db) =>
      createExpense(db, {
        principal: principal('alice', { name: 'Alice' }),
        groupId: 'g-exp',
        expenseId: `exp-bounds-${String(i).padStart(2, '0')}`,
        idempotencyKey: key(),
        expense: draft({
          payer: 'pa',
          people: ['pa', 'pb', 'pc'],
          title: `Expense ${i}`,
          expenseDate: `2026-04-0${i}`,
          amount: `${i * 10}.00`,
          notes: `Calculation details for expense ${i}`,
        }),
      }),
    )
  }
})
afterAll(() => h.close())

describe('export pagination and size bounds', () => {
  it.each(['csv', 'json'] as const)('exports one snapshot to %s when an edit moves a row past the page cursor', async (format) => {
    const groupId = `g-move-${format}`
    const payer = `payer-${format}`
    const expenseId = `expense-${format}`
    const scope = { principal: principal('alice'), groupId }
    await h.group({ id: groupId, people: [payer], members: [['alice', payer, 'admin']] })
    const expense = draft({ payer, people: [payer], expenseDate: '2026-04-01' })
    await h.tx((db) => createExpense(db, { ...scope, expenseId, idempotencyKey: key(), expense }))
    const before = await h.withDb((db) => EXPORTS[format](db, scope))

    // Commit the edit on a second connection after the first page has been read.
    const client = await h.pool.connect()
    const query = client.query.bind(client)
    let moved = false
    client.query = (async (config: QueryConfig, values: string[]) => {
      const result = await query(config, values)
      if (!moved && result.fields.some((f) => f.name === 'cursor_date')) {
        await h.tx((db) => patchExpense(db, { ...scope, expenseId, expectedRevision: 1, patch: { expenseDate: '2026-04-02' } }))
        moved = true
      }
      return result
    }) as typeof client.query
    try {
      const file = await EXPORTS[format](makeDb(client), { ...scope, batchSize: 1 })
      expect(moved).toBe(true)
      expect(file.content).toBe(before.content)
    } finally {
      client.release(true)
    }
  })

  it('produces identical JSON and CSV across small paginated batches as in one batch', async () => {
    const p = principal('alice', { name: 'Alice' })
    const jsonWhole = await h.withDb((db) => exportJson(db, { principal: p, groupId: 'g-exp', batchSize: 500 }))
    const jsonPaged = await h.withDb((db) => exportJson(db, { principal: p, groupId: 'g-exp', batchSize: 2 }))
    expect(jsonPaged.content).toBe(jsonWhole.content)

    const parsed = JSON.parse(jsonPaged.content) as { expenses: { id: string }[]; activities: { id: string }[] }
    expect(parsed.expenses.map((e) => e.id)).toEqual(['exp-bounds-01', 'exp-bounds-02', 'exp-bounds-03', 'exp-bounds-04', 'exp-bounds-05'])
    expect(parsed.activities.length).toBeGreaterThanOrEqual(6)

    const csvWhole = await h.withDb((db) => exportCsv(db, { principal: p, groupId: 'g-exp', batchSize: 500 }))
    const csvPaged = await h.withDb((db) => exportCsv(db, { principal: p, groupId: 'g-exp', batchSize: 2 }))
    expect(csvPaged.content).toBe(csvWhole.content)
  })

  it('refuses JSON and CSV exports that exceed maxBytes with Invalid.precondition', async () => {
    const p = principal('alice', { name: 'Alice' })
    await expect(h.withDb((db) => exportJson(db, { principal: p, groupId: 'g-exp', maxBytes: 256, batchSize: 2 }))).rejects.toMatchObject({
      _tag: 'Invalid',
      reason: 'precondition',
    })
    await expect(h.withDb((db) => exportCsv(db, { principal: p, groupId: 'g-exp', maxBytes: 128, batchSize: 2 }))).rejects.toMatchObject({
      _tag: 'Invalid',
      reason: 'precondition',
    })
  })
})

describe('export rate limits across HTTP and MCP', () => {
  it('rate-limits repeated exports per user and resets after the window', async () => {
    let clock = 1_000_000
    const downloads = createDownloadLimiter({
      now: () => clock,
      policies: { export: { maxConcurrent: 2, maxPerUserConcurrent: 1, maxPerWindow: 2, windowMs: 60_000 } },
    })
    const app = testApp({ pool: h.pool, bucket: h.storage.bucket, downloads })

    const getJson = (cookie: string) => app.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/json`, { headers: { cookie } }))
    expect((await getJson(aliceCookie)).status).toBe(200)
    expect((await getJson(aliceCookie)).status).toBe(200)

    const limited = await getJson(aliceCookie)
    expect(limited.status).toBe(429)
    expect(Number(limited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

    // MCP export_group shares the same per-user export budget.
    const mcp = mcpClient({ baseUrl: BASE, send: (req) => app.fetch(req) })
    const failed = await mcp.failure({ name: 'export_group', args: { groupId: 'g-exp', format: 'json' }, headers: { 'x-api-key': aliceKey } })
    expect(failed.code).toBe('TOO_MANY_REQUESTS')

    // Another user has their own window budget, and unauthenticated requests still get 401.
    expect((await getJson(bobCookie)).status).toBe(200)
    expect((await app.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/json`))).status).toBe(401)

    // Advancing the clock past the window admits Alice again.
    clock += 61_000
    expect((await getJson(aliceCookie)).status).toBe(200)
  })
})

describe('receipt ZIP bounds and concurrency limits', () => {
  // The size checks need three receipts. The concurrency check holds a storage read open.
  beforeAll(async () => {
    for (let i = 0; i < 3; i++) {
      const uploaded = await h.fetch(await receiptUpload({ baseUrl: BASE, groupId: 'g-exp', file: png({ width: 40, height: 30, bytes: 1024 }), cookie: aliceCookie }))
      expect(uploaded.status).toBe(200)
    }
  })

  it('refuses receipt archives over maxEntries or maxBytes before touching storage', async () => {
    const p = principal('alice', { name: 'Alice' })
    await expect(h.withDb((db) => receiptArchive(db, { principal: p, groupId: 'g-exp', maxEntries: 2 }))).rejects.toMatchObject({
      _tag: 'Invalid',
      reason: 'precondition',
    })
    await expect(h.withDb((db) => receiptArchive(db, { principal: p, groupId: 'g-exp', maxBytes: 1500 }))).rejects.toMatchObject({
      _tag: 'Invalid',
      reason: 'precondition',
    })
  })

  it('bounds concurrent and repeated receipt ZIP downloads and releases leases on cancel or finish', async () => {
    let clock = 2_000_000
    const downloads = createDownloadLimiter({
      now: () => clock,
      policies: { archive: { maxConcurrent: 2, maxPerUserConcurrent: 1, maxPerWindow: 2, windowMs: 60_000 } },
    })

    // Pause every storage read on a gate so we can deterministically hold streams open mid-flight.
    const gates: (() => void)[] = []
    let startedReads = 0
    const gatedBucket = {
      ...h.storage.bucket,
      async get(objectKey: string, options?: { range: { offset: number; length: number } }) {
        startedReads += 1
        await new Promise<void>((resolve) => {
          gates.push(resolve)
        })
        return h.storage.bucket.get(objectKey, options)
      },
    }
    const app = testApp({ pool: h.pool, bucket: gatedBucket, downloads })
    const startZip = (cookie: string) => app.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/receipts`, { headers: { cookie } }))

    const aliceRes = await startZip(aliceCookie)
    expect(aliceRes.status).toBe(200)
    const aliceReader = aliceRes.body!.getReader()
    const aliceFirstChunk = aliceReader.read()

    // While Alice's stream is open, a second concurrent ZIP by Alice gets 429.
    const aliceSecond = await startZip(aliceCookie)
    expect(aliceSecond.status).toBe(429)
    expect(Number(aliceSecond.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

    // Bob takes the 2nd global slot; Carol is refused with 503 while both slots are held.
    const bobRes = await startZip(bobCookie)
    expect(bobRes.status).toBe(200)
    const bobReader = bobRes.body!.getReader()
    const bobFirstChunk = bobReader.read()

    const carolBusy = await startZip(carolCookie)
    expect(carolBusy.status).toBe(503)
    expect(Number(carolBusy.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

    // Release gates and finish Alice's stream; cancel Bob's stream mid-flight.
    while (gates.length) gates.shift()?.()
    await aliceFirstChunk
    await bobFirstChunk
    await bobReader.cancel()
    // Drain Alice's remaining chunks.
    for (;;) {
      while (gates.length) gates.shift()?.()
      const next = await aliceReader.read()
      if (next.done) break
    }
    expect(startedReads).toBeGreaterThan(0)

    // Both leases are released: Carol can now download (using an ungated bucket on the same limiter).
    const fastApp = testApp({ pool: h.pool, bucket: h.storage.bucket, downloads })
    const carolOk = await fastApp.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/receipts`, { headers: { cookie: carolCookie } }))
    expect(carolOk.status).toBe(200)
    await carolOk.arrayBuffer()

    // Alice uses her 2nd allowed ZIP in the window, then her 3rd is rate-limited with 429.
    const aliceOk2 = await fastApp.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/receipts`, { headers: { cookie: aliceCookie } }))
    expect(aliceOk2.status).toBe(200)
    await aliceOk2.arrayBuffer()

    const aliceRateLimited = await fastApp.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/receipts`, { headers: { cookie: aliceCookie } }))
    expect(aliceRateLimited.status).toBe(429)
    expect(Number(aliceRateLimited.headers.get('retry-after'))).toBeGreaterThanOrEqual(1)

    // After the window elapses, Alice is admitted again.
    clock += 61_000
    const aliceAfterWindow = await fastApp.fetch(new Request(`${BASE}/groups/g-exp/expenses/export/receipts`, { headers: { cookie: aliceCookie } }))
    expect(aliceAfterWindow.status).toBe(200)
    await aliceAfterWindow.arrayBuffer()
  })

  it('keeps the ZIP valid and stops before exceeding maxBytes when DB bytes are 0 (legacy rows)', async () => {
    await h.group({ id: 'g-legacy', name: 'Legacy Receipts', people: ['la'], members: [['alice', 'la', 'admin']] })
    const image = png({ width: 40, height: 30, bytes: 1024 })
    for (let i = 1; i <= 3; i++) {
      const objectKey = `receipts/legacy-bound-${i}.png`
      h.storage.objects.set(objectKey, { bytes: image, contentType: 'image/png' })
      await h.withDb((db) =>
        db.insert(receipts).values({ id: `r-legacy-${i}`, groupId: 'g-legacy', url: receiptUrl(objectKey), createdBy: null, bytes: 0 }),
      )
    }
    const response = await downloadReceiptArchive({
      withDb: h.withDb,
      bucket: h.storage.bucket,
      group: 'g-legacy',
      readerOf: async () => ({ principal: principal('alice', { name: 'Alice' }) }),
      maxBytes: 1500,
    })
    expect(response.status).toBe(200)
    const zip = new Uint8Array(await response.arrayBuffer())
    // Valid end-of-central-directory record, with only 1 receipt (1024 B) + MISSING.txt (2 entries total).
    const end = new DataView(zip.buffer, zip.length - 22)
    expect({ signature: end.getUint32(0, true), entries: end.getUint16(10, true) }).toEqual({ signature: 0x06054b50, entries: 2 })
    expect(new TextDecoder().decode(zip)).toContain('MISSING.txt')
    expect(new TextDecoder().decode(zip)).toContain('download size limit')
  })
})
