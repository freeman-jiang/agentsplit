import { Effect, Layer } from 'effect'
import * as account from '../account'
import { Api, ReceiptBucket, read, SignIn, write } from '../rpc'
import { purgeDeletedReceipts } from '../storage'

export const AccountHandlers = Layer.mergeAll(
  Api.toLayerHandler('account.get', () => read((db, principal) => account.getAccount(db, { principal }))),
  Api.toLayerHandler('account.updateProfile', ({ name }) => write((db, principal) => account.updateProfile(db, { principal, name }))),
  Api.toLayerHandler('account.revokeApiKey', ({ keyId }) => write((db, principal) => account.revokeApiKey(db, { principal, keyId }))),
  Api.toLayerHandler('account.revokeConnection', ({ clientId }) =>
    write((db, principal) => account.revokeConnection(db, { principal, clientId })),
  ),
  Api.toLayerHandler('account.delete', () =>
    Effect.gen(function* () {
      const { revokeApple } = yield* SignIn
      const bucket = yield* ReceiptBucket
      const { apple, ...deleted } = yield* write(async (db, principal, afterCommit) => {
        const { deletedReceiptIds, ...outcome } = await account.deleteOwnAccount(db, { principal })
        if (deletedReceiptIds.length > 0) afterCommit((withDb) => purgeDeletedReceipts({ withDb, bucket, receiptIds: deletedReceiptIds }))
        return outcome
      })
      // After the commit: the deletion stands whatever Apple answers, and the answer tells the person what is left to do.
      const appleSignIn = yield* Effect.promise(() => revokeApple(apple))
      return { ...deleted, appleSignIn }
    }),
  ),
  Api.toLayerHandler('account.consentClient', ({ clientId }) => read((db) => account.consentClient(db, { clientId }))),
)
