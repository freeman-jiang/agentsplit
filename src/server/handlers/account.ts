import { Effect, Layer } from 'effect'
import * as account from '../account'
import { Api, read, SignIn, write } from '../rpc'

export const AccountHandlers = Layer.mergeAll(
  Api.toLayerHandler('account.get', () => read((db, principal) => account.getAccount(db, { principal }))),
  Api.toLayerHandler('account.updateProfile', ({ name }) => write((db, principal) => account.updateProfile(db, { principal, name }))),
  Api.toLayerHandler('account.revokeApiKey', ({ keyId }) => write((db, principal) => account.revokeApiKey(db, { principal, keyId }))),
  Api.toLayerHandler('account.revokeConnection', ({ clientId }) =>
    write((db, principal) => account.revokeConnection(db, { principal, clientId })),
  ),
  Api.toLayerHandler('account.delete', () =>
    Effect.flatMap(SignIn, ({ revokeApple }) =>
      write((db, principal) => account.deleteOwnAccount(db, { principal })).pipe(
        // After the commit: the deletion stands whatever Apple answers, and the answer tells the person what is left to do.
        Effect.flatMap(({ apple, ...deleted }) => Effect.map(Effect.promise(() => revokeApple(apple)), (appleSignIn) => ({ ...deleted, appleSignIn }))),
      ),
    ),
  ),
  Api.toLayerHandler('account.consentClient', ({ clientId }) => read((db) => account.consentClient(db, { clientId }))),
)
