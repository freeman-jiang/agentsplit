import { useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link } from '@tanstack/react-router'
import { Pencil } from 'lucide-react'
import { useGroupTarget, useOpenedEntry } from '~/client/components/entry-write'
import { ExpenseLog } from '~/client/components/log/expense-log'
import { deletedIds } from '~/client/components/people'
import { PaymentForm } from '~/client/components/payment-form'
import { isSimplePayment } from '~/client/components/payment-draft'
import { balancesQuery, expenseDetailQuery } from '~/client/queries/expenses'
import { groupQuery } from '~/client/queries/groups'
import { Button } from '~/client/ui/button'

export const Route = createFileRoute('/$group/payments/$expenseId/edit')({
  loader: ({ context, params }) => Promise.all([context.queryClient.ensureQueryData(expenseDetailQuery(context.groupId, params.expenseId)), context.queryClient.ensureQueryData(balancesQuery(context.groupId))]),
  component: EditPayment,
})

function EditPayment() {
  const { group, expenseId } = Route.useParams()
  const { groupId } = Route.useRouteContext()
  const { data: g } = useSuspenseQuery(groupQuery(groupId))
  const { data: saved } = useSuspenseQuery(expenseDetailQuery(groupId, expenseId))
  const opened = useOpenedEntry({ groupId, detail: saved })
  const { detail } = opened
  const target = useGroupTarget({ groupId, group, kind: 'payment' })
  // Any other shape keeps every detail in the expense editor (P-BAL-89).
  if (!isSimplePayment(detail.expense))
    return (
      <div className="space-y-3 rounded-2xl border bg-card p-4">
        <p>This payment has more than one sender or recipient. Edit it in the expense form.</p>
        <Button asChild>
          <Link to="/$group/expenses/$expenseId/edit" params={{ group, expenseId }}>
            <Pencil className="h-4 w-4" aria-hidden="true" />
            Open expense form
          </Link>
        </Button>
      </div>
    )
  return (
    <>
      <PaymentForm
        key={opened.key}
        mode="edit"
        detail={detail}
        participants={g.participants}
        target={target}
        onReload={() => void opened.reload()}
      />
      <ExpenseLog groupId={groupId} expenseId={expenseId} deletedPeople={deletedIds(g.participants)} />
    </>
  )
}
