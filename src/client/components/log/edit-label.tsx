// The label of an edit on the Log: a badge when the edit changed money, and
// quiet text when it changed only the description. A banknote, not a dollar sign,
// because a group can use any currency. The text label has the badge's padding
// and border width, so the icons of both line up in the Log's label column.
import { Banknote, Pencil } from 'lucide-react'
import { cn } from '~/client/cn'
import type { Activity } from '~/shared/api'
import { isBaseline } from '~/shared/history'
import { changedFields, editChange, revisionPair } from './revision-diff'

export function EditLabel({ activity, className }: { activity: typeof Activity.Type; className?: string }) {
  if (activity.type !== 'update_expense' || isBaseline(activity)) return null
  const pair = revisionPair(activity)
  const change = pair && editChange(changedFields(pair))
  if (!change) return null
  return change.kind === 'money' ? (
    <span
      className={cn('inline-flex w-fit items-center gap-1 rounded-full border border-foreground/25 bg-secondary px-2 text-xs/4 font-medium whitespace-nowrap text-foreground', className)}
      data-testid="edit-label-money"
    >
      <Banknote aria-hidden className="size-3.5 shrink-0" />
      {change.label}
    </span>
  ) : (
    <span className={cn('inline-flex w-fit items-start gap-1 px-[9px] text-xs/4 text-muted-foreground', className)} data-testid="edit-label-text">
      <Pencil aria-hidden className="mt-px size-3.5 shrink-0" />
      {change.label}
    </span>
  )
}
