import { setImmediate as setImmediatePromise } from "node:timers/promises"
// Effect code that waits (polls, back-off, deadlines) runs in tests under TestClock instead of real time.
import { Clock, type Duration, Effect, type Exit, Fiber } from "effect"
import { TestClock } from "effect/testing"

/**
 * Runs `effect` under TestClock and moves the clock `step` at a time until it ends. The fakes it calls
 * (fetch) answer on real promises, so every step also lets them settle. Returns the exit and how much
 * virtual time passed.
 */
export const runWithTestClock = <A, E>(effect: Effect.Effect<A, E>, step: Duration.Input = "1 second") =>
  Effect.runPromise(
    Effect.gen(function* () {
      const started = yield* Clock.currentTimeMillis
      const fiber = yield* Effect.forkChild(effect)
      while (fiber.pollUnsafe() === undefined) {
        yield* TestClock.adjust(step)
        yield* Effect.promise(() => setImmediatePromise())
      }
      const exit: Exit.Exit<A, E> = yield* Fiber.await(fiber)
      return { exit, elapsedMs: (yield* Clock.currentTimeMillis) - started }
    }).pipe(Effect.provide(TestClock.layer())),
  )
