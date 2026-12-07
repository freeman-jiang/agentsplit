import { useQueryClient, useSuspenseQuery } from '@tanstack/react-query'
import { createFileRoute, Link, useNavigate } from '@tanstack/react-router'
import { Plus, Trash2 } from 'lucide-react'
import { useEffect, useState } from 'react'
import { meQuery, requireSignedIn } from '~/client/queries/session'
import { GroupForm } from '~/client/components/group-form'
import { InvitationLink } from '~/client/components/invitation-link'
import { afterWrite } from '~/client/queries/keys'
import { newIdempotencyKey, rpc } from '~/client/rpc'
import { Button } from '~/client/ui/button'
import { Card, CardContent, CardDescription, CardFooter, CardHeader, CardTitle } from '~/client/ui/card'
import { Input } from '~/client/ui/input'
import type { GroupCreated } from '~/shared/api'
import { DEFAULT_CURRENCY } from '~/shared/currencies'
import { EMAIL, groupRef, normalizeEmail } from '~/shared/groups'
import { LIMITS } from '~/shared/limits'

export const Route = createFileRoute('/groups/create')({
  beforeLoad: ({ context, location }) => requireSignedIn({ queryClient: context.queryClient, location }),
  component: CreateGroup,
})

type PersonRow = { key: number; name: string; email: string; emailTouched: boolean }

let nextRow = 0

/**
 * The problem with each row's optional email, by row key: the checks of an
 * invite that the form can make before saving. The server makes them all again.
 */
function emailProblems(data: { people: readonly PersonRow[]; myEmail: string | null }) {
  const emails = data.people.map((p) => normalizeEmail(p.email))
  return new Map(
    data.people.map((person, index) => {
      const email = emails[index] ?? ''
      const problem = !email
        ? null
        : !EMAIL.test(email)
          ? 'Enter a valid email.'
          : !person.name.trim()
            ? 'Enter a name for this person.'
            : email === data.myEmail
              ? 'This is your email. You are already in the group.'
              : emails.indexOf(email) !== index
                ? 'Another person has this email.'
                : null
      return [person.key, problem]
    }),
  )
}

function CreateGroup() {
  const { data: me } = useSuspenseQuery(meQuery)
  const queryClient = useQueryClient()
  const navigate = useNavigate()
  const [people, setPeople] = useState<PersonRow[]>([])
  const [submitted, setSubmitted] = useState(false)
  // The new invitation links exist only in this page's memory (P-ACCESS-24).
  const [created, setCreated] = useState<{ group: typeof GroupCreated.Type; name: string } | null>(null)
  // One key per form: a resubmitted create after a lost response returns the same group.
  const [idempotencyKey] = useState(newIdempotencyKey)
  const problems = emailProblems({ people, myEmail: me ? normalizeEmail(me.email) : null })
  const setPerson = (key: number, change: Partial<PersonRow>) => setPeople((list) => list.map((p) => (p.key === key ? { ...p, ...change } : p)))

  if (created) return <CreatedInvitations group={created.group} name={created.name} />

  return (
    <main className="mx-auto w-full max-w-4xl px-3 py-6 sm:px-8">
      <GroupForm
        mode="create"
        initial={{ name: '', slug: '', information: '', defaultCurrency: DEFAULT_CURRENCY }}
        cancel={
          <Button variant="ghost" asChild>
            <Link to="/groups">Cancel</Link>
          </Button>
        }
        onSubmit={async (values) => {
          setSubmitted(true)
          if ([...problems.values()].some(Boolean)) throw new Error('Check the emails under People.')
          const participants = people.flatMap((p) => {
            const name = p.name.trim()
            const email = p.email.trim()
            return name ? [email ? { name, email } : { name }] : []
          })
          const group = await rpc((api) => api('groups.create', { idempotencyKey, group: { ...values, slug: values.slug.trim() || null, participants } }))
          // Show the links before anything else can fail: a retry would return them without their secret.
          if (group.invitations.length) setCreated({ group, name: values.name })
          await afterWrite({ queryClient, scope: 'group', groupId: group.id })
          if (!group.invitations.length) await navigate({ to: '/$group/expenses', params: { group: groupRef(group) } })
        }}
      >
        <Card className="mb-4">
          <CardHeader>
            <CardTitle>People</CardTitle>
            <CardDescription>Add a name for each person.</CardDescription>
          </CardHeader>
          <CardContent>
            <p className="mb-4 text-sm" data-testid="creator-identity">
              You ({me?.name || 'your account'}) are in the group. Add the other people here. Add a Google email to invite a person now, or invite them later from
              the group’s Settings tab.
            </p>
            <ul className="flex flex-col gap-3">
              {people.map((person, index) => {
                const problem = (submitted || person.emailTouched) && problems.get(person.key)
                return (
                  <li key={person.key} className="grid grid-cols-[minmax(0,1fr)_auto] gap-2 sm:grid-cols-[minmax(0,1fr)_minmax(0,1fr)_auto]">
                    <label className="sr-only" htmlFor={`participant-${person.key}`}>
                      Person {index + 1}
                    </label>
                    <Input
                      id={`participant-${person.key}`}
                      className="col-start-1 row-start-1 text-base"
                      placeholder="Name"
                      maxLength={LIMITS.nameMax}
                      value={person.name}
                      onChange={(e) => setPerson(person.key, { name: e.target.value })}
                    />
                    <label className="sr-only" htmlFor={`participant-email-${person.key}`}>
                      Google email for person {index + 1} (optional)
                    </label>
                    <Input
                      id={`participant-email-${person.key}`}
                      className="col-start-1 row-start-2 text-base sm:col-start-2 sm:row-start-1"
                      type="email"
                      inputMode="email"
                      autoCapitalize="none"
                      autoCorrect="off"
                      placeholder="Google email (optional)"
                      maxLength={LIMITS.emailMax}
                      value={person.email}
                      aria-invalid={!!problem}
                      aria-describedby={problem ? `participant-email-error-${person.key}` : undefined}
                      onChange={(e) => setPerson(person.key, { email: e.target.value })}
                      onBlur={() => setPerson(person.key, { emailTouched: true })}
                    />
                    <Button
                      type="button"
                      variant="ghost"
                      size="icon"
                      className="col-start-2 row-start-1 text-destructive sm:col-start-3"
                      aria-label={`Remove person ${index + 1}`}
                      onClick={() => setPeople((list) => list.filter((p) => p.key !== person.key))}
                    >
                      <Trash2 className="h-4 w-4" />
                    </Button>
                    {problem && (
                      <p id={`participant-email-error-${person.key}`} className="col-span-full text-sm text-destructive">
                        {problem}
                      </p>
                    )}
                  </li>
                )
              })}
            </ul>
            {people.length > 0 && (
              <p className="mt-3 text-xs text-muted-foreground">
                An email creates an invitation link for that person. Only that Google account can join as them. The link expires in {LIMITS.invitationDays} days.
              </p>
            )}
          </CardContent>
          <CardFooter>
            <Button
              type="button"
              variant="secondary"
              disabled={people.length >= LIMITS.participantsPerGroup - 1}
              onClick={() => setPeople((list) => [...list, { key: nextRow++, name: '', email: '', emailTouched: false }])}
            >
              <Plus className="h-4 w-4" aria-hidden="true" />
              Add person
            </Button>
          </CardFooter>
        </Card>
      </GroupForm>
    </main>
  )
}

/** The invitation links of a group just created, shown once, with the way into the group. */
function CreatedInvitations(props: { group: typeof GroupCreated.Type; name: string }) {
  // The form was submitted from its bottom; the links start at the top.
  useEffect(() => {
    window.scrollTo({ top: 0 })
  }, [])
  return (
    <main className="mx-auto w-full max-w-4xl px-3 py-6 sm:px-8">
      <Card>
        <CardHeader>
          <CardTitle>{props.name} is ready</CardTitle>
          <CardDescription>
            Send each person their invitation link. You see the links only on this page. To get a new link later, revoke the invitation in the group’s Settings
            tab and invite again.
          </CardDescription>
        </CardHeader>
        <CardContent>
          <ul className="flex flex-col gap-4" aria-label="Invitations">
            {props.group.invitations.map((invitation) => {
              const personName = invitation.participantName ?? invitation.email
              return (
                <li key={invitation.id} className="space-y-2" aria-label={personName}>
                  <div className="min-w-0">
                    <p className="text-sm font-medium break-words">{personName}</p>
                    <p className="text-xs break-all text-muted-foreground">{invitation.email}</p>
                  </div>
                  {invitation.url ? (
                    <InvitationLink groupName={props.name} personName={personName} invitation={{ ...invitation, url: invitation.url }} />
                  ) : (
                    <p className="text-sm text-muted-foreground">The link was shown when the group was created. Revoke the invitation in Settings and invite again.</p>
                  )}
                </li>
              )
            })}
          </ul>
        </CardContent>
        <CardFooter>
          <Button asChild>
            <Link to="/$group/expenses" params={{ group: groupRef(props.group) }}>
              Open group
            </Link>
          </Button>
        </CardFooter>
      </Card>
    </main>
  )
}
