// The credits port for edge tests: the model itself (credits/), its events in memory and its projections writing into
// the test's own D1 through the Worker's stores. The edge talks to it in the JSON the Worker answers, as over CREDITS.
import * as Domain from "@alchemy.run/domain"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as ManagedRuntime from "effect/ManagedRuntime"
import { CreditsHandlers, CreditsModel } from "../credits/src/Credits.model.ts"
import { respond } from "../credits/worker/answer.ts"
import { storesOver } from "../credits/worker/stores.ts"
import { accessPort } from "../shared/access"
import { creditsPort } from "../shared/credits"
import { schedulesPort } from "../shared/schedules"
import type { ModelPort } from "../src/credits"

export function modelCredits(db: D1Database): ModelPort {
  const runtime = ManagedRuntime.make(
    CreditsModel.layer(CreditsHandlers).pipe(
      Layer.provideMerge(storesOver(Effect.succeed(db))),
      Layer.provide(Domain.VaultLive),
      Layer.provide(Layer.mergeAll(Domain.HostKeyStore, Domain.NoKeyWrap)),
      Layer.provide(Domain.InMemory),
    ),
  )
  const send = async (body: string) => {
    const { status, body: answer } = await runtime.runPromise(respond(JSON.parse(body)))
    return Response.json(answer, { status })
  }
  return { ...creditsPort(send), access: accessPort(send), schedules: schedulesPort(send) }
}
