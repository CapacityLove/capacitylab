// Без ключа (группа service в shared/api.ts).
import { HttpApiBuilder } from "effect/http-api"
import { and, eq } from "drizzle-orm"
import { accessRequests } from "../db"
import { CLI_INSTALL, CLI_UPDATE } from "../cli-version"
import { randomToken } from "../http"
import { regionsOf } from "../rules"
import { staticEgressRegionsOf } from "../static-egress"
import { REGION_CITIES } from "../../shared/regions"
import { Api } from "../../shared/api"
import { readJson, SubmitAccessRequest } from "../schema"
import { run } from "./context"
import { loginRequestOf, openLogin, pollLogin } from "./cli-login"
import { issuingSecret } from "./account-model"
import { Schema } from "effect"

const LoginBody = Schema.Struct({
  label: Schema.optional(Schema.Unknown),
  scopes: Schema.optional(Schema.Unknown),
  ttl_days: Schema.optional(Schema.Unknown),
})
const TokenBody = Schema.Struct({ device_code: Schema.String })

// ── Без ключа: версии CLI, заявки с сайта ──

/** Предел тела заявки с сайта, байт. */
const ACCESS_REQUEST_MAX_BYTES = 4096

export const ServiceLive = HttpApiBuilder.group(Api, "service", (handlers) =>
  handlers
    // Версии CLI без ключа: агент может проверить, не пора ли обновиться.
    .handle("cli", () =>
      run(async ({ env }) => ({
        latest: env.CLI_LATEST_VERSION,
        minimum: env.CLI_MIN_VERSION,
        install: CLI_INSTALL,
        update: CLI_UPDATE,
        regions: regionsOf(env),
        region_list: regionsOf(env).map((code) => ({
          code,
          city: REGION_CITIES[code] ?? code,
          static_egress: staticEgressRegionsOf(env).includes(code),
        })),
      })),
    )
    // Заявки на пробный ключ с лендинга capacitylab.dev (CORS только с https://capacitylab.dev).
    .handleRaw("requestAccess", () =>
      run(async ({ request, db, now }) => {
        const input = await readJson(request, SubmitAccessRequest, { maxBytes: ACCESS_REQUEST_MAX_BYTES })
        if ((input.website ?? "").trim() !== "") return { ok: true as const }
        const email = input.email.trim().toLowerCase()
        const note = input.note?.trim() || null
        const source = input.source?.trim() || null
        const [existing] = await db
          .select()
          .from(accessRequests)
          .where(and(eq(accessRequests.email, email), eq(accessRequests.status, "open")))
          .limit(1)
        if (existing !== undefined) {
          await db
            .update(accessRequests)
            .set({ note: note ?? existing.note, source: source ?? existing.source, createdAt: now })
            .where(eq(accessRequests.id, existing.id))
          return { ok: true as const, request_id: existing.id }
        }
        const id = `req_${randomToken(8)}`
        await db.insert(accessRequests).values({ id, email, note, source, status: "open", createdAt: now })
        return { ok: true as const, request_id: id }
      }),
    )
    .handleRaw("cliLogin", () =>
      run(async ({ request, db, origins, now }) => {
        const body = await readJson(request, LoginBody, { maxBytes: 4096 })
        return openLogin(
          db,
          loginRequestOf(body, now),
          request.headers.get("cf-connecting-ip") ?? "unknown",
          origins.app,
          now,
        )
      }),
    )
    .handleRaw("cliLoginToken", () =>
      run(async ({ request, db, credits, now }) => {
        const body = await readJson(request, TokenBody, { maxBytes: 1024 })
        return issuingSecret(pollLogin(db, credits, body.device_code, now))
      }),
    ),
)
