// Small valid PDFs that a viewer can draw, with correct cross-reference offsets.

/**
 * One page: its size in points, its drawing operators, and an optional scanned image, which the operators draw as /Scan.
 * The operators set text in /F1 (Helvetica) or /F2 (a Chinese font, for hexadecimal UCS-2 text). The file embeds neither.
 */
export type PdfPageSource = { readonly width: number; readonly height: number; readonly content: string; readonly scan?: PdfScan }
export type PdfScan = { readonly width: number; readonly height: number; readonly filter: string; readonly data: Uint8Array }

/** A black and white scan, as fax machines and office scanners store it: an all-black CCITT Group 4 image, 64 pixels wide. */
export function blackFaxScan(height: number): PdfScan {
  // Row 1, horizontal mode: a white run of 0, then black runs of 64 and 0. Each later row repeats the one above (V0 twice). Then the end marker.
  const bits = '001' + '00110101' + '0000001111' + '0000110111' + '11'.repeat(height - 1) + '000000000001'.repeat(2)
  const data = Uint8Array.from(bits.match(/.{1,8}/g) ?? [], (byte) => Number.parseInt(byte.padEnd(8, '0'), 2))
  return { width: 64, height, filter: `/CCITTFaxDecode /DecodeParms << /K -1 /Columns 64 /Rows ${height} >>`, data }
}

/** A PDF with these pages. */
export function pdf(pages: readonly PdfPageSource[]): Uint8Array<ArrayBuffer> {
  const text = (value: string) => Uint8Array.from(value, (char) => char.charCodeAt(0))
  const stream = (data: { entries: string; bytes: Uint8Array }) => [text(`<< ${data.entries} /Length ${data.bytes.length} >>\nstream\n`), data.bytes, text('\nendstream')]
  // Objects 1 to 6 are the catalog, the page tree and the fonts; each page then has its page, its content and its scan.
  const pageId = (index: number) => 7 + index * 3
  const objects: Uint8Array[][] = [
    [text('<< /Type /Catalog /Pages 2 0 R >>')],
    [text(`<< /Type /Pages /Kids [${pages.map((_, index) => `${pageId(index)} 0 R`).join(' ')}] /Count ${pages.length} >>`)],
    [text('<< /Type /Font /Subtype /Type1 /BaseFont /Helvetica >>')],
    [text('<< /Type /Font /Subtype /Type0 /BaseFont /STSong-Light /Encoding /UniGB-UCS2-H /DescendantFonts [5 0 R] >>')],
    [text('<< /Type /Font /Subtype /CIDFontType0 /BaseFont /STSong-Light /CIDSystemInfo << /Registry (Adobe) /Ordering (GB1) /Supplement 2 >> /DW 1000 /FontDescriptor 6 0 R >>')],
    [text('<< /Type /FontDescriptor /FontName /STSong-Light /Flags 6 /FontBBox [-25 -254 1000 880] /ItalicAngle 0 /Ascent 880 /Descent -120 /CapHeight 880 /StemV 93 >>')],
    ...pages.flatMap((page, index) => [
      [
        text(
          `<< /Type /Page /Parent 2 0 R /MediaBox [0 0 ${page.width} ${page.height}] /Contents ${pageId(index) + 1} 0 R ` +
            `/Resources << /Font << /F1 3 0 R /F2 4 0 R >> ${page.scan ? `/XObject << /Scan ${pageId(index) + 2} 0 R >> ` : ''}>> >>`,
        ),
      ],
      stream({ entries: '', bytes: text(page.content) }),
      page.scan
        ? stream({
            entries: `/Type /XObject /Subtype /Image /Width ${page.scan.width} /Height ${page.scan.height} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter ${page.scan.filter}`,
            bytes: page.scan.data,
          })
        : [text('null')],
    ]),
  ]
  const parts: Uint8Array[] = [text('%PDF-1.4\n')]
  const size = () => parts.reduce((sum, part) => sum + part.length, 0)
  const offsets = objects.map((object, index) => {
    const offset = size()
    parts.push(text(`${index + 1} 0 obj\n`), ...object, text('\nendobj\n'))
    return offset
  })
  const xref = size()
  const rows = offsets.map((offset) => `${String(offset).padStart(10, '0')} 00000 n \n`).join('')
  parts.push(text(`xref\n0 ${objects.length + 1}\n0000000000 65535 f \n${rows}trailer\n<< /Size ${objects.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`))
  const file = new Uint8Array(size())
  let at = 0
  for (const part of parts) {
    file.set(part, at)
    at += part.length
  }
  return file
}
