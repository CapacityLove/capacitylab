import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import { storesOver } from "./stores.ts"

/** The edge's D1: the stack (alchemy.run.ts) declares it under this logical id; here it is only bound. */
export const Database = Cloudflare.D1.Database("DB")

/** The projections' stores over the Worker's binding of the edge's D1. */
export const D1Stores = Layer.unwrap(
  Effect.gen(function* () {
    const client = yield* Cloudflare.D1.QueryDatabase(yield* Database)
    return storesOver(client.raw)
  }),
)
