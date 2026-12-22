// Native PDF receipt regression tests: browser upload, MCP upload/attach,
// safe serving in stream and redirect modes, ZIP export, and deletion.
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest'
import { LIMITS } from '~/shared/limits'
import { receiptDownloadPath } from '~/shared/paths'
import { testSettings } from '../kit/config'
import { mcpExpense } from '../kit/drafts'
import { id21 as id } from '../kit/ids'
import { png } from '../kit/images'
import { receiptUpload } from '../kit/upload'
import { FAKE_BUCKET_ORIGIN } from './fake-bucket'
import { BASE, startHarness, testApp, type Harness } from './harness'

const PDF = new TextEncoder().encode(
  '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n' +
    'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
    'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n186\n%%EOF\n',
) as Uint8Array<ArrayBuffer>

/** Reads stored (uncompressed) entries from a ZIP archive written by src/server/zip.ts. */
function zipEntries(zip: Uint8Array): { name: string; data: Uint8Array }[] {
  const view = new DataView(zip.buffer, zip.byteOffset, zip.byteLength)
  const decoder = new TextDecoder()
  const entries: { name: string; data: Uint8Array }[] = []
  let offset = 0
  while (offset + 30 <= zip.byteLength && view.getUint32(offset, true) === 0x04034b50) {
    const size = view.getUint32(offset + 18, true)
    const nameLen = view.getUint16(offset + 26, true)
    const extraLen = view.getUint16(offset + 28, true)
    const nameStart = offset + 30
    const dataStart = nameStart + nameLen + extraLen
    entries.push({ name: decoder.decode(zip.subarray(nameStart, nameStart + nameLen)), data: zip.subarray(dataStart, dataStart + size) })
    offset = dataStart + size
  }
  return entries
}

let h: Harness
let aliceKey: Record<string, string>
let aliceCookie: string
let bobCookie: string

const id21 = (n: number) => id('p', n)

beforeAll(async () => {
  h = await startHarness()
  aliceCookie = (await h.account('alice', { name: 'Alice' })).cookie
  bobCookie = (await h.account('bob', { name: 'Bob' })).cookie
  await h.group({ id: 'g1', name: 'Home', people: ['pa', 'pb'], members: [['alice', 'pa', 'admin'], ['bob', 'pb', 'member']] })
  await h.group({ id: 'g2', name: 'Trip', people: ['qa'], members: [['alice', 'qa', 'admin']] })
  aliceKey = { 'x-api-key': await h.apiKey('alice') }
})
afterAll(() => h.close())

const keyOf = (url: string) => url.slice(url.indexOf('/receipts/') + 1)

type Target = { uploadId: string; filename: string; method: string; url: string; headers: Record<string, string>; expiresAt: string }

describe('native PDF receipts', () => {
  it('uploads a PDF via POST /api/receipts, serves it safely, and deletes it', async () => {
    const upload = await h.fetch(await receiptUpload({ baseUrl: BASE, groupId: 'g1', file: PDF, type: 'application/pdf', cookie: aliceCookie }))
    expect(upload.status).toBe(200)
    const receipt = (await upload.json()) as { id: string; url: string; width: number; height: number }
    expect(receipt.url).toMatch(/^r2:\/\/agentsplit-receipts\/receipts\/[A-Za-z0-9_-]{21}\.pdf$/)
    expect(receipt.width).toBeGreaterThanOrEqual(1)
    expect(receipt.height).toBeGreaterThanOrEqual(1)
    expect(h.storage.objects.get(keyOf(receipt.url))?.contentType).toBe('application/pdf')

    const outsider = await h.account('outsider', { name: 'Outsider' })
    const endpoint = BASE + receiptDownloadPath({ groupId: 'g1', url: receipt.url, download: true })
    const calls = h.storage.calls.length
    expect((await h.fetch(new Request(endpoint))).status).toBe(401)
    expect((await h.fetch(new Request(endpoint, { headers: { cookie: outsider.cookie } }))).status).toBe(403)
    expect(h.storage.calls.slice(calls)).toEqual([])

    // Stream mode (app origin) serves PDFs with nosniff, sandbox CSP, and attachment disposition so PDF script cannot run in the app origin.
    const streamed = await h.fetch(new Request(`${BASE}${receiptDownloadPath({ groupId: 'g1', url: receipt.url })}`, { headers: { cookie: bobCookie } }))
    expect(streamed.status).toBe(200)
    expect(streamed.headers.get('content-type')).toBe('application/pdf')
    expect(streamed.headers.get('x-content-type-options')).toBe('nosniff')
    expect(streamed.headers.get('content-disposition')).toMatch(/^attachment\b/)
    expect(streamed.headers.get('content-security-policy')).toContain('sandbox')
    expect(streamed.headers.get('content-disposition')).toBe('attachment; filename="receipt.pdf"')
    expect(streamed.headers.get('content-security-policy')).toBe("default-src 'none'; sandbox; frame-ancestors 'none'")
    expect(streamed.headers.get('x-frame-options')).toBe('DENY')
    expect(streamed.headers.get('cache-control')).toBe('private, no-store')
    expect(new Uint8Array(await streamed.arrayBuffer())).toEqual(PDF)

    // Redirect mode (separate storage origin) presigns application/pdf inline by default and attachment on ?download=1.
    const redirectApp = testApp({ pool: h.pool, settings: testSettings({ receiptDownloads: { mode: 'redirect', origin: FAKE_BUCKET_ORIGIN } }), bucket: h.storage.bucket })
    const inlineRedirect = await redirectApp.fetch(new Request(`${BASE}${receiptDownloadPath({ groupId: 'g1', url: receipt.url })}`, { headers: { cookie: bobCookie } }))
    expect(inlineRedirect.status).toBe(307)
    const inlineUrl = new URL(inlineRedirect.headers.get('location') ?? '')
    expect(Object.fromEntries(inlineUrl.searchParams)).toMatchObject({
      'response-content-type': 'application/pdf',
      'response-content-disposition': 'inline',
    })

    // Conflicting image metadata on a .pdf key must never serve inline on the app origin or as an image.
    h.storage.objects.set(keyOf(receipt.url), { bytes: PDF, contentType: 'image/png' })
    const mismatchedStream = await h.fetch(new Request(`${BASE}${receiptDownloadPath({ groupId: 'g1', url: receipt.url })}`, { headers: { cookie: bobCookie } }))
    expect(mismatchedStream.status).toBe(200)
    expect(mismatchedStream.headers.get('content-type')).toBe('application/pdf')
    expect(mismatchedStream.headers.get('content-disposition')).toBe('attachment; filename="receipt.pdf"')

    h.storage.objects.set(keyOf(receipt.url), { bytes: PDF, contentType: 'text/html' })
    const downloadRedirect = await redirectApp.fetch(new Request(endpoint, { headers: { cookie: bobCookie } }))
    expect(downloadRedirect.status).toBe(307)
    const downloadUrl = new URL(downloadRedirect.headers.get('location') ?? '')
    expect(Object.fromEntries(downloadUrl.searchParams)).toMatchObject({
      'response-content-type': 'application/pdf',
    })
    expect(downloadUrl.searchParams.get('response-content-disposition')).toMatch(/^attachment\b/)
    expect(downloadUrl.searchParams.get('response-content-disposition')).toBe('attachment; filename="receipt.pdf"')

    const deleted = await h.mcp.ok({ name: 'delete_receipts', args: { receiptIds: [receipt.id] }, headers: aliceKey })
    expect(deleted).toMatchObject({ freedBytes: PDF.byteLength })
    const gone = await h.fetch(new Request(`${BASE}${receiptDownloadPath({ groupId: 'g1', url: receipt.url })}`, { headers: { cookie: bobCookie } }))
    expect(gone.status).toBe(410)
  })

  // The page's policy (connect-src 'self') stops the web preview from reading storage, so ?stream=1 must answer
  // on the app's origin. It must open no other way in: the same refusals, never inline, and no connection held during the transfer.
  it('streams a PDF for the web preview in redirect mode, with the same access checks and no database connection held', async () => {
    let connections = 0
    const heldAtStorage: number[] = []
    const app = testApp({
      pool: h.pool,
      settings: testSettings({ receiptDownloads: { mode: 'redirect', origin: FAKE_BUCKET_ORIGIN } }),
      connect: async () => {
        const client = await h.pool.connect()
        const release = client.release.bind(client)
        connections++
        client.release = (error?: Error | boolean) => {
          connections--
          client.release = release
          release(error)
        }
        return client
      },
      bucket: {
        ...h.storage.bucket,
        get: (key, options) => {
          heldAtStorage.push(connections)
          return h.storage.bucket.get(key, options)
        },
      },
    })
    const { cookie: ownerCookie } = await h.account('carol', { name: 'Carol' })
    const { cookie: memberCookie } = await h.account('dave', { name: 'Dave' })
    const stranger = await h.account('stranger', { name: 'Stranger' })
    await h.group({ id: 'g3', name: 'Office', people: ['ra', 'rb'], members: [['carol', 'ra', 'admin'], ['dave', 'rb', 'member']] })
    const uploaded = await h.fetch(await receiptUpload({ baseUrl: BASE, groupId: 'g3', file: PDF, type: 'application/pdf', cookie: ownerCookie }))
    const receipt = (await uploaded.json()) as { id: string; url: string }
    const path = receiptDownloadPath({ groupId: 'g3', url: receipt.url })
    const get = (query: string, cookie?: string) => app.fetch(new Request(`${BASE}${path}${query}`, cookie ? { headers: { cookie } } : {}))

    const calls = h.storage.calls.length
    expect((await get('&stream=1')).status).toBe(401)
    expect((await get('&stream=1', stranger.cookie)).status).toBe(403)
    expect(h.storage.calls.slice(calls)).toEqual([])

    // The stored type cannot turn the preview into a page or an image on the app's origin.
    for (const contentType of ['application/pdf', 'text/html', 'image/png']) {
      h.storage.objects.set(keyOf(receipt.url), { bytes: PDF, contentType })
      const preview = await get('&stream=1', memberCookie)
      expect(preview.status, contentType).toBe(200)
      expect(Object.fromEntries(preview.headers)).toMatchObject({
        'content-type': 'application/pdf',
        'content-disposition': 'attachment; filename="receipt.pdf"',
        'content-security-policy': "default-src 'none'; sandbox; frame-ancestors 'none'",
        'x-content-type-options': 'nosniff',
        'cache-control': 'private, no-store',
      })
      expect(preview.headers.get('location')).toBeNull()
      expect(new Uint8Array(await preview.arrayBuffer())).toEqual(PDF)
    }

    // Every other read still goes to storage, so its bytes do not leave the server.
    for (const query of ['', '&download=1', '&stream=0', '&stream=']) {
      const redirected = await get(query, memberCookie)
      expect(redirected.status, query).toBe(307)
      expect(redirected.headers.get('location'), query).toMatch(new RegExp(`^${FAKE_BUCKET_ORIGIN}/`))
    }
    const image = await h.fetch(await receiptUpload({ baseUrl: BASE, groupId: 'g3', file: png({ width: 30, height: 20 }), type: 'image/png', cookie: ownerCookie }))
    const { url: imageUrl } = (await image.json()) as { url: string }
    const imagePath = `${BASE}${receiptDownloadPath({ groupId: 'g3', url: imageUrl })}&stream=1`
    expect((await app.fetch(new Request(imagePath, { headers: { cookie: memberCookie } }))).status).toBe(307)
    expect(heldAtStorage.length).toBeGreaterThan(0)
    expect(heldAtStorage.every((held) => held === 0)).toBe(true)

    await h.mcp.ok({ name: 'delete_receipts', args: { receiptIds: [receipt.id] }, headers: { 'x-api-key': await h.apiKey('carol') } })
    const afterDelete = h.storage.calls.length
    expect((await get('&stream=1', memberCookie)).status).toBe(410)
    expect(h.storage.calls.slice(afterDelete)).toEqual([])
  })

  it('supports native PDF receipts end to end through MCP tools and ZIP export', async () => {
    const reference = await h.mcp.ok({ name: 'get_reference_data', args: {}, headers: aliceKey })
    expect((reference['attachments'] as { contentTypes: string[] }).contentTypes).toContain('application/pdf')

    const expenseId = id21(2)
    const created = await h.mcp.ok({
      name: 'create_expense',
      args: {
        groupId: 'g1',
        expenseId,
        expense: mcpExpense({ paidBy: 'pa', people: ['pa', 'pb'], title: 'Internet', amount: '60' }),
        uploads: [{ filename: 'invoice.pdf', contentType: 'application/pdf', bytes: PDF.byteLength }],
      },
      headers: aliceKey,
    })
    const [target] = created['uploads'] as Target[]
    if (!target) throw new Error('expected PDF upload target')
    expect(target.headers).toMatchObject({ 'Content-Type': 'application/pdf', 'Content-Length': String(PDF.byteLength) })

    const putResponse = await h.fetch(new Request(target.url, { method: 'PUT', headers: target.headers, body: PDF }))
    expect(putResponse.status).toBe(200)

    const attached = await h.mcp.ok({
      name: 'update_expense',
      args: { groupId: 'g1', expenseId, expectedRevision: 1, attachUploadIds: [target.uploadId] },
      headers: aliceKey,
    })
    expect(attached).toMatchObject({ revision: 2, uploads: [], uploadError: null })

    const read = await h.mcp.ok({ name: 'get_expense', args: { groupId: 'g1', expenseId }, headers: aliceKey })
    const [doc] = (read['expense'] as { documents: { url: string; width: number; height: number; downloadUrl: string }[] }).documents
    if (!doc) throw new Error('expected attached PDF document')
    expect(doc.url).toMatch(/\.pdf$/)
    expect(doc.width).toBeGreaterThanOrEqual(1)
    expect(doc.height).toBeGreaterThanOrEqual(1)

    const listed = await h.mcp.ok({ name: 'list_receipts', args: { groupId: 'g1' }, headers: aliceKey })
    const [owned] = listed['receipts'] as { receiptId: string; url: string; bytes: number }[]
    expect(owned).toMatchObject({ url: doc.url, bytes: PDF.byteLength })

    const downloaded = await h.fetch(new Request(doc.downloadUrl, { headers: aliceKey }))
    expect(downloaded.status).toBe(200)
    expect(downloaded.headers.get('content-type')).toBe('application/pdf')
    expect(new Uint8Array(await downloaded.arrayBuffer())).toEqual(PDF)

    const archiveResponse = await h.fetch(new Request(`${BASE}/groups/g1/expenses/export/receipts`, { headers: { cookie: aliceCookie } }))
    expect(archiveResponse.status).toBe(200)
    const entries = zipEntries(new Uint8Array(await archiveResponse.arrayBuffer()))
    const pdfEntry = entries.find((entry) => entry.name.endsWith('.pdf'))
    expect(pdfEntry?.data).toEqual(PDF)

    const deleted = await h.mcp.ok({ name: 'delete_receipts', args: { receiptIds: [owned!.receiptId] }, headers: aliceKey })
    expect(deleted).toMatchObject({ freedBytes: PDF.byteLength })
  })
})

/** Keep the object offsets intact and move the cross-reference table past the first storage read. */
function paddedPdf(padding: number) {
  const source = new TextDecoder().decode(PDF)
  const offset = source.indexOf('xref')
  const padded = source.slice(0, offset) + ' '.repeat(padding) + source.slice(offset)
  return new TextEncoder().encode(padded.replace(/startxref\n\d+/, 'startxref\n' + (offset + padding)))
}

async function stage(data: { index: number; file: Uint8Array; contentType: string }) {
  const expenseId = id21(data.index)
  const groupId = 'g2'
  const created = await h.mcp.ok({
    name: 'create_expense',
    args: {
      groupId,
      expenseId,
      expense: mcpExpense({ paidBy: 'qa', people: ['qa'], title: 'Transit', amount: '12' }),
      uploads: [{ filename: data.contentType === 'image/png' ? 'receipt.png' : 'receipt.pdf', contentType: data.contentType, bytes: data.file.length }],
    },
    headers: aliceKey,
  })
  const [target] = created['uploads'] as Target[]
  if (!target) throw new Error('expected upload target')
  const body = new ReadableStream<Uint8Array>({
    start(controller) {
      for (let offset = 0; offset < data.file.length; offset += 65536) controller.enqueue(data.file.subarray(offset, offset + 65536))
      controller.close()
    },
  })
  const init: RequestInit & { duplex: 'half' } = { method: 'PUT', headers: target.headers, body, duplex: 'half' }
  expect((await h.fetch(new Request(target.url, init))).status).toBe(200)
  return { name: 'update_expense', args: { groupId, expenseId, expectedRevision: 1, attachUploadIds: [target.uploadId] }, headers: aliceKey }
}

it('attaches a multi-chunk PDF using just its header and last 1024 bytes', async () => {
  const file = paddedPdf(300 * 1024)
  const attach = await stage({ index: 3, file, contentType: 'application/pdf' })
  const reads = vi.spyOn(h.storage.bucket, 'get')
  try {
    expect(await h.mcp.ok(attach)).toMatchObject({ revision: 2, uploadError: null })
    expect(reads.mock.calls.map(([, options]) => options?.range)).toEqual([
      { offset: 0, length: 256 * 1024 },
      { offset: file.length - 1024, length: 1024 },
    ])
  } finally {
    reads.mockRestore()
  }
})

it('refuses mismatched MCP targets and truncated PDFs without a new revision', async () => {
  // An end marker in the first read cannot stand in for the missing trailer.
  const truncated = paddedPdf(300 * 1024).slice(0, -6)
  truncated.set(new TextEncoder().encode('%%EOF\n'), 256 * 1024 - 6)
  const cases = [
    { index: 4, file: PDF, contentType: 'image/png' },
    { index: 5, file: png({ width: 30, height: 20 }), contentType: 'application/pdf' },
    { index: 6, file: truncated, contentType: 'application/pdf' },
  ]
  for (const entry of cases) {
    const attach = await stage(entry)
    expect(await h.mcp.failure(attach)).toMatchObject({ code: 'BAD_REQUEST', message: 'Receipts must be valid JPEG, PNG, or PDF files' })
    const read = await h.mcp.ok({ name: 'get_expense', args: { groupId: 'g2', expenseId: attach.args.expenseId }, headers: aliceKey })
    expect(read['expense']).toMatchObject({ revision: 1, documents: [] })
  }
})

it('rejects invalid and oversized PDF uploads before writing to storage', async () => {
  const invalid = [
    '',
    '%PDF-1.4',
    '%PDF-1.4\n%%EOF',
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF',
    '<html>receipt</html>',
    '<svg/>',
    'alert(1)',
  ].map((s) => new TextEncoder().encode(s))
  const calls = h.storage.calls.length
  for (const file of [...invalid, PDF.slice(0, -6), paddedPdf(LIMITS.receiptBytes)]) {
    const response = await h.fetch(await receiptUpload({ baseUrl: BASE, groupId: 'g2', file, type: 'application/pdf', cookie: aliceCookie }))
    expect(response.status).toBe(400)
    expect(await response.json()).toEqual({ error: 'Could not upload receipt. Use a JPEG, PNG, or PDF file up to 5 MiB.' })
  }
  expect(h.storage.calls.slice(calls)).toEqual([])
})
