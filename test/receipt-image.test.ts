// The upload check reads the receipt bytes directly.
import { expect, it, vi } from 'vitest'
import { prepareReceipt } from '~/client/components/receipt-files'
import { imageInfo, receiptInfo, receiptKey } from '~/server/receipts'
import { LIMITS } from '~/shared/limits'
import { isPdfReceiptUrl, receiptFormatOfUrl } from '~/shared/vocabulary'
import { JPEG as jpeg, png as pngOf } from './kit/images'

const png = (width: number, height: number) => pngOf({ width, height })

it('reads JPEG and PNG sizes from the content, and refuses anything else', () => {
  expect(imageInfo(png(640, 480))).toEqual({ format: 'png', width: 640, height: 480 })
  expect(imageInfo(jpeg)).toEqual({ format: 'jpeg', width: 640, height: 480 })
  expect(imageInfo(png(0, 10))).toBeNull()
  // Over 40 megapixels.
  expect(imageInfo(png(8000, 5001))).toBeNull()
  expect(imageInfo(png(8000, 5000))).not.toBeNull()
  expect(imageInfo(new TextEncoder().encode('GIF89a not a receipt'))).toBeNull()
  expect(imageInfo(jpeg.slice(0, 10))).toBeNull()
})

const encode = (text: string) => new TextEncoder().encode(text)
const obj1 = '1 0 obj\n<< /Type /Catalog /Pages 2 0 R >>\nendobj\n'
const obj2 = '2 0 obj\n<< /Type /Pages /Kids [] /Count 0 >>\nendobj\n'
const catalog = obj1 + obj2
const xrefEntry = (offset: number) => `${String(offset).padStart(10, '0')} 00000 n \n`
const pdfOf = (version: string, headerSuffix = '\n', bodyPadding = '', trailerSuffix = '\n') => {
  const header = `%PDF-${version}${headerSuffix}`
  const o1 = header.length
  const o2 = o1 + obj1.length
  const head = header + obj1 + obj2 + bodyPadding
  const xref =
    `xref\n0 3\n0000000000 65535 f \n${xrefEntry(o1)}${xrefEntry(o2)}` +
    `trailer\n<< /Size 3 /Root 1 0 R >>\nstartxref\n${head.length}\n%%EOF${trailerSuffix}`
  return head + xref
}
const pdf = pdfOf('1.4', '\n', '', '')

it('accepts PDF versions 1.0 through 2.0 with positive document dimensions', () => {
  for (const version of ['1.0', '1.1', '1.2', '1.3', '1.4', '1.5', '1.6', '1.7', '1.8', '1.9', '2.0']) {
    const file = encode(pdfOf(version, ' \t\r\n', '', '\r\n'))
    expect(receiptInfo(file)).toEqual({ format: 'pdf', width: 1, height: 1 })
  }
})

it('requires a version at byte zero, an indirect object, and a valid cross-reference end marker in the last 1024 bytes', () => {
  for (const bad of [
    '', '%PDF-1.4', '%PDF-1.4\n%%EOF', '%PDF-1.4\n' + catalog,
    // Incomplete fragment: indirect object and %%EOF without a cross-reference offset.
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\n%%EOF',
    // Nonsensical cross-reference offsets.
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n0\n%%EOF',
    '%PDF-1.4\n1 0 obj\n<< /Type /Catalog >>\nendobj\nstartxref\n99999\n%%EOF',
    ' ' + pdf, '\ufeff' + pdf,
    pdf.replace('1.4', '3.0'), pdf.replace('1.4', '1.x'), pdf.replace('\n', ' '),
    '%PDF-1.4\n<script>void 0</script>\n%%EOF', pdf + '<svg/>', pdf + ' '.repeat(1020),
    pdf.replace(catalog, '<html>\n' + catalog + '</html>\n'),
  ]) expect(receiptInfo(encode(bad))).toBeNull()
  expect(receiptInfo(encode(pdf + ' '.repeat(900)))?.format).toBe('pdf')
  const full = pdfOf('1.4', '\n', ' '.repeat(LIMITS.receiptBytes - pdf.length - 5), '')
  const exact = full.length === LIMITS.receiptBytes ? full : pdfOf('1.4', '\n', ' '.repeat(LIMITS.receiptBytes - full.length + (LIMITS.receiptBytes - pdf.length - 5)), '')
  expect(exact.length).toBe(LIMITS.receiptBytes)
  expect(receiptInfo(encode(exact))?.format).toBe('pdf')
  expect(receiptInfo(encode(exact + '\n'))).toBeNull()
  // PDF 1.5+ with a large first stream (> 256 KiB), a large XRef stream (> 1024 B), and trailing whitespace pushing endobj out of the tail.
  const xrefBody = `%PDF-1.7\n1 0 obj\n<< /Length 300000 >>\nstream\n${'x'.repeat(300_000)}\nendstream\nendobj\n`
  const xrefOffset = xrefBody.length
  const xrefStreamPdf = encode(
    `${xrefBody}2 0 obj\n<< /Type /XRef /Root 1 0 R /Size 3 /W [1 3 0] /Length 2048 >>\nstream\n${'y'.repeat(2048)}\nendstream\nendobj\n${' '.repeat(1200)}startxref\n${xrefOffset}\n%%EOF\n`,
  )
  expect(receiptInfo(xrefStreamPdf)).toEqual({ format: 'pdf', width: 1, height: 1 })
})

it('leaves PDFs unchanged without opening the image decoder', async () => {
  const decode = vi.fn()
  vi.stubGlobal('createImageBitmap', decode)
  try {
    for (const file of [new File([pdf], 'receipt.PDF'), new File([pdf], 'receipt', { type: 'application/pdf' })]) {
      expect(await prepareReceipt(file)).toBe(file)
    }
    expect(decode).not.toHaveBeenCalled()
  } finally {
    vi.unstubAllGlobals()
  }
})

it('reads receipt extensions without using a query or fragment as the file name', () => {
  expect(isPdfReceiptUrl('r2://bucket/receipt.PDF?x=1#page=2')).toBe(true)
  expect(isPdfReceiptUrl('receipt.png?file=receipt.pdf')).toBe(false)
  expect(isPdfReceiptUrl('receipt.jpg#receipt.pdf')).toBe(false)
  expect(receiptFormatOfUrl('receipt.PnG')).toBe('png')
  expect(receiptFormatOfUrl('receipt.pdf.html')).toBeNull()
})

it('derives the storage key and refuses unsafe pointers', () => {
  expect(receiptKey('https://garage.example/agentsplit/receipts/AbC_-123456789012345678.jpg')).toBe('receipts/AbC_-123456789012345678.jpg')
  expect(receiptKey('r2://agentsplit-receipts/receipts/x.png')).toBe('receipts/x.png')
  // Production stores three documents under this older key form; they must keep loading.
  expect(receiptKey('https://garage.example/agentsplit-receipts/document-2026-01-01T00:00:00.000Z-AbCdEfG-HiJkLmNoPqRsT.png')).toBe(
    'document-2026-01-01T00:00:00.000Z-AbCdEfG-HiJkLmNoPqRsT.png',
  )
  for (const bad of ['https://x/b/receipts/../a.jpg', 'https://x/b/receipts/a.jpg?x', 'https://x/b/receipts/a%2e.jpg', 'https://x/b/receipts/a.jpg#', 'https://x/', 'r2://agentsplit-receipts/', 'r2://agentsplit-receipts/receipts/a\0.png'])
    expect(receiptKey(bad)).toBeNull()
})
