// Receipts in the receipts bucket, behind the membership check.
// The ledger stores a receipt by URL (the current app's storage URL, or an r2:
// pointer for new uploads); the object key is the URL's part after the storage prefix.
// Rules from the current app: src/lib/receipt-storage.ts, src/app/api/receipts/route.ts.
import { sql } from 'drizzle-orm'
import { receipts } from '../../db/schema/app'
import { Invalid, NotFound, type DocumentInput } from '../shared/api'
import { LIMITS, mebibytes } from '../shared/limits'
import { RECEIPT_FORMATS, receiptTypeOf, type ReceiptContentType, type ReceiptFormat } from '../shared/vocabulary'
import { randomId } from '../shared/ids'
import { RECEIPT_URL_PREFIX } from '../shared/paths'
import { removeOrphans, storageUnavailable, type Bucket } from './bucket'
import type { Db } from './core/db'
import { requireMember, type Principal } from './core/access'
import { spaceFor } from './receipt-quota'
import { accountName } from './people'
import { iso } from './sql'
import type { Tombstone } from './expense-read'


/** The object key of a new receipt of `contentType`, which receiptKey reads back from its URL. */
export const newReceiptKey = (contentType: ReceiptContentType) => `receipts/${randomId()}.${RECEIPT_FORMATS[contentType].extension}`

/** The stored URL of the receipt at object key `key`. */
export const receiptUrl = (key: string) => `${RECEIPT_URL_PREFIX}${key}`

export type ReceiptInfo = { format: ReceiptFormat; width: number; height: number }

/** Phone JPEGs carry their frame header well inside this first read. */
export const HEADER_BYTES = 256 * 1024
/** ISO 32000-1 §7.5.5 puts the end marker in the last 1024 bytes. */
export const PDF_TAIL_BYTES = 1024
const pdfText = new TextDecoder('latin1')

/** Check the header, an indirect object and the terminal cross-reference without decoding PDF streams. */
export function pdfInfo(data: { head: Uint8Array; tail: Uint8Array; size: number }): ReceiptInfo | null {
  if (data.size < 1 || data.size > LIMITS.receiptBytes || data.head[0] !== 0x25) return null
  const head = pdfText.decode(data.head.subarray(0, HEADER_BYTES))
  // Only whitespace and PDF comments can precede the first indirect object.
  if (!/^%PDF-[12]\.\d[ \t]*[\r\n]\s*(?:%[^\r\n]*[\r\n]\s*)*\d+\s+\d+\s+obj\b/.test(head)) return null
  const tail = pdfText.decode(data.tail.subarray(-PDF_TAIL_BYTES))
  const eof = /\bstartxref\s+(\d+)\s+%%EOF[\0\t\n\f\r ]*$/.exec(tail)
  if (!eof) return null
  const xrefOffset = Number(eof[1])
  if (!Number.isSafeInteger(xrefOffset) || xrefOffset <= 0 || xrefOffset >= data.size) return null
  // A large first stream can put endobj beyond the head; its trailer or XRef stream still closes an object or names /Root.
  if (!/\bendobj\b/.test(head) && !/\bendobj\b/.test(tail) && !/\/Root\s+\d+\s+\d+\s+R\b/.test(tail)) return null
  // The document contract requires positive dimensions even for files without pixel dimensions.
  return { format: 'pdf', width: 1, height: 1 }
}

export function receiptInfo(bytes: Uint8Array): ReceiptInfo | null {
  if (!bytes.length || bytes.length > LIMITS.receiptBytes) return null
  return imageInfo(bytes) ?? pdfInfo({ head: bytes, tail: bytes, size: bytes.length })
}

/**
 * Reads the format and size from the image header. The content decides the
 * type, never the declared type. Returns null for anything that is not a JPEG
 * or PNG with a real size.
 */
export function imageInfo(bytes: Uint8Array): ReceiptInfo | null {
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const png = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]
  if (bytes.length >= 24 && png.every((b, i) => bytes[i] === b) && String.fromCharCode(...bytes.slice(12, 16)) === 'IHDR') {
    return sized({ format: 'png', width: view.getUint32(16), height: view.getUint32(20) })
  }
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) return null
  // Walk the JPEG segments to the first start-of-frame marker.
  let at = 2
  while (at + 9 < bytes.length) {
    if (bytes[at] !== 0xff) return null
    const marker = bytes[at + 1] ?? 0
    if (marker === 0xff) {
      at++
      continue
    }
    if (marker === 0xd9 || marker === 0xda) return null
    const length = view.getUint16(at + 2)
    const isFrame = marker >= 0xc0 && marker <= 0xcf && marker !== 0xc4 && marker !== 0xc8 && marker !== 0xcc
    if (isFrame) return sized({ format: 'jpeg', height: view.getUint16(at + 5), width: view.getUint16(at + 7) })
    if (length < 2) return null
    at += 2 + length
  }
  return null
}

const sized = (info: ReceiptInfo) => (info.width >= 1 && info.height >= 1 && info.width * info.height <= LIMITS.receiptPixelsMax ? info : null)

/**
 * The object key of a stored receipt URL: the part after the storage prefix, as the
 * current app's readReceipt takes it. A current-app URL is
 * `https://<host>/<bucket>/<key>`; a v2 upload is RECEIPT_URL_PREFIX and the key.
 * Keys keep their original form, such as `receipts/<id>.png` or the older
 * `document-<time>-<id>.png`. Refuses keys with `..`, `?`, `#`, `%` (P-RECEIPT-26) or a NUL
 * byte, which PostgreSQL text cannot hold.
 */
export function receiptKey(url: string): string | null {
  const key = url.startsWith(RECEIPT_URL_PREFIX) ? url.slice(RECEIPT_URL_PREFIX.length) : /^https?:\/\/[^/]+\/[^/]+\/(.+)$/.exec(url)?.[1]
  if (!key || /\.\.|[?#%\0]/.test(key)) return null
  return key
}

/**
 * Checks a member's access to a receipt: it must be registered to the group,
 * or attached to one of its expenses. A receipt deleted for good has its tombstone.
 */
async function receiptInGroup(db: Db, data: { groupId: string; url: string }) {
  const result = await db.execute<{ found: boolean; deleted: Tombstone | null }>(sql`
    SELECT EXISTS (SELECT 1 FROM receipts WHERE group_id = ${data.groupId} AND url = ${data.url})
      OR EXISTS (SELECT 1 FROM expense_documents d JOIN expenses e ON e.id = d.expense_id WHERE e.group_id = ${data.groupId} AND d.url = ${data.url}) AS found,
      (SELECT json_build_object('by', ${accountName(sql`u.name`)}, 'at', ${iso(sql`dr.deleted_at`)})
        FROM receipts r JOIN deleted_receipts dr ON dr.receipt_id = r.id JOIN "user" u ON u.id = dr.deleted_by
        WHERE r.group_id = ${data.groupId} AND r.url = ${data.url}) AS deleted
  `)
  const row = result.rows[0]
  return { found: row?.found === true, deleted: row?.deleted ?? null }
}

/**
 * The object of a receipt a member may read. Membership is checked before
 * storage is read, on every request; receipts that only old revisions or
 * deleted expenses refer to stay readable to members (P-RECEIPT-27). A
 * receipt deleted for good gives its tombstone instead.
 */
export async function readableReceipt(
  db: Db,
  data: { principal: Principal; groupId: string; url: string },
): Promise<{ readonly key: string } | { readonly deleted: Tombstone }> {
  const { groupId } = await requireMember(db, data)
  const key = receiptKey(data.url)
  const receipt = key ? await receiptInGroup(db, { groupId, url: data.url }) : null
  if (!key || !receipt?.found) throw new NotFound({ entity: 'receipt', id: data.url })
  return receipt.deleted ? { deleted: receipt.deleted } : { key }
}

export const RECEIPT_REFUSED = `Could not upload receipt. Use a JPEG, PNG, or PDF file up to ${mebibytes(LIMITS.receiptBytes)}.`

/**
 * Stores a receipt for a group member. The file
 * bytes are validated before any database work; membership and soft quota run
 * in one short `withDb`, then the object is uploaded to storage with NO
 * database connection held, then the quota lock + receipt insert run in a
 * second short `withDb`. If registration fails or the quota is full, the
 * orphan object is removed after the connection is released.
 */
export async function storeReceipt(
  withDb: <A>(work: (db: Db) => Promise<A>) => Promise<A>,
  data: { bucket: Bucket; principal: Principal; groupId: string; file: Blob },
): Promise<typeof DocumentInput.Type> {
  const bytes = new Uint8Array(await data.file.arrayBuffer())
  const info = receiptInfo(bytes)
  const { userId } = data.principal
  // Check membership first so a non-member gets 403 even on an invalid file (matches existing behavior).
  const { groupId, early } = await withDb(async (db) => {
    const member = await requireMember(db, data)
    if (!info) return { groupId: member.groupId, early: null as string | null }
    return { groupId: member.groupId, early: await spaceFor(db, { userId, bytes: bytes.length, lock: false, outstanding: false }) }
  })
  if (!info) throw new Invalid({ message: RECEIPT_REFUSED })
  if (early) throw new Invalid({ message: early, reason: 'precondition' })
  const contentType = receiptTypeOf(info.format)
  const key = newReceiptKey(contentType)
  const url = receiptUrl(key)
  const id = randomId()
  try {
    await data.bucket.put(key, bytes, { contentType })
  } catch (error) {
    await removeOrphans(data.bucket, [key])
    throw storageUnavailable({ what: 'Receipt upload', error })
  }
  let refused: string | null
  try {
    refused = await withDb((db) =>
      db.transaction(async (tx) => {
        const message = await spaceFor(tx, { userId, bytes: bytes.length, lock: true, outstanding: false })
        if (!message) await tx.insert(receipts).values({ id, groupId, url, createdBy: userId, bytes: bytes.length })
        return message
      }),
    )
  } catch (error) {
    await removeOrphans(data.bucket, [key])
    throw storageUnavailable({ what: 'Receipt upload', error })
  }
  if (refused) {
    await removeOrphans(data.bucket, [key])
    throw new Invalid({ message: refused, reason: 'precondition' })
  }
  return { id, url, width: info.width, height: info.height }
}
