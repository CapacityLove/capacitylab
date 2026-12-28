import { Effect, Schema } from "effect"
import { demoStatusUrl } from "../shared/demo.js"

const Status = Schema.fromJsonString(Schema.Struct({ noisy: Schema.Boolean }))

/** Whether the training shop lacked CPU during this run; a shop that does not answer says nothing. */
export const noisyDemo = (runId: string, fetcher: typeof fetch = fetch): Effect.Effect<boolean> =>
  Effect.tryPromise({
    try: async (signal) => (await fetcher(demoStatusUrl(runId), { signal })).text(),
    catch: () => "silent" as const,
  }).pipe(
    Effect.timeout("5 seconds"),
    Effect.flatMap(Schema.decodeUnknownEffect(Status)),
    Effect.map(({ noisy }) => noisy),
    Effect.orElseSucceed(() => false),
  )
