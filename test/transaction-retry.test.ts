import { Clock, Effect, Fiber, Random } from 'effect'
import { TestClock } from 'effect/testing'
import { describe, expect, it } from 'vitest'
import { retryTransaction } from '~/server/core/db'

const simulate = <A>(work: Effect.Effect<A, never, TestClock.TestClock>) =>
  Effect.runPromise(work.pipe(Random.withSeed('transaction'), Effect.provide(TestClock.layer())))

describe('transaction retries', () => {
  it('backs off only for rolled-back transactions and returns the last failure', async () => {
    const times: number[] = []
    const failures = Array.from({ length: 10 }, (_, i) => ({ cause: { code: i % 2 ? '40P01' : '40001' } }))
    const result = await simulate(Effect.gen(function* () {
      const attempt = Effect.gen(function* () {
        times.push(yield* Clock.currentTimeMillis)
        return yield* Effect.fail(failures[times.length - 1])
      })
      const fiber = yield* Effect.forkChild(Effect.flip(retryTransaction(attempt)))
      yield* TestClock.adjust('2 seconds')
      return yield* Fiber.join(fiber)
    }))
    expect(result).toBe(failures.at(-1))
    expect(times).toHaveLength(10)
    const windows = [8, 16, 32, 64, 128, 256, 320, 320, 320]
    for (const [i, max] of windows.entries()) {
      const elapsed = Number(times[i + 1]) - Number(times[i])
      expect(elapsed).toBeGreaterThanOrEqual(0)
      expect(elapsed).toBeLessThanOrEqual(max)
    }
    expect(times.at(-1)).toBeGreaterThan(0)
  })

  it('stops on a refusal even after a retryable conflict', async () => {
    const denied = { code: '23514' }
    let attempts = 0
    const failure = await simulate(Effect.gen(function* () {
      const work = Effect.suspend(() => Effect.fail(++attempts === 1 ? { code: '40001' } : denied))
      const fiber = yield* Effect.forkChild(Effect.flip(retryTransaction(work)))
      yield* TestClock.adjust('2 seconds')
      return yield* Fiber.join(fiber)
    }))
    expect(failure).toBe(denied)
    expect(attempts).toBe(2)
  })

  it('never starts the next attempt after cancellation during backoff', async () => {
    let attempts = 0
    await simulate(Effect.gen(function* () {
      const work = Effect.suspend(() => {
        attempts++
        return Effect.fail({ code: '40001' })
      })
      const fiber = yield* Effect.forkChild(retryTransaction(work))
      yield* TestClock.adjust(0)
      yield* Fiber.interrupt(fiber)
      yield* TestClock.adjust('2 seconds')
    }))
    expect(attempts).toBe(1)
  })
})
