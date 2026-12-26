import { useInfiniteQuery, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { ChevronRight } from 'lucide-react'
import type { ReactNode } from 'react'
import { cn } from '~/client/cn'
import { EditLabel } from '~/client/components/log/edit-label'
import { ActivityRevision } from '~/client/components/log/revision'
import { deletedIds } from '~/client/components/people'
import { formatMoment } from '~/client/dates'
import { activityParts, DATE_GROUPS, dateGroup } from '~/client/components/log/activity-text'
import { editorLink } from '~/client/editor-link'
import { describeError } from '~/client/errors'
import { useInfiniteScroll } from '~/client/hooks'
import { groupQuery } from '~/client/queries/groups'
import { activitiesQuery } from '~/client/queries/history'
import { Skeleton } from '~/client/ui/skeleton'
import type { Activity } from '~/shared/api'

type ActivityItem = typeof Activity.Type

export const Route = createFileRoute('/$group/activity')({
  loader: ({ context }) => context.queryClient.ensureInfiniteQueryData(activitiesQuery(context.groupId)),
  pendingComponent: LogLoading,
  component: LogTab,
})

// ---------- summaries (P-HIST-68) ----------

function Summary({ activity }: { activity: ActivityItem }) {
  // One weight for the people and expenses in a line, instead of bold and italic.
  return (
    <>
      {activityParts(activity).map((part, index) =>
        part.strong ? (
          <span key={index} className="font-medium text-foreground">
            {part.text}
          </span>
        ) : (
          part.text
        ),
      )}
    </>
  )
}

// ---------- page ----------

function LogHeader({ children }: { children: ReactNode }) {
  return (
    <section>
      <h2 className="text-xl font-semibold tracking-tight">Log</h2>
      <p className="mb-6 text-sm text-muted-foreground">All changes in this group.</p>
      {children}
    </section>
  )
}

function Placeholder({ ref }: { ref?: React.Ref<HTMLDivElement> }) {
  return (
    <div ref={ref} className="flex flex-col gap-4" aria-label="Loading">
      <Skeleton className="mt-2 h-3 w-24" />
      {[0, 1, 2, 3, 4].map((i) => (
        <div key={i} className="flex gap-2 p-2">
          <Skeleton className="h-3 w-12" />
          <Skeleton className="h-3 w-48" />
        </div>
      ))}
    </div>
  )
}

function LogLoading() {
  return (
    <LogHeader>
      <Placeholder />
    </LogHeader>
  )
}

function LogTab() {
  const { group } = Route.useParams()
  const { groupId } = Route.useRouteContext()
  const query = useInfiniteQuery(activitiesQuery(groupId))
  // The group layout's loader has already loaded the group.
  const { data: summary } = useSuspenseQuery(groupQuery(groupId))
  const deletedPeople = deletedIds(summary.participants)
  // The next page loads when its placeholder scrolls into view (P-HIST-65).
  const more = useInfiniteScroll<HTMLDivElement>(query)

  if (query.error)
    return (
      <LogHeader>
        <p role="alert" className="text-sm">
          {describeError(query.error).message}
        </p>
      </LogHeader>
    )
  if (!query.data) return <LogLoading />
  const activities = query.data.pages.flatMap((p) => p.activities)
  if (activities.length === 0)
    return (
      <LogHeader>
        <p className="py-6 text-sm">No changes yet.</p>
      </LogHeader>
    )
  const today = new Date()
  const byGroup = Map.groupBy(activities, (a) => dateGroup(new Date(a.time), today))
  return (
    <LogHeader>
      <div className="space-y-6">
        {DATE_GROUPS.map(([key, label]) => {
          const items = byGroup.get(key)
          if (!items?.length) return null
          return (
            <div key={key}>
              <h3 className="eyebrow">{label}</h3>
              <div className="divide-y divide-border/50">
                {items.map((activity) => (
                  <LogItem key={activity.id} group={group} groupId={groupId} activity={activity} deletedPeople={deletedPeople} showDate={key !== 'today' && key !== 'yesterday'} />
                ))}
              </div>
            </div>
          )
        })}
        {query.hasNextPage && <Placeholder ref={more} />}
      </div>
    </LogHeader>
  )
}

function LogItem({ group, groupId, activity, deletedPeople, showDate }: { group: string; groupId: string; activity: ActivityItem; deletedPeople: ReadonlySet<string>; showDate: boolean }) {
  const navigate = useNavigate()
  // Only events of a live expense open it; deleted expenses are not clickable (P-HIST-70).
  const link = activity.expense && activity.expenseId ? editorLink({ group, expenseId: activity.expenseId, kind: activity.expense.kind }) : undefined
  return (
    // -mx-2: the text lines up with the headings, and the hover surface reaches past it.
    <div
      className={cn('group -mx-2 flex items-start gap-3 px-2 py-2 text-sm hover:bg-accent sm:py-2.5', link && 'cursor-pointer')}
      onClick={link ? () => void navigate(link) : undefined}
      data-testid="log-item"
    >
      <div className={cn('shrink-0 text-xs/5 text-muted-foreground', showDate ? 'w-24' : 'w-16')}>
        {showDate && (
          <time className="block" dateTime={activity.time}>
            {formatMoment.date(activity.time)}
          </time>
        )}
        <time className="block num" dateTime={activity.time}>
          {formatMoment.time(activity.time)}
        </time>
      </div>
      {/* From sm up, the edit labels sit in one column of their own, so they line up. On a phone they take a line under the summary. */}
      <div className="min-w-0 flex-1 break-words sm:grid sm:grid-cols-[minmax(0,1fr)_11rem] sm:gap-x-4">
        {/* The connecting words are muted; names and titles stay in ink. */}
        <div className="leading-5 text-muted-foreground sm:col-start-1 sm:row-start-1">
          <Summary activity={activity} />
        </div>
        <EditLabel activity={activity} className="mt-1 sm:col-start-2 sm:row-start-1 sm:mt-0.5" />
        <div className="sm:col-span-2 sm:col-start-1">
          <ActivityRevision activity={activity} groupId={groupId} deletedPeople={deletedPeople} />
        </div>
      </div>
      {link && (
        <Link {...link} onClick={(e) => e.stopPropagation()} aria-label="Open expense" className="hidden h-5 w-5 shrink-0 self-center text-muted-foreground/40 group-hover:text-foreground sm:flex">
          <ChevronRight className="h-4 w-4" />
        </Link>
      )}
    </div>
  )
}
