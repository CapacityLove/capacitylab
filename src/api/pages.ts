// Адреса без JSON-контракта: отчёт, инвайт-страница, агент региона, предзапрос CORS.
import { tapeOf } from "../journal-store"
import { annotated } from "../run-notes"
import { Result } from "effect"
import { agentBundleKey, agentPoll, agentRegionsOf, agentTokenFor, generatorTagOf } from "../agent"
import { bearer, HttpError, json, secretsEqual } from "../http"
import { toSignIn } from "../sign-in/person"
import { signInRoutes } from "../sign-in/routes"
import { chargeLine } from "../../shared/analysis/report"
import { runTables } from "../../shared/analysis/tables"
import { runVerdict } from "../../shared/analysis/verdict-file"
import { zipOf } from "../../shared/analysis/zip"
import {
  parsePercentiles,
  TIME_UNITS,
  type TimesView,
  VIEW_COLUMNS,
} from "../../shared/analysis/views/percentile-table"
import { analysisPage, pendingAnalysisPage } from "../ui/report"
import { specOf } from "../runs"
import { summaryOfRun } from "../summary-store"
import { AgentPoll, readJson } from "../schema"
import { htmlHeaders } from "../ui/headers"
import { langOf } from "../ui/i18n"
import { samplePage } from "../ui/sample"
import {
  analysisViewOf,
  cabinet,
  sharedLiveStream,
  sharedReportPageResponse,
  sharedRunPageResponse,
  shellEarly,
} from "./cabinet"
import { keyOfToken, requireCabinetKey, ownRun, type Deps } from "./context"
import { polarOff, polarWebhook, polarWebhookOf } from "../polar"
import { checkDomains, invitePageOf, saveGuestWindows, startGuestSmoke } from "./invite-pages"

// ── Вне JSON API: отчёт, инвайт-страница, агент региона, предзапрос CORS ──

/** Предел тела опроса агента региона, байт. */
const AGENT_POLL_MAX_BYTES = 16_384

/** Адреса без JSON-контракта; то, чего нет и здесь, — 404 not_found. */
export async function pages(deps: Deps["Service"]): Promise<Response> {
  const { request } = deps
  const path = new URL(request.url).pathname.split("/").filter(Boolean)
  const is = (method: string, ...shape: ReadonlyArray<string | null>) =>
    request.method === method &&
    path.length === shape.length &&
    shape.every((part, index) => part === null || part === path[index])

  // Образец компонентов кабинета на фикстурах: данных клиента в нём нет, входа не нужно.
  if (is("GET", "account", "ui")) return new Response(samplePage(langOf(request)), { headers: htmlHeaders() })

  const signIn = await signInRoutes(deps)
  if (signIn !== undefined) return signIn

  const page = await cabinet(deps, path)
  if (page !== undefined) return page

  // Публичные ссылки на один прогон без входа, cookie и каркаса кабинета.
  if (is("GET", "s", null)) return sharedRunPageResponse(deps, path[1]!)
  if (is("GET", "s", null, "live")) return sharedLiveStream(deps, path[1]!)
  if (is("GET", "s", null, "report")) return sharedReportPageResponse(deps, path[1]!)

  if (is("OPTIONS", "access-requests")) {
    return new Response(null, { status: 204, headers: { "cache-control": "no-store" } })
  }

  if (is("GET", "reports", null)) return reportPage(deps, path[1]!)
  if (is("GET", "reports", null, "tables.zip")) return reportPage(deps, path[1]!, true)

  // Уведомления Polar о заказах: вместо ключа — подпись тела.
  if (is("POST", "polar", "webhook")) {
    const polar = polarWebhookOf(deps.env)
    if (polar === null) throw polarOff()
    return polarWebhook(deps, polar)
  }

  // Инвайт: страница, проверка доменов, smoke и окна гостя.
  if (is("POST", "i", null, "check")) return checkDomains(deps, path[1]!)
  if (is("POST", "i", null, "smoke")) return startGuestSmoke(deps, path[1]!)
  if (is("POST", "i", null, "windows")) return saveGuestWindows(deps, path[1]!)
  if (is("GET", "i", null)) return invitePageOf(deps, path[1]!)

  // ── Агент региона без Fly (AGENT_REGIONS) ───────────────────────────────
  if (path[0] === "agent") {
    const answer = await agentRoutes(deps, path)
    if (answer !== undefined) return answer
  }

  throw new HttpError(
    404,
    "not_found",
    "No such endpoint. Start with POST /runs; see https://capacitylab.dev/docs/api.md.",
  )
}

/**
 * Анализ видит только владелец ключа прогона: ключом `cl_…` (CLI) или сессией привязанного пользователя из cookie.
 * Без того и другого — вход, который вернёт сюда. Анализ строится из строки прогона при каждом открытии,
 * поэтому всегда говорит то же, что API. У ключей с private_reports этот URL всегда отвечает 404.
 */
async function reportPage(deps: Deps["Service"], runId: string, tables = false): Promise<Response> {
  const { request, env, db, now, defer, origins } = deps
  const lang = langOf(request)
  const token = bearer(request)
  const owner =
    token !== null
      ? null
      : await requireCabinetKey(request, db, env).catch((error: unknown) => {
          if (error instanceof HttpError && error.status === 401) return undefined
          throw error
        })
  if (owner === undefined) return toSignIn(request, origins.app)
  const key = owner ?? (await keyOfToken({ db, now, defer }, token, "runs:read"))
  const headers = htmlHeaders({ vary: "authorization, cookie" })
  // Владелец в браузере (cookie) видит каркас кабинета; CLI по ключу — только отчёт.
  const shellLater = owner === null ? undefined : shellEarly(db, request, owner, null)
  const run = await annotated(db, await ownRun(db, key, runId))
  const shell = await shellLater
  if (specOf(run).private_reports === true) {
    throw new HttpError(
      404,
      "report_not_found",
      "This run has no report: private reports are rendered locally with --report.",
    )
  }
  const summary = run.status === "done" ? await summaryOfRun(deps.env.REPORTS, run) : null
  const view = timesViewOf(new URL(request.url).searchParams)
  if (tables) {
    if (summary === null) throw new HttpError(404, "report_not_found", "This run has no results to put in tables.")
    const { files } = runTables(
      summary,
      runVerdict(
        { id: run.id, status: run.status, summary, error: run.error },
        specOf(run).stop_conditions?.conditions,
        specOf(run).apdex,
      ),
      { startedAt: run.claimedAt ?? undefined, ...(view === undefined ? {} : { percentiles: view.percentiles }) },
    )
    return new Response(zipOf(files), {
      headers: {
        "content-type": "application/zip",
        "content-disposition": `attachment; filename="capacitylab-${run.id}.zip"`,
        "cache-control": "private, no-store",
        vary: "authorization, cookie",
      },
    })
  }
  if (summary === null) {
    const over = run.status === "failed" || run.status === "stopped" || run.status === "done"
    return new Response(pendingAnalysisPage(lang, run.id, over ? chargeLine(run) : undefined, shell), { headers })
  }
  const journal = await tapeOf(env, run)
  return new Response(
    analysisPage(lang, analysisViewOf(run, summary, { tz: shell?.tz ?? "UTC", view, journal }), shell),
    { headers },
  )
}

/** Процентили страницы из её адреса: `?percentiles=50,99.9,max&unit=ms`. */
function timesViewOf(query: URLSearchParams): TimesView | undefined {
  const list = query.get("percentiles")
  if (list === null) return undefined
  const percentiles = parsePercentiles(list.split(","))
  if (Result.isFailure(percentiles))
    throw new HttpError(400, "invalid_percentiles", `percentiles: ${percentiles.failure}`)
  const unit = TIME_UNITS.find((one) => one === query.get("unit")) ?? "auto"
  return { percentiles: percentiles.success, unit, columns: VIEW_COLUMNS }
}

/** Агент региона без Fly: опрос и архив генератора; undefined — такого адреса у агента нет. */
async function agentRoutes(deps: Deps["Service"], path: ReadonlyArray<string>): Promise<Response | undefined> {
  const { request, env, now } = deps
  // У каждого региона свой токен (agentTokenFor): по нему Worker знает регион агента, а не верит телу.
  const master = (env as Env & { AGENT_TOKEN?: string }).AGENT_TOKEN
  const presented = bearer(request)
  let tokenRegion: string | undefined
  if (presented !== null && master) {
    for (const region of agentRegionsOf(env)) {
      if (await secretsEqual(presented, await agentTokenFor(master, region))) tokenRegion = region
    }
  }
  if (tokenRegion === undefined) throw new HttpError(401, "agent_only", "A region agent token is required.")
  if (request.method === "POST" && path.length === 2 && path[1] === "poll") {
    const input = await readJson(request, AgentPoll, { maxBytes: AGENT_POLL_MAX_BYTES })
    if (input.region !== tokenRegion) {
      throw new HttpError(
        403,
        "agent_region_mismatch",
        `The token belongs to the agent of region ${tokenRegion}, not "${input.region}".`,
      )
    }
    return json(200, await agentPoll(env.DB, input, now, { tag: generatorTagOf(env), sha256: env.AGENT_BUNDLE_SHA256 }))
  }
  // Архив generator/ под тегом образа: деплой кладёт его в R2 вместе со сборкой образа Fly.
  if (request.method === "GET" && path.length === 3 && path[1] === "bundle" && /^v\d{1,6}$/.test(path[2]!)) {
    const bundle = await env.REPORTS.get(agentBundleKey(path[2]!))
    if (bundle === null) throw new HttpError(404, "bundle_not_found", `No generator bundle ${path[2]}.`)
    return new Response(bundle.body, { headers: { "content-type": "application/gzip" } })
  }
  return undefined
}
