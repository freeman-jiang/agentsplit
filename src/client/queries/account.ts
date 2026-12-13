// The account screens: profile, sign-in methods, keys, connections and the OAuth consent client.
import { queryOptions } from '@tanstack/react-query'
import { rpc } from '../rpc'
import { keys } from './keys'

/** The deployment's sign-in providers. They change only with a deploy, so one read per visit is enough. */
export const signInProvidersQuery = queryOptions({
  queryKey: keys.signInProviders,
  queryFn: () => rpc((api) => api('account.signInProviders', undefined)),
  staleTime: Number.POSITIVE_INFINITY,
})

export const accountQuery = queryOptions({ queryKey: keys.account, queryFn: () => rpc((api) => api('account.get', undefined)) })

export const consentClientQuery = (clientId: string) =>
  queryOptions({ queryKey: keys.consentClient(clientId), queryFn: () => rpc((api) => api('account.consentClient', { clientId })) })
