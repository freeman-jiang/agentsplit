// Who gets an answer at each entry point, and what everybody else gets: every RPC
// of the contract, every MCP tool and every plain HTTP route, for each kind of
// caller. The first test fails when the code has an entry point that the table
// does not name. A rule comes from AUTH.md, MCP.md and docs/BUILDING.md, never
// from an answer of the code. A refusal must be exact, change no row, touch no
// stored file and show no text of a group that the caller is not in.
import { readFileSync } from 'node:fs'
import { sql } from 'drizzle-orm'
import { afterAll, beforeAll, describe, expect, it } from 'vitest'
import { randomToken } from '~/server/core/ids'
import { createDownloadLimiter } from '~/server/download-limits'
import { MCP_TOOLS } from '~/server/mcp/tools'
import { AccessRequest, AgentSplitApi } from '~/shared/api'
import { GROUP_DENIED, NOT_FOUND_MESSAGES, type NotFoundEntity } from '~/shared/errors'
import { randomId } from '~/shared/ids'
import { LEGACY_MCP_PATH, MCP_PATH, type McpPath } from '~/shared/mcp'
import { exportPath, invitationTokenOfPath, receiptDownloadPath, receiptUploadPath } from '~/shared/paths'
import type { Role } from '~/shared/vocabulary'
import { draft, mcpExpense } from '../kit/drafts'
import { png } from '../kit/images'
import { mcpClient } from '../kit/mcp'
import { receiptUpload } from '../kit/upload'
import { callerName, CLIENT, createWorld, credentials, PEOPLE, type Caller, type Person, type Target, type World } from './access-world'
import { BASE, startHarness, testApp, type Harness, type RpcExit } from './harness'

let h: Harness
let app: ReturnType<typeof testApp>
let shared: World
let login: ReturnType<typeof credentials>

beforeAll(async () => {
  h = await startHarness()
  // The table asks for more exports than one person may.
  const wide = { maxConcurrent: 1e6, maxPerUserConcurrent: 1e6, maxPerWindow: 1e6 }
  app = testApp({ pool: h.pool, bucket: h.storage.bucket, downloads: createDownloadLimiter({ policies: { export: wide, archive: wide } }) })
  login = credentials(h)
  shared = await createWorld(h)
})
afterAll(() => h.close())

// ---------- callers ----------

const sessions = PEOPLE.map((person): Caller => ({ person, login: 'session' }))
const keys = PEOPLE.map((person): Caller => ({ person, login: 'key' }))
const connections = (['member', 'stranger'] as const).flatMap((person): Caller[] => [{ person, login: 'write' }, { person, login: 'read' }])
const deadSessions: Caller[] = [{ person: 'member', login: 'session', dead: 'expired' }, { person: 'admin', login: 'session', dead: 'revoked' }]
const deadAgents: Caller[] = (['key', 'write'] as const).flatMap((kind) => [{ person: 'admin', login: kind, dead: 'expired' }, { person: 'admin', login: kind, dead: 'revoked' }])
const signedOut: Caller = { person: null, login: null }

/** An agent's credential opens no RPC, and a web session opens no MCP. */
const CALLERS = {
  rpc: [signedOut, ...sessions, ...deadSessions, { person: 'admin', login: 'key' }, { person: 'member', login: 'write' }],
  mcp: [signedOut, ...keys, ...connections, ...deadAgents, { person: 'admin', login: 'session' }],
  http: [signedOut, ...sessions, ...keys, ...connections, ...deadSessions, ...deadAgents],
} as const satisfies Record<string, readonly Caller[]>

// ---------- rules ----------

type Fault =
  | { readonly _tag: 'Forbidden'; readonly message: string }
  | { readonly _tag: 'NotFound'; readonly entity: NotFoundEntity; readonly id: string }
  | { readonly _tag: 'Conflict'; readonly entity: string; readonly id: string; readonly currentRevision: number; readonly message: string }
  | { readonly _tag: 'Invalid'; readonly message: string; readonly field?: string; readonly reason?: 'state' }

const forbidden = (message: string): Fault => ({ _tag: 'Forbidden', message })
const missing = (entity: NotFoundEntity, id: string): Fault => ({ _tag: 'NotFound', entity, id })
const invalid = (message: string, more: { field?: string; reason?: 'state' } = {}): Fault => ({ _tag: 'Invalid', message, ...more })
/** One answer for a group that does not exist and a group of other people. */
const DENIED = forbidden(GROUP_DENIED)

/**
 * The groups a call can name. `slug` is the named group by its URL, and `nowhere`
 * is no group at all, which must look the same to a stranger.
 */
type Where = 'named' | 'private' | 'second' | 'foreign' | 'slug' | 'nowhere'
const ROLES: Record<Where, Partial<Record<Person, Role>>> = {
  named: { admin: 'admin', member: 'member', payer: 'member', legacy: 'member' },
  slug: { admin: 'admin', member: 'member', payer: 'member', legacy: 'member' },
  private: { payer: 'admin', friend: 'member' },
  second: { member: 'admin' },
  foreign: { stranger: 'admin' },
  nowhere: {},
}

type Me = { readonly person: Person; readonly role: Role | null; readonly where: Where }
/** null: the caller gets an answer. 'nothing': an answer, about nothing and without an effect. */
type Rule = (me: Me, t: Target) => Fault | 'nothing' | null

const signedIn: Rule = () => null
const members: Rule = ({ role }) => (role ? null : DENIED)
/** An ungrouped expense does not recur, so its people get an answer about nothing. */
const RECURRING: Rule = ({ role, where }) => (role ? (where === 'private' ? 'nothing' : null) : DENIED)
/** Admins only, with the refusal of the other members, and what a private expense answers to its own admin. */
const admins =
  (refusal: string, inPrivate: Fault | null = null): Rule =>
  ({ role, where }) =>
    !role ? DENIED : role !== 'admin' ? forbidden(refusal) : where === 'private' ? inPrivate : null
const expenseMembers: Rule = ({ role }, t) => (role ? null : missing('expense', t.expenseId))

const SETTINGS = admins(
  'Only group admins can edit group settings',
  invalid('A private expense is not a named group. Its people and visibility cannot be changed through group settings.'),
)
const DELETE_PERSON = admins('Only group admins can delete people', invalid('The people of a private expense cannot be deleted.'))
const ACCESS = admins('Only group admins can manage access')
/** A private expense stays with its original people, whoever asks. */
const accessBut =
  (inPrivate: string): Rule =>
  (me, t) =>
    me.role && me.where === 'private' ? forbidden(inPrivate) : ACCESS(me, t)
const ORIGINAL_PEOPLE = accessBut('Only the original people may access this private expense.')
const NOT_REASSIGNED = accessBut('Private expense membership cannot be reassigned.')
const JOIN: Rule = ({ person, where }) =>
  where === 'nowhere' ? missing('invitation', 'token') : person === 'invited' ? null : forbidden('This invitation is expired, revoked, or addressed to a different email')
const LEAVE: Rule = ({ role }) =>
  !role ? DENIED : role === 'admin' ? invalid('Choose another admin before removing or demoting the last admin', { reason: 'state' }) : null
const RENEW: Rule = ({ role, where }) =>
  !role ? DENIED : where === 'private' && role === 'admin' ? null : forbidden('Only the expense creator can reissue its original invitations.')
const DELETE_RECEIPT: Rule = ({ role, person }, t) =>
  !role ? missing('receipt', t.receiptId) : role === 'admin' || person === 'payer' ? null : forbidden('Only the person who uploaded a receipt, or an admin of its group, can delete it.')
/** An account of the named group may be added to a new private expense only by the people of that group. */
const CONTACTS: Rule = ({ person }) => (ROLES.named[person] ? null : invalid('Choose an existing contact or invite someone by email.', { field: 'people' }))

// ---------- the table ----------

/** `own`: the caller's own group, for a call that mixes in the IDs of another. */
type More = { readonly w: World; readonly person: Person | null; readonly own: Target }
type Args = (t: Target, more: More) => object
type Common = {
  readonly entry: string
  /** Tells apart the rows of one entry point. */
  readonly case?: string
  readonly kind: 'read' | 'write'
  readonly rule: Rule
  /** The groups that every caller names. A stranger also names a made-up group, and the group by its URL. */
  readonly on?: readonly Where[]
  /** What a caller gets who names their own group with the IDs of another group; null is an answer about nothing. */
  readonly mix?: ((t: Target, person: Person) => Fault) | null
  /** The invited person reads the names of the group and of their participant in the invitation. */
  readonly shownTo?: Person
}
type Row = Common &
  (
    | { readonly door: 'rpc'; readonly open?: boolean; readonly args: Args }
    | { readonly door: 'mcp'; readonly path?: McpPath; readonly args: Args }
    | { readonly door: 'http'; readonly signIn: string; readonly agents: boolean; readonly args: (t: Target) => Request | Promise<Request> }
  )
type Options = Omit<Common, 'entry' | 'kind' | 'rule'>

const rpc = (entry: string, kind: Row['kind'], rule: Rule, args: Args, more: Options & { open?: boolean } = {}): Row => ({ door: 'rpc', entry, kind, rule, args, ...more })
const mcp = (entry: string, kind: Row['kind'], rule: Rule, args: Args, more: Options & { path?: McpPath } = {}): Row => ({ door: 'mcp', entry, kind, rule, args, ...more })

const none = () => ({})
const group = (t: Target) => ({ groupId: t.groupId })
const expense = (t: Target) => ({ groupId: t.groupId, expenseId: t.expenseId })
const at = (t: Target) => ({ groupId: t.groupId, atActivityId: t.activityId })
const key = () => ({ idempotencyKey: randomId() })
const tokenOf = (t: Target) => invitationTokenOfPath(new URL(t.inviteUrl).pathname) ?? ''
const receipt = (t: Target) => ({ id: randomId(), url: t.receiptUrl, width: 40, height: 30 })
/** A new expense, or the one that a private context takes: a repayment. */
const newExpense = (t: Target) => {
  const [payer = '', other = ''] = t.people
  return t.kind === 'private' ? draft({ payer: other, people: [payer], kind: 'payment', amount: '1.00' }) : draft({ payer, people: [payer, other] })
}
const newMcpExpense = (t: Target) => {
  const [payer = '', other = ''] = t.people
  return t.kind === 'private' ? mcpExpense({ paidBy: other, people: [payer], isReimbursement: true, amount: '1' }) : mcpExpense({ paidBy: payer, people: [payer, other] })
}
const changed = (t: Target) => draft({ payer: t.people[0] ?? '', people: t.people, title: 'Changed' })
const me = ({ w, person }: More) => ({ kind: 'account', id: 'me', userId: w.id(person ?? 'stranger') })
/** The caller and an account of the named group. */
const contact = (more: More) => ({ people: [me(more), { kind: 'account', id: 'other', userId: more.w.id(more.person === 'admin' ? 'payer' : 'admin') }] })
/** The caller and a new person. */
const somebody = (more: More) => ({ people: [me(more), { kind: 'email', id: 'other', name: 'Somebody', email: 'somebody@example.com' }] })
/** The seven access changes of the contract, which MCP takes with the same fields. */
const access: readonly { action: string; rule: Rule; args: Args; mix?: (t: Target) => Fault }[] = [
  { action: 'join', rule: JOIN, args: (t) => ({ shareUrl: t.inviteUrl }) },
  { action: 'leave', rule: LEAVE, args: group },
  {
    action: 'invite',
    rule: ORIGINAL_PEOPLE,
    args: (t) => ({ groupId: t.groupId, email: 'somebody@example.com', participantId: t.spare }),
    mix: () => invalid('Choose a participant in this group.', { field: 'participantId' }),
  },
  { action: 'revoke_invitation', rule: ACCESS, args: (t) => ({ groupId: t.groupId, invitationId: t.invitationId }), mix: (t) => missing('pendingInvitation', t.invitationId) },
  { action: 'remove_member', rule: NOT_REASSIGNED, args: (t) => ({ groupId: t.groupId, userId: t.userId }), mix: (t) => missing('member', t.userId) },
  { action: 'set_role', rule: NOT_REASSIGNED, args: (t) => ({ groupId: t.groupId, userId: t.userId, role: 'admin' }), mix: (t) => missing('member', t.userId) },
  {
    action: 'bind_member',
    rule: ORIGINAL_PEOPLE,
    args: (t, { w }) => ({ groupId: t.groupId, userId: w.id('legacy'), email: w.email('legacy'), participantId: t.spare }),
    mix: () => invalid('Choose a participant in this group.', { field: 'participantId' }),
  },
]

const BOTH = { on: ['named', 'private'] } as const
const NOT_IN_GROUP = (t: Target) =>
  invalid(`payers.0: The payer is not in this group; ${t.people.map((_, i) => `shares.${i}: This person is not in this group`).join('; ')}`, { field: 'payers.0' })
const FOREIGN_RECEIPT = () => invalid('Attach only receipts uploaded to this group', { field: 'documents' })
const FOREIGN_PERSON = () => invalid('Existing participant IDs must belong to this group; omit the ID to add someone new', { field: 'participants' })
/** An ID in use must be refused, but says nothing about the record. */
const taken = (data: { message: string; revision?: number }) => (t: Target): Fault => ({ _tag: 'Conflict', entity: 'expense', id: t.expenseId, currentRevision: data.revision ?? 0, message: data.message })
const noExpense = (t: Target) => missing('expense', t.expenseId)
const noBoundary = (t: Target) => missing('boundary', t.activityId)

const RPC: readonly Row[] = [
  rpc('session.me', 'read', signedIn, none, { open: true }),
  rpc('categories.list', 'read', signedIn, none, { open: true }),
  rpc('reference.get', 'read', signedIn, none, { open: true }),
  // About the caller alone.
  rpc('groups.list', 'read', signedIn, none),
  rpc('groups.directory', 'read', signedIn, () => ({ offset: 0 })),
  rpc('feed.list', 'read', signedIn, () => ({ filter: { involvingMe: false }, cursor: null, limit: 100 })),
  rpc('feed.list', 'read', signedIn, (t) => ({ filter: { involvingMe: false, groupId: t.groupId }, cursor: null, limit: 100 }), { case: 'of a group', ...BOTH }),
  rpc('feed.list', 'read', signedIn, (_, { w }) => ({ filter: { involvingMe: false, personUserId: w.id('payer') }, cursor: null, limit: 100 }), { case: 'of a person' }),
  rpc('feed.balances', 'read', signedIn, none),
  rpc('feed.options', 'read', signedIn, none),
  rpc('storage.usage', 'read', signedIn, none),
  rpc('storage.receipts', 'read', signedIn, () => ({ order: 'largest', cursor: 0, limit: 100 })),
  rpc('account.get', 'read', signedIn, none),
  rpc('account.consentClient', 'read', signedIn, () => ({ clientId: CLIENT })),
  rpc('account.updateProfile', 'write', signedIn, () => ({ name: 'New name' })),
  rpc('account.revokeApiKey', 'write', ({ person }, { keyId }) => (person === 'member' ? null : missing('apiKey', keyId)), (t) => ({ keyId: t.keyId })),
  // Only member and stranger have a connection of this client.
  rpc('account.revokeConnection', 'write', ({ person }) => (person === 'member' || person === 'stranger' ? null : 'nothing'), () => ({ clientId: CLIENT })),
  rpc(
    'account.delete',
    'write',
    ({ person }, t) => (person === 'admin' ? invalid(`You are the only admin of “${t.name}”. Make another member an admin first.`, { reason: 'state' }) : null),
    none,
  ),
  rpc('groups.create', 'write', signedIn, () => ({ ...key(), group: { name: 'New group', slug: null, information: '', defaultCurrency: 'USD', participants: [] } })),
  rpc('expenses.createUngrouped', 'write', CONTACTS, (_, more) => ({ ...key(), expenseId: randomId(), ...contact(more), expense: draft({ payer: 'me', people: ['me', 'other'] }) })),
  rpc('expenses.createUngrouped', 'write', signedIn, (t, more) => ({ ...key(), expenseId: t.expenseId, ...somebody(more), expense: draft({ payer: 'me', people: ['me', 'other'] }) }), {
    case: 'with a taken ID',
    on: [],
    // The member is in the group of that expense, so they may know its revision.
    mix: (t, person) => taken({ message: '', revision: person === 'member' ? t.revision : 0 })(t),
  }),
  // One group.
  rpc('groups.get', 'read', members, group, BOTH),
  rpc('groups.details', 'read', members, group, BOTH),
  rpc('groups.update', 'write', SETTINGS, (t) => ({ groupId: t.groupId, expectedRevision: 1, ...key(), changes: { name: 'Renamed' } }), BOTH),
  rpc('groups.update', 'write', SETTINGS, (t) => ({ groupId: t.groupId, expectedRevision: 1, ...key(), changes: { participants: [{ id: t.spare, name: 'Renamed' }] } }), {
    case: 'with people',
    on: [],
    mix: FOREIGN_PERSON,
  }),
  rpc('groups.deletePerson', 'write', DELETE_PERSON, (t) => ({ groupId: t.groupId, expectedRevision: 1, ...key(), participantId: t.spare }), {
    ...BOTH,
    mix: () => invalid('Choose a person in this group.', { field: 'participantId' }),
  }),
  rpc(
    'groups.delete',
    'write',
    (me, t) => {
      const refused = admins('Only group admins can delete a group.', invalid('A private expense is not a named group. Delete the expense instead.'))(me, t)
      return refused ?? (me.where === 'named' ? invalid('Only the last remaining member can delete a group.', { reason: 'state' }) : null)
    },
    (t) => ({ groupId: t.groupId, expectedRevision: 1, ...key() }),
    { on: ['named', 'private', 'second'] },
  ),
  ...access.map(({ action, rule, args, mix }) =>
    rpc('groups.access', 'write', rule, (t, more) => ({ ...key(), request: { action, ...args(t, more) } }), { case: action, ...BOTH, ...(mix ? { mix } : {}) }),
  ),
  rpc('invitations.preview', 'read', signedIn, (t) => ({ token: tokenOf(t) }), { ...BOTH, shownTo: 'invited' }),
  rpc('expenses.renewInvitation', 'write', RENEW, (t) => ({ groupId: t.groupId, participantId: t.spare }), {
    ...BOTH,
    mix: () => forbidden('Only the expense creator can reissue its original invitations.'),
  }),
  rpc('balances.list', 'read', members, group, BOTH),
  rpc('recurring.list', 'read', members, group, BOTH),
  rpc('recurring.process', 'write', RECURRING, group, BOTH),
  rpc('stats.overview', 'read', members, group, BOTH),
  rpc('stats.expenses', 'read', members, (t) => ({ groupId: t.groupId, currency: 'USD' }), BOTH),
  rpc('export.group', 'read', members, (t) => ({ groupId: t.groupId, format: 'json' }), BOTH),
  // The expenses of a group, and its history.
  rpc('expenses.list', 'read', members, (t) => ({ groupId: t.groupId, filter: {}, cursor: null, limit: 100 }), BOTH),
  rpc('expenses.list', 'read', members, (t) => ({ groupId: t.groupId, filter: { participantId: t.people[0] }, cursor: null, limit: 100 }), { case: 'of a participant', on: [], mix: null }),
  rpc('expenses.get', 'read', members, expense, { ...BOTH, mix: noExpense }),
  rpc('expenses.detail', 'read', members, expense, { ...BOTH, mix: noExpense }),
  rpc('expenses.context', 'read', expenseMembers, (t) => ({ expenseId: t.expenseId }), BOTH),
  rpc('expenses.locate', 'read', expenseMembers, (t) => ({ expenseId: t.expenseId }), BOTH),
  rpc('expenses.create', 'write', members, (t) => ({ groupId: t.groupId, expenseId: randomId(), ...key(), expense: newExpense(t) }), { ...BOTH, mix: NOT_IN_GROUP }),
  rpc('expenses.create', 'write', members, (t, { own }) => ({ groupId: t.groupId, expenseId: randomId(), ...key(), expense: { ...newExpense(own), documents: [receipt(t)] } }), {
    case: 'with a receipt',
    on: [],
    mix: FOREIGN_RECEIPT,
  }),
  rpc('expenses.create', 'write', members, (t, { own }) => ({ groupId: t.groupId, expenseId: t.expenseId, ...key(), expense: newExpense(own) }), {
    case: 'with a taken ID',
    on: [],
    mix: taken({ message: '' }),
  }),
  rpc('expenses.update', 'write', members, (t) => ({ ...expense(t), expectedRevision: t.revision, ...key(), expense: changed(t) }), { ...BOTH, mix: noExpense }),
  rpc('expenses.delete', 'write', members, (t) => ({ ...expense(t), expectedRevision: t.revision, ...key() }), { ...BOTH, mix: noExpense }),
  rpc('history.activities', 'read', members, (t) => ({ groupId: t.groupId, limit: 100 }), BOTH),
  rpc('history.activities', 'read', members, (t) => ({ groupId: t.groupId, expenseId: t.expenseId, limit: 100 }), { case: 'of an expense', on: [], mix: null }),
  rpc('history.activities', 'read', members, (t) => ({ ...at(t), limit: 100 }), { case: 'at a change', ...BOTH, mix: noBoundary }),
  rpc('history.expense', 'read', members, (t) => ({ ...expense(t), revision: t.revision }), { ...BOTH, mix: (t) => missing('revision', t.expenseId) }),
  rpc('history.expenses', 'read', members, (t) => ({ ...at(t), filter: {}, limit: 100 }), { ...BOTH, mix: noBoundary }),
  rpc('history.balances', 'read', members, at, { ...BOTH, mix: noBoundary }),
  rpc('storage.deleteReceipts', 'write', DELETE_RECEIPT, (t) => ({ receiptIds: [t.receiptId] }), BOTH),
]

const ID_TAKEN = 'Expense ID already exists. Read it before retrying; use a new ID only for a distinct expense.'
const MCP: readonly Row[] = [
  mcp('get_reference_data', 'read', signedIn, none),
  // About the caller alone.
  mcp('list_groups', 'read', signedIn, none),
  mcp('list_groups', 'read', members, (t) => ({ groupIds: [t.groupId] }), { case: 'by ID', ...BOTH }),
  mcp('list_all_expenses', 'read', signedIn, () => ({ involvingMe: false })),
  mcp('list_all_expenses', 'read', signedIn, (t) => ({ involvingMe: false, groupId: t.groupId }), { case: 'of a group', ...BOTH }),
  mcp('list_all_expenses', 'read', signedIn, (_, { w }) => ({ involvingMe: false, personId: w.id('payer') }), { case: 'of a person' }),
  mcp('get_expense_options', 'read', signedIn, none),
  mcp('get_participant_balances', 'read', signedIn, none),
  mcp('get_participant_balances', 'read', members, (t) => ({ groups: [{ groupId: t.groupId }] }), { case: 'of a group', ...BOTH }),
  mcp('get_participant_balances', 'read', members, (t) => ({ groups: [{ groupId: t.groupId, participantId: t.people[0] }] }), {
    case: 'of a participant',
    on: [],
    mix: () => invalid('Participant does not belong to this group.', { field: 'participantId' }),
  }),
  mcp('get_storage_usage', 'read', signedIn, none),
  mcp('list_receipts', 'read', signedIn, none),
  mcp('list_receipts', 'read', members, group, { case: 'of a group', ...BOTH }),
  mcp('update_profile', 'write', signedIn, () => ({ name: 'New name' })),
  mcp('create_group', 'write', signedIn, () => ({ ...key(), group: { name: 'New group', currency: 'USD', participants: [] } })),
  // One group.
  mcp('get_group', 'read', members, group, BOTH),
  mcp('get_group', 'read', members, group, { case: 'at the old path', path: LEGACY_MCP_PATH, ...BOTH }),
  mcp('update_group', 'write', SETTINGS, (t) => ({ groupId: t.groupId, expectedRevision: 1, changes: { name: 'Renamed' } }), BOTH),
  mcp('update_group', 'write', SETTINGS, (t) => ({ groupId: t.groupId, expectedRevision: 1, changes: { participants: [{ id: t.spare, name: 'Renamed' }] } }), {
    case: 'with people',
    on: [],
    mix: FOREIGN_PERSON,
  }),
  mcp('delete_participant', 'write', DELETE_PERSON, (t) => ({ groupId: t.groupId, participantId: t.spare, expectedRevision: 1 }), {
    ...BOTH,
    mix: () => invalid('Choose a person in this group.', { field: 'participantId' }),
  }),
  ...access.map(({ action, rule, args, mix }) =>
    mcp('manage_group_access', 'write', rule, (t, more) => ({ ...key(), action, ...args(t, more) }), { case: action, ...BOTH, ...(mix ? { mix } : {}) }),
  ),
  mcp('manage_group_access', 'write', RENEW, (t) => ({ ...key(), action: 'renew_invitation', groupId: t.groupId, participantId: t.spare }), {
    case: 'renew_invitation',
    ...BOTH,
    mix: () => forbidden('Only the expense creator can reissue its original invitations.'),
  }),
  mcp('get_balances', 'read', members, group, BOTH),
  mcp('get_balances', 'read', members, at, { case: 'at a change', ...BOTH, mix: noBoundary }),
  mcp('process_recurring_expenses', 'write', RECURRING, group, BOTH),
  mcp('get_spending_stats', 'read', members, group, BOTH),
  mcp('export_group', 'read', members, group, BOTH),
  // The expenses of a group, and its history.
  mcp('list_expenses', 'read', members, group, BOTH),
  mcp('list_expenses', 'read', members, at, { case: 'at a change', ...BOTH, mix: noBoundary }),
  mcp('list_expenses', 'read', members, (t) => ({ groupId: t.groupId, participantId: t.people[0] }), { case: 'of a participant', on: [], mix: null }),
  mcp('get_expense', 'read', members, expense, { ...BOTH, mix: noExpense }),
  mcp('get_expense', 'read', members, (t) => ({ ...expense(t), revision: t.revision }), { case: 'at a revision', ...BOTH, mix: (t) => missing('revision', t.expenseId) }),
  mcp('create_expense', 'write', members, (t) => ({ ...key(), groupId: t.groupId, expense: newMcpExpense(t) }), { ...BOTH, mix: NOT_IN_GROUP }),
  mcp('create_expense', 'write', members, (t, { own }) => ({ ...key(), groupId: t.groupId, expense: { ...newMcpExpense(own), documents: [receipt(t)] } }), {
    case: 'with a receipt',
    on: [],
    mix: FOREIGN_RECEIPT,
  }),
  mcp('create_expense', 'write', members, (t, { own }) => ({ ...key(), groupId: t.groupId, expenseId: t.expenseId, expense: newMcpExpense(own) }), {
    case: 'with a taken ID',
    on: [],
    mix: taken({ message: ID_TAKEN }),
  }),
  mcp('create_expense', 'write', CONTACTS, (_, more) => ({ ...key(), ...contact(more), expense: mcpExpense({ paidBy: 'me', people: ['me', 'other'] }) }), { case: 'ungrouped' }),
  mcp('update_expense', 'write', members, (t) => ({ ...expense(t), expectedRevision: t.revision, changes: { title: 'Changed' } }), { ...BOTH, mix: noExpense }),
  mcp('delete_expense', 'write', members, (t) => ({ ...expense(t), expectedRevision: t.revision }), { ...BOTH, mix: noExpense }),
  mcp('list_activity', 'read', members, group, BOTH),
  mcp('list_activity', 'read', members, (t) => ({ groupId: t.groupId, expenseId: t.expenseId }), { case: 'of an expense', on: [], mix: null }),
  mcp('list_activity', 'read', members, at, { case: 'at a change', ...BOTH, mix: noBoundary }),
  mcp('delete_receipts', 'write', DELETE_RECEIPT, (t) => ({ receiptIds: [t.receiptId] }), BOTH),
]

const get = (path: string) => new Request(`${BASE}${path}`)
/** A download that takes a web session, an API key or an agent's token. */
const download = (entry: string, signIn: string, path: (t: Target) => string, more: Options = {}): Row => ({
  door: 'http',
  entry,
  kind: 'read',
  rule: members,
  signIn,
  agents: true,
  args: (t) => get(path(t)),
  ...BOTH,
  ...more,
})
const EXPORTS = 'exportRouteOf(url.pathname)'
/** The rows of the plain HTTP routes, named as src/server/main/app.ts matches them. */
const HTTP: readonly Row[] = [
  download('url.pathname === RECEIPTS_PATH', 'Authentication required', (t) => receiptDownloadPath({ groupId: t.groupId, url: t.receiptUrl }), { mix: (t) => missing('receipt', t.receiptUrl) }),
  {
    door: 'http',
    entry: 'url.pathname === RECEIPTS_PATH',
    case: 'upload',
    kind: 'write',
    rule: members,
    signIn: 'Authentication required',
    agents: false,
    args: (t) => receiptUpload({ baseUrl: BASE, groupId: t.groupId, file: png({ width: 40, height: 30, bytes: 64 }) }),
    ...BOTH,
  },
  ...(['json', 'csv', 'receipts'] as const).flatMap((format) => [
    download(EXPORTS, 'Sign in required', (t) => exportPath({ groupPath: `/groups/${t.groupId}`, format }), { case: format }),
    download(EXPORTS, 'Sign in required', (t) => exportPath({ groupPath: `/${t.groupId}`, format }), { case: `${format} at the short path` }),
  ]),
]

/** The routes that answer everybody alike: [as app.ts matches it, method, path, status]. */
const ALIKE: readonly (readonly [string, string, string | ((w: World) => string), number])[] = [
  ['METADATA_PATHS.has(url.pathname', 'GET', '/.well-known/oauth-protected-resource', 200],
  ['url.pathname === OPENAI_APPS_CHALLENGE_PATH', 'GET', '/.well-known/openai-apps-challenge', 404],
  // The directory review sign-in is off unless its settings are there.
  ['url.pathname === REVIEWER_SIGN_IN_API_PATH', 'POST', '/api/auth/reviewer-sign-in', 404],
  ['url.pathname === REVIEWER_SIGN_IN_PAGE_PATH', 'GET', '/reviewer-sign-in', 404],
  ['HEALTH_PATHS.has(url.pathname', 'GET', '/api/health', 200],
  ['url.pathname === LIVENESS_PATH', 'GET', '/api/health/liveness', 200],
  ['url.pathname === ROBOTS_PATH', 'GET', '/robots.txt', 200],
  ['url.pathname === SITEMAP_PATH', 'GET', '/sitemap.xml', 200],
  ["url.pathname === '/api/s3-upload'", 'POST', '/api/s3-upload', 410],
  ["url.pathname.startsWith('/api/')", 'GET', '/api/no-such-route', 404],
  // The pages are one static file: the page of an invitation or of a group says nothing about it.
  ['platform.assets(request)', 'GET', (w) => new URL(w.named.inviteUrl).pathname, 200],
  ['platform.assets(request)', 'GET', (w) => `/${w.named.slug}`, 200],
]
/** The routes with a test of their own below. */
const ELSEWHERE = [
  'idPathOf(url.pathname)',
  'receiptUploadTokenOf(url.pathname)',
  'url.pathname.startsWith(`${AUTH_PATH}/`)',
  "url.pathname.startsWith('/.well-known/')",
  'isAllowedAuthPathname(url.pathname)',
]
/** The doors of the RPC rows and the MCP rows. */
const DOORS = ['url.pathname === RPC_PATH', 'url.pathname === `${RPC_PATH}/`', 'mcpPathOf(url.pathname)']

// ---------- one call ----------

type Refusal = { readonly status: number; readonly error: string } | { readonly code: string; readonly message: string; readonly outcomeUnknown: boolean } | Fault | { readonly _tag: 'Unauthorized' }
/** `refusal` is null for an answer. `seen` is everything that the caller got, headers included. */
type Answer = { readonly refusal: Refusal | null; readonly seen: string }

const CODES = { Forbidden: ['FORBIDDEN', 403], NotFound: ['NOT_FOUND', 404], Conflict: ['CONFLICT', 409], Invalid: ['BAD_REQUEST', 400] } as const
const textOf = (fault: Fault) => (fault._tag === 'NotFound' ? NOT_FOUND_MESSAGES[fault.entity] : fault.message)

/** `fault` as the door of `row` words it, or the door's own refusal of a caller whom it does not know. */
function refusalOf(row: Row, caller: Caller, fault: Fault | null): Refusal | null {
  const known = caller.person !== null && !caller.dead
  if (row.door === 'rpc') return row.open || (known && caller.login === 'session') ? fault : { _tag: 'Unauthorized' }
  if (row.door === 'mcp') {
    if (!known || caller.login === 'session') return { status: 401, error: 'Authentication required' }
    if (row.kind === 'write' && caller.login === 'read') return { status: 403, error: 'Write access requires your consent' }
    return fault && { code: fault._tag === 'Invalid' && fault.reason === 'state' ? 'CONFLICT' : CODES[fault._tag][0], message: textOf(fault), outcomeUnknown: false }
  }
  if (!known || (caller.login !== 'session' && !row.agents)) return { status: 401, error: row.signIn }
  return fault && { status: CODES[fault._tag][1], error: textOf(fault) }
}

const seenOf = (response: Response, body: string) => `${JSON.stringify([...response.headers])}\n${body}`

async function send(row: Row, data: { t: Target; more: More; headers: Record<string, string> }): Promise<Answer> {
  const { t, more, headers } = data
  if (row.door === 'http') {
    const request = await row.args(t)
    for (const [name, value] of Object.entries(headers)) request.headers.set(name, value)
    const response = await app.fetch(request)
    const body = await response.text()
    return { refusal: response.ok ? null : { status: response.status, error: (JSON.parse(body) as { error: string }).error }, seen: seenOf(response, body) }
  }
  if (row.door === 'rpc') {
    const args = row.args(t, more)
    const response = await app.fetch(
      new Request(`${BASE}/api/rpc`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: BASE, ...headers },
        body: JSON.stringify([{ _tag: 'Request', id: '1', tag: row.entry, payload: Object.keys(args).length ? args : null, headers: [] }]),
      }),
    )
    const body = await response.text()
    const exit = (JSON.parse(body) as RpcExit[]).find((m) => m._tag === 'Exit')?.exit
    if (!exit) throw new Error(`${row.entry}: no exit in ${body}`)
    const [cause] = exit._tag === 'Failure' ? (exit.cause as { _tag: string; error?: Refusal }[]) : []
    if (exit._tag === 'Failure' && !cause?.error) throw new Error(`${row.entry} failed without an error: ${body}`)
    return { refusal: cause?.error ?? null, seen: seenOf(response, body) }
  }
  const client = mcpClient({ baseUrl: BASE, path: row.path ?? MCP_PATH, send: (request) => app.fetch(request) })
  const reply = await client.callTool({ name: row.entry, args: row.args(t, more), headers })
  const seen = `${JSON.stringify([...reply.headers])}\n${JSON.stringify(reply.body)}`
  if (reply.status !== 200) return { refusal: { status: reply.status, error: (reply.body as { error: string }).error }, seen }
  if (!reply.result) throw new Error(`${row.entry}: no result in ${seen}`)
  const text = reply.result.content[0]?.text ?? ''
  if (!reply.result.isError) return { refusal: null, seen: `${seen}\n${text}` }
  if (!text.startsWith('{')) throw new Error(`${row.entry} refused the arguments of the table: ${text}`)
  const { code, message, outcomeUnknown } = (JSON.parse(text) as { error: { code: string; message: string; outcomeUnknown: boolean } }).error
  return { refusal: { code, message, outcomeUnknown }, seen }
}

// ---------- cells ----------

type Cell = { readonly name: string; readonly caller: Caller; readonly where: Where; readonly mixed: boolean; readonly refusal: Refusal | null; readonly quiet: boolean }

const nowhere = (t: Target): Target => ({
  ...t,
  groupId: randomId(),
  expenseId: randomId(),
  people: t.people.map(() => randomId()),
  spare: randomId(),
  receiptId: randomId(),
  receiptUrl: t.receiptUrl.replace(/[^/]+$/, `${randomId()}.png`),
  activityId: randomId(),
  invitationId: randomId(),
  inviteUrl: t.inviteUrl.replace(/[^/]+$/, randomToken()),
  userId: randomId(),
  keyId: randomId(),
})
const targetOf = (w: World, where: Where): Target => (where === 'nowhere' ? nowhere(w.named) : where === 'slug' ? { ...w.named, groupId: w.named.slug.toUpperCase() } : w[where])
const ownOf = (w: World, person: Person | null) => (person === 'member' ? w.second : w.foreign)

/** Every cell of a row. The IDs of `nowhere` are made up, so `targets` keeps them for the call and for its refusal. */
function cellsOf(row: Row, w: World): { cells: Cell[]; targets: Map<Where, Target> } {
  const on = row.on ?? ['named']
  const targets = new Map<Where, Target>((['named', 'private', 'second', 'foreign', 'slug', 'nowhere'] as const).map((where) => [where, targetOf(w, where)]))
  const cell = (caller: Caller, where: Where): Cell => {
    const { person } = caller
    const t = targets.get(where) ?? w.named
    const fault = person === null || (row.door === 'rpc' && row.open) ? null : row.rule({ person, role: ROLES[where][person] ?? null, where }, t)
    const refusal = refusalOf(row, caller, fault === 'nothing' ? null : fault)
    return { name: `${callerName(caller)} → ${where}`, caller, where, mixed: false, refusal, quiet: row.kind === 'read' || refusal !== null || fault === 'nothing' }
  }
  const callers: readonly Caller[] = CALLERS[row.door]
  const strangers = callers.filter((c) => c.person === 'stranger')
  // A credential that does not work is refused before the server reads the target, so one target is enough.
  const cells = on.flatMap((where, i) => callers.filter((c) => i === 0 || (c.person !== null && !c.dead)).map((caller) => cell(caller, where)))
  // Only a row that names a group in both ways can name it in the others.
  if (on.length > 1) cells.push(...(['slug', 'nowhere'] as const).flatMap((where) => strangers.map((caller) => cell(caller, where))))
  const { mix } = row
  if (mix !== undefined)
    for (const caller of callers.filter((c) => !c.dead && (c.person === 'member' || c.person === 'stranger'))) {
      const { person } = caller
      const refusal = refusalOf(row, caller, mix && person ? mix(w.named, person) : null)
      cells.push({ name: `${callerName(caller)} → named, in a call for their own group`, caller, where: 'named', mixed: true, refusal, quiet: true })
    }
  return { cells, targets }
}

const ask = async (row: Row, w: World, data: { cell: Cell; targets: Map<Where, Target> }) => {
  const { caller, where, mixed } = data.cell
  const own = ownOf(w, caller.person)
  const named = data.targets.get(where) ?? w.named
  return send(row, { t: mixed ? { ...named, groupId: own.groupId } : named, more: { w, person: caller.person, own }, headers: await login.headersOf(w, caller) })
}

/** The secrets in `seen` that the caller may not read. */
const leaks = (w: World, data: { caller: Caller; seen: string; shownTo?: Person | undefined }) => {
  const person = data.caller.dead ? null : data.caller.person
  if (person !== null && person === data.shownTo) return []
  return w.secrets.filter((s) => (person === null || !s.readers.includes(person)) && data.seen.includes(s.text)).map((s) => s.text)
}

/** A hash of the rows of each table, and the calls to storage. Counters of requests change with every call, and the server removes an expired key or session that it meets. */
async function state(data: { exceptSessionsOf?: string } = {}): Promise<Record<string, string>> {
  const tables = await h.pool.query<{ name: string }>("SELECT tablename AS name FROM pg_tables WHERE schemaname = 'public' AND tablename NOT IN ('write_rate_limits', 'mcp_rate_limits', 'rate_limit')")
  const rows = (name: string) =>
    name === 'apikey'
      ? `SELECT (to_jsonb(t) - 'last_request' - 'request_count' - 'updated_at')::text AS r FROM apikey t WHERE expires_at IS NULL`
      : `SELECT t::text AS r FROM "${name}" t ${name === 'session' ? `WHERE expires_at > now() AND user_id <> '${data.exceptSessionsOf ?? ''}'` : ''}`
  const hashes = tables.rows.map(({ name }) => `SELECT '${name}' AS name, md5(string_agg(r, ',' ORDER BY r)) AS hash FROM (${rows(name)}) s`)
  const result = await h.pool.query<{ name: string; hash: string | null }>(hashes.join(' UNION ALL '))
  return { ...Object.fromEntries(result.rows.map((r) => [r.name, r.hash ?? ''])), storage: `${h.storage.calls.length} calls, ${h.storage.objects.size} objects` }
}

/** Keeps the rows and the stored files of now. The result puts them back. */
async function checkpoint(): Promise<() => Promise<void>> {
  const { rows } = await h.pool.query<{ name: string; columns: string }>(`
    SELECT table_name AS name, string_agg(quote_ident(column_name), ', ') AS columns FROM information_schema.columns
    WHERE table_schema = 'public' AND is_generated = 'NEVER' AND table_name IN (SELECT tablename FROM pg_tables WHERE schemaname = 'public') GROUP BY 1`)
  await h.pool.query(`CREATE SCHEMA saved; ${rows.map(({ name }) => `CREATE TABLE saved."${name}" AS TABLE public."${name}"`).join('; ')}`)
  const objects = [...h.storage.objects]
  // As a replica, without triggers and foreign keys, so the order of the tables does not matter.
  const back = rows.map(({ name, columns }) => `DELETE FROM "${name}"; INSERT INTO "${name}" (${columns}) SELECT ${columns} FROM saved."${name}"`)
  return async () => {
    await h.pool.query(`BEGIN; SET LOCAL session_replication_role = replica; ${back.join('; ')}; COMMIT`)
    h.storage.objects.clear()
    for (const [name, object] of objects) h.storage.objects.set(name, object)
  }
}

/** New request budgets, so that no refusal is about the number of calls. */
const freshBudgets = () => h.withDb((db) => db.execute(sql`TRUNCATE write_rate_limits, mcp_rate_limits`))

// ---------- the tests ----------

const ROWS = [...RPC, ...MCP, ...HTTP].map((row) => [`${row.door} ${row.entry}${row.case ? `, ${row.case}` : ''}`, row] as const)

it('names every entry point of the code', () => {
  const entries = (rows: readonly Row[]) => [...new Set(rows.map((r) => r.entry))].sort()
  expect(entries(RPC)).toEqual([...AgentSplitApi.requests.keys()].sort())
  expect(entries(MCP)).toEqual(MCP_TOOLS.map((tool) => tool.name).sort())

  // One entry point with many actions: each action is a row.
  const cases = (rows: readonly Row[], entry: string) => rows.flatMap((r) => (r.entry === entry && r.case ? [r.case] : [])).sort()
  expect(cases(RPC, 'groups.access')).toEqual(AccessRequest.members.map((m) => m.fields.action.literal).sort())
  const { properties } = MCP_TOOLS.find((tool) => tool.name === 'manage_group_access')?.inputSchema as { properties: { action: { enum: string[] } } }
  expect(cases(MCP, 'manage_group_access')).toEqual([...properties.action.enum].sort())

  // app.ts has no list of its routes, so every condition on the path in its source must be here.
  const source = readFileSync('src/server/main/app.ts', 'utf8').replace(/^\s*(\/\/|\*|\/\*).*$/gm, '')
  const route = source.slice(source.indexOf('async function route('), source.indexOf('async fetch(request'))
  const conditions = route.match(/(?:[\w.]+\()?url\.pathname(?:\.\w+\([^)]*\)| === [^)&| ]+)?\)?/g) ?? []
  const named = [...DOORS, ...ELSEWHERE, ...HTTP.map((r) => r.entry), ...ALIKE.map(([entry]) => entry)]
  // Without the closing brackets, which can belong to an if. The one assignment is no condition.
  const plain = (condition: string) => condition.replace(/\)+$/, '')
  expect([...new Set(conditions.map(plain))].filter((c) => c !== 'url.pathname').sort()).toEqual([...new Set(named.map(plain))].filter((c) => c !== 'platform.assets(request').sort())
})

describe('refuses without an effect, and shows nothing of another group', () => {
  it.each(ROWS)('%s', async (_name, row) => {
    const { cells, targets } = cellsOf(row, shared)
    const quiet = cells.filter((cell) => cell.quiet)
    await Promise.all(quiet.map((cell) => login.headersOf(shared, cell.caller)))
    await login.restoreExpired()
    await freshBudgets()
    const before = await state()
    const answers = await Promise.all(quiet.map(async (cell) => ({ cell, ...(await ask(row, shared, { cell, targets })) })))
    const after = await state()

    const table = (refusal: (a: (typeof answers)[number]) => Refusal | null) => Object.fromEntries(answers.map((a) => [a.cell.name, refusal(a)]))
    expect(table((a) => a.refusal)).toEqual(table((a) => a.cell.refusal))
    expect(answers.flatMap((a) => leaks(shared, { caller: a.cell.caller, seen: a.seen, shownTo: row.shownTo }).map((text) => `${a.cell.name}: ${text}`))).toEqual([])
    // A download that is allowed reads storage.
    if (row.kind === 'write' || row.door !== 'http') expect(after).toEqual(before)
    else expect({ ...after, storage: '' }).toEqual({ ...before, storage: '' })
  })
})

describe('lets the people with the right in', () => {
  let restore: () => Promise<void>
  let before: Record<string, string>
  beforeAll(async () => {
    await Promise.all(Object.values(CALLERS).flat().map((caller) => login.headersOf(shared, caller)))
    restore = await checkpoint()
    before = { ...(await state()), storage: '' }
  })

  // The same calls as above, one at a time, so that a refusal there is about the caller and not about the arguments.
  it.each(ROWS.filter(([, row]) => row.kind === 'write'))('%s', async (_name, row) => {
    const { cells, targets } = cellsOf(row, shared)
    for (const cell of cells.filter((c) => !c.quiet)) {
      const { refusal, seen } = await ask(row, shared, { cell, targets })
      const after = { ...(await state()), storage: '' }
      await restore()
      expect({ refusal, leaks: leaks(shared, { caller: cell.caller, seen, shownTo: row.shownTo }) }, cell.name).toEqual({ refusal: null, leaks: [] })
      expect(after, cell.name).not.toEqual(before)
    }
  })

  it.each(ROWS.filter(([, row]) => row.kind === 'read' && row.rule === members && row.on?.length))('%s shows the group', async (_name, row) => {
    // Some lists show a person only their own part, so one of the members must see something.
    const { cells, targets } = cellsOf(row, shared)
    await freshBudgets()
    const answers = await Promise.all(cells.filter((cell) => cell.refusal === null).map((cell) => ask(row, shared, { cell, targets })))
    const seen = answers.map((a) => a.seen).join('\n')
    expect(shared.secrets.filter((s) => s.readers.includes('payer') && seen.includes(s.text)).length).toBeGreaterThan(0)
  })
})

// ---------- what does not fit in a row ----------

const person = (who: Person, how: Caller['login'] = 'session'): Caller => ({ person: who, login: how })
/** One call of `row` for `caller`, on a target that the test made. */
const call = async (row: Row, data: { w: World; caller: Caller; t: Target }) =>
  send(row, { t: data.t, more: { w: data.w, person: data.caller.person, own: ownOf(data.w, data.caller.person) }, headers: await login.headersOf(data.w, data.caller) })
const page = async (data: { w: World; caller: Caller; path: string; method?: string; body?: object }) => {
  const { method = 'GET', body } = data
  const headers = { ...(await login.headersOf(data.w, data.caller)), origin: BASE, ...(body ? { 'content-type': 'application/json' } : {}) }
  const response = await app.fetch(new Request(`${BASE}${data.path}`, { method, headers, ...(body ? { body: JSON.stringify(body) } : {}) }))
  const text = await response.text()
  return { status: response.status, location: response.headers.get('location'), text, seen: seenOf(response, text) }
}
/** The value of an RPC answer. */
const valueOf = (answer: Answer) => (JSON.parse(answer.seen.slice(answer.seen.indexOf('\n') + 1)) as { exit?: { value?: unknown } }[])[0]?.exit?.value

const PREVIEW = rpc('invitations.preview', 'read', signedIn, (t) => ({ token: tokenOf(t) }))
const JOINS = [
  rpc('groups.access', 'write', JOIN, (t) => ({ ...key(), request: { action: 'join', shareUrl: t.inviteUrl } })),
  mcp('manage_group_access', 'write', JOIN, (t) => ({ ...key(), action: 'join', shareUrl: t.inviteUrl })),
]
const USED = invalid('Invitation already used', { reason: 'state' })
const CLOSED = forbidden('This invitation is expired, revoked, or addressed to a different email')

describe('invitations', () => {
  const join = JOINS[0]!
  const act = (who: Person, request: (w: World) => object) => async (w: World) => {
    const row = rpc('groups.access', 'write', signedIn, () => ({ ...key(), request: request(w) }))
    expect((await call(row, { w, caller: person(who), t: w.named })).refusal).toBeNull()
  }
  /** How an invitation ends, and what its own person then gets from a join. Everybody else gets CLOSED. */
  const ends: readonly [string, 'named' | 'private', (w: World) => Promise<unknown>, Fault][] = [
    ['revoked', 'named', act('admin', (w) => ({ action: 'revoke_invitation', groupId: w.named.groupId, invitationId: w.named.invitationId })), CLOSED],
    ['expired', 'named', (w) => h.withDb((db) => db.execute(sql`UPDATE invitations SET expires_at = now() - interval '1 second' WHERE id = ${w.named.invitationId}`)), CLOSED],
    [
      'renewed',
      'private',
      async (w) => {
        const row = rpc('expenses.renewInvitation', 'write', RENEW, (t) => ({ groupId: t.groupId, participantId: t.spare }))
        const renewed = valueOf(await call(row, { w, caller: person('payer'), t: w.private })) as { url: string }
        // The new link is for the same person only.
        const t = { ...w.private, inviteUrl: renewed.url }
        expect(valueOf(await call(PREVIEW, { w, caller: person('stranger'), t }))).toEqual({ status: 'unavailable' })
        expect(valueOf(await call(PREVIEW, { w, caller: person('invited'), t }))).toMatchObject({ status: 'valid' })
      },
      CLOSED,
    ],
    [
      'used by a person who was removed since',
      'named',
      async (w) => {
        expect((await call(join, { w, caller: person('invited'), t: w.named })).refusal).toBeNull()
        await act('admin', () => ({ action: 'remove_member', groupId: w.named.groupId, userId: w.id('invited') }))(w)
        const rename = rpc('groups.update', 'write', SETTINGS, (t) => ({ groupId: t.groupId, expectedRevision: 1, ...key(), changes: { name: 'Named after the removal' } }))
        expect((await call(rename, { w, caller: person('admin'), t: w.named })).refusal).toBeNull()
      },
      USED,
    ],
    [
      'used by a person who left since',
      'private',
      async (w) => {
        expect((await call(join, { w, caller: person('invited'), t: w.private })).refusal).toBeNull()
        await act('invited', () => ({ action: 'leave', groupId: w.private.groupId }))(w)
      },
      USED,
    ],
  ]

  it.each(ends)('%s: opens nothing and names no group', async (_name, where, end, fault) => {
    const w = await createWorld(h)
    await end(w)
    const t = w[where]
    const callers = (['invited', 'stranger', 'former'] as const).flatMap((who) => [person(who), person(who, 'key')])
    await Promise.all(callers.map((caller) => login.headersOf(w, caller)))
    const before = await state()
    for (const caller of callers) {
      const row = caller.login === 'key' ? JOINS[1]! : join
      const answer = await call(row, { w, caller, t })
      expect(answer.refusal, callerName(caller)).toEqual(refusalOf(row, caller, caller.person === 'invited' ? fault : CLOSED))
      expect(leaks(w, { caller, seen: answer.seen }), callerName(caller)).toEqual([])
      if (caller.login === 'session') expect(valueOf(await call(PREVIEW, { w, caller, t })), `preview for ${callerName(caller)}`).toEqual({ status: 'unavailable' })
    }
    expect(await state()).toEqual(before)
  })

  it('an open one shows its group to its own person only', async () => {
    for (const t of [shared.named, shared.private])
      for (const who of PEOPLE) {
        const preview = valueOf(await call(PREVIEW, { w: shared, caller: person(who), t }))
        expect(preview, who).toEqual(who === 'invited' ? { status: 'valid', kind: t.kind, groupName: t.name, participantName: expect.any(String) } : { status: 'unavailable' })
      }
  })
})

it('gives no group for a slug that the group gave up, also not after another group took it', async () => {
  const w = await createWorld(h)
  const slugTo = (slug: string) => rpc('groups.update', 'write', SETTINGS, (t) => ({ groupId: t.groupId, expectedRevision: 1, ...key(), changes: { slug } }))
  expect((await call(slugTo(`${w.named.slug}-new`), { w, caller: person('admin'), t: w.named })).refusal).toBeNull()
  const old = { ...w.named, groupId: w.named.slug }
  const reads = [rpc('groups.get', 'read', members, group), rpc('expenses.get', 'read', members, expense), mcp('get_group', 'read', members, group), ...HTTP.filter((row) => row.kind === 'read')]
  const refused = async (who: Person) => {
    for (const row of reads) {
      const caller = person(who, row.door === 'mcp' ? 'key' : 'session')
      const { refusal, seen } = await call(row, { w, caller, t: old })
      expect(refusal, `${who}: ${row.entry}`).toEqual(refusalOf(row, caller, DENIED))
      expect(leaks(w, { caller, seen })).toEqual([])
    }
  }
  await refused('admin')
  await refused('stranger')
  expect((await call(slugTo(w.named.slug), { w, caller: person('stranger'), t: w.foreign })).refusal).toBeNull()
  await refused('admin')
  // The new owner of the slug reads their own group, and the IDs of the other group stay unknown in it.
  const answer = await call(reads[0]!, { w, caller: person('stranger'), t: old })
  expect(valueOf(answer)).toMatchObject({ id: w.foreign.groupId })
  expect((await call(reads[1]!, { w, caller: person('stranger'), t: old })).refusal).toEqual(missing('expense', w.named.expenseId))
})

it('takes an upload for its secret only, once, and attaches it for its own person and expense only', async () => {
  const w = await createWorld(h)
  const file = png({ width: 40, height: 30, bytes: 64 })
  const uploads = [1, 2, 3].map((n) => ({ filename: `${n}.png`, contentType: 'image/png', bytes: file.length }))
  const row = mcp('update_expense', 'write', members, (t) => ({ ...expense(t), expectedRevision: t.revision, uploads }))
  const made = await call(row, { w, caller: person('member', 'key'), t: w.named })
  expect(made.refusal).toBeNull()
  const targets = (JSON.parse(made.seen.slice(made.seen.lastIndexOf('\n') + 1)) as { uploads: { uploadId: string; url: string }[] }).uploads
  const [used, expired, unused] = targets
  if (!used || !expired || !unused) throw new Error('No upload targets')
  await h.withDb((db) => db.execute(sql`UPDATE receipt_uploads SET expires_at = now() - interval '1 second' WHERE id = ${expired.uploadId}`))

  // The stranger's session and key do not help: only the secret counts, and no credential is needed with it.
  const put = async (path: string, caller: Caller) => {
    const headers = { ...(await login.headersOf(w, caller)), 'content-type': 'image/png', 'content-length': String(file.length) }
    const response = await app.fetch(new Request(new URL(path, BASE), { method: 'PUT', headers, body: file }))
    return [response.status, await response.text()]
  }
  const refused = [403, JSON.stringify({ error: 'This upload URL is not valid, was used, or has expired' })]
  expect(await put(used.url, signedOut)).toEqual([200, ''])
  for (const caller of [signedOut, person('stranger'), person('member', 'key')])
    for (const path of [used.url, expired.url, receiptUploadPath(randomToken()), receiptUploadPath(unused.uploadId)]) expect(await put(path, caller), path).toEqual(refused)

  const attach = mcp('update_expense', 'write', members, (t) => ({ ...expense(t), expectedRevision: t.revision, attachUploadIds: [used.uploadId] }))
  await Promise.all([person('stranger', 'key'), person('admin', 'key')].map((caller) => login.headersOf(w, caller)))
  const before = await state()
  for (const [caller, t] of [
    [person('stranger', 'key'), w.foreign],
    [person('admin', 'key'), w.named],
    [person('member', 'key'), w.second],
  ] as const)
    expect((await call(attach, { w, caller, t })).refusal, callerName(caller)).toEqual(refusalOf(attach, caller, forbidden('This upload does not belong to this user and expense')))
  expect((await call(attach, { w, caller: person('stranger', 'key'), t: w.named })).refusal).toEqual(refusalOf(attach, person('stranger', 'key'), DENIED))
  expect(await state()).toEqual(before)
  expect((await call(attach, { w, caller: person('member', 'key'), t: w.named })).refusal).toBeNull()
})

describe('plain HTTP', () => {
  it('moves the address of a group only for its members, and shows others the page of an unknown group', async () => {
    const { named, private: hidden } = shared
    for (const form of [(id: string) => `/groups/${id}`, (id: string) => `/${id}/expenses`])
      for (const caller of CALLERS.http) {
        const inside = !caller.dead && caller.login === 'session' && caller.person !== null && ROLES.named[caller.person] !== undefined
        const [real, unknown, secret] = await Promise.all([named.groupId, randomId(), hidden.groupId].map((id) => page({ w: shared, caller, path: form(id) })))
        expect(unknown?.status).toBe(200)
        // No page tells that a private expense is there, also not to its own people.
        expect(secret, callerName(caller)).toEqual(unknown)
        if (inside) expect([real?.status, real?.location], callerName(caller)).toEqual([307, expect.stringContaining(`/${named.slug}`)])
        else expect(real, callerName(caller)).toEqual(unknown)
      }
  })

  it.each(ALIKE)('%s: %s %s answers everybody alike', async (_entry, method, path, status) => {
    const at = typeof path === 'string' ? path : path(shared)
    const answers = await Promise.all([signedOut, ...sessions, ...connections].map(async (caller) => page({ w: shared, caller, path: at, method })))
    // The readiness answer may have a time in its headers, so only the status and the text count.
    expect(new Set(answers.map((a) => `${a.status} ${a.text}`)).size).toBe(1)
    expect(answers[0]?.status).toBe(status)
    expect(leaks(shared, { caller: signedOut, seen: answers.map((a) => a.seen).join('\n') })).toEqual([])
  })
})

// ---------- sign-in routes ----------

/**
 * The routes of Better Auth that src/server/auth/auth.ts lets through. The ones
 * with `null` are the sign-in and OAuth protocols, for people without a session or
 * with the secret of the protocol (test/db/mcp-oauth.test.ts, apple.test.ts).
 * `refused` is the answer without a live session, and `stranger` the start of the
 * answer to a stranger's session, which names a record of another person.
 */
type AuthRoute = { readonly method: 'GET' | 'POST'; readonly body?: (w: World) => object; readonly refused: string; readonly stranger: string }
const NO_SESSION = '401 {"message":"Unauthorized or invalid session","code":"UNAUTHORIZED_SESSION"}'
const UNAUTHORIZED = '401 {"message":"Unauthorized","code":"UNAUTHORIZED"}'
const AUTH: Readonly<Record<string, AuthRoute | null>> = {
  '/.well-known/oauth-authorization-server': null,
  '/jwks': null,
  '/error': null,
  '/sign-in/social': null,
  '/callback/:id': null,
  '/sign-out': null,
  '/oauth2/register': null,
  '/oauth2/authorize': null,
  '/oauth2/token': null,
  '/oauth2/revoke': null,
  '/get-session': { method: 'GET', refused: '200 null', stranger: '200 {"session":' },
  '/oauth2/userinfo': { method: 'GET', refused: '401 {"error":"Authentication required"}', stranger: '401 {"error":"Authentication required"}' },
  '/api-key/create': { method: 'POST', body: (w) => ({ userId: w.id('admin') }), refused: NO_SESSION, stranger: NO_SESSION },
  // The consent page sends back what the server signed.
  '/oauth2/consent': { method: 'POST', body: () => ({ accept: true, oauth_query: 'client_id=agent' }), refused: '400 {"error":"invalid_signature"}', stranger: '400 {"error":"invalid_signature"}' },
  '/oauth2/delete-consent': { method: 'POST', body: (w) => ({ id: `consent-${w.id('member')}` }), refused: UNAUTHORIZED, stranger: '401 ' },
  '/link-social': { method: 'POST', body: () => ({ provider: 'google', callbackURL: '/settings' }), refused: UNAUTHORIZED, stranger: '200 {"url":"https://accounts.google.com/' },
  // Off without the Apple settings.
  '/apple/authorization-code': { method: 'POST', body: () => ({ code: 'code' }), refused: '404 ', stranger: '404 ' },
  '/apple/notifications': { method: 'POST', body: () => ({ payload: 'payload' }), refused: '404 ', stranger: '404 ' },
}

describe('sign-in routes', () => {
  it('names every route that the app lets through', () => {
    const source = readFileSync('src/server/auth/auth.ts', 'utf8')
    const list = /const ALLOWED_AUTH_PATHS = new Set\(\[([^\]]*)\]/.exec(source)?.[1] ?? ''
    expect([...list.matchAll(/'([^']+)'/g)].map((m) => m[1]).sort()).toEqual(Object.keys(AUTH).sort())
  })

  it.each(Object.entries(AUTH).flatMap(([path, route]) => (route ? [[path, route] as const] : [])))('%s takes no other credential for a session, and touches no record of others', async (path, route) => {
    // UserInfo is for a connection, which gets there and then lacks the openid scope.
    const agent = path === '/oauth2/userinfo' ? [] : [person('member', 'write')]
    const outside: Caller[] = [signedOut, ...deadSessions, person('member', 'key'), ...agent, ...deadAgents]
    await Promise.all([...outside, person('member', 'write'), person('stranger')].map((caller) => login.headersOf(shared, caller)))
    await login.restoreExpired()
    // A session check may extend the caller's own session.
    const others = { exceptSessionsOf: shared.id('stranger') }
    const before = await state(others)
    const ask = (caller: Caller) => page({ w: shared, caller, path: `/api/auth${path}`, method: route.method, ...(route.body ? { body: route.body(shared) } : {}) })
    for (const caller of outside) {
      const { status, text } = await ask(caller)
      expect(`${status} ${text}`, callerName(caller)).toBe(route.refused)
    }
    expect(await state(others)).toEqual(before)
    const { status, text, seen } = await ask(person('stranger'))
    expect(`${status} ${text}`.slice(0, route.stranger.length)).toBe(route.stranger)
    expect(leaks(shared, { caller: person('stranger'), seen })).toEqual([])
    // Linking a sign-in stores the caller's own OAuth state.
    expect({ ...(await state(others)), verification: '' }).toEqual({ ...before, verification: '' })
  })
})
