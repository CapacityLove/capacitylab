// POST /suites, GET /suites/:id, POST /suites/:id/stop (cli.suite, src/suites.ts).
import { HttpApiBuilder } from "effect/http-api"
import { Api } from "../../shared/api"
import { RUN_LIMITS } from "../../shared/run-limits"
import { hardLimitsOf, raiseLimitHint, runLimitsOf } from "../rules"
import { SuiteRequest } from "../../shared/requests"
import { readJson } from "../schema"
import { createSuite, presentSuite, stopSuite, suiteOf } from "../suites"
import { runWithKey } from "./context"
import { idempotencyKeyOf } from "./runs"

export const SuitesLive = HttpApiBuilder.group(Api, "suites", (handlers) =>
  handlers
    .handleRaw("create", ({ headers }) =>
      runWithKey(async ({ request, env, db, origins, credits, prove, now }, key) => {
        const idempotencyKey = idempotencyKeyOf(headers["idempotency-key"])
        const { row, replayed } = await createSuite({
          env,
          credits,
          prove,
          key,
          hard: hardLimitsOf(env),
          idempotencyKey,
          request: await readJson(request, SuiteRequest, {
            maxBytes: runLimitsOf(key).requestBytes,
            tooLargeHint: `The plans of all runs share this key's limit (max_request_bytes). Shrink the data files, split the suite, or ${raiseLimitHint("max_request_bytes", `${RUN_LIMITS.requestBytes.ceiling} bytes`)}.`,
          }),
          origin: origins.api,
          now,
        })
        const suite = await presentSuite(db, row, origins)
        return replayed ? { ...suite, replayed: true as const } : { ...suite, replayed: false as const }
      }),
    )
    .handle("get", ({ params }) =>
      runWithKey(async ({ db, origins }, key) => presentSuite(db, await suiteOf(db, key.id, params.id), origins)),
    )
    .handle("stop", ({ params }) =>
      runWithKey(async ({ env, db, origins, launcher, credits, now, defer }, key) =>
        presentSuite(db, await stopSuite(env, { launcher, credits }, key.id, params.id, now, defer), origins),
      ),
    ),
)
