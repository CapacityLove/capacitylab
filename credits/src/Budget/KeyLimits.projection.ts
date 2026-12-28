import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Schema from "effect/Schema"
import { AccessKeyId } from "../Access/AccessKey.id.ts"
import { CustomerStore } from "../Access/CustomerStore.ts"
import { customerShardOf } from "../Access/Customers.projection.ts"
import { KeyBudget } from "./KeyBudget.aggregate.ts"
import { BudgetSet } from "./KeyBudget.events.ts"

/**
 * Writes the limits of a key into `key_limits`. Not a part of Customers: a new source there needs a new version, and a
 * rebuild replays the history of keys over the live rows, where a revoked key would work again for a moment.
 */
export class KeyLimits extends Domain.Projection("KeyLimits", {
  from: [KeyBudget],
  key: Schema.String,
  keyOf: { KeyBudget: ({ event }) => customerShardOf(event.accountId) },
  on: [BudgetSet],
}) {}

export const KeyLimitsLive = KeyLimits.toLayer(
  Effect.gen(function* () {
    const store = yield* CustomerStore
    return Effect.fn("KeyLimits")(function* (batch) {
      yield* store.apply(
        batch.map(({ source, event }) => ({
          _tag: "KeyLimits" as const,
          keyId: AccessKeyId.make(source.id),
          run: event.run,
          day: event.day,
          month: event.month,
          maxRps: event.maxRps,
          hosts: event.hosts,
        })),
      )
    })
  }),
  { batch: { size: 100, wait: "50 millis" } },
)
