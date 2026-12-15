import { useQuery, useQueryClient, type UseQueryResult } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { useRef, useState, type ReactNode } from 'react'
import { ArrowLeft, Plus } from 'lucide-react'
import { useGroupTarget, type EntryTarget } from '~/client/components/entry-write'
import { ExpenseForm, type ExpenseHeading } from '~/client/components/expense-form'
import { isIncome, newExpenseState, type FormState } from '~/client/components/expense-form-state'
import { selectable } from '~/client/components/people'
import { describeError } from '~/client/errors'
import { referenceQuery } from '~/client/queries/expenses'
import { expenseContextQuery, feedOptionsQuery } from '~/client/queries/feed'
import { groupQuery } from '~/client/queries/groups'
import { afterWrite } from '~/client/queries/keys'
import { rpc } from '~/client/rpc'
import { oneOf, searchParams, textParam } from '~/client/search'
import { Button } from '~/client/ui/button'
import { DisclosureSummary } from '~/client/ui/disclosure'
import { Input } from '~/client/ui/input'
import { NativeSelect } from '~/client/ui/native-select'
import type { FeedOptions, Group, Reference, UngroupedResult } from '~/shared/api'
import { DEFAULT_CURRENCY } from '~/shared/currencies'
import { INVITED_PERSON_PROBLEM, invitedPerson, normalizeEmail } from '~/shared/groups'
import { randomId } from '~/shared/ids'
import { LIMITS } from '~/shared/limits'
import { InvitationLink } from './-private-context'

// Reuse the intent preload on entry and recent reads during quick switches.
// afterWrite still invalidates the destination immediately.
const editorGroup = (id: string) => ({ ...groupQuery(id), staleTime: 30_000 })

const parseSearch = searchParams({ group: textParam, from: oneOf(['home'] as const) })

export const Route = createFileRoute('/expenses/create')({
  validateSearch: parseSearch,
  loaderDeps: ({ search }) => ({ group: search.group }),
  loader: ({ context: { queryClient }, deps }) => {
    const match = queryClient.getQueryData(feedOptionsQuery.queryKey)?.groups.find((g) => g.id === deps.group)
    if (match) void queryClient.prefetchQuery(editorGroup(match.id))
    void queryClient.prefetchQuery(feedOptionsQuery)
    void queryClient.prefetchQuery(referenceQuery)
  },
  component: NewExpense,
})

type Person = { id: string; name: string; email: string; userId?: string }
type Options = typeof FeedOptions.Type
type Invitations = (typeof UngroupedResult.Type)['invitations']

function NewExpense() {
  const options = useQuery(feedOptionsQuery)
  if (!options.data) return <ReadStatus reads={[options]} />
  return <ExpenseSetup options={options.data} directory={options} />
}

type Read = Pick<UseQueryResult, 'error' | 'isFetching' | 'refetch'>

/** Keep an open editor mounted when a background refresh loses its connection. */
function ReadStatus({ reads }: { reads: Read[] }) {
  const failed = reads.filter((read) => read.error)
  const retry = () => {
    for (const read of failed) void read.refetch()
  }
  const error = failed[0]?.error
  if (!error || failed.some((read) => read.isFetching)) return <p role="status">Loading people and groups…</p>
  return (
    <div role="alert" className="space-y-2">
      <p>{describeError(error).message}</p>
      <Button type="button" variant="outline" onClick={retry}>Try again</Button>
    </div>
  )
}

function ExpenseSetup({ options, directory }: { options: Options; directory: Read }) {
  const self = options.people.find((p) => p.id === options.userId)
  // One ID per form: a retried save cannot create a second expense.
  const [id] = useState(() => randomId())
  const [people, setPeople] = useState<Person[]>(() => (self ? [{ id: randomId(), userId: self.id, name: self.name, email: self.email }] : []))
  const search = Route.useSearch()
  const [groupId, setGroupId] = useState(() => {
    if (search.from === 'home') return options.groups[0]?.id ?? ''
    return options.groups.find((g) => g.id === search.group)?.id ?? ''
  })
  const [details, setDetails] = useState<Details>()
  const available = options.groups.some((g) => g.id === groupId)
  const group = useQuery({ ...editorGroup(groupId), enabled: available })
  const [name, setName] = useState('')
  const [email, setEmail] = useState('')
  const [error, setError] = useState('')
  const [editing, setEditing] = useState(false)
  const [invitations, setInvitations] = useState<Invitations | null>(null)
  const reference = useQuery(referenceQuery)
  if (!self) return <p role="alert">Could not load your account.</p>
  if (invitations)
    return (
      <div className="space-y-5">
        <h1 className="font-display text-3xl">Expense saved</h1>
        <p>Send each person their invitation link. Each link works only for its email address.</p>
        {invitations.map((invitation) => (
          <label key={invitation.email} className="block space-y-2 text-sm">
            <span>{invitation.email}</span>
            <InvitationLink url={invitation.url} />
          </label>
        ))}
        <Button asChild>
          <Link to="/expenses/$expenseId" params={{ expenseId: id }}>
            View expense
          </Link>
        </Button>
      </div>
    )
  if (editing)
    return (
      <div className="space-y-5">
        <p className="text-sm text-muted-foreground">
          No group · Private to {people.map((p) => p.name).join(', ')}. You can add receipts after you save.
        </p>
        {reference.data ? (
          <PrivateExpense id={id} people={people} selfId={self.id} reference={reference.data} onInvitations={setInvitations}
            details={details} changePeople={(state) => {
              setDetails(detailsOf(state))
              setEditing(false)
            }} />
        ) : (
          <>
            <Button variant="ghost" onClick={() => setEditing(false)}>Change people</Button>
            <ReadStatus reads={[reference]} />
          </>
        )}
      </div>
    )
  const addInvited = () => {
    const invited = invitedPerson({ name, email })
    if (!invited) return setError(INVITED_PERSON_PROBLEM)
    if (people.some((p) => normalizeEmail(p.email) === invited.email)) return setError('That person is already in the list.')
    // A known contact's email links that account, so no invitation is needed.
    const existing = options.people.find((p) => normalizeEmail(p.email) === invited.email)
    setPeople((current) => [...current, { id: randomId(), name: existing?.name ?? invited.name, email: invited.email, ...(existing ? { userId: existing.id } : {}) }])
    setName('')
    setEmail('')
    setError('')
  }
  const reads = [directory, group, reference]
  const heading = ({ state: draft, locked }: Partial<ExpenseHeading> = {}) => (
    <div className="space-y-4">
      <Link to="/" className="text-sm underline">← Expenses</Link>
      <h1 className="font-display text-3xl">{draft && isIncome(draft.amount) ? 'Add income' : 'Add expense'}</h1>
      <label className="block space-y-2 text-sm">
        <span>Group</span>
        <NativeSelect aria-label="Group" value={groupId} disabled={locked} onChange={(event) => {
          if (draft) setDetails(detailsOf(draft))
          setGroupId(event.target.value)
          setError('')
        }}>
          {groupId && !available && <option value={groupId} disabled>Group unavailable</option>}
          <option value="">No group</option>
          {options.groups.map((g) => <option key={g.id} value={g.id}>{g.name}</option>)}
        </NativeSelect>
      </label>
      {reads.some((read) => read.error) && (draft || !groupId) && <ReadStatus reads={reads} />}
      {!!draft?.documents.length && <p className="text-sm">Remove receipts before changing groups.</p>}
    </div>
  )
  if (groupId) {
    if (!available) return <div className="space-y-4">{heading()}<p role="alert">Choose an available group.</p></div>
    if (!group.data || group.data.id !== groupId || !reference.data) {
      return <div className="space-y-4">{heading()}<ReadStatus reads={reads} /></div>
    }
    return <HomeExpense key={groupId} id={id} group={group.data} reference={reference.data} details={details} heading={heading} />
  }
  return (
    <div className="max-w-2xl space-y-6">
      {heading()}
      <section className="space-y-4" aria-label="People">
        <h2 className="text-xl font-semibold tracking-tight">People</h2>
        <ul className="divide-y overflow-hidden rounded-2xl border px-4">
          {people.map((p) => (
            <li key={p.id} className="flex items-center justify-between gap-4 py-3">
              <div>
                <p className="text-sm font-medium">
                  {p.name}
                  {p.userId === self.id ? ' (you)' : ''}
                </p>
                <p className="text-xs text-muted-foreground">
                  {p.email}
                  {!p.userId ? ' · Invitation needed' : ''}
                </p>
              </div>
              {p.userId !== self.id && (
                <Button size="sm" variant="ghost" aria-label={`Remove ${p.name}`} onClick={() => setPeople((current) => current.filter((person) => person.id !== p.id))}>
                  Remove
                </Button>
              )}
            </li>
          ))}
        </ul>
        <label className="block space-y-2 text-sm">
          <span>Add an existing person</span>
          <NativeSelect
            value=""
            onChange={(event) => {
              const person = options.people.find((p) => p.id === event.target.value)
              if (person) setPeople((current) => [...current, { id: randomId(), userId: person.id, name: person.name, email: person.email }])
            }}
          >
            <option value="">Choose a person</option>
            {options.people
              .filter((p) => !people.some((chosen) => normalizeEmail(chosen.email) === normalizeEmail(p.email)))
              .map((p) => (
                <option key={p.id} value={p.id}>
                  {p.name} ({p.email})
                </option>
              ))}
          </NativeSelect>
        </label>
        <details className="rounded-2xl border px-4 py-1">
          <DisclosureSummary>Invite someone new by email</DisclosureSummary>
          <div className="space-y-3 pt-2 pb-3">
            <label className="block space-y-2 text-sm">
              <span>Name</span>
              <Input value={name} maxLength={LIMITS.nameMax} onChange={(e) => setName(e.target.value)} />
            </label>
            <label className="block space-y-2 text-sm">
              <span>Email</span>
              <Input type="email" value={email} onChange={(e) => setEmail(e.target.value)} />
            </label>
            <Button variant="outline" onClick={addInvited}>
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add person
            </Button>
            <p className="text-xs text-muted-foreground">After you save, you get an invitation link to send. AgentSplit does not send email or messages.</p>
          </div>
        </details>
      </section>
      {error && (
        <p role="alert" className="text-sm text-destructive">
          {error}
        </p>
      )}
      <Button disabled={people.length < 2 || options.categories.length === 0} onClick={() => setEditing(true)}>
        Continue to expense
      </Button>
    </div>
  )
}

// Keep what the expense was for. People, currency, receipts and split defaults belong to the group.
function detailsOf({ title, amount, expenseDate, vendor, notes, categoryId }: FormState) {
  return { title, amount, expenseDate, vendor, notes, categoryId }
}
type Details = ReturnType<typeof detailsOf>

function HomeExpense(props: {
  id: string
  group: typeof Group.Type
  reference: typeof Reference.Type
  details: Details | undefined
  heading: (data?: ExpenseHeading) => ReactNode
}) {
  const { group } = props
  const target = useGroupTarget({ groupId: group.id })
  const people = selectable({ people: group.participants, keep: [] })
  const [initial] = useState(() => ({
    ...newExpenseState({ groupId: group.id, participants: people.map((p) => p.id), viewer: group.participantId, defaultCurrency: group.defaultCurrency, prefill: {} }),
    ...props.details,
  }))
  if (!people.length) return <div className="space-y-4">{props.heading()}<p>Add someone in group settings or choose another group.</p></div>
  return (
    <ExpenseForm mode="create" expenseId={props.id} participants={people} reference={props.reference} target={target} initial={initial}
      heading={(data) => (
        <>
          {props.heading(data)}
          {people.length === 1 && <p className="text-sm text-muted-foreground">{people[0]?.name} is the only person in this group. Add others in group settings to split the cost.</p>}
        </>
      )}
    />
  )
}

/** The full expense form for a new ungrouped expense, with the people chosen above. */
function PrivateExpense(props: {
  id: string
  people: readonly Person[]
  selfId: string
  reference: typeof Reference.Type
  onInvitations: (invitations: Invitations) => void
  details: Details | undefined
  changePeople: (state: FormState) => void
}) {
  const { id, people } = props
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const me = people.find((p) => p.userId === props.selfId)
  const [initial] = useState(() => ({
    ...newExpenseState({ groupId: null, participants: people.map((p) => p.id), viewer: me?.id ?? null, defaultCurrency: DEFAULT_CURRENCY, prefill: {} }),
    ...props.details,
  }))
  const invitations = useRef<Invitations>([])
  const contextId = useRef<string | null>(null)
  // The private context is created with the expense; until then there is no group for receipts.
  const target: EntryTarget = {
    groupId: null,
    privateExpense: true,
    back: { to: '/' },
    save: async ({ expense, idempotencyKey }) => {
      const result = await rpc((api) =>
        api('expenses.createUngrouped', {
          expenseId: id,
          idempotencyKey,
          expense,
          people: people.map((p) => (p.userId ? { kind: 'account', id: p.id, userId: p.userId } : { kind: 'email', id: p.id, name: p.name, email: p.email })),
        }),
      )
      invitations.current = result.invitations
      contextId.current = result.groupId
    },
    exists: (expenseId) => queryClient.fetchQuery(expenseContextQuery(expenseId)).then(() => true, () => false),
    // The saved expense opens, or its invitations show first (P-UNGROUP-19).
    leave: async ({ alreadySaved }) => {
      // An earlier attempt that saved the expense left no answer here; its context comes from the expense.
      const groupId = contextId.current ?? (await queryClient.fetchQuery(expenseContextQuery(id))).group.id
      await afterWrite({ queryClient, scope: 'group', groupId })
      if (!alreadySaved && invitations.current.length) props.onInvitations(invitations.current)
      else await navigate({ to: '/expenses/$expenseId', params: { expenseId: id } })
    },
  }
  return (
    <ExpenseForm mode="create" expenseId={id} participants={people.map((p) => ({ id: p.id, name: p.name, deletedAt: null }))} reference={props.reference} target={target} initial={initial}
      heading={({ state, locked }) => (
        <>
          <Button type="button" variant="ghost" disabled={locked} onClick={() => props.changePeople(state)}>
            <ArrowLeft className="h-4 w-4" aria-hidden="true" />
            Change people
          </Button>
          <h1 className="font-display text-3xl">{isIncome(state.amount) ? 'Add income' : 'Add expense'}</h1>
        </>
      )}
    />
  )
}
