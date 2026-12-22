// Receipt uploads against the built server and a real Garage: an agent's PUT
// body streams into the bucket, and update_expense reads the image header back
// from it; a member's browser upload is stored and served back, also to an
// <img> on the app's page, and a PDF is drawn on the page itself. The database
// tests cover the refusals.
import { expect, test, type Locator, type Page } from '@playwright/test'
import { randomId } from '../src/shared/ids'
import { png } from '../test/kit/images'
import { mcpClient } from '../test/kit/mcp'
import { blackFaxScan, pdf } from '../test/kit/pdf'
import { addExpense, agentKey, draft, seedHousehold, type Household } from './fixtures'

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

/** Two pages that differ in color: a red block and text on the first, a blue block on the second. */
const TWO_PAGES = Buffer.from(
  pdf([
    { width: 612, height: 792, content: '1 0 0 rg 72 520 300 200 re f 0 g BT /F1 48 Tf 72 420 Td (Invoice 1042) Tj ET' },
    { width: 612, height: 792, content: '0 0 1 rg 72 300 400 300 re f' },
  ]),
)

type Target = { uploadId: string; url: string; method: string; headers: Record<string, string> }

/** How many of a canvas's pixels are red, blue and black, and its size in canvas and CSS pixels. */
const drawn = (canvas: Locator) =>
  canvas.evaluate((element) => {
    if (!(element instanceof HTMLCanvasElement)) throw new Error('not a canvas')
    const { data } = element.getContext('2d')?.getImageData(0, 0, element.width, element.height) ?? { data: new Uint8ClampedArray() }
    const count = { red: 0, blue: 0, black: 0 }
    for (let i = 0; i < data.length; i += 4) {
      const [r = 0, g = 0, b = 0, a = 0] = data.subarray(i, i + 4)
      if (a < 200 || g > 60) continue
      if (r > 200 && b < 60) count.red++
      else if (b > 200 && r < 60) count.blue++
      else if (r < 60 && b < 60) count.black++
    }
    return { ...count, pixels: element.width, css: element.getBoundingClientRect().width }
  })

/** The page's console errors, which include every request that its policy blocks, and its uncaught errors. */
function pageErrors(page: Page): string[] {
  const errors: string[] = []
  page.on('console', (message) => {
    if (message.type() === 'error') errors.push(message.text())
  })
  page.on('pageerror', (error) => errors.push(error.message))
  return errors
}

/** A saved expense, open in its editor and scrolled to its receipts, with these files attached. Previews load when they come into view. */
async function attach(data: { page: Page; household: Household; name: string; files: { name: string; mimeType: string; buffer: Buffer }[] }) {
  const expenseId = `${data.household.groupId}-${data.name}`
  await addExpense(data.household, expenseId, draft(data.household, { title: data.name, amount: '20.00', date: '2026-11-06' }))
  await data.page.goto(`/${data.household.slug}/expenses/${expenseId}/edit`)
  await data.page.locator('input[type="file"][aria-label="Attach receipt"]').setInputFiles(data.files)
  await data.page.getByRole('button', { name: /^Open (PDF )?receipt 1$/ }).scrollIntoViewIfNeeded()
}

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
  const consoleErrors = pageErrors(page)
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

  const openHref = await dialog.getByRole('link', { name: 'Open in new tab' }).getAttribute('href')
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

test.describe('a PDF receipt on a high-density screen', () => {
  test.use({ deviceScaleFactor: 2 })

  test('shows its first page in the gallery and every page in the viewer', async ({ context, page, baseURL }) => {
    const errors = pageErrors(page)
    const previews: string[] = []
    const libraries: string[] = []
    page.on('request', (request) => {
      const { pathname, searchParams } = new URL(request.url())
      if (searchParams.get('stream') === '1') previews.push(request.url())
      if (/^\/assets\/pdf/.test(pathname)) libraries.push(pathname)
    })
    const household = await seedHousehold(context, baseURL ?? '')
    await attach({ page, household, name: 'image', files: [{ name: 'receipt.png', mimeType: 'image/png', buffer: WHOLE_PNG }] })
    await expect(page.getByRole('button', { name: 'Open receipt 1' }).locator('img')).toBeVisible()
    // The PDF library loads for a PDF only, never with the editor or for an image.
    expect(libraries).toEqual([])

    await attach({ page, household, name: 'two-pages', files: [{ name: 'invoice.pdf', mimeType: 'application/pdf', buffer: TWO_PAGES }] })
    const tile = page.getByRole('button', { name: 'Open PDF receipt 1' })
    await expect(tile).toContainText('PDF')
    await expect(tile.locator('canvas')).toBeVisible()
    const thumbnail = await drawn(tile.locator('canvas'))
    expect(thumbnail.red).toBeGreaterThan(100)
    expect(thumbnail.blue).toBe(0)
    expect(thumbnail.pixels).toBeGreaterThanOrEqual(Math.floor(thumbnail.css * 2))
    expect(await tile.boundingBox()).toMatchObject({ width: 80, height: 80 })

    await tile.click()
    const dialog = page.getByRole('dialog')
    await expect(dialog.getByRole('heading', { name: 'PDF receipt' })).toBeVisible()
    const first = dialog.getByRole('img', { name: 'Page 1 of 2' })
    const second = dialog.getByRole('img', { name: 'Page 2 of 2' })
    await expect(first.locator('canvas')).toBeVisible()
    const opened = await drawn(first.locator('canvas'))
    expect(opened.red).toBeGreaterThan(10_000)
    expect(opened.black).toBeGreaterThan(500)
    expect(opened.blue).toBe(0)
    // Two canvas pixels for each CSS pixel: sharp on this screen.
    expect(Math.abs(opened.pixels - opened.css * 2)).toBeLessThanOrEqual(2)
    await expect(dialog.getByText('1 / 2')).toBeVisible()

    await dialog.getByRole('button', { name: 'Next page' }).click()
    await expect(dialog.getByText('2 / 2')).toBeVisible()
    await expect(second.locator('canvas')).toBeInViewport()
    expect((await drawn(second.locator('canvas'))).blue).toBeGreaterThan(10_000)
    await dialog.getByRole('button', { name: 'Previous page' }).click()
    await expect(dialog.getByText('1 / 2')).toBeVisible()
    await expect(first).toBeInViewport()
    // The indicator also follows a person who scrolls.
    await dialog.getByRole('region', { name: 'PDF pages' }).evaluate((element) => element.scrollTo(0, element.scrollHeight))
    await expect(dialog.getByText('2 / 2')).toBeVisible()

    const zoom = async () => Number.parseInt((await dialog.getByText(/^\d+%$/).textContent()) ?? '', 10)
    const fitted = await zoom()
    await dialog.getByRole('button', { name: 'Zoom in' }).click()
    await expect.poll(zoom).toBeGreaterThan(fitted)
    // The page is drawn again at the new size, not stretched.
    await expect.poll(async () => (await drawn(second.locator('canvas'))).pixels).toBeGreaterThan(opened.pixels)
    const enlarged = await drawn(second.locator('canvas'))
    expect(Math.abs(enlarged.pixels - enlarged.css * 2)).toBeLessThanOrEqual(2)
    await dialog.getByRole('button', { name: 'Zoom out' }).click()
    await dialog.getByRole('button', { name: 'Zoom out' }).click()
    await expect.poll(zoom).toBeLessThan(fitted)
    await dialog.getByRole('button', { name: 'Fit to width' }).click()
    await expect.poll(zoom).toBe(fitted)

    const openLink = dialog.getByRole('link', { name: 'Open in new tab' })
    await expect(openLink).toHaveAttribute('target', '_blank')
    await expect(openLink).toHaveAttribute('rel', 'noopener noreferrer')
    expect(await openLink.getAttribute('href')).not.toMatch(/stream|download/)
    await expect(dialog.getByRole('link', { name: 'Download PDF' })).toHaveAttribute('href', /download=1/)
    expect(await dialog.locator('iframe, object, embed').count()).toBe(0)

    // On a phone the viewer fits the screen, with every action in reach.
    await page.setViewportSize({ width: 375, height: 667 })
    await expect.poll(zoom).toBeLessThan(fitted)
    for (const target of [dialog.getByRole('button', { name: 'Fit to width' }), openLink, dialog.getByRole('button', { name: 'Remove receipt' })]) {
      await target.scrollIntoViewIfNeeded()
      const box = await target.boundingBox()
      expect(box?.x).toBeGreaterThanOrEqual(0)
      expect((box?.x ?? 0) + (box?.width ?? 0)).toBeLessThanOrEqual(375)
    }
    expect(await dialog.evaluate((element) => element.scrollWidth <= element.clientWidth)).toBe(true)

    // Closing and opening again reads the document that the tile already loaded.
    await dialog.getByRole('button', { name: 'Close' }).last().click()
    await expect(dialog).toHaveCount(0)
    await tile.click()
    await expect(first.locator('canvas')).toBeVisible()
    expect(previews).toHaveLength(1)
    expect(libraries.length).toBeGreaterThan(0)

    await dialog.getByRole('button', { name: 'Remove receipt' }).click()
    await expect(tile).toHaveCount(0)
    expect(errors).toEqual([])
  })
})

test('a scanned PDF shows its scan, though the page policy blocks WebAssembly', async ({ context, page, baseURL }) => {
  const errors = pageErrors(page)
  const household = await seedHousehold(context, baseURL ?? '')
  const scan = Buffer.from(pdf([{ width: 200, height: 200, content: 'q 200 0 0 200 0 0 cm /Scan Do Q', scan: blackFaxScan(64) }]))
  await attach({ page, household, name: 'scan', files: [{ name: 'scan.pdf', mimeType: 'application/pdf', buffer: scan }] })
  const canvas = page.getByRole('button', { name: 'Open PDF receipt 1' }).locator('canvas')
  await expect(canvas).toBeVisible()
  expect((await drawn(canvas)).black).toBeGreaterThan(1000)
  expect(errors).toEqual([])
})

// The amounts in such a PDF go through the font's character map too. Digits also draw on a machine without a Chinese font.
test('a PDF whose Chinese font is not embedded shows its text', async ({ context, page, baseURL }) => {
  const errors = pageErrors(page)
  const household = await seedHousehold(context, baseURL ?? '')
  const invoice = Buffer.from(pdf([{ width: 200, height: 200, content: '0 g BT /F2 90 Tf 20 60 Td <003100320038> Tj ET' }]))
  await attach({ page, household, name: 'chinese', files: [{ name: 'chinese.pdf', mimeType: 'application/pdf', buffer: invoice }] })
  const canvas = page.getByRole('button', { name: 'Open PDF receipt 1' }).locator('canvas')
  await expect(canvas).toBeVisible()
  expect((await drawn(canvas)).black).toBeGreaterThan(100)
  expect(errors).toEqual([])
})

test('the viewer fits each page of a PDF with mixed page sizes, and keeps its place when the zoom changes', async ({ context, page, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  const mixed = Buffer.from(
    pdf([
      { width: 612, height: 792, content: '1 0 0 rg 0 0 612 792 re f' },
      { width: 1224, height: 792, content: '0 0 1 rg 0 0 1224 792 re f' },
      { width: 612, height: 792, content: '1 0 0 rg 0 0 612 792 re f' },
    ]),
  )
  await attach({ page, household, name: 'mixed', files: [{ name: 'mixed.pdf', mimeType: 'application/pdf', buffer: mixed }] })
  await page.getByRole('button', { name: 'Open PDF receipt 1' }).click()
  const dialog = page.getByRole('dialog')
  const view = dialog.getByRole('region', { name: 'PDF pages' })
  const sheet = (number: number) => dialog.getByRole('img', { name: `Page ${number} of 3` })
  /** The part of the page's width that is in view, and where the page's top is in the viewer, as a part of the page's height. */
  const place = async (number: number) => {
    const [outer, inner] = [await view.boundingBox(), await sheet(number).boundingBox()]
    if (!outer || !inner) throw new Error('no box')
    return { inView: (Math.min(outer.x + outer.width, inner.x + inner.width) - Math.max(outer.x, inner.x)) / inner.width, top: (outer.y - inner.y) / inner.height, middle: inner.x + inner.width / 2 - outer.x - outer.width / 2 }
  }
  for (const number of [1, 2, 3]) {
    await expect(dialog.getByText(`${number} / 3`)).toBeVisible()
    await expect(sheet(number).locator('canvas')).toBeVisible()
    expect((await place(number)).inView, `page ${number}`).toBe(1)
    if (number < 3) await dialog.getByRole('button', { name: 'Next page' }).click()
  }
  // Page 2 is twice as wide, so the same width shows it at half the size.
  await dialog.getByRole('button', { name: 'Previous page' }).click()
  const percent = async () => Number.parseInt((await dialog.getByText(/^\d+%$/).textContent()) ?? '', 10)
  const wide = await percent()
  await dialog.getByRole('button', { name: 'Next page' }).click()
  await expect.poll(async () => Math.abs((await percent()) - 2 * wide)).toBeLessThanOrEqual(1)

  await view.evaluate((element) => element.scrollBy(0, 200))
  const before = await place(3)
  await dialog.getByRole('button', { name: 'Zoom in' }).click()
  await dialog.getByRole('button', { name: 'Zoom in' }).click()
  await expect.poll(percent).toBeGreaterThan(2 * wide + 20)
  const after = await place(3)
  expect(Math.abs(after.top - before.top)).toBeLessThan(0.02)
  expect(Math.abs(after.middle)).toBeLessThanOrEqual(16)
  await expect(dialog.getByText('3 / 3')).toBeVisible()
})

test('a PDF that cannot be drawn keeps its icon, and still opens and downloads', async ({ context, page, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  await attach({ page, household, name: 'empty', files: [{ name: 'empty.pdf', mimeType: 'application/pdf', buffer: Buffer.from(pdf([])) }] })
  const tile = page.getByRole('button', { name: 'Open PDF receipt 1' })
  await expect(tile.locator('svg.lucide-file-text')).toBeVisible()
  await expect(tile).toContainText('PDF')
  expect(await tile.locator('canvas').count()).toBe(0)

  await tile.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('This PDF cannot be shown here.')).toBeVisible()
  for (const name of ['Open in new tab', 'Download PDF']) {
    const response = await context.request.get((await dialog.getByRole('link', { name }).getAttribute('href')) ?? '')
    expect(response.status(), name).toBe(200)
    expect(response.headers()['content-type'], name).toBe('application/pdf')
  }
})

test('a PDF claiming hundreds of thousands of pages opens promptly and caps inline pages', async ({ context, page, baseURL }) => {
  const household = await seedHousehold(context, baseURL ?? '')
  // Page 1 and page 200,000 are real pages; a middle page tree node claims 199,998 empty pages.
  const objects = [
    '<< /Type /Catalog /Pages 2 0 R >>',
    '<< /Type /Pages /Kids [3 0 R 5 0 R 6 0 R] /Count 200000 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
    '<< /Length 25 >>\nstream\n1 0 0 rg 0 0 200 200 re f\nendstream',
    '<< /Type /Pages /Parent 2 0 R /Kids [] /Count 199998 >>',
    '<< /Type /Page /Parent 2 0 R /MediaBox [0 0 200 200] /Contents 4 0 R >>',
  ]
  let body = '%PDF-1.4\n'
  const offsets: number[] = []
  for (const [index, object] of objects.entries()) {
    offsets.push(body.length)
    body += `${index + 1} 0 obj\n${object}\nendobj\n`
  }
  const xref = body.length
  body += `xref\n0 ${objects.length + 1}\n0000000000 65535 f \n`
  for (const offset of offsets) body += `${String(offset).padStart(10, '0')} 00000 n \n`
  body += `trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`

  await attach({ page, household, name: 'inflated', files: [{ name: 'inflated.pdf', mimeType: 'application/pdf', buffer: Buffer.from(body) }] })
  const tile = page.getByRole('button', { name: 'Open PDF receipt 1' })
  await expect(tile.locator('canvas')).toBeVisible()

  await tile.click()
  const dialog = page.getByRole('dialog')
  await expect(dialog.getByText('1 / 100')).toBeVisible({ timeout: 5000 })
  await expect(dialog.getByText(/Showing the first 100 of 200,000 pages/)).toBeVisible()
  await expect(dialog.getByRole('img', { name: /Page 1 of/ }).locator('canvas')).toBeVisible()
  await dialog.getByRole('button', { name: 'Close' }).last().click()
  await expect(dialog).toHaveCount(0)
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
