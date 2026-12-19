// Groups and access: the directory, group settings and people, and
// email-bound invitations. Ported from the current app's src/lib/api.ts
// (createGroup, updateGroup) and src/lib/group-access.ts.
import { Schema } from 'effect'
import { Rpc, RpcGroup } from 'effect/rpc'
import { EMAIL } from '../groups'
import { SECRET_TOKEN } from '../ids'
import { LIMITS } from '../limits'
import { CurrencyCodeSchema } from '../money'
import { CallerTotals, EmailInput, GroupKindSchema, Id, IdempotencyKey, Offset, ReadError, Timestamp, RoleSchema, WriteError } from './core'

/** The lengths of a group name and a person's name, which MCP also checks before it trims (mcp/tools/groups.ts). */
export const GROUP_NAME_LENGTH = { min: LIMITS.groupNameMin, max: LIMITS.nameMax } as const
export const PERSON_NAME_LENGTH = { min: 1, max: LIMITS.nameMax } as const

export const GroupName = Schema.String.check(Schema.isTrimmed(), Schema.isBetweenLength(GROUP_NAME_LENGTH.min, GROUP_NAME_LENGTH.max))
export const Information = Schema.String.check(Schema.isMaxLength(LIMITS.informationMax))
export const PersonName = Schema.String.check(Schema.isTrimmed(), Schema.isBetweenLength(PERSON_NAME_LENGTH.min, PERSON_NAME_LENGTH.max))
/** A slug as typed; the server normalizes and checks it. Empty or null removes it. */
export const SlugInput = Schema.NullOr(Schema.String.check(Schema.isMaxLength(LIMITS.slugMax)))
export const Email = EmailInput.check(Schema.isPattern(EMAIL))
/** An invitation link from this app, as a person pastes it. */
export const ShareUrl = Schema.String.check(Schema.isMaxLength(LIMITS.urlMax))

// ---------- shapes ----------

export const DirectoryGroup = Schema.Struct({
  id: Schema.String,
  slug: Schema.NullOr(Schema.String),
  name: Schema.String,
  participantCount: Schema.Number,
  createdAt: Timestamp,
  /** Current revision, sent so the directory can delete a group cleanly. Optional for older builds. */
  revision: Schema.optionalKey(Schema.Number),
  /** True when the caller is the sole active member (and admin) and may delete this group. Optional for older builds. */
  canDelete: Schema.optionalKey(Schema.Boolean),
})

export const Directory = Schema.Struct({
  groups: Schema.Array(DirectoryGroup),
  /** Pass back as `offset` for the next page; null at the end. */
  nextOffset: Schema.NullOr(Schema.Number),
  /** The caller's net balance per currency across every group where they have a participant. */
  totals: CallerTotals,
  /** Groups the caller belongs to without a linked participant; their balances are not in `totals`. */
  unboundGroupCount: Schema.Number,
})

export const Person = Schema.Struct({
  id: Schema.String,
  name: Schema.String,
  /** joined: an active member is bound to this person; invited: a pending invitation names them (admins only). */
  status: Schema.Literals(['joined', 'invited', 'none']),
  /** The member's or the invitee's email. */
  email: Schema.NullOr(Schema.String),
  role: Schema.NullOr(RoleSchema),
  userId: Schema.NullOr(Schema.String),
  /** Pays or shares in any expense, deleted ones included. */
  inExpenses: Schema.Boolean,
  /** Bound to an account, now or before, or named by an open invitation: cannot be renamed. */
  reserved: Schema.Boolean,
  /** When an admin deleted the person; null for the people of the group now. */
  deletedAt: Schema.NullOr(Timestamp),
})

export const Invitation = Schema.Struct({
  id: Schema.String,
  email: Schema.String,
  participantId: Schema.NullOr(Schema.String),
  participantName: Schema.NullOr(Schema.String),
  expiresAt: Timestamp,
})

/** A created invitation. `url` holds the secret and is returned once; a retried request gets null. */
export const CreatedInvitation = Schema.Struct({ ...Invitation.fields, url: Schema.NullOr(Schema.String) })

export const GroupDetails = Schema.Struct({
  kind: GroupKindSchema,
  id: Schema.String,
  slug: Schema.NullOr(Schema.String),
  name: Schema.String,
  information: Schema.String,
  defaultCurrency: CurrencyCodeSchema,
  revision: Schema.Number,
  role: RoleSchema,
  participantId: Schema.NullOr(Schema.String),
  people: Schema.Array(Person),
  /** Active members with no participant yet (legacy memberships). */
  unboundMembers: Schema.Array(Schema.Struct({ userId: Schema.String, name: Schema.String, email: Schema.String, role: RoleSchema })),
  /** Pending invitations, for admins only; members get an empty list. */
  invitations: Schema.Array(Invitation),
  /** True when the caller is the sole active member (and admin) of a named group and may delete it. Optional for older builds. */
  canDelete: Schema.optionalKey(Schema.Boolean),
})

export const GroupCreateInput = Schema.Struct({
  name: GroupName,
  slug: SlugInput,
  information: Information,
  defaultCurrency: CurrencyCodeSchema,
  /** Other participants; the creator is added automatically. An email creates an invitation for that person. */
  participants: Schema.Array(Schema.Struct({ name: PersonName, email: Schema.optionalKey(Email) })).check(Schema.isMaxLength(LIMITS.participantsPerGroup - 1)),
})

export const GroupChanges = Schema.Struct({
  name: Schema.optionalKey(GroupName),
  slug: Schema.optionalKey(SlugInput),
  information: Schema.optionalKey(Information),
  defaultCurrency: Schema.optionalKey(CurrencyCodeSchema),
  /**
   * The full list of people who are not deleted: entries with an ID keep that
   * person (and may rename them), and entries without one add a person. Every
   * current person must be in the list; groups.deletePerson removes one.
   */
  participants: Schema.optionalKey(
    Schema.Array(Schema.Struct({ id: Schema.optionalKey(Id), name: PersonName })).check(Schema.isBetweenLength(1, LIMITS.participantsPerGroup)),
  ),
})

export const GroupWritten = Schema.Struct({ id: Schema.String, slug: Schema.NullOr(Schema.String), revision: Schema.Number })

export const GroupDeleted = Schema.Struct({ id: Schema.String, deleted: Schema.Literal(true) })

/** A new group and the invitations that its participants' emails created, in the order of the participants. */
export const GroupCreated = Schema.Struct({ ...GroupWritten.fields, invitations: Schema.Array(CreatedInvitation) })

export const AccessRequest = Schema.Union([
  /** Joins with an email-bound invitation URL from this app. */
  Schema.Struct({ action: Schema.Literal('join'), shareUrl: ShareUrl }),
  Schema.Struct({ action: Schema.Literal('leave'), groupId: Id }),
  Schema.Struct({ action: Schema.Literal('invite'), groupId: Id, email: Email, participantId: Id }),
  Schema.Struct({ action: Schema.Literal('revoke_invitation'), groupId: Id, invitationId: Id }),
  Schema.Struct({ action: Schema.Literal('remove_member'), groupId: Id, userId: Id }),
  Schema.Struct({ action: Schema.Literal('set_role'), groupId: Id, userId: Id, role: RoleSchema }),
  /** Links an active member without a participant to an unclaimed participant, permanently. */
  Schema.Struct({ action: Schema.Literal('bind_member'), groupId: Id, userId: Id, email: Email, participantId: Id }),
])

export const AccessResult = Schema.Struct({
  groupId: Schema.String,
  /** False only after leaving. */
  joined: Schema.Boolean,
  /** The created invitation, if the request made one. */
  invitation: Schema.NullOr(CreatedInvitation),
})

/**
 * What the invite page shows. An invitation for another account names only
 * the invited address, so the person can sign in with that account; linking
 * a sign-in never changes the account's email, so it does not help. An
 * unavailable invitation reveals nothing about its group.
 */
export const InvitationPreview = Schema.Union([
  Schema.Struct({
    status: Schema.Literal('valid'),
    kind: GroupKindSchema,
    groupName: Schema.String,
    participantName: Schema.String,
  }),
  Schema.Struct({ status: Schema.Literal('other-account'), invitedEmail: Schema.String }),
  Schema.Struct({ status: Schema.Literal('unavailable') }),
])

// ---------- procedures ----------

export class GroupsApi extends RpcGroup.make(
  Rpc.make('groups.directory', { payload: { offset: Offset }, success: Directory, error: ReadError }),
  Rpc.make('groups.details', { payload: { groupId: Id }, success: GroupDetails, error: ReadError }),
  Rpc.make('groups.create', {
    payload: {
      idempotencyKey: IdempotencyKey,
      group: GroupCreateInput,
    },
    success: GroupCreated,
    error: WriteError,
  }),
  Rpc.make('groups.update', {
    payload: { groupId: Id, expectedRevision: Schema.Number, idempotencyKey: IdempotencyKey, changes: GroupChanges },
    success: GroupWritten,
    error: WriteError,
  }),
  /** Deletes a person (admins only): their access ends, and the ledger keeps them, marked as deleted. */
  Rpc.make('groups.deletePerson', {
    payload: { groupId: Id, expectedRevision: Schema.Number, idempotencyKey: IdempotencyKey, participantId: Id },
    success: GroupWritten,
    error: WriteError,
  }),
  /** Deletes a named group permanently (sole active member only; web/app only, never agents or API keys). */
  Rpc.make('groups.delete', {
    payload: { groupId: Id, expectedRevision: Schema.Number, idempotencyKey: IdempotencyKey },
    success: GroupDeleted,
    error: WriteError,
  }),
  Rpc.make('groups.access', { payload: { idempotencyKey: IdempotencyKey, request: AccessRequest }, success: AccessResult, error: WriteError }),
  Rpc.make('invitations.preview', {
    payload: { token: Schema.String.check(Schema.isPattern(SECRET_TOKEN)) },
    success: InvitationPreview,
    error: ReadError,
  }),
) {}
