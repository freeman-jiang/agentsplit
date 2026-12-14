// What the group Log says about each change, apart from its markup, so the web
// Log and the iPhone app (scripts/ios-ledger.ts) word and group it the same way.
import { WEEK_STARTS_ON } from '~/client/dates'
import type { ActivityType } from '~/shared/vocabulary'
import { isBaseline } from '~/shared/history'

/** A piece of a Log line; `strong` marks the people and expenses it names. */
export type ActivityPart = { readonly text: string; readonly strong: boolean }

type Summarized = { readonly type: ActivityType; readonly actorName: string | null; readonly data: string | null; readonly expenseRevision: number | null; readonly source: string }

const plain = (text: string): ActivityPart => ({ text, strong: false })
const strong = (text: string): ActivityPart => ({ text, strong: true })

/** The Log line of one change (P-HIST-68). */
export function activityParts(activity: Summarized): readonly ActivityPart[] {
  const who = strong(activity.actorName ?? 'Someone')
  // The server fills an expense event's `data` with the title of its latest saved state (activityText in server/activity.ts).
  const title = strong(`“${activity.data ?? ''}”`)
  if (isBaseline(activity)) return [plain('The log starts here for '), strong(activity.data ?? '')]
  switch (activity.type) {
    case 'create_group':
      return [who, plain(' created the group')]
    case 'join_group':
      return [who, plain(' joined the group')]
    case 'leave_group':
      return [who, plain(' left the group')]
    case 'update_group':
      // Access changes name people, never emails or user IDs (P-ACCESS-30).
      return activity.data ? [plain(`${activity.data} by `), who, plain('.')] : [who, plain(' changed the group settings.')]
    case 'create_expense':
      return [who, plain(' added the expense '), title, plain('.')]
    case 'update_expense':
      return [who, plain(' edited the expense '), title, plain('.')]
    case 'delete_expense':
      return [who, plain(' deleted the expense '), title, plain('.')]
  }
}

// ---------- date groups (P-HIST-66) ----------

export const DATE_GROUPS = [
  ['today', 'Today'],
  ['yesterday', 'Yesterday'],
  ['earlierThisWeek', 'Earlier this week'],
  ['lastWeek', 'Last week'],
  ['earlierThisMonth', 'Earlier this month'],
  ['lastMonth', 'Last month'],
  ['earlierThisYear', 'Earlier this year'],
  ['lastYear', 'Last year'],
  ['older', 'Older'],
] as const
export type DateGroup = (typeof DATE_GROUPS)[number][0]

const startOfDay = (d: Date) => new Date(d.getFullYear(), d.getMonth(), d.getDate())
const addDays = (d: Date, days: number) => new Date(d.getFullYear(), d.getMonth(), d.getDate() + days)
const startOfWeek = (d: Date) => addDays(startOfDay(d), -((d.getDay() - WEEK_STARTS_ON + 7) % 7))
const sameDay = (a: Date, b: Date) => startOfDay(a).getTime() === startOfDay(b).getTime()
const monthIndex = (d: Date) => d.getFullYear() * 12 + d.getMonth()

/** The current app's buckets, in local time. */
export function dateGroup(date: Date, today: Date): DateGroup {
  if (sameDay(date, today)) return 'today'
  if (sameDay(date, addDays(today, -1))) return 'yesterday'
  if (sameDay(startOfWeek(date), startOfWeek(today))) return 'earlierThisWeek'
  if (sameDay(startOfWeek(date), startOfWeek(addDays(today, -7)))) return 'lastWeek'
  if (monthIndex(date) === monthIndex(today)) return 'earlierThisMonth'
  if (monthIndex(date) === monthIndex(today) - 1) return 'lastMonth'
  if (date.getFullYear() === today.getFullYear()) return 'earlierThisYear'
  if (date.getFullYear() === today.getFullYear() - 1) return 'lastYear'
  return 'older'
}
