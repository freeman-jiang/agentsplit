// The calls of one RPC request share one database connection, so they take
// turns (serially in src/server/rpc.ts). A call that its client interrupts
// must keep its turn until its SQL ends: the database cannot stop a statement
// halfway, so the next call would otherwise run inside its open transaction.
import { Effect, Fiber } from 'effect'
import { describe, expect, it, vi } from 'vitest'
import { serially } from '~/server/rpc'

describe('serially', () => {
  it('keeps the turn of an interrupted call until its work ends', async () => {
    const request = {}
    const order: string[] = []
    let finish = () => {}
    const work = new Promise<void>((resolve) => (finish = resolve))
    const first = Effect.runFork(
      serially(
        request,
        Effect.promise(async () => {
          order.push('first started')
          await work
          order.push('first ended')
        }),
      ),
    )
    await vi.waitFor(() => expect(order).toEqual(['first started']))
    const interrupted = Effect.runPromise(Fiber.interrupt(first))
    const second = Effect.runPromise(serially(request, Effect.sync(() => void order.push('second'))))
    // The second call must still wait: nothing can show that it will not start later, so wait a bounded moment.
    await new Promise((resolve) => setTimeout(resolve, 50))
    expect(order).toEqual(['first started'])
    finish()
    await Promise.all([interrupted, second])
    expect(order).toEqual(['first started', 'first ended', 'second'])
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
