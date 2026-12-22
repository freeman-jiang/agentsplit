// Receipts on an expense, ported from the current app's
// src/components/expense-documents-input.tsx. Files upload to
// /api/receipts and always load through it, never from storage directly.
// Photos shrink in the browser first (receipt-files.ts), and PDFs are drawn on
// the page (pdf-preview.tsx).
import { Download, ExternalLink, FileText, Loader2, Paperclip, X } from 'lucide-react'
import { useEffect, useRef, useState } from 'react'
import { toast } from 'sonner'
import { cn } from '~/client/cn'
import { Button } from '~/client/ui/button'
import { Dialog, DialogContent, DialogTitle } from '~/client/ui/dialog'
import type { DocumentInput } from '~/shared/api'
import type { HttpErrorBody } from '~/shared/errors'
import { LIMITS, mebibytes } from '~/shared/limits'
import { RECEIPTS_PATH, receiptDownloadPath } from '~/shared/paths'
import { isPdfReceiptUrl, RECEIPT_CONTENT_TYPES } from '~/shared/vocabulary'
import type * as PdfPreviewModule from './pdf-preview'
import { prepareReceipt, tombstoneText, type Tombstone } from './receipt-files'

/** `deleted` is set for a receipt that was deleted for good: it shows a tombstone, and saving needs it removed. */
export type FormDocument = { id: string; url: string; width: number; height: number; deleted?: Tombstone | null }

async function upload(data: { groupId: string; file: File }): Promise<typeof DocumentInput.Type> {
  const body = new FormData()
  body.set('groupId', data.groupId)
  body.set('file', data.file)
  const response = await fetch(RECEIPTS_PATH, { method: 'POST', body, credentials: 'same-origin' })
  if (!response.ok) throw new Error(((await response.json().catch(() => null)) as HttpErrorBody | null)?.error ?? `Upload failed (${response.status})`)
  return (await response.json()) as typeof DocumentInput.Type
}

// PDF.js loads with the first PDF, never with the form. Clear a failed load so
// a dropped network request retries the next time a PDF mounts or opens.
let previewModule: typeof PdfPreviewModule | null = null
let previewLoading: Promise<typeof PdfPreviewModule> | null = null
function loadPreviewModule(): Promise<typeof PdfPreviewModule> {
  if (previewModule) return Promise.resolve(previewModule)
  if (!previewLoading) {
    previewLoading = import('./pdf-preview')
      .then((module) => {
        previewModule = module
        return module
      })
      .catch((error: unknown) => {
        previewLoading = null
        console.error('The PDF preview did not load', error)
        throw error
      })
  }
  return previewLoading
}

export function usePreviewModule() {
  const [state, setState] = useState<{ status: 'loading' | 'failed'; module: null } | { status: 'ready'; module: typeof PdfPreviewModule }>(() =>
    previewModule ? { status: 'ready', module: previewModule } : { status: 'loading', module: null },
  )
  useEffect(() => {
    let active = true
    loadPreviewModule().then(
      (module) => {
        if (active) setState((current) => (current.status === 'ready' ? current : { status: 'ready', module }))
      },
      () => {
        if (active) setState({ status: 'failed', module: null })
      },
    )
    return () => {
      active = false
    }
  }, [])
  return state
}

function PdfTile(props: { groupId: string; url: string }) {
  const loading = <Loader2 className="h-5 w-5 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />
  const failed = <FileText className="h-7 w-7" strokeWidth={1.5} aria-hidden="true" />
  const preview = usePreviewModule()
  return (
    <>
      {preview.status === 'ready' ? (
        <preview.module.PdfThumbnail {...props} loading={loading} failed={failed} />
      ) : preview.status === 'loading' ? (
        loading
      ) : (
        failed
      )}
      <span className="absolute right-1 bottom-1 rounded-sm border bg-background px-1 text-[10px] leading-4 font-semibold text-foreground">PDF</span>
    </>
  )
}

function PdfReceipt(props: { groupId: string; url: string }) {
  const loading = (
    <div role="status" className="grid flex-1 place-items-center rounded-md border bg-muted">
      <Loader2 className="h-6 w-6 text-muted-foreground motion-safe:animate-spin" aria-hidden="true" />
      <span className="sr-only">Loading the PDF</span>
    </div>
  )
  const failed = (
    <div role="alert" className="flex flex-1 flex-col items-center justify-center gap-3 rounded-md border bg-muted p-4 text-center text-sm text-muted-foreground">
      <FileText className="h-12 w-12" strokeWidth={1.5} aria-hidden="true" />
      <p>This PDF cannot be shown here. Open it in a new tab or download it.</p>
    </div>
  )
  const preview = usePreviewModule()
  return (
    <>
      <DialogTitle>PDF receipt</DialogTitle>
      <div className="flex h-[60dvh] min-h-60 min-w-0 flex-col gap-2 sm:h-[70dvh]">
        {preview.status === 'ready' ? (
          <preview.module.PdfViewer {...props} loading={loading} failed={failed} />
        ) : preview.status === 'loading' ? (
          loading
        ) : (
          failed
        )}
      </div>
    </>
  )
}

function PdfLinks(props: { groupId: string; url: string }) {
  return (
    <>
      <Button asChild variant="outline">
        <a href={receiptDownloadPath(props)} target="_blank" rel="noopener noreferrer">
          <ExternalLink className="h-4 w-4" aria-hidden="true" />
          Open in new tab
        </a>
      </Button>
      <Button asChild variant="outline">
        <a href={receiptDownloadPath({ ...props, download: true })}>
          <Download className="h-4 w-4" aria-hidden="true" />
          Download PDF
        </a>
      </Button>
    </>
  )
}

export function ExpenseDocuments(props: { groupId: string; busy: boolean; setUploading: (active: boolean) => void; documents: readonly FormDocument[]; onChange: (documents: FormDocument[]) => void }) {
  const input = useRef<HTMLInputElement>(null)
  const { setUploading } = props
  const [open, setOpen] = useState<number | null>(null)
  const [dragging, setDragging] = useState(false)
  const [pendingFailures, setPendingFailures] = useState<readonly { file: File; message: string }[]>([])
  const latest = useRef(props.documents)
  latest.current = props.documents

  const sendOne = async (original: File): Promise<{ file: File; message: string } | null> => {
    try {
      const file = await prepareReceipt(original)
      if (file.size > LIMITS.receiptBytes) {
        toast.error('File too large', { description: `The limit is ${mebibytes(LIMITS.receiptBytes)}. This file is ${mebibytes(file.size)}.` })
        return null
      }
      const doc = await upload({ groupId: props.groupId, file })
      const documents = [...latest.current, doc]
      latest.current = documents
      props.onChange(documents)
      return null
    } catch (error) {
      return {
        file: original,
        message: error instanceof Error ? error.message : 'Try again, or choose a different file.',
      }
    }
  }

  const send = async (files: File[]) => {
    // A retry toast can outlive the form. Only retry on the same live input.
    if (!files.length || !input.current || input.current.disabled) return
    if (latest.current.length + files.length > LIMITS.documentsPerExpense) {
      toast.error(`An expense can have up to ${LIMITS.documentsPerExpense} receipts.`)
      return
    }
    setUploading(true)
    const failures: { file: File; message: string }[] = []
    try {
      // Keep the form locked across the batch and decode only one photo at a time.
      for (const file of files) {
        if (!input.current) break
        const failure = await sendOne(file)
        if (failure) failures.push(failure)
      }
    } finally {
      setUploading(false)
      if (failures.length && input.current) setPendingFailures((previous) => [...previous, ...failures])
    }
  }

  // Show retry actions only once the input is enabled again, so clicking "Try again" is never dropped by an in-flight batch.
  useEffect(() => {
    if (props.busy || !pendingFailures.length) return
    const failed = pendingFailures
    setPendingFailures([])
    const [first] = failed
    if (!first) return
    toast.error(failed.length === 1 ? 'Could not upload the receipt' : `Could not upload ${failed.length} receipts`, {
      description: first.message,
      action: { label: 'Try again', onClick: () => void send(failed.map((item) => item.file)) },
    })
  }, [props.busy, pendingFailures])

  const opened = open === null ? undefined : props.documents[open]
  const shown = opened?.deleted ? undefined : opened
  return (
    <div
      className={cn('flex flex-wrap gap-3 rounded-lg', dragging && 'bg-accent ring-2 ring-ring ring-offset-2')}
      onDragOver={(event) => {
        if (!event.dataTransfer.types.includes('Files')) return
        event.preventDefault()
        event.dataTransfer.dropEffect = props.busy ? 'none' : 'copy'
        setDragging(!props.busy)
      }}
      onDragLeave={() => setDragging(false)}
      onDrop={(event) => {
        event.preventDefault()
        setDragging(false)
        void send(Array.from(event.dataTransfer.files))
      }}
    >
      {props.documents.map((doc, index) =>
        doc.deleted ? (
          <div key={doc.id} className="flex h-20 w-40 flex-col justify-between border bg-muted p-2 text-xs text-muted-foreground">
            <p>{tombstoneText(doc.deleted)}</p>
            <button type="button" disabled={props.busy} className="self-start underline" onClick={() => props.onChange(props.documents.filter((d) => d.id !== doc.id))}>
              Remove
            </button>
          </div>
        ) : (
          <button
            key={doc.id}
            type="button"
            onClick={() => setOpen(index)}
            className="relative flex h-20 w-20 flex-col items-center justify-center gap-1 overflow-hidden border bg-muted hover:bg-accent"
            aria-label={isPdfReceiptUrl(doc.url) ? `Open PDF receipt ${index + 1}` : `Open receipt ${index + 1}`}
          >
            {isPdfReceiptUrl(doc.url) ? (
              <PdfTile groupId={props.groupId} url={doc.url} />
            ) : (
              <img src={receiptDownloadPath({ groupId: props.groupId, url: doc.url })} alt="" width={doc.width} height={doc.height} className="h-full w-full object-cover" loading="lazy" />
            )}
          </button>
        ),
      )}
      <input
        ref={input}
        disabled={props.busy}
        type="file"
        multiple
        accept={RECEIPT_CONTENT_TYPES.join(',')}
        className="hidden"
        aria-label="Attach receipt"
        onChange={(event) => {
          const files = Array.from(event.target.files ?? [])
          event.target.value = ''
          void send(files)
        }}
      />
      <Button type="button" variant="outline" className="h-20 w-20" disabled={props.busy} onClick={() => input.current?.click()} aria-label="Attach receipt">
        {props.busy ? <Loader2 className="h-5 w-5 animate-spin" aria-hidden="true" /> : <Paperclip className="h-5 w-5" aria-hidden="true" />}
      </Button>
      <Dialog open={shown !== undefined} onOpenChange={(value) => !value && setOpen(null)}>
        <DialogContent className={cn('max-h-dvh overflow-y-auto', shown && 'max-w-[100vw]', shown && (isPdfReceiptUrl(shown.url) ? 'p-4 sm:max-w-4xl sm:p-6' : 'sm:max-w-3xl'))}>
          {shown && (
            <>
              {isPdfReceiptUrl(shown.url) ? (
                <PdfReceipt groupId={props.groupId} url={shown.url} />
              ) : (
                <>
                  <DialogTitle className="sr-only">Receipt</DialogTitle>
                  <img src={receiptDownloadPath({ groupId: props.groupId, url: shown.url })} alt="Receipt" className="max-h-[75dvh] w-full object-contain" />
                </>
              )}
              <div className="flex flex-wrap justify-end gap-2">
                {isPdfReceiptUrl(shown.url) && <PdfLinks groupId={props.groupId} url={shown.url} />}
                <Button
                  type="button"
                  variant="destructive"
                  disabled={props.busy}
                  className="gap-1"
                  onClick={() => {
                    props.onChange(props.documents.filter((d) => d.id !== shown.id))
                    setOpen(null)
                  }}
                >
                  <X className="h-4 w-4" aria-hidden="true" />
                  Remove receipt
                </Button>
                <Button type="button" variant="outline" onClick={() => setOpen(null)}>
                  Close
                </Button>
              </div>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  )
}
