import { Clock, Effect, Exit, Fiber, Random } from 'effect'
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

  it('waits for an active retry to finish before delivering interruption', async () => {
    const steps: string[] = []
    await simulate(Effect.gen(function* () {
      const work = Effect.gen(function* () {
        if (steps.length === 0) steps.push('conflict')
        else {
          steps.push('retry')
          yield* Effect.sleep('20 millis')
          steps.push('rolled back')
        }
        return yield* Effect.fail({ code: '40001' })
      })
      const fiber = yield* Effect.forkChild(retryTransaction(work))
      // The first backoff lasts at most 8 ms. The second attempt is still running.
      yield* TestClock.adjust('8 millis')
      expect(steps).toEqual(['conflict', 'retry'])
      const interrupt = yield* Effect.forkChild(Effect.gen(function* () {
        yield* Fiber.interrupt(fiber)
        steps.push('interrupted')
      }), { startImmediately: true })
      yield* TestClock.adjust('2 seconds')
      yield* Fiber.join(interrupt)
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
    }))
    expect(steps).toEqual(['conflict', 'retry', 'rolled back', 'interrupted'])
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
      expect(attempts).toBe(1)
      const interrupt = yield* Effect.forkChild(Fiber.interrupt(fiber), { startImmediately: true })
      yield* TestClock.adjust('2 seconds')
      yield* Fiber.join(interrupt)
      expect(Exit.hasInterrupts(yield* Fiber.await(fiber))).toBe(true)
    }))
    expect(attempts).toBe(1)
  })
})
