// The label after an edit on the Log: a badge when the edit changed money, and
// quiet text when it changed only the description.
import type { Activity } from '~/shared/api'
import { isBaseline } from '~/shared/history'
import { changedFields, editChange, revisionPair } from './revision-diff'

export function EditLabel({ activity }: { activity: typeof Activity.Type }) {
  if (activity.type !== 'update_expense' || isBaseline(activity)) return null
  const pair = revisionPair(activity)
  const change = pair && editChange(changedFields(pair))
  if (!change) return null
  return change.kind === 'money' ? (
    <span className="ml-1.5 inline-flex rounded-full border border-foreground/25 bg-secondary px-2 text-xs/4 font-medium whitespace-nowrap text-foreground" data-testid="edit-label-money">
      {change.label}
    </span>
  ) : (
    <span className="ml-1.5 text-xs text-muted-foreground" data-testid="edit-label-text">
      · {change.label}
    </span>
  )
}
