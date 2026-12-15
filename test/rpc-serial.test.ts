// The calls of one RPC request share one database connection, so they take
// turns (serially in src/server/rpc.ts). A call that its client interrupts
// must keep its turn until its SQL ends: the database cannot stop a statement
// halfway, so the next call would otherwise run inside its open transaction.
import { Effect, Fiber } from 'effect'
import { describe, expect, it } from 'vitest'
import { serially } from '~/server/rpc'

describe('serially', () => {
  it('keeps the turn of an interrupted call until its work ends', async () => {
    const request = {}
    const order: string[] = []
    const started = Promise.withResolvers<void>()
    const work = Promise.withResolvers<void>()
    const first = Effect.runFork(
      serially(
        request,
        Effect.promise(async () => {
          order.push('first started')
          started.resolve()
          await work.promise
          order.push('first ended')
        }),
      ),
    )
    await started.promise
    const interrupted = Effect.runPromise(Fiber.interrupt(first))
    const second = Effect.runPromise(serially(request, Effect.sync(() => void order.push('second'))))
    // The interrupt waits for the work, so the first call has not ended and the second has not started.
    expect(first.pollUnsafe()).toBeUndefined()
    expect(order).toEqual(['first started'])
    work.resolve()
    await Promise.all([interrupted, second])
    expect(order).toEqual(['first started', 'first ended', 'second'])
  })

  it('skips a cancelled waiter and gives the next call its turn', async () => {
    const request = {}
    const order: string[] = []
    const work = Promise.withResolvers<void>()
    await Effect.runPromise(Effect.gen(function* () {
      const start = { startImmediately: true }
      const first = yield* Effect.forkChild(serially(request, Effect.promise(() => work.promise)), start)
      const queue = (name: string) => Effect.forkChild(serially(request, Effect.sync(() => void order.push(name))), start)
      const cancelled = yield* queue('cancelled')
      const next = yield* queue('next')
      yield* Fiber.interrupt(cancelled)
      expect(order).toEqual([])
      work.resolve()
      yield* Fiber.join(first)
      yield* Fiber.join(next)
    }))
    expect(order).toEqual(['next'])
  })

  it('lets the calls of other requests run at the same time', async () => {
    let finish = () => {}
    const work = new Promise<void>((resolve) => (finish = resolve))
    const first = Effect.runPromise(serially({}, Effect.promise(() => work)))
    await Effect.runPromise(serially({}, Effect.void))
    finish()
    await first
  })
})
