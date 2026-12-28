// Прогоны и расписания человека с ключом (группы runs и schedules в shared/api.ts).
import { openLocalRun } from "../local-runs"
import { requireQuietDemo } from "../demo"
import { planDigestOf } from "../../shared/plan-digest"
import { Result, Schema } from "effect"
import { HttpApiBuilder } from "effect/http-api"
import {
  cancelSchedule,
  isScheduledRequest,
  presentSchedule,
  runOfSchedule,
  scheduleOf,
  scheduleRun,
} from "../schedules"
import { and, desc, eq, gte, inArray, lt, or, sql } from "drizzle-orm"
import { accessKeys, chargedRun, keys, runs, type Db } from "../db"
import { onHost, taggedWith } from "../run-facts"
import { serverMetricsOf } from "../server-metrics"
import { addMark, marksOf, patchRun, removeMark } from "../run-notes"
import { deleteRun } from "../run-delete"
import { HttpError } from "../http"
import { engineOf } from "../engine-choice"
import { admit, hardLimitsOf, machineSeconds, planRegions, raiseLimitHint, runLimitsOf } from "../rules"
import { planExpiresAt, planModelKey, planModelOf, planRequestKey, requestStorable } from "../plans"
import { RUN_LIMITS } from "../../shared/run-limits"
import { RunOutcome, runVerdict } from "../../shared/analysis/verdict-file"
import { Api } from "../../shared/api"
import { instantOf, MarkInput, RunPatch } from "../../shared/requests"
import { likePattern } from "../../shared/views/search"
import {
  afterCursor,
  cursorOf,
  parseCursor,
  presentListedRun,
  controlRun,
  presentRun,
  specOf,
  startArmedRun,
  stopRun,
} from "../runs"
import { StopRequest } from "../../shared/live-control"
import { liveStateOfRun } from "../coordinator"
import { armedRequest, createRun, machinesOf } from "../run-launch"
import { loadedHostsOf, presentTargetLimit, targetLimitsOf } from "../target-limits"
import { comparisonOf, pinBaseline } from "../comparison"
import { trendOf } from "../trends"
import { notificationsOfRun } from "../notifications"
import { suiteIdOf } from "../suites"
import { TrendMetric } from "../../shared/analysis/trend"
import { MAX_TAGS, readCapped, readJson, RunRequest, TAG_PATTERN } from "../schema"
import { summaryOfRun } from "../summary-store"
import { journalText } from "../../shared/analysis/run-journal"
import { readCapture } from "../capture-store"
import { readJournal } from "../journal-store"
import { readDebugJournal, readFailureSamples } from "../debug-store"
import { enableShare, revokeShare, sharedRunIds, shareOfRun, shareUrls } from "../share"
import { ownRun, runWithKey } from "./context"

// ── Человек с ключом ────────────────────────────────────────────────────

const MAX_IDEMPOTENCY_KEY_LENGTH = 128
/** GET /runs: столько прогонов без ?limit= и не больше MAX_LIST_LIMIT с ним. */
const DEFAULT_LIST_LIMIT = 20
const MAX_LIST_LIMIT = 100
const FILTER_MAX = 200
const MAX_SHARE_BODY_BYTES = 1024
const ShareBody = Schema.Struct({
  rotate: Schema.optionalKey(Schema.Boolean),
  notes: Schema.optionalKey(Schema.Boolean),
})

/** Необязательное тело запроса: пустое — то же, что `{}`; не по схеме — 400 invalid_request. */
async function readOptionalBody<A>(request: Request, body: Schema.Decoder<A>, fields: string): Promise<A> {
  const tooLarge = () =>
    new HttpError(413, "body_too_large", `The request body is larger than ${MAX_SHARE_BODY_BYTES} bytes.`, {
      max_bytes: MAX_SHARE_BODY_BYTES,
    })
  if (Number(request.headers.get("content-length") ?? 0) > MAX_SHARE_BODY_BYTES) throw tooLarge()
  const raw = await readCapped(request, MAX_SHARE_BODY_BYTES, tooLarge)
  let parsed: unknown = {}
  try {
    if (raw.trim() !== "") parsed = JSON.parse(raw)
  } catch {
    throw new HttpError(400, "invalid_request", `The request body must be a JSON object with ${fields}.`)
  }
  const decoded = Schema.decodeUnknownResult(body, { onExcessProperty: "error" })(parsed)
  if (Result.isFailure(decoded)) {
    throw new HttpError(400, "invalid_request", String(decoded.failure))
  }
  return decoded.success
}

type ListQuery = Readonly<
  Partial<Record<"since" | "until" | "host" | "profile" | "outcome" | "key" | "q", string | undefined>>
>

/** Отбор `GET /runs`; неверное значение — 400 invalid_filter, а не пустой список. */
/** Прогон подходит, если у него есть каждая из запрошенных меток. */
function tagFilters(db: Db, tags: readonly string[]) {
  if (tags.length > MAX_TAGS || tags.some((tag) => !TAG_PATTERN.test(tag)))
    throw new HttpError(
      400,
      "invalid_tag",
      `A tag is up to 64 characters: letters, digits and . _ : = / + -; up to ${MAX_TAGS} tags per request.`,
    )
  return tags.map((tag) => taggedWith(db, tag))
}

function listFilters(db: Db, keyId: string, query: ListQuery) {
  const refused = (message: string) => new HttpError(400, "invalid_filter", message)
  const instant = (name: "since" | "until") => {
    const at = query[name] === undefined ? undefined : instantOf(query[name])
    if (query[name] !== undefined && at === undefined)
      throw refused(`${name} is an ISO 8601 time with a time zone, e.g. 2026-12-20T02:00:00Z.`)
    return at
  }
  const [since, until] = [instant("since"), instant("until")]
  const { host, profile, outcome, key, q } = query
  for (const value of [host, profile, key, q])
    if (value !== undefined && (value.trim() === "" || value.length > FILTER_MAX))
      throw refused(`A filter is 1 to ${FILTER_MAX} characters.`)
  if (outcome !== undefined && !Schema.is(RunOutcome)(outcome))
    throw refused(`outcome is one of ${RunOutcome.literals.join(", ")}.`)
  return [
    since === undefined ? undefined : gte(runs.createdAt, since),
    until === undefined ? undefined : lt(runs.createdAt, until),
    host === undefined ? undefined : onHost(db, host.toLowerCase()),
    profile === undefined ? undefined : eq(runs.profile, profile),
    outcome === undefined ? undefined : eq(runs.outcome, outcome),
    key === undefined
      ? undefined
      : inArray(
          runs.accessKeyId,
          db
            .select({ id: accessKeys.id })
            .from(accessKeys)
            .where(and(eq(accessKeys.keyId, keyId), or(eq(accessKeys.id, key), eq(accessKeys.label, key)))),
        ),
    q === undefined
      ? undefined
      : sql`lower(coalesce(${runs.name}, '') || ' ' || coalesce(${runs.title}, '')) LIKE ${likePattern(q)} ESCAPE '\\'`,
  ]
}

const TREND_POINTS_MAX = 100

/** Ключ повтора из заголовка: обязателен, а приставки сервиса клиенту не даны. */
export function idempotencyKeyOf(header: string | undefined): string {
  const key = header?.trim() ?? ""
  if (key === "" || key.length > MAX_IDEMPOTENCY_KEY_LENGTH)
    throw new HttpError(
      400,
      "idempotency_key_required",
      `Add an Idempotency-Key header (up to ${MAX_IDEMPOTENCY_KEY_LENGTH} characters): a retry with the same value is not charged twice.`,
    )
  // Ими сервис сам запускает расписания, шаги программ и прогоны наборов.
  if (/^(schedule|program|suite):/.test(key))
    throw new HttpError(
      400,
      "idempotency_key_reserved",
      "Idempotency-Key cannot start with schedule:, program: or suite:, which the service uses for its own launches.",
    )
  return key
}

export const RunsLive = HttpApiBuilder.group(Api, "runs", (handlers) =>
  handlers
    .handleRaw("create", ({ headers }) =>
      runWithKey(async ({ request, env, db, origins, launcher, credits, prove, now }, key) => {
        const idempotencyKey = idempotencyKeyOf(headers["idempotency-key"])
        const runRequest = await readJson(request, RunRequest, {
          maxBytes: runLimitsOf(key).requestBytes,
          tooLargeHint: `This key's limit (max_request_bytes); the data files usually take most of it. Shrink them, or ${raiseLimitHint("max_request_bytes", `${RUN_LIMITS.requestBytes.ceiling} bytes`)}.`,
        })
        if (isScheduledRequest(runRequest)) {
          const scheduled = await scheduleRun({
            env,
            credits,
            key,
            hard: hardLimitsOf(env),
            idempotencyKey,
            request: runRequest,
            origin: origins.api,
            now,
          })
          if (scheduled.kind === "scheduled") {
            const schedule = presentSchedule(scheduled.row, origins)
            return scheduled.replayed ? { schedule, replayed: true as const } : { schedule, replayed: false as const }
          }
        }
        const { run, replayed } = await createRun({
          env,
          launcher,
          credits,
          prove,
          key,
          hard: hardLimitsOf(env),
          idempotencyKey,
          request: runRequest,
          origin: origins.api,
          now,
        })
        if (run.status === "failed" && !replayed) {
          throw new HttpError(
            502,
            "launch_failed",
            "The generator did not start. The credits were refunded; retry with a new Idempotency-Key.",
            {
              run: presentRun(run, origins, null),
            },
          )
        }
        const presented = presentRun(run, origins, await summaryOfRun(env.REPORTS, run))
        return replayed ? { ...presented, replayed: true as const } : { ...presented, replayed: false as const }
      }),
    )
    .handleRaw("preview", () =>
      runWithKey(async ({ request, env, db, origins, now }, key) => {
        if (key.privateReports === true) {
          throw new HttpError(
            403,
            "private_reports",
            "This key keeps reports private: the plan preview is not available for it.",
          )
        }
        const received = await readJson(request, RunRequest, {
          maxBytes: runLimitsOf(key).requestBytes,
          tooLargeHint: `This key's limit (max_request_bytes); the data files usually take most of it. Shrink them, or ${raiseLimitHint("max_request_bytes", `${RUN_LIMITS.requestBytes.ceiling} bytes`)}.`,
        })
        const wire = armedRequest(received)
        if (Object.keys({ ...wire.secrets, ...wire.secret_data }).length > 0) {
          throw new HttpError(
            400,
            "secrets_not_accepted",
            "The preview takes the plan without secrets: send it without the secrets field.",
          )
        }
        // Те же правила и лимиты ключа, что у прогона; хосты не проверяются — нагрузки нет.
        // Секреты в предпросмотр не идут: обязательные слоты проверяются заглушкой, значения не нужны.
        const tables = wire.spec.secretData ?? {}
        const placeholders = Object.fromEntries(
          wire.spec.requiredSecretEnv
            .filter((slot) => !Object.values(tables).some(({ env: own }) => own === slot))
            .map((slot) => [slot, "preview"]),
        )
        const rows = Object.fromEntries(
          Object.entries(tables).map(([name, { columns }]) => [name, [columns.map(() => "preview")]]),
        )
        const shares = planRegions(wire, env, key)
        const engine = engineOf(env, key, shares)
        const analyzed = admit({ ...wire, secrets: placeholders, secret_data: rows }, key, hardLimitsOf(env), engine)
        const { price, partPlans } = machinesOf(env, analyzed, shares, wire.spec, engine)
        const digest = wire.spec.loadPlanDigest
        const kept = requestStorable(wire)
        const model = planModelOf(wire.spec, price, now, kept)
        // Метаданные — для списка планов в поповере расписания: одним list без чтения моделей.
        await env.REPORTS.put(planModelKey(key.id, digest), JSON.stringify(model), {
          httpMetadata: { contentType: "application/json" },
          customMetadata: {
            kept: kept ? "1" : "0",
            ...(model.title === undefined ? {} : { title: model.title.slice(0, 120) }),
            // Для поповера «Новый прогон»: «План · 1 ч» и хост плана.
            duration_s: String(machineSeconds(analyzed)),
            hosts: model.targets
              .map((origin) => new URL(origin).hostname)
              .join(",")
              .slice(0, 500),
          },
        })
        if (kept)
          await env.REPORTS.put(planRequestKey(key.id, digest), JSON.stringify(wire), {
            httpMetadata: { contentType: "application/json" },
          })
        else await env.REPORTS.delete(planRequestKey(key.id, digest))
        await db.update(keys).set({ lastPlanDigest: digest, lastPlanAt: now }).where(eq(keys.id, key.id))
        return {
          url: `${origins.app}/account/plans/${encodeURIComponent(digest)}`,
          digest,
          plan_digest: await planDigestOf(received.spec),
          price,
          machines: partPlans.length,
          machine_cpus: Math.max(...partPlans.map(({ guest }) => guest.cpus)),
          credits_per_minute: partPlans.reduce((total, part) => total + part.creditsPerMinute, 0),
          request_rate: analyzed.engine.requestRate,
          ...(analyzed.machines === undefined ? {} : { limited_by: analyzed.machines.limitedBy }),
          target_limits: (await targetLimitsOf(db, key.id))
            .filter(({ host }) => loadedHostsOf(wire.spec).includes(host))
            .map(presentTargetLimit),
          expires_at: new Date(planExpiresAt(now)).toISOString(),
          request_kept: kept,
        }
      }),
    )
    .handle("list", ({ query }) =>
      runWithKey(async ({ db, origins }, key) => {
        const tagged = tagFilters(db, query.tag ?? [])
        const limitText = query.limit ?? String(DEFAULT_LIST_LIMIT)
        const limit = Number(limitText)
        if (!/^\d+$/u.test(limitText) || limit < 1 || limit > MAX_LIST_LIMIT) {
          throw new HttpError(400, "invalid_limit", `limit is an integer from 1 to ${MAX_LIST_LIMIT}.`)
        }
        const cursor = query.cursor === undefined ? undefined : parseCursor(query.cursor)
        if (query.cursor !== undefined && cursor === undefined)
          throw new HttpError(400, "invalid_cursor", "cursor is next_cursor of the previous page, as it was given.")
        const rows = await db
          .select()
          .from(runs)
          .where(
            and(
              eq(runs.keyId, key.id),
              chargedRun,
              ...tagged,
              ...listFilters(db, key.id, query),
              cursor && afterCursor(cursor),
            ),
          )
          .orderBy(desc(runs.createdAt), desc(runs.id))
          .limit(limit + 1)
        const page = rows.slice(0, limit)
        const shared = await sharedRunIds(
          db,
          page.map((run) => run.id),
        )
        return {
          runs: page.map((run) => presentListedRun(run, origins, shared.has(run.id))),
          next_cursor: rows.length > limit ? cursorOf(page.at(-1)!) : null,
        }
      }),
    )
    .handle("get", ({ params }) =>
      runWithKey(async ({ env, db, origins }, key) => {
        const run = await ownRun(db, key, params.id)
        const shared = (await shareOfRun(db, run.id)) !== null
        const [marks, serverMetrics, told, suite] = await Promise.all([
          marksOf(db, run.id),
          serverMetricsOf(db, run.id),
          notificationsOfRun(db, run.id),
          suiteIdOf(db, run.idempotencyKey),
        ])
        const base = {
          ...presentRun(run, origins, await summaryOfRun(env.REPORTS, run), shared),
          ...(marks.length === 0 ? {} : { marks }),
          ...(serverMetrics === undefined ? {} : { server_metrics: serverMetrics }),
          ...(told.length === 0 ? {} : { notifications: told }),
          ...(suite === undefined ? {} : { suite_id: suite }),
        }
        if (run.status !== "running") return base
        const live = await liveStateOfRun(env, run)
        return {
          ...base,
          // `steps` ступеней — данные кабинета (живая подсказка), в публичный ответ они не идут.
          ...(live.stages.length === 0 ? {} : { stages: live.stages.map(({ steps: _steps, ...stage }) => stage) }),
          ...(live.failures === undefined ? {} : { failures: live.failures }),
          ...(live.signals === undefined ? {} : { signals: live.signals }),
          ...(live.progress === undefined ? {} : { live: live.progress }),
        }
      }),
    )
    .handleRaw("update", ({ params }) =>
      runWithKey(async ({ request, env, db, origins, now }, key) => {
        const run = await patchRun(db, await ownRun(db, key, params.id), await readJson(request, RunPatch), now)
        return presentRun(run, origins, await summaryOfRun(env.REPORTS, run))
      }),
    )
    .handle("openLocal", () => runWithKey(({ db, now }, key) => openLocalRun(db, key, now)))
    .handle("remove", ({ params }) =>
      runWithKey(async ({ env, db, now }, key) => deleteRun(env, db, await ownRun(db, key, params.id), now)),
    )
    .handleRaw("mark", ({ params }) =>
      runWithKey(async ({ request, db, now }, key) =>
        addMark(db, await ownRun(db, key, params.id), await readJson(request, MarkInput), now),
      ),
    )
    .handle("unmark", ({ params }) =>
      runWithKey(async ({ db }, key) => removeMark(db, await ownRun(db, key, params.id), params.mark)),
    )
    .handle("verdict", ({ params }) =>
      runWithKey(async ({ env, db }, key) => {
        const run = await ownRun(db, key, params.id)
        if (run.status === "starting" || run.status === "running")
          throw new HttpError(409, "run_not_finished", "The run is still going: its verdict appears when it finishes.")
        return runVerdict(
          { id: run.id, status: run.status, summary: await summaryOfRun(env.REPORTS, run), error: run.error },
          specOf(run).stop_conditions?.conditions,
          specOf(run).apdex,
        )
      }),
    )
    .handle("journal", ({ params }) =>
      runWithKey(async ({ env, db }, key) => (await readJournal(env, await ownRun(db, key, params.id))).journal),
    )
    .handle("log", ({ params }) =>
      runWithKey(async ({ env, db }, key) => {
        const { journal, machines } = await readJournal(env, await ownRun(db, key, params.id))
        return journalText(journal, machines)
      }),
    )
    .handle("debug", ({ params, query }) =>
      runWithKey(async ({ env, db, now }, key) =>
        (query.kind === "failures" ? readFailureSamples : readDebugJournal)(
          env.REPORTS,
          await ownRun(db, key, params.id),
          now,
        ),
      ),
    )
    .handle("capture", ({ params }) =>
      runWithKey(async ({ env, db }, key) => readCapture(env.REPORTS, await ownRun(db, key, params.id), params.name)),
    )
    .handleRaw("stop", ({ params }) =>
      runWithKey(async ({ request, env, db, origins, launcher, credits, now, defer }, key) => {
        const { grace_s } = await readOptionalBody(request, StopRequest, "an optional grace_s field, 0 to 120")
        const run = await stopRun(env, launcher, credits, await ownRun(db, key, params.id), now, {
          graceful: true,
          graceMs: grace_s === undefined ? undefined : Math.round(grace_s * 1000),
          defer,
        })
        return presentRun(run, origins, await summaryOfRun(env.REPORTS, run))
      }),
    )
    .handle("start", ({ params }) =>
      runWithKey(async ({ env, db, now }, key) => startArmedRun(env, await ownRun(db, key, params.id), now)),
    )
    .handle("control", ({ params, payload }) =>
      runWithKey(async ({ env, db, now }, key) => controlRun(env, await ownRun(db, key, params.id), payload, now)),
    )
    .handle("compare", ({ params }) =>
      runWithKey(async ({ env, db }, key) => {
        if (params.base === params.id)
          throw new HttpError(400, "same_run", "Compare a run with another run, not with itself.")
        // База — более ранний из двух, в каком бы порядке их ни назвали (как на /account/compare): у пары один ответ.
        const pair = [await ownRun(db, key, params.base), await ownRun(db, key, params.id)].sort(
          (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
        )
        return comparisonOf(
          env.REPORTS,
          pair[0]!,
          pair[1]!,
          await Promise.all(pair.map(({ id }) => serverMetricsOf(db, id))),
        )
      }),
    )
    .handle("trends", ({ query }) =>
      runWithKey(async ({ env, db }, key) => {
        const { metric = "p95", step, limit: limitText = String(TREND_POINTS_MAX) } = query
        if (!Schema.is(TrendMetric)(metric))
          throw new HttpError(400, "invalid_filter", `metric is one of ${TrendMetric.literals.join(", ")}.`)
        const limit = Number(limitText)
        if (!/^\d+$/u.test(limitText) || limit < 1 || limit > TREND_POINTS_MAX)
          throw new HttpError(400, "invalid_limit", `limit is an integer from 1 to ${TREND_POINTS_MAX}.`)
        return trendOf(env.REPORTS, db, key.id, {
          metric,
          step,
          limit,
          where: [...tagFilters(db, query.tag ?? []), ...listFilters(db, key.id, query)],
          profile: query.profile,
        })
      }),
    )
    .handle("baseline", ({ params }) =>
      runWithKey(async ({ db, now, fetcher }, key) => {
        const run = await ownRun(db, key, params.id)
        await requireQuietDemo(fetcher, run, specOf(run).target_origins ?? [specOf(run).target_origin])
        return pinBaseline(db, run, now)
      }),
    )
    .handleRaw("share", ({ params }) =>
      runWithKey(async ({ request, db, origins, now }, key) => {
        const body = await readOptionalBody(request, ShareBody, "an optional boolean rotate and notes fields")
        const run = await ownRun(db, key, params.id)
        const info = await enableShare(db, run, now, body)
        return {
          run_id: info.runId,
          ...shareUrls(origins.app, info.token),
          created_at: new Date(info.createdAt).toISOString(),
        }
      }),
    )
    .handle("unshare", ({ params }) =>
      runWithKey(async ({ db }, key) => {
        const run = await ownRun(db, key, params.id)
        await revokeShare(db, run.id)
        return { run_id: run.id, shared: false as const }
      }),
    ),
)

export const SchedulesLive = HttpApiBuilder.group(Api, "schedules", (handlers) =>
  handlers
    .handle("get", ({ params }) =>
      runWithKey(async ({ env, db, origins }, key) => {
        const row = await scheduleOf(db, key.id, params.id)
        const run = await runOfSchedule(db, env.REPORTS, row, origins)
        return { ...presentSchedule(row, origins), ...(run === undefined ? {} : { run }) }
      }),
    )
    .handle("cancel", ({ params }) =>
      runWithKey(async ({ db, credits, origins, now }, key) =>
        presentSchedule(await cancelSchedule(db, credits, key.id, params.id, now), origins),
      ),
    ),
)
