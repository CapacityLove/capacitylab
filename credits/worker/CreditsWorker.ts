// The credits model's Worker: Durable Objects for the model, the Ledger projection
// in the edge's D1, and an internal HTTP that only the edge Worker reaches through its `CREDITS` service binding.
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Domain from "@alchemy.run/domain"
import * as DomainCloudflare from "@alchemy.run/domain/Cloudflare"
import * as Model from "@alchemy.run/domain/Model"
import { Stage } from "alchemy/Stage"
import * as Effect from "effect/Effect"
import { HttpServerRequest } from "effect/http/HttpServerRequest"
import * as HttpServerResponse from "effect/http/HttpServerResponse"
import * as Layer from "effect/Layer"
import { CreditsHandlers, CreditsModel } from "../src/Credits.model.ts"
import { respond } from "./answer.ts"
import { D1Stores } from "./D1Stores.ts"
import { creditsWorkerName } from "./name.ts"

const CreditsLive = CreditsModel.layer(CreditsHandlers).pipe(
  Layer.provideMerge(D1Stores),
  // The accounts' keys for their sealed email, label and Clerk id: one Durable Object per account, apart from the
  // aggregates'. Closing an account shreds its key there.
  Layer.provide(Domain.VaultLive),
  Layer.provide(Layer.mergeAll(Domain.HostKeyStore, Domain.NoKeyWrap)),
  // A charge's receipt answers its repeats (`commandId = charge:<run_id>`) for a year.
  Layer.provide(
    Layer.mergeAll(
      DomainCloudflare.layerDurableObjects({ retention: { receipts: "365 days" } }),
      Cloudflare.D1.QueryDatabaseBinding,
    ),
  ),
)

export default class CreditsWorker extends Cloudflare.Worker<CreditsWorker>()(
  "Credits",
  Effect.map(Stage, (stage) => ({
    main: import.meta.url,
    name: creditsWorkerName(stage),
    // The edge Worker's date (wrangler.jsonc).
    compatibility: { date: "2026-12-02" },
    // No route and no workers.dev: the service binding is its only way in.
    workersDev: false,
    observability: { enabled: true },
  })),
  Effect.gen(function* () {
    const internals = yield* Model.Internals
    return {
      fetch: Effect.gen(function* () {
        const request = yield* HttpServerRequest
        if (request.method !== "POST")
          return HttpServerResponse.jsonUnsafe({ error: "method_not_allowed" }, { status: 405 })
        const body = yield* request.json.pipe(Effect.orElseSucceed(() => null))
        const { status, body: answer } = yield* respond(body)
        return HttpServerResponse.jsonUnsafe(answer, { status })
      }).pipe(Effect.provideService(Model.Internals, internals)),
    }
  }).pipe(Effect.provide([CreditsLive, Cloudflare.D1.QueryDatabaseBinding])),
) {}
