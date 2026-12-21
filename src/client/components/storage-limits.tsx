// Settings, Storage and limits: receipt storage against the fair-use quota,
// the other per-account limits, and the caller's receipts with permanent
// delete. The limits come from src/shared/limits.ts, the usage from the server.
import { useInfiniteQuery, useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { useState } from 'react'
import { Trash2 } from 'lucide-react'
import { cn } from '~/client/cn'
import { formatMoment } from '~/client/dates'
import { afterWrite } from '~/client/queries/keys'
import { ownReceiptsQuery, storageUsageQuery } from '~/client/queries/storage'
import { rpc } from '~/client/rpc'
import { Button } from '~/client/ui/button'
import { ChoiceSelect } from '~/client/ui/choice-select'
import type { ReceiptOrder } from '~/shared/api'
import { FAIR_USE, FAIR_USE_LABELS, LIMITS, mebibytes, megabytes } from '~/shared/limits'
import { receiptDownloadPath } from '~/shared/paths'
import { isPdfReceiptUrl } from '~/shared/vocabulary'
import { DeleteDialog } from './delete-dialog'

export function StorageLimits() {
  const { data: usage } = useSuspenseQuery(storageUsageQuery)
  const { usedBytes, limitBytes, elsewhereBytes } = usage.receipts
  const percent = Math.min(100, (usedBytes / limitBytes) * 100)
  return (
    <section className="space-y-5 border-t pt-6" aria-labelledby="storage-heading">
      <div className="space-y-1">
        <h2 id="storage-heading" className="text-xl font-medium">
          Storage and limits
        </h2>
        <p className="text-sm text-muted-foreground">{FAIR_USE} There is no paid plan.</p>
      </div>
      <div className="space-y-2">
        <div className="flex items-baseline justify-between gap-3 text-sm">
          <span className="font-medium">Receipt storage</span>
          <span className="num">
            {megabytes(usedBytes)} of {megabytes(limitBytes)}
          </span>
        </div>
        <div
          role="meter"
          aria-label="Receipt storage used"
          aria-valuemin={0}
          aria-valuemax={limitBytes}
          aria-valuenow={usedBytes}
          aria-valuetext={`${megabytes(usedBytes)} of ${megabytes(limitBytes)}`}
          className="h-2 overflow-hidden rounded-full bg-muted"
        >
          {/* A sliver stays visible for a small nonzero use. */}
          <div
            className={cn('h-full rounded-full', percent >= 90 ? 'bg-destructive' : 'bg-primary')}
            style={{ width: `${percent}%`, minWidth: usedBytes > 0 ? '0.25rem' : 0 }}
          />
        </div>
        <p className="text-sm text-muted-foreground">
          Receipts you upload count here until you delete them. Download a group’s receipts from its Expenses tab, under Export.
        </p>
        {elsewhereBytes > 0 && (
          <p className="text-sm text-muted-foreground">
            {megabytes(elsewhereBytes)} of this is in groups you left. An admin of those groups can delete these receipts.
          </p>
        )}
      </div>
      <dl className="grid gap-x-6 gap-y-2 text-sm sm:grid-cols-2">
        <Limit label="Groups you created" value={`${usage.groups.created} of ${usage.groups.limit}`} />
        <Limit label="API keys" value={`${usage.apiKeys.count} of ${usage.apiKeys.limit}`} />
        <Limit label="People in one group" value={`Up to ${LIMITS.participantsPerGroup}`} />
        <Limit label="Changes" value={`About ${LIMITS.writesPerMinute} a minute`} />
        <Limit label={FAIR_USE_LABELS.receiptBytes} value={`Up to ${mebibytes(LIMITS.receiptBytes)}`} />
      </dl>
      <Receipts />
    </section>
  )
}

function Limit(props: { label: string; value: string }) {
  return (
    <div className="flex justify-between gap-3 border-b py-1.5">
      <dt className="text-muted-foreground">{props.label}</dt>
      <dd className="num">{props.value}</dd>
    </div>
  )
}

const ORDERS = [
  { value: 'largest', label: 'Largest first' },
  { value: 'oldest', label: 'Oldest first' },
] as const satisfies ReadonlyArray<{ value: typeof ReceiptOrder.Type; label: string }>

function Receipts() {
  const queryClient = useQueryClient()
  const [order, setOrder] = useState<typeof ReceiptOrder.Type>('largest')
  const pages = useInfiniteQuery(ownReceiptsQuery(order))
  const receipts = pages.data?.pages.flatMap((page) => page.receipts) ?? []
  return (
    <div className="space-y-3">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <h3 className="font-medium">Your receipts</h3>
        <label className="flex items-center gap-2 text-sm">
          <span className="text-muted-foreground">Sort</span>
          <ChoiceSelect aria-label="Sort receipts" wrapperClassName="w-40" value={order} options={ORDERS} onChange={setOrder} />
        </label>
      </div>
      {pages.isPending ? (
        <p className="text-sm text-muted-foreground">Loading receipts…</p>
      ) : pages.isError ? (
        <p role="alert" className="text-sm text-destructive">
          Could not load your receipts.
        </p>
      ) : receipts.length === 0 ? (
        <p className="text-sm text-muted-foreground">No receipts.</p>
      ) : (
        <ul className="divide-y border-y">
          {receipts.map((receipt) => (
            <li key={receipt.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2 py-3">
              <div className="min-w-0 flex-1 basis-56 text-sm">
                <p className="truncate font-medium">
                  {receipt.expense ? `${receipt.expense.deleted ? 'Deleted expense: ' : ''}${receipt.expense.title}` : 'Not on an expense'}
                </p>
                <p className="text-muted-foreground">
                  {receipt.groupName ?? 'No group'} · {isPdfReceiptUrl(receipt.url) && <span className="mr-1 rounded border px-1 text-xs font-medium">PDF</span>}
                  <span className="num">{megabytes(receipt.bytes)} · {formatMoment.date(receipt.createdAt)}</span>
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <Button asChild variant="outline" size="sm">
                  <a href={receipt.downloadUrl} target="_blank" rel="noopener noreferrer">
                    Open
                  </a>
                </Button>
                <Button asChild variant="outline" size="sm">
                  <a href={receiptDownloadPath({ groupId: receipt.groupId, url: receipt.url, download: true })}>Download</a>
                </Button>
                <DeleteDialog
                  trigger={
                    <Button variant="outline" size="sm">
                      <Trash2 className="h-4 w-4" aria-hidden="true" />
                      Delete
                    </Button>
                  }
                  title="Delete this receipt permanently?"
                  description={`This frees ${megabytes(receipt.bytes)}. The file is removed for everyone in ${receipt.groupName ?? 'this expense'}, also from the log. The log shows who deleted it and when. You cannot undo this.`}
                  onConfirm={async () => {
                    await rpc((api) => api('storage.deleteReceipts', { receiptIds: [receipt.id] }))
                    // The expense has a new revision too, in any group.
                    await afterWrite({ queryClient, scope: 'account' })
                  }}
                />
              </div>
            </li>
          ))}
        </ul>
      )}
      {pages.hasNextPage && (
        <Button variant="outline" size="sm" disabled={pages.isFetchingNextPage} onClick={() => void pages.fetchNextPage()}>
          {pages.isFetchingNextPage ? 'Loading…' : 'Show more'}
        </Button>
      )}
    </div>
  )
}
