// The parts of the /expenses pages that show where an expense lives.
import type { UseQueryResult } from '@tanstack/react-query'
import { Link } from '@tanstack/react-router'
import { useState } from 'react'
import { describeError } from '~/client/errors'
import type { ExpenseContext } from '~/shared/api'
import { Input } from '~/client/ui/input'
import { groupRef } from '~/shared/groups'

/** Keep an open draft through a failed refresh. Only a successful read can open it again after a refusal. */
export function useExpenseRead<T extends object>({ data, error }: UseQueryResult<T>) {
  const failure = error && describeError(error)
  // Query keeps the last result even after a refusal. A later network error must not restore it.
  const [opened, setOpened] = useState(error ? undefined : data)
  const current = !failure || (failure.kind === 'unknown' && opened === data) ? data : undefined
  if (current !== opened) setOpened(current)
  const status = failure ? <p role="alert">{failure.message}</p> : data ? null : <p role="status">Loading expense…</p>
  return { data: current, status }
}

/**
 * The line above an expense or a repayment: back to the dashboard, and the
 * group, or the people of a private expense. A repayment names what it repays.
 */
export function PrivateContextHeader({ data, repayment }: { data: typeof ExpenseContext.Type; repayment: boolean }) {
  return (
    <>
      <div className="flex flex-wrap items-center justify-between gap-3 text-sm">
        <Link to="/" className="underline">
          ← All expenses
        </Link>
        {data.context ? (
          <span className="text-muted-foreground">No group · Private to {data.participants.map((p) => p.name).join(', ')}</span>
        ) : (
          <Link to="/$group/expenses" params={{ group: groupRef(data.group) }} className="underline">
            {data.group.name}
          </Link>
        )}
      </div>
      {data.context && repayment && (
        <p className="text-sm">
          Payment for{' '}
          <Link to="/expenses/$expenseId" params={{ expenseId: data.context.expenseId }} className="underline">
            {data.context.title}
          </Link>
        </p>
      )}
    </>
  )
}

/** A private invitation link, selected whole on focus so it is easy to copy. */
export function InvitationLink({ url }: { url: string }) {
  return <Input readOnly value={url} onFocus={(event) => event.currentTarget.select()} />
}
