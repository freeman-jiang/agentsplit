import { Effect, Layer } from 'effect'
import * as groups from '../groups'
import { Api, AppConfig, ReceiptBucket, read, write } from '../rpc'
import { purgeDeletedReceipts } from '../storage'

export const GroupsHandlers = Layer.mergeAll(
  Api.toLayerHandler('groups.directory', ({ offset }) => read((db, principal) => groups.listDirectory(db, { principal, offset }))),
  Api.toLayerHandler('groups.details', ({ groupId }) => read((db, principal) => groups.getGroupDetails(db, { principal, groupId }))),
  // Only MCP's create_group takes a caller-chosen ID; the web app lets the server mint it.
  Api.toLayerHandler('groups.create', ({ idempotencyKey, group }) =>
    Effect.gen(function* () {
      const { baseUrl } = yield* AppConfig
      return yield* write((db, principal) => groups.createGroup(db, { principal, baseUrl, groupId: null, idempotencyKey, group }))
    }),
  ),
  Api.toLayerHandler('groups.update', ({ groupId, expectedRevision, idempotencyKey, changes }) =>
    write((db, principal) => groups.updateGroup(db, { principal, groupId, expectedRevision, idempotencyKey, changes })),
  ),
  Api.toLayerHandler('groups.deletePerson', ({ groupId, expectedRevision, idempotencyKey, participantId }) =>
    write((db, principal) => groups.deletePerson(db, { principal, groupId, expectedRevision, idempotencyKey, participantId })),
  ),
  Api.toLayerHandler('groups.delete', ({ groupId, expectedRevision, idempotencyKey }) =>
    Effect.flatMap(ReceiptBucket, (bucket) =>
      write(async (db, principal, afterCommit) => {
        const { deletedReceiptIds, ...deleted } = await groups.deleteGroup(db, { principal, groupId, expectedRevision, idempotencyKey })
        if (deletedReceiptIds.length > 0) afterCommit((withDb) => purgeDeletedReceipts({ withDb, bucket, receiptIds: deletedReceiptIds }))
        return deleted
      }),
    ),
  ),
  Api.toLayerHandler('groups.access', ({ idempotencyKey, request }) =>
    Effect.gen(function* () {
      const { baseUrl } = yield* AppConfig
      return yield* write((db, principal) => groups.changeAccess(db, { principal, baseUrl, idempotencyKey, request }))
    }),
  ),
  Api.toLayerHandler('invitations.preview', ({ token }) => read((db, principal) => groups.previewInvitation(db, { principal, token }))),
)
