// The RPC side of a call: the session check once per call, then the domain
// work through src/server/calls.ts. The handlers in src/server/handlers/ use
// `read`, `write` and `publicRead`.
import { Cause, Context, Effect, Layer, Option, Semaphore } from 'effect'
import { RpcMiddleware } from 'effect/rpc'
import { AgentSplitApi, Invalid, Unauthorized, Unavailable } from '../shared/api'
import { UPDATE_REQUIRED, type Builds } from '../shared/clients'
import { ERROR_ANSWERS, errorKind, UNAVAILABLE, type DeclaredError } from '../shared/errors'
import type { Principal } from './core/access'
import type { RevokeApple } from './auth/apple'
import { sessionPrincipal } from './auth/session'
import type { Bucket } from './bucket'
import type { DownloadLimiter } from './download-limits'
import { clientOf, mustUpdate, type ClientBuild, type ClientCensus } from './clients'
import { answerOf, readAnswerOf, runRead, runWrite, type AfterCommit, type CallName, type WithDb } from './calls'
import type { Db } from './core/db'
import type { SignInProvider } from '../shared/vocabulary'

/** The settings that the handlers and the session check use. */
export class AppConfig extends Context.Service<AppConfig, { readonly baseUrl: string; readonly secret: string }>()('agentsplit/AppConfig') {}

/**
 * The sign-in providers of this deployment, and the revocation of Apple
 * tokens after an account deletion (null without Apple sign-in).
 */
export class SignIn extends Context.Service<SignIn, { readonly providers: readonly SignInProvider[]; readonly revokeApple: RevokeApple }>()(
  'agentsplit/SignIn',
) {}

/** The iPhone builds that the server supports (IOS_BUILDS), and the census of the builds that call it. */
export class Clients extends Context.Service<Clients, { readonly builds: Builds; readonly census: ClientCensus }>()('agentsplit/Clients') {}

/** The receipts bucket, for handlers that remove receipts from storage after their write commits. */
export class ReceiptBucket extends Context.Service<ReceiptBucket, Bucket>()('agentsplit/ReceiptBucket') {}

/** Concurrency and rate limiter for heavy exports and receipt archive downloads. */
export class Downloads extends Context.Service<Downloads, DownloadLimiter>()('agentsplit/Downloads') {}

/**
 * This request's database connection, ID, and post-release work queue. The
 * server's request handler (app.ts) puts it in the request's context; the RPC
 * server runs every call of the request with that context, so the middleware
 * reads it from there. After-commit callbacks added to `defer` run once the
 * request's database connection is back in the pool.
 */
export class RpcRequest extends Context.Service<
  RpcRequest,
  { readonly db: Db; readonly requestId: string; readonly defer?: (work: (withDb: WithDb) => Promise<unknown>, call: CallName) => void }
>()('agentsplit/RpcRequest') {}

/**
 * One call: the request's connection, its name for the log, the signed-in caller or null, the app
 * build that the request names or null (src/server/clients.ts), and optional post-release defer hook.
 */
export class CurrentCall extends Context.Service<
  CurrentCall,
  {
    readonly db: Db
    readonly call: CallName
    readonly principal: Principal | null
    readonly client: ClientBuild | null
    readonly defer?: (work: (withDb: WithDb) => Promise<unknown>, call: CallName) => void
  }
>()('agentsplit/CurrentCall') {}

export class AuthMiddleware extends RpcMiddleware.Service<AuthMiddleware, { provides: CurrentCall }>()('agentsplit/AuthMiddleware', { error: Unavailable }) {}

const isDeclared = (error: unknown): error is DeclaredError =>
  typeof error === 'object' && error !== null && '_tag' in error && typeof error._tag === 'string' && Object.hasOwn(ERROR_ANSWERS, error._tag)

/**
 * Logs a failed call with the request ID that the response header carries and
 * the error page shows, so a quoted reference finds its log line. The cause of
 * an Unavailable was logged where it happened (calls.ts).
 */
const logFailure = (data: { call: CallName; cause: Cause.Cause<unknown> }) =>
  Effect.sync(() => {
    if (Cause.hasInterruptsOnly(data.cause)) return
    const error = Cause.findErrorOption(data.cause)
    const meta = { requestId: data.call.requestId }
    if (Option.isNone(error) || !isDeclared(error.value)) return console.error(`${data.call.name} failed`, meta, Cause.pretty(data.cause))
    const tag = error.value._tag
    if (ERROR_ANSWERS[errorKind(error.value)].answer) console.warn(`${data.call.name} answered ${tag}`, meta)
    else console.error(`${data.call.name} answered ${tag}`, meta)
  })

/**
 * The session check of each HTTP request, shared by the calls of its batch:
 * they carry the same headers, so one lookup answers for all of them. A
 * failed check is not kept, so each call reports its own failure.
 */
const checked = new WeakMap<RpcRequest['Service'], { readonly cookie: string | null; readonly principal: Promise<Principal | null> }>()
function requestPrincipal(data: { request: RpcRequest['Service']; cookie: string | null; check: () => Promise<Principal | null> }): Promise<Principal | null> {
  const found = checked.get(data.request)
  if (found && found.cookie === data.cookie) return found.principal
  const principal = data.check()
  checked.set(data.request, { cookie: data.cookie, principal })
  principal.catch(() => checked.delete(data.request))
  return principal
}

/** The permit of each HTTP request, by its RpcRequest service (serially). */
const permits = new WeakMap<object, Semaphore.Semaphore>()

/**
 * Runs `effect` in its turn among the calls of `request`. The calls of one HTTP
 * request share one database connection, so they run one after another: two
 * writes at once on one connection would share one transaction, and a failing
 * write would roll back the other. A call that holds the turn finishes even when
 * its client interrupts it, because the database cannot stop a statement
 * halfway; waiting for the turn stays interruptible. Other requests keep their
 * own connections and run in parallel.
 */
export function serially<A, E, R>(request: object, effect: Effect.Effect<A, E, R>): Effect.Effect<A, E, R> {
  let permit = permits.get(request)
  if (!permit) {
    permit = Semaphore.makeUnsafe(1)
    permits.set(request, permit)
  }
  return Semaphore.withPermit(permit, Effect.uninterruptible(effect))
}

export const AuthMiddlewareLive = Layer.effect(AuthMiddleware)(
  Effect.gen(function* () {
    const config = yield* AppConfig
    const clients = yield* Clients
    return (effect, { headers, rpc }) =>
      Effect.gen(function* () {
        const request = yield* Effect.serviceOption(RpcRequest)
        const call: CallName = { name: `RPC ${rpc._tag}`, requestId: Option.isSome(request) ? request.value.requestId : undefined }
        if (Option.isNone(request)) {
          console.error(`${call.name}: no database connection for this request`)
          return yield* Effect.fail(new Unavailable({ message: UNAVAILABLE }))
        }
        const { db, defer } = request.value
        // The session check and the call take the request's turn: both use its connection.
        return yield* serially(
          request.value,
          Effect.gen(function* () {
            const cookie = (headers as Record<string, string | undefined>)['cookie'] ?? null
            // The one reader of the client headers on RPC: an app's build is counted here and refused in `signedIn`.
            const client = clientOf(headers as Record<string, string | undefined>)
            const principal = yield* Effect.tryPromise({
              try: () =>
                requestPrincipal({ request: request.value, cookie, check: () => sessionPrincipal(db, { cookie, secret: config.secret, baseUrl: config.baseUrl }) }),
              catch: (error) => {
                console.error(`${call.name}: the session check failed`, { requestId: call.requestId }, error)
                return new Unavailable({ message: UNAVAILABLE })
              },
            })
            // The turn holds off interrupts, so a call that its client interrupted during the session check stops here, before its own SQL.
            yield* Effect.interruptible(Effect.void)
            // Only a signed-in caller counts, so made-up headers without a session cannot fill the census.
            if (client && principal) clients.census.count(client)
            return yield* effect.pipe(
              Effect.provideService(CurrentCall, { db, call, principal, client, ...(defer ? { defer } : {}) }),
              Effect.tapCause((cause) => logFailure({ call, cause })),
            )
          }),
        )
      })
  }),
)

export const currentPrincipal = Effect.map(CurrentCall, (current) => current.principal)

/**
 * The signed-in caller of a read or a write. An app build below the minimum gets
 * Invalid with reason `update`, which every read and write declares and every
 * build words with its message. Public reads and session.me still answer, so
 * such a build can read the reference data and show its update screen. The gate
 * comes before the session check, so a build that must update is not sent to sign in.
 */
const signedIn = Effect.gen(function* () {
  const current = yield* CurrentCall
  const { builds } = yield* Clients
  if (mustUpdate({ client: current.client, builds })) return yield* Effect.fail(new Invalid({ message: UPDATE_REQUIRED, reason: 'update' }))
  if (!current.principal) return yield* Effect.fail(new Unauthorized())
  return { ...current, principal: current.principal }
})

/** Public reference data: no principal needed, and no access to check. Its only failure is Unavailable. */
export const publicRead = <A>(work: (db: Db) => Promise<A>) =>
  Effect.flatMap(CurrentCall, ({ db, call }) =>
    Effect.tryPromise({
      try: () => runRead({ db, call, work }),
      catch: (error) => {
        const answer = readAnswerOf(error, call)
        if (answer instanceof Unavailable) return answer
        // The contract declares only Unavailable here, so a domain error is a bug: log it before it becomes Unavailable.
        console.error(`${call.name}: a public read failed with ${answer._tag}`, { requestId: call.requestId }, error)
        return new Unavailable({ message: UNAVAILABLE })
      },
    }),
  )

/** A read on this request's connection, for a signed-in caller. */
export const read = <A>(work: (db: Db, principal: Principal) => Promise<A>) =>
  Effect.flatMap(signedIn, ({ db, call, principal }) =>
    Effect.tryPromise({ try: () => runRead({ db, call, work: (d) => work(d, principal) }), catch: (error) => readAnswerOf(error, call) }),
  )

/** A write for a signed-in caller, with the write budget and one SERIALIZABLE transaction (calls.ts). */
export const write = <A>(work: (db: Db, principal: Principal, afterCommit: AfterCommit) => Promise<A>) =>
  Effect.flatMap(signedIn, ({ db, call, principal, defer }) =>
    Effect.tryPromise({
      try: () => runWrite({ db, principal, call, work: (tx, afterCommit) => work(tx, principal, afterCommit), ...(defer ? { defer } : {}) }),
      catch: (error) => answerOf(error, call),
    }),
  )

export const Api = AgentSplitApi.middleware(AuthMiddleware)
