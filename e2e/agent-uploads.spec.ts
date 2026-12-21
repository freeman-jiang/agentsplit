// Receipt uploads against the built server and a real Garage: an agent's PUT
// body streams into the bucket, and update_expense reads the image header back
// from it; a member's browser upload is stored and served back, also to an
// <img> on the app's page. The database tests cover the refusals.
import { expect, test } from '@playwright/test'
import { randomId } from '../src/shared/ids'
import { png } from '../test/kit/images'
import { mcpClient } from '../test/kit/mcp'
import { addExpense, agentKey, draft, seedHousehold } from './fixtures'

const PNG = Buffer.from(png({ width: 1, height: 1 }))
/** A whole 1 × 1 PNG: PNG is only a header, which a browser cannot draw. */
const WHOLE_PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkYPhfDwAChwGA60e6kgAAAABJRU5ErkJggg==', 'base64')
const PDF = Buffer.from(
  '%PDF-1.4\n' +
    '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
    '2 0 obj\n<< /Type /Pages /Kids [3 0 R] /Count 1 >>\nendobj\n' +
    '3 0 obj\n<< /Type /Page /Parent 2 0 R /MediaBox [0 0 612 792] >>\nendobj\n' +
    'xref\n0 4\n0000000000 65535 f \n0000000009 00000 n \n0000000058 00000 n \n0000000115 00000 n \n' +
    'trailer\n<< /Size 4 /Root 1 0 R >>\nstartxref\n186\n%%EOF\n',
)

type Target = { uploadId: string; url: string; method: string; headers: Record<string, string> }

test('an agent uploads a receipt to its target, attaches it, and downloads it with its key (P-TOOL-UPDATEEXP-11, 14, P-TOOL-GETEXP-06)', async ({ context, request, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  const key = await agentKey(household.owner.userId, baseURL ?? '')
  // The agent's own HTTP client, over the network to the built server.
  const mcp = mcpClient({ baseUrl: baseURL ?? '', send: (r) => fetch(r) })
  const call = (data: { name: string; args: object }) => mcp.ok({ ...data, headers: { 'x-api-key': key } })
  const expenseId = randomId()
  await addExpense(household, expenseId, draft(household, { title: 'Hardware store', amount: '42.00', date: '2026-11-01' }))

  const requested = await call({
    name: 'update_expense',
    args: { groupId: household.groupId, expenseId, expectedRevision: 1, uploads: [{ filename: 'receipt.png', contentType: 'image/png', bytes: PNG.length }] },
  })
  expect(requested['revision']).toBe(1)
  const [target] = requested['uploads'] as Target[]
  if (!target) throw new Error('no upload target')
  expect(target.url.startsWith(`${baseURL}/api/receipt-uploads/`)).toBe(true)

  // The agent's PUT: only the target's headers, no API key.
  const put = await request.put(target.url, { headers: target.headers, data: PNG })
  expect(put.status()).toBe(200)
  expect((await request.put(target.url, { headers: target.headers, data: PNG })).status()).toBe(403)

  const attached = await call({ name: 'update_expense', args: { groupId: household.groupId, expenseId, expectedRevision: 1, attachUploadIds: [target.uploadId] } })
  expect(attached['revision']).toBe(2)

  const read = await call({ name: 'get_expense', args: { groupId: household.groupId, expenseId } })
  const [document] = (read['expense'] as { documents: { width: number; height: number; downloadUrl: string }[] }).documents
  expect(document).toMatchObject({ width: 1, height: 1 })
  // The request fixture has no session cookie: only the agent's key authorizes the download.
  const download = await request.get(document?.downloadUrl ?? '', { headers: { 'x-api-key': key } })
  expect(download.status()).toBe(200)
  expect(download.headers()['content-type']).toBe('image/png')
  expect(Buffer.from(await download.body()).equals(PNG)).toBe(true)
})

test('a member uploads a receipt from the browser and downloads it (P-RECEIPT-07)', async ({ context, page, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  // context.request sends the browser's session cookie.
  const upload = await context.request.post('/api/receipts', {
    headers: { origin: baseURL ?? '' },
    multipart: { groupId: household.groupId, file: { name: 'receipt.png', mimeType: 'image/png', buffer: WHOLE_PNG } },
  })
  expect(upload.status()).toBe(200)
  const stored = (await upload.json()) as { url: string; width: number; height: number }
  expect(stored).toMatchObject({ width: 1, height: 1 })
  const path = `/api/receipts?${new URLSearchParams({ groupId: household.groupId, url: stored.url })}`
  const download = await context.request.get(path)
  expect(download.status()).toBe(200)
  expect(download.headers()['content-type']).toBe('image/png')
  expect(Buffer.from(await download.body()).equals(WHOLE_PNG)).toBe(true)
  // With RECEIPT_DOWNLOADS=redirect the image comes from Garage's origin, which the page's policy must allow.
  await page.goto('/')
  const width = await page.evaluate(
    (src) =>
      new Promise<number>((resolve) => {
        const image = new Image()
        image.onload = () => resolve(image.naturalWidth)
        image.onerror = () => resolve(0)
        image.src = src
      }),
    path,
  )
  expect(width).toBe(1)
})

test('a member uploads, opens, downloads, and deletes a native PDF receipt in the browser', async ({ context, page, baseURL }) => {
  const consoleErrors: string[] = []
  page.on('console', (msg) => {
    if (msg.type() === 'error') consoleErrors.push(msg.text())
  })
  page.on('pageerror', (err) => consoleErrors.push(err.message))

  const household = await seedHousehold(context, baseURL ?? '')
  const expenseId = `${household.groupId}-invoice`
  await addExpense(household, expenseId, draft(household, { title: 'Utility bill', amount: '95.00', date: '2026-11-04' }))

  await page.goto(`/${household.slug}/expenses/${expenseId}/edit`)
  const fileInput = page.locator('input[type="file"][aria-label="Attach receipt"]')
  await expect(fileInput).toHaveAttribute('accept', /application\/pdf/)
  await fileInput.setInputFiles({ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: PDF })

  const pdfTile = page.getByRole('button', { name: 'Open PDF receipt 1' })
  await expect(pdfTile).toBeVisible()
  await expect(pdfTile).toContainText('PDF')
  expect(await pdfTile.locator('img').count()).toBe(0)

  await pdfTile.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByRole('heading', { name: 'PDF receipt' })).toBeVisible()
  expect(await dialog.locator('img').count()).toBe(0)

  const openHref = await dialog.getByRole('link', { name: 'Open PDF' }).getAttribute('href')
  const downloadHref = await dialog.getByRole('link', { name: 'Download PDF' }).getAttribute('href')
  expect(openHref).toBeTruthy()
  expect(downloadHref).toContain('download=1')

  const inlineRes = await context.request.get(openHref ?? '')
  expect(inlineRes.status()).toBe(200)
  expect(inlineRes.headers()['content-type']).toBe('application/pdf')
  expect(inlineRes.headers()['content-disposition']).toBe('inline')
  expect(Buffer.from(await inlineRes.body()).equals(PDF)).toBe(true)

  const attachRes = await context.request.get(downloadHref ?? '')
  expect(attachRes.status()).toBe(200)
  expect(attachRes.headers()['content-type']).toBe('application/pdf')
  expect(attachRes.headers()['content-disposition']).toBe('attachment; filename="receipt.pdf"')
  expect(Buffer.from(await attachRes.body()).equals(PDF)).toBe(true)

  await dialog.getByRole('button', { name: 'Close' }).first().click()
  await page.getByRole('button', { name: 'Save changes' }).click()
  await expect(page).toHaveURL(new RegExp(`/${household.slug}/expenses$`))

  // Reopen the expense and check the activity log shows the PDF revision link.
  await page.getByText('Utility bill').click()
  await expect(page.getByRole('button', { name: 'Open PDF receipt 1' })).toBeVisible()
  await page.getByTestId('expense-log').locator('summary').first().click()
  const latestRevision = page.getByTestId('revision').first()
  await latestRevision.locator('summary').click()
  await expect(latestRevision.getByRole('link', { name: 'Open receipt 1 (PDF)' })).toBeVisible()

  // Settings -> Storage and limits shows the PDF badge and permanently deletes the PDF receipt.
  await page.goto('/settings')
  const receiptRow = page.locator('li', { hasText: 'Utility bill' })
  await expect(receiptRow).toContainText('PDF')
  await expect(receiptRow.getByRole('link', { name: 'Download' })).toBeVisible()
  await receiptRow.getByRole('button', { name: 'Delete' }).click()
  await page.getByRole('dialog').getByRole('button', { name: 'Delete' }).click()
  await expect(page.getByText('No receipts.')).toBeVisible()
  expect((await context.request.get(openHref ?? '')).status()).toBe(410)
  expect(consoleErrors).toEqual([])
})

test('batch PDF upload defers the retry toast until the batch completes and retries cleanly', async ({ context, page, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  const expenseId = `${household.groupId}-batch`
  await addExpense(household, expenseId, draft(household, { title: 'Office supplies', amount: '35.00', date: '2026-11-05' }))

  const PDF_A = PDF
  const PDF_B = Buffer.from(
    '%PDF-1.4\n% second receipt\n' +
      '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n' +
      '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n' +
      'xref\n0 3\n0000000000 65535 f \n0000000026 00000 n \n0000000075 00000 n \n' +
      'trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n128\n%%EOF\n',
  )

  const uploadedNames: string[] = []
  let releaseSecond!: () => void
  const secondStarted = new Promise<void>((resolve) => {
    void page.route('**/api/receipts', async (route) => {
      if (route.request().method() !== 'POST') return route.continue()
      const body = route.request().postData() ?? ''
      const match = /filename="([^"]+)"/.exec(body)
      uploadedNames.push(match?.[1] ?? 'unknown')
      if (uploadedNames.length === 1) {
        return route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ error: 'Temporary outage' }) })
      }
      if (uploadedNames.length === 2) {
        resolve()
        await new Promise<void>((done) => {
          releaseSecond = done
        })
      }
      return route.continue()
    })
  })

  await page.goto(`/${household.slug}/expenses/${expenseId}/edit`)
  const fileInput = page.locator('input[type="file"][aria-label="Attach receipt"]')
  await fileInput.setInputFiles([
    { name: 'a.pdf', mimeType: 'application/pdf', buffer: PDF_A },
    { name: 'b.pdf', mimeType: 'application/pdf', buffer: PDF_B },
  ])

  // While the second file is still uploading, the retry toast must stay absent even across async toast renders.
  await secondStarted
  await page.waitForTimeout(200)
  await expect(page.getByRole('button', { name: 'Try again' })).toHaveCount(0)

  releaseSecond()
  await expect(page.getByRole('button', { name: 'Open PDF receipt 1' })).toBeVisible()
  const retry = page.getByRole('button', { name: 'Try again' })
  await expect(retry).toBeVisible()
  await retry.click()

  await expect(page.getByRole('button', { name: 'Open PDF receipt 2' })).toBeVisible()
  expect(uploadedNames).toEqual(['a.pdf', 'b.pdf', 'a.pdf'])
})
