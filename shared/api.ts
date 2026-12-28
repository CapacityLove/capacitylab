// JSON API сервиса одним описанием (effect/http-api): Worker реализует его (src/app.ts), CLI получает
// из него клиента (cli/cloud-runner.ts). Пути, коды ответов и поля — контракт с уже установленными CLI:
// менять только совместимо. HTML-страницы (отчёт, инвайт) и /agent/* живут вне описания (pages() в src/app.ts).
//
// Поле ответа, которого нет в схеме, сервер не отдаст, а клиент не прочтёт: описывайте каждое.
import { ApdexTarget } from "./analysis/apdex.js"
import { ServerMetrics, serverMetricUnitSchema } from "./analysis/server-metrics"
import { ControlRequest, StopRequest } from "./live-control"
import { CONTROL_COMMANDS } from "./run-limits"
import { Context, Effect, Schema, SchemaTransformation } from "effect"
import { ClientInfo } from "./analysis/client-info"
import { LiveFailures, LiveProgress, LiveStage } from "./analysis/progress"
import { PreviousRun } from "./analysis/summary"
import { LogPacket, RunJournal } from "./analysis/run-journal.js"
import { VerdictFile } from "./analysis/verdict-file"
import { ScenarioDiff } from "./analysis/scenario"
import { TrendMetric } from "./analysis/trend"
import { DiffFinding, Factor } from "./analysis/views/diff"
import { LocalRun } from "./local-run"
import { HttpApi, HttpApiEndpoint, HttpApiGroup, HttpApiMiddleware, HttpApiSchema } from "effect/http-api"
import { Authorization, RequiredScope } from "./auth"
import { captureFormatSchema, captureNameSchema } from "./program/capture-files"
import {
  CreateInvite,
  Credit,
  FindUser,
  RunRefund,
  RunCompensation,
  HandleAccessRequest,
  IssueKey,
  ReplyFeedback,
  MarkInput,
  RunPatch,
  RunRequest,
  StopConditions,
  StoredSummary,
  SubmitAccessRequest,
  SubmitFeedback,
  Summary,
  UpdateKeyHosts,
  UserLink,
  EngineName,
  SetTargetLimit,
  TargetHost,
  KeyEngine,
  UpdateKeyLimits,
  NotificationInput,
  SuiteRequest,
  WebhookInput,
  WindowInput,
} from "./requests"
import { METRICS_SCHEMA, UNAVAILABLE } from "./analysis/metrics"

const { Array: List, Boolean: Bool, Literal, NullOr, Number: Num, String: Str, Struct, optional, optionalKey } = Schema
const status = HttpApiSchema.status

const TargetLimit = Struct({ host: Str, max_request_rate: Num, expires_at: Str })

/** Параметр запроса: повторённый (`?limit=5&limit=6`) — первое значение, как URLSearchParams.get. */
/** Ответ `GET /compare/:base/:id`. */
export const CompareResponse = Struct({
  run_id: Str,
  base_run_id: Str,
  previous: PreviousRun,
  factors: List(Factor),
  findings: List(DiffFinding),
  unchanged: Num,
  /** Медианы показателей серверов на ступенях с одной частотой. */
  server_metrics: optional(
    List(Struct({ series: Str, rps: optional(Num), unit: optional(serverMetricUnitSchema), base: Num, run: Num })),
  ),
  // Нет у прежних версий сервиса.
  scenario_diff: optionalKey(ScenarioDiff),
})

/** Ответ `GET /trends`: точки по времени, старые — первыми; `noise` и `shift` — только по сравнимым. */
export const TrendsResponse = Struct({
  metric: TrendMetric,
  points: List(
    Struct({
      run_id: Str,
      at: Str,
      value: NullOr(Num),
      comparable: Bool,
      reason: optionalKey(Str),
      tags: List(Str),
      baseline: Bool,
    }),
  ),
  /** Доля; null — точек меньше `needed`. */
  noise: NullOr(Num),
  needed: Num,
  shift: optionalKey(Struct({ run_id: Str, before: Num, after: Num })),
})

/** Записи JSON по строкам, как их написал движок. */
const JsonLines = Str.pipe(HttpApiSchema.asText({ contentType: "application/x-ndjson" }))

/** Файл из полученных значений, как его написали движки: CSV или JSON Lines. */
const CaptureText = Str.pipe(HttpApiSchema.asText({ contentType: "text/plain" }))
const capture = { params: { id: Str, name: captureNameSchema } }

/** Что лежит у отладки прогона: журнал `--debug` или образцы провалов шагов с `capture`. */
const debugKind = { kind: optional(Schema.Literals(["journal", "failures"])) }

const Param = Schema.Union([Str, List(Str)]).pipe(
  Schema.decodeTo(
    Str,
    SchemaTransformation.transform({
      decode: (value) => (typeof value === "string" ? value : (value[0] ?? "")),
      encode: (value) => value,
    }),
  ),
)
/** `?status=` списков оператора: без него — открытые. */
const StatusFilter = Param.pipe(Schema.withDecodingDefault(Effect.succeed("open")))
/** Повторяемый параметр (`?tag=a&tag=b`): всегда список, даже из одного значения. */
const Params = Schema.Union([Str, List(Str)]).pipe(
  Schema.decodeTo(
    List(Str),
    SchemaTransformation.transform({
      decode: (value) => (typeof value === "string" ? [value] : value),
      encode: (value) => value,
    }),
  ),
)

// ── Отказы ─────────────────────────────────────────────────────────────────

/**
 * Отказ API на проводе — `{"error":{"code","message",...подробности}}`, в коде — с его статусом.
 * Один и тот же вид для каждого статуса, который отдаёт сервис; коды (`run_not_found`, `host_busy`, …)
 * не перечисляются: новый код не должен ломать старый CLI.
 */
const failureAt = (code: number) =>
  Struct({
    error: Schema.StructWithRest(Struct({ code: Str, message: Str }), [Schema.Record(Str, Schema.Unknown)]),
  }).pipe(
    Schema.decodeTo(
      Schema.TaggedStruct("ApiFailure", {
        status: Literal(code),
        code: Str,
        message: Str,
        details: Schema.Record(Str, Schema.Unknown),
      }),
      SchemaTransformation.transform({
        decode: ({ error: { code: errorCode, message, ...details } }) => ({
          _tag: "ApiFailure" as const,
          status: code,
          code: errorCode,
          message,
          details,
        }),
        encode: ({ code: errorCode, message, details }) => ({ error: { ...details, code: errorCode, message } }),
      }),
    ),
    status(code),
  )
const failures = [400, 401, 402, 403, 404, 409, 410, 413, 422, 426, 429, 500, 502, 503].map(failureAt)
export type ApiFailure = (typeof failures)[number]["Type"]

// ── Прогоны ────────────────────────────────────────────────────────────────

/** Сводка прогона, `capacitylab.summary/2`: проверяется только, что это объект этой схемы (StoredSummary). */
const RunSummary = StoredSummary

const RunTarget = Struct({
  origin: optional(Str),
  origins: optional(List(Str)),
  region: optional(Str),
  regions: optional(List(Struct({ region: Str, weight: Num }))),
  /** Медиа разнесено на столько машин одного региона (media-machines); цена — сумма машин. */
  machines: optional(Num),
  start_at: optional(Str),
  digest: optional(Str),
  workflows: optional(List(Struct({ id: Str, name: Str, steps: Num, background: optional(Literal(true)) }))),
  rps: optional(Num),
  duration_s: optional(Num),
  planned_iterations: optional(Num),
  smoke: optional(Bool),
  closed: optional(Struct({ users: Num, max_rate: optional(Num) })),
  /** Нагрузка ждёт команду старта, не дольше стольких секунд. */
  armed: optional(Struct({ max_wait_s: Num })),
  stop_conditions: optional(StopConditions),
  apdex: optional(ApdexTarget),
  host_proofs: optional(Schema.Record(Str, Str)),
  overlapped: optional(Literal(true)),
  static_egress: optional(Literal(true)),
  private_reports: optional(Literal(true)),
  /** Движок генератора и тег его образа. */
  engine: optional(Struct({ name: Schema.Literals(["go", "blood"]), version: Str })),
})

/** Прогон (src/runs.ts presentRun). Необязательное в схеме — то, чего не было у прежних версий сервиса. */
export const RunMarkRow = Struct({ id: Str, at_ms: Num, text: Str, created_at: Str })

/** Извещение прогона: куда, о чём и чем кончилось. */
export const RunNotification = Struct({
  notification_id: Str,
  kind: Str,
  event: Str,
  status: Schema.Literals(["pending", "delivered", "failed"]),
  attempts: Num,
  last_status: NullOr(Num),
  last_error: NullOr(Str),
})
export type RunNotification = typeof RunNotification.Type

export const Run = Struct({
  id: Str,
  status: Str,
  /** Списано при приёме: минуты машины. */
  price: Num,
  /** Вернулось при закрытии: прогон платит минуты, которые шла машина. */
  refunded: optional(Num),
  /** Вернул оператор из списанного компенсациями; только в ответах оператору. */
  compensated: optional(Num),
  tags: optional(List(Str)),
  target: optional(RunTarget),
  /** Сводку прислал клиент со своей машины (`capacitylab-load upload`): сервис её не измерял. */
  source: optionalKey(Literal("own_machine")),
  machine: optionalKey(Struct({ cpus: optionalKey(Num), memory_mb: optionalKey(Num) })),
  summary: NullOr(RunSummary),
  /** Имя и заметка клиента (`report.notes`); в списках — только имя. */
  name: optional(Str),
  note: optional(Str),
  /** Отметки на оси нагрузки; только в `GET /runs/:id`. */
  marks: optional(List(RunMarkRow)),
  /** Показатели серверов клиента за время прогона; только в `GET /runs/:id`, появляются до двух минут после конца. */
  server_metrics: optional(ServerMetrics),
  /** Кому ушло извещение о прогоне; только в `GET /runs/:id`. */
  notifications: optional(List(RunNotification)),
  /** Набор, частью которого был прогон (`GET /suites/:id`); только в `GET /runs/:id`. */
  suite_id: optional(Str),
  /** Исход закрытого прогона по его условиям, как в `GET /runs/:id/verdict`. */
  outcome: optional(Str),
  /** Начало нагрузки: ноль `at_ms` отметок. */
  load_started_at: optional(Str),
  /** Числа сводки в списках прогонов, где `summary` всегда null: полная — в `GET /runs/:id`. */
  result: optional(NullOr(Struct({ p95_ms: Num, failed_rate: Num }))),
  /** Живой ход, пока прогон идёт: закрытые полки нужной длины и ступени поиска с вердиктом движка (shared/analysis/progress.ts). */
  stages: optional(List(LiveStage)),
  /** Провалы живого хода: причины по операциям и у медиаучастников (shared/analysis/progress.ts, `live-failures`). */
  failures: optional(LiveFailures),
  /** Онлайн-сигналы хода (online-run-diagnostics): queue_buildup, attribution, generator_degraded. */
  signals: optional(Schema.Unknown),
  /** Счёты с начала нагрузки и таблица операций идущего прогона (`report.console-live`). */
  live: optional(LiveProgress),
  /** `armed`: до какого момента машины ждут `POST /runs/:id/start`. */
  armed_until: optional(Str),
  error: NullOr(Str),
  created_at: optional(Str),
  /** Генератор взял прогон: ноль оси времени таблиц и графиков. */
  started_at: optional(NullOr(Str)),
  finished_at: optional(NullOr(Str)),
  status_url: Str,
  report_url: NullOr(Str),
  /** Есть ли активная публичная ссылка на прогон (сам токен и URL сюда не попадают). */
  shared: optionalKey(Bool),
  /** Паспорт: команда, настройки и сборка; имена секретов без значений. */
  client: optional(ClientInfo),
  replayed: optional(Bool),
})
export type ApiRun = typeof Run.Type

/** Отложенный прогон (src/schedules.ts presentSchedule). */
export const Schedule = Struct({
  id: Str,
  status: Str,
  start_at: Str,
  deadline: Str,
  run_id: NullOr(Str),
  step: optionalKey(Str),
  next_step: optionalKey(NullOr(Str)),
  next_schedule_id: optionalKey(Str),
  next_url: optionalKey(Str),
  error: optionalKey(Struct({ code: Str, message: NullOr(Str) })),
  status_url: Str,
  run_url: optionalKey(Str),
})

const runFields = { ...Run.fields, replayed: optionalKey(Literal(false)) }
const runId = { params: { id: Str } }

/** Пределы ключа, которые ставит человек; null — предел счёта. Кредиты — за прогон, день и месяц UTC. */
export const KeyLimits = Struct({
  max_run_credits: NullOr(Num),
  max_day_credits: NullOr(Num),
  max_month_credits: NullOr(Num),
  max_rps: NullOr(Num),
  allowed_hosts: NullOr(List(Str)),
})

export class Runs extends HttpApiGroup.make("runs")
  .add(
    // 202 — принят новый прогон или отложенный; 200 — повтор с тем же Idempotency-Key.
    HttpApiEndpoint.post("create", "/runs", {
      headers: { "idempotency-key": optional(Str) },
      payload: RunRequest,
      success: [
        Struct(runFields).pipe(status(202)),
        Struct({ ...Run.fields, replayed: Literal(true) }),
        Struct({ schedule: Schedule, replayed: optionalKey(Literal(false)) }).pipe(status(202)),
        Struct({ schedule: Schedule, replayed: Literal(true) }),
      ],
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // Метки и предел проверяет обработчик: отказ должен быть invalid_tag / invalid_limit.
    HttpApiEndpoint.get("list", "/runs", {
      query: {
        tag: optional(Params),
        limit: optional(Param),
        since: optional(Param),
        until: optional(Param),
        host: optional(Param),
        profile: optional(Param),
        outcome: optional(Param),
        key: optional(Param),
        q: optional(Param),
        cursor: optional(Param),
      },
      // `next_cursor` нет у прежних версий сервиса; null — прогонов больше нет.
      success: Struct({ runs: List(Run), next_cursor: optional(NullOr(Str)) }),
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    HttpApiEndpoint.get("get", "/runs/:id", { ...runId, success: Run, error: failures }).annotate(
      RequiredScope,
      "runs:read",
    ),
    HttpApiEndpoint.patch("update", "/runs/:id", {
      ...runId,
      payload: RunPatch,
      success: Run,
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    HttpApiEndpoint.delete("remove", "/runs/:id", {
      ...runId,
      success: Schema.Void.pipe(status(204)),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    HttpApiEndpoint.post("mark", "/runs/:id/marks", {
      ...runId,
      payload: MarkInput,
      success: RunMarkRow.pipe(status(201)),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    HttpApiEndpoint.delete("unmark", "/runs/:id/marks/:mark", {
      params: { id: Str, mark: Str },
      success: Struct({ run_id: Str, mark_id: Str, removed: Literal(true) }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // Вердикт закрытого прогона по его условиям (`capacitylab.verdict/1`); пока прогон идёт — 409 run_not_finished.
    HttpApiEndpoint.get("verdict", "/runs/:id/verdict", { ...runId, success: VerdictFile, error: failures }).annotate(
      RequiredScope,
      "runs:read",
    ),
    // Журнал прогона `--debug` или образцы провалов: JSON Lines, 7 дней, только ключу прогона; в отчёт и публичную
    // ссылку не входит.
    HttpApiEndpoint.get("debug", "/runs/:id/debug", {
      ...runId,
      query: debugKind,
      success: JsonLines,
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    // Файл `captures` прогона, всех его машин вместе; в публичную ссылку не входит. Имена — в сводке.
    HttpApiEndpoint.get("capture", "/runs/:id/captures/:name", {
      ...capture,
      success: CaptureText,
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    // Лента событий прогона и журнал движков (openspec run-outcome): пока жив прогон, тому же, кому его сводка.
    HttpApiEndpoint.get("journal", "/runs/:id/journal", { ...runId, success: RunJournal, error: failures }).annotate(
      RequiredScope,
      "runs:read",
    ),
    HttpApiEndpoint.get("log", "/runs/:id/log", {
      ...runId,
      success: Str.pipe(HttpApiSchema.asText({ contentType: "text/plain; charset=utf-8" })),
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    // Прогон на своей машине: место на час, затем одна сводка по его токену (группа generator).
    HttpApiEndpoint.post("openLocal", "/local-runs", {
      success: Struct({ id: Str, upload_token: Str, expires_at: Str }).pipe(status(201)),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // Предпросмотр плана (scenario-funnel): те же проверки, что у POST /runs, без прогона и списания.
    HttpApiEndpoint.post("preview", "/plans/preview", {
      payload: RunRequest,
      // plan_digest — отпечаток для expected_plan_digest; сервис старше него его не отдаёт.
      success: Struct({
        url: Str,
        digest: Str,
        plan_digest: optionalKey(Str),
        price: Num,
        // Сервис старше прогонов на нескольких машинах этих полей не отдаёт.
        machines: optionalKey(Num),
        machine_cpus: optionalKey(Num),
        credits_per_minute: optionalKey(Num),
        request_rate: optionalKey(Num),
        /** Что задало число машин, если их больше одной. */
        limited_by: optionalKey(Str),
        target_limits: optionalKey(List(TargetLimit)),
        expires_at: Str,
        request_kept: Bool,
      }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // Без тела (или с `{}`) — как раньше: начатым итерациям две секунды. Повтор с меньшим сроком сокращает, с большим ничего не меняет.
    HttpApiEndpoint.post("stop", "/runs/:id/stop", {
      ...runId,
      payload: StopRequest,
      success: Run,
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // Нагрузка на ходу; повтор с тем же command_id отвечает тем же моментом.
    // Прогон с `armed`: общий старт машин по команде; повтор безвреден. Коды: not_armed, armed_expired, already_started.
    HttpApiEndpoint.post("start", "/runs/:id/start", {
      ...runId,
      success: Struct({ starts_at: Str }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    HttpApiEndpoint.post("control", "/runs/:id/control", {
      ...runId,
      payload: ControlRequest,
      success: Struct({ applies_at: Str }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // Выводы между двумя закрытыми прогонами ключа (run-comparison): база и прогон — оба в пути, как в
    // `capacitylab-load compare <base> <run>`, так что ответ однозначен по URL. База самого прогона — `summary.previous.run_id`.
    // Факторы и выводы — схемы `shared/analysis/views/diff.ts` (Factor, DiffFinding): CLI проверяет ответ. Новое правило или фактор
    // ломает установленный CLI, поэтому вместе с ним поднимают CLI_MIN_VERSION (#567).
    HttpApiEndpoint.get("compare", "/compare/:base/:id", {
      params: { base: Str, id: Str },
      success: CompareResponse,
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    // Ряд прогонов того же хоста, сценария и профиля, что у последнего подходящего.
    HttpApiEndpoint.get("trends", "/trends", {
      query: {
        tag: optional(Params),
        host: optional(Param),
        profile: optional(Param),
        metric: optional(Param),
        step: optional(Param),
        limit: optional(Param),
      },
      success: TrendsResponse,
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    HttpApiEndpoint.post("baseline", "/runs/:id/baseline", {
      ...runId,
      success: Struct({ target: Str, run_id: Str, pinned_at: Str }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    // payload — форма для клиента CLI; сервер читает тело сам (handleRaw), чтобы принимать и пустое тело без Content-Type.
    HttpApiEndpoint.post("share", "/runs/:id/share", {
      ...runId,
      payload: Struct({ rotate: optionalKey(Bool), notes: optionalKey(Bool) }),
      success: Struct({ run_id: Str, url: Str, report_url: Str, created_at: Str }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    HttpApiEndpoint.delete("unshare", "/runs/:id/share", {
      ...runId,
      success: Struct({ run_id: Str, shared: Literal(false) }),
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
  )
  .middleware(Authorization) {}

export class Schedules extends HttpApiGroup.make("schedules")
  .add(
    HttpApiEndpoint.get("get", "/schedules/:id", {
      ...runId,
      success: Struct({ ...Schedule.fields, run: optionalKey(Run) }),
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    HttpApiEndpoint.post("cancel", "/schedules/:id/cancel", { ...runId, success: Schedule, error: failures }).annotate(
      RequiredScope,
      "runs:write",
    ),
  )
  .middleware(Authorization) {}

/** Прогон набора: `cancelled` — не ставился из-за правила набора или остановки, `not_run` — не состоялся, причина в `error`. */
export const SuiteRun = Struct({
  name: Str,
  gate: Bool,
  price: Num,
  status: Schema.Literals(["waiting", "scheduled", "running", "finished", "not_run", "cancelled"]),
  schedule_id: optionalKey(Str),
  run_id: optionalKey(Str),
  outcome: optionalKey(Str),
  exit_code: optionalKey(Num),
  p95_ms: optionalKey(Num),
  failed_rate: optionalKey(Num),
  error: optionalKey(Struct({ code: Str, message: Str })),
})
export type SuiteRun = typeof SuiteRun.Type
export const Suite = Struct({
  id: Str,
  suite: Str,
  order: Schema.Literals(["sequential", "parallel"]),
  on_fail: Schema.Literals(["stop", "continue"]),
  status: Schema.Literals(["running", "stopping", "finished", "stopped"]),
  /** Сумма цен: списывается прогонами по отдельности, на старте каждого. */
  price: Num,
  /** Код худшего прогона; null — набор идёт. */
  exit_code: NullOr(Num),
  created_at: Str,
  finished_at: NullOr(Str),
  runs: List(SuiteRun),
  status_url: Str,
})
export type Suite = typeof Suite.Type

export class Suites extends HttpApiGroup.make("suites")
  .add(
    // 202 — принят новый набор; 200 — повтор с тем же Idempotency-Key.
    HttpApiEndpoint.post("create", "/suites", {
      headers: { "idempotency-key": optional(Str) },
      payload: SuiteRequest,
      success: [
        Struct({ ...Suite.fields, replayed: Literal(false) }).pipe(status(202)),
        Struct({ ...Suite.fields, replayed: Literal(true) }),
      ],
      error: failures,
    }).annotate(RequiredScope, "runs:write"),
    HttpApiEndpoint.get("get", "/suites/:id", { ...runId, success: Suite, error: failures }).annotate(
      RequiredScope,
      "runs:read",
    ),
    // Останавливает идущие прогоны и отменяет остальные.
    HttpApiEndpoint.post("stop", "/suites/:id/stop", { ...runId, success: Suite, error: failures }).annotate(
      RequiredScope,
      "runs:write",
    ),
  )
  .middleware(Authorization) {}

const Unavailable = Schema.Literals([...UNAVAILABLE, "no_summary"])
/** Ряды прогонов числами для своей панели: перцентиль шага времени — из суммы гистограмм, а не среднее перцентилей. */
class Metrics extends HttpApiGroup.make("metrics")
  .add(
    HttpApiEndpoint.get("query", "/v1/metrics", {
      query: {
        runs: optional(Param),
        metric: optional(Param),
        stat: optional(Param),
        step: optional(Param),
        workflow: optional(Param),
        stage: optional(Param),
        label: optional(Param),
        from: optional(Param),
        to: optional(Param),
        every: optional(Param),
        cursor: optional(Param),
      },
      success: Struct({
        schema: Literal(METRICS_SCHEMA),
        metric: Str,
        stat: Str,
        unit: NullOr(Str),
        series: List(
          Struct({
            run_id: Str,
            step: optionalKey(Str),
            workflow: optionalKey(Str),
            stage: optionalKey(Str),
            // [секунда от начала, значение, число ответов].
            points: List(Schema.Tuple([Num, NullOr(Num), Num])),
            total: NullOr(Num),
            n: Num,
            unavailable: optionalKey(Unavailable),
            points_unavailable: optionalKey(Unavailable),
          }),
        ),
        next: NullOr(Str),
      }),
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
  )
  .middleware(Authorization) {}

// ── Ключ ───────────────────────────────────────────────────────────────────

const Rates = { max_rps: Num, max_duration_s: Num, max_concurrent_runs: Num }
const Flags = { static_egress: Bool, private_reports: Bool }
const RunLimits = { max_request_bytes: Num, max_workflows: Num, max_secrets: Num, max_machines: optionalKey(Num) }

/** Строка, которую владелец хоста публикует файлом или TXT-записью (src/proof.ts). */
const HostProof = Struct({
  line: Str,
  file_path: Str,
  dns_name: Str,
  hosts: optionalKey(List(Struct({ host: Str, file_url: Str, dns_name: Str }))),
})

const Windows = { tz: Str, windows: List(Struct({ days: Str, from: Str, to: Str })) }
export const HostWindows = Struct({ host: Str, ...Windows, open_now: Bool })

/** Адрес извещений счёта; `disabled_at` — получатель ответил 410. */
export const Webhook = Struct({ url: Str, created_at: Str, disabled_at: NullOr(Str) })
export type Webhook = typeof Webhook.Type
/** Доставка извещения: код ответа и время, без тела ответа. */
export const WebhookDelivery = Struct({
  id: Str,
  run_id: Str,
  status: Schema.Literals(["pending", "delivered", "failed"]),
  attempts: Num,
  last_status: NullOr(Num),
  last_error: NullOr(Str),
  last_attempt_at: NullOr(Str),
  next_attempt_at: NullOr(Str),
  created_at: Str,
})
export type WebhookDelivery = typeof WebhookDelivery.Type

/** Подписка на извещения: от адреса видны хост и конец. Первой в списке — адрес счёта из `PUT /me/webhook`. */
export const Notification = Struct({
  id: Str,
  kind: Schema.Literals(["webhook", "slack", "teams", "discord"]),
  host: Str,
  ends_with: Str,
  events: List(Str),
  tags: List(Str),
  hosts: List(Str),
  template: optionalKey(Str),
  created_at: Str,
  /** Получатель ответил 410 или не принял двадцать попыток подряд. */
  disabled_at: NullOr(Str),
})
export type Notification = typeof Notification.Type

/** Кабинет ключа, `GET /me`. */
export const Me = Struct({
  key_id: Str,
  label: Str,
  balance: Num,
  allowed_hosts: List(Str),
  host_proof: HostProof,
  ...Rates,
  single_run_max_rps: Num,
  ...Flags,
  // Только у ключа со static_egress: регионы со статическим IP, первый — умолчание.
  static_egress_regions: optionalKey(List(Str)),
  // Сами адреса и сколько соединений к одному адресу цели они держат вместе.
  static_egress_addresses: optionalKey(
    List(Struct({ region: Str, ipv4: List(Str), ipv6: List(Str), max_connections: Num })),
  ),
  // Какие регионы доступны этому ключу.
  /** Движок ключа, если это не движок сервиса по умолчанию: по нему CLI сверяет возможности сценария. */
  engine: optionalKey(Literal("blood")),
  /** Согласованные пределы целей: до них один прогон идёт выше обычного потолка. */
  target_limits: optionalKey(List(TargetLimit)),
  region_access: optionalKey(List(Struct({ code: Str, available: Bool, unavailable_reason: optionalKey(Str) }))),
  ...RunLimits,
  active_runs: Num,
  active_rps: Num,
  baselines: List(Struct({ target: Str, run_id: Str, pinned_at: Str })),
  windows: List(HostWindows),
  runs: List(Run),
  schedules: List(Schedule),
  ledger: List(Struct({ amount: Num, kind: Str, ref: Str, note: NullOr(Str), run_id: NullOr(Str), created_at: Str })),
  // Ключ запроса. expires_soon — до срока меньше 7 дней.
  access_key: optionalKey(
    NullOr(
      Struct({
        id: Str,
        label: Str,
        main: Bool,
        scopes: List(Str),
        expires_at: NullOr(Str),
        expires_soon: Bool,
        limits: optionalKey(NullOr(KeyLimits)),
      }),
    ),
  ),
})

export class Account extends HttpApiGroup.make("account")
  .add(
    HttpApiEndpoint.get("me", "/me", {
      success: Me,
      error: failures,
    })
      // Без runs:read поля runs, schedules и baselines пустые (src/api/account.ts).
      .annotate(RequiredScope, "any"),
    HttpApiEndpoint.put("setWindows", "/me/windows/:host", {
      params: { host: Str },
      payload: WindowInput,
      success: HostWindows,
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.delete("clearWindows", "/me/windows/:host", {
      params: { host: Str },
      success: Struct({ host: Str, removed: Bool }),
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.get("getWebhook", "/me/webhook", {
      success: Struct({ webhook: NullOr(Webhook), deliveries: List(WebhookDelivery) }),
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    // `secret` — только в этом ответе.
    HttpApiEndpoint.put("setWebhook", "/me/webhook", {
      payload: WebhookInput,
      success: Struct({ ...Webhook.fields, secret: Str }),
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.delete("removeWebhook", "/me/webhook", {
      success: Struct({ removed: Bool }),
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.get("notifications", "/notifications", {
      success: Struct({ notifications: List(Notification) }),
      error: failures,
    }).annotate(RequiredScope, "runs:read"),
    // `secret` подписи — только у `webhook` и только в этом ответе.
    HttpApiEndpoint.post("addNotification", "/notifications", {
      payload: NotificationInput,
      success: Struct({ ...Notification.fields, secret: optionalKey(Str) }).pipe(status(201)),
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.delete("removeNotification", "/notifications/:id", {
      ...runId,
      success: Struct({ id: Str, removed: Bool }),
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.post("testNotification", "/notifications/:id/test", {
      ...runId,
      success: WebhookDelivery,
      error: failures,
    }).annotate(RequiredScope, "settings:write"),
    HttpApiEndpoint.post("testWebhook", "/me/webhook/test", { success: WebhookDelivery, error: failures }).annotate(
      RequiredScope,
      "settings:write",
    ),
  )
  .middleware(Authorization) {}

// ── Ключи доступа ──────────────────────────────────────────────────────────

/** Ключ доступа счёта без секрета и хэша. */
export const AccessKey = Struct({
  id: Str,
  label: Str,
  hint: NullOr(Str),
  main: Bool,
  scopes: List(Str),
  expires_at: NullOr(Str),
  revoked_at: NullOr(Str),
  last_used_at: NullOr(Str),
  created_at: Str,
  /** null — ключ без своих пределов; поля нет у сервиса старше пределов. */
  limits: optionalKey(NullOr(KeyLimits)),
})
/** Ответ с секретом (выпуск, перевыпуск): `key` показывается один раз. */
/** Прогоны ключа, остановленные отзывом или перевыпуском: `stop_failed` — те, что остановить не удалось. */
const StoppedRuns = { stopped_runs: List(Str), stop_failed: optionalKey(List(Str)) }
/** Свой ключ (`/keys`): поля есть, только если что-то останавливали. */
const StoppedRunsIfAny = { ...StoppedRuns, stopped_runs: optionalKey(StoppedRuns.stopped_runs) }
const IssuedKey = Struct({ ...AccessKey.fields, key: Str, ...StoppedRunsIfAny })

// Тело POST /keys разбирает обработчик: отказы — invalid_key_request / invalid_expiry, в порядке спеки.
export class Keys extends HttpApiGroup.make("keys")
  .add(
    // payload — форма для клиента CLI; сервер читает тело сам (handleRaw), чтобы отказать в порядке спеки.
    HttpApiEndpoint.post("create", "/keys", {
      payload: Struct({
        label: Str,
        scopes: List(Str),
        expires_at: optionalKey(NullOr(Str)),
        max_run_credits: optionalKey(Num),
        max_day_credits: optionalKey(Num),
        max_month_credits: optionalKey(Num),
        max_rps: optionalKey(Num),
        allowed_hosts: optionalKey(List(Str)),
      }),
      success: IssuedKey.pipe(status(201)),
      error: failures,
    }).annotate(RequiredScope, "keys:manage"),
    HttpApiEndpoint.get("list", "/keys", { success: Struct({ keys: List(AccessKey) }), error: failures }).annotate(
      RequiredScope,
      "keys:manage",
    ),
    HttpApiEndpoint.post("revoke", "/keys/:id/revoke", {
      ...runId,
      success: Struct({ ...AccessKey.fields, ...StoppedRunsIfAny }),
      error: failures,
      // Свой ключ отзывается без keys:manage (logout); чужой — обработчик требует keys:manage.
    }).annotate(RequiredScope, "any"),
    HttpApiEndpoint.post("rotate", "/keys/:id/rotate", { ...runId, success: IssuedKey, error: failures }).annotate(
      RequiredScope,
      "keys:manage",
    ),
  )
  .middleware(Authorization) {}

/** Обращение агента или генератора и ответ оператора (src/feedback.ts). */
export const Feedback = Struct({
  id: Str,
  status: Schema.Literals(["open", "answered", "closed"]),
  source: Schema.Literals(["agent", "generator"]),
  run_id: NullOr(Str),
  message: Str,
  reply: NullOr(Str),
  created_at: Str,
  updated_at: Str,
  status_url: Str,
})

export class Feedbacks extends HttpApiGroup.make("feedback")
  .add(
    HttpApiEndpoint.post("send", "/feedback", {
      payload: SubmitFeedback,
      success: Feedback.pipe(status(201)),
      error: failures,
    }).annotate(RequiredScope, "any"),
    HttpApiEndpoint.get("list", "/feedback", {
      success: Struct({ feedback: List(Feedback) }),
      error: failures,
    }).annotate(RequiredScope, "any"),
    HttpApiEndpoint.get("get", "/feedback/:id", { ...runId, success: Feedback, error: failures }).annotate(
      RequiredScope,
      "any",
    ),
  )
  .middleware(Authorization) {}

// ── Без ключа: версии CLI, вход, заявки, инвайт ────────────────────────────

export class Service extends HttpApiGroup.make("service").add(
  HttpApiEndpoint.get("cli", "/cli", {
    success: Struct({
      latest: Str,
      minimum: Str,
      install: Str,
      update: Str,
      regions: List(Str),
      region_list: optionalKey(List(Struct({ code: Str, city: Str, static_egress: Bool }))),
    }),
    error: failures,
  }),
  HttpApiEndpoint.post("requestAccess", "/access-requests", {
    payload: SubmitAccessRequest,
    success: Struct({ ok: Literal(true), request_id: optionalKey(Str) }).pipe(status(201)),
    error: failures,
  }),
  // Вход CLI (openspec cli-login): тело разбирает обработчик, отказы — в порядке спеки.
  HttpApiEndpoint.post("cliLogin", "/cli/login", {
    payload: Struct({ label: optionalKey(Str), scopes: optionalKey(List(Str)), ttl_days: optionalKey(Num) }),
    success: Struct({
      device_code: Str,
      user_code: Str,
      verification_uri_complete: Str,
      interval: Num,
      expires_in: Num,
    }).pipe(status(201)),
    error: failures,
  }),
  HttpApiEndpoint.post("cliLoginToken", "/cli/login/token", {
    payload: Struct({ device_code: Str }),
    success: Struct({ key: Str, id: Str, label: Str, scopes: List(Str), expires_at: Str }),
    error: failures,
  }),
) {}

// ── Генератор (одноразовый токен прогона) ──────────────────────────────────

/** Токен машины из заголовка запроса. Чья он часть и что ответить на чужой, решает обработчик: у адресов это 410, 409 и 401. */
export class RunToken extends Context.Service<RunToken, string>()("capacitylab-edge/shared/api/RunToken") {}
/** Без токена машины — 401 до обработчика и до разбора тела. */
export class RunAuthorization extends HttpApiMiddleware.Service<RunAuthorization, { provides: RunToken }>()(
  "capacitylab-edge/shared/api/RunAuthorization",
) {}

class Generator extends HttpApiGroup.make("generator")
  .add(
    /** Задание движку (src/runs.ts JobPayload): его форму знает generator/engine (internal/job), здесь — только что это объект. */
    HttpApiEndpoint.get("job", "/runs/:id/job", {
      ...runId,
      success: Schema.StructWithRest(Struct({ run_id: Str }), [Schema.Record(Str, Schema.Unknown)]),
      error: failures,
    }),
    HttpApiEndpoint.put("result", "/runs/:id/result", {
      ...runId,
      headers: { "x-capacitylab-exit-code": optional(Str), "x-capacitylab-error": optional(Str) },
      payload: Summary,
      success: Struct({ ok: Literal(true) }),
      error: failures,
    }),
    HttpApiEndpoint.put("localRun", "/local-runs/:id", {
      ...runId,
      payload: LocalRun,
      success: Struct({ id: Str, status_url: Str, report_url: NullOr(Str) }),
      error: failures,
    }),
    // Журнал разового прогона и образцы провалов — до сводки: приняв её, сервис уничтожает машину.
    HttpApiEndpoint.put("debug", "/runs/:id/debug", {
      ...runId,
      query: debugKind,
      payload: JsonLines,
      success: Struct({ ok: Literal(true) }),
      error: failures,
    }),
    // Файлы из полученных значений — тоже до сводки.
    HttpApiEndpoint.put("putCapture", "/runs/:id/captures/:name", {
      ...capture,
      query: { format: captureFormatSchema },
      payload: CaptureText,
      success: Struct({ ok: Literal(true) }),
      error: failures,
    }),
    // События и строки движка, не чаще раза в 5 с; пакет с тем же seq второй раз ничего не добавляет.
    HttpApiEndpoint.post("log", "/runs/:id/log", {
      ...runId,
      payload: LogPacket,
      success: Struct({ ok: Literal(true) }),
      error: failures,
    }),
    // Снимок движка раз в секунду; ответ может нести команду: `stop` или смену нагрузки, `at` — секунда нагрузки.
    HttpApiEndpoint.put("progress", "/runs/:id/progress", {
      ...runId,
      payload: Schema.Record(Str, Schema.Unknown),
      success: Struct({
        command: optionalKey(
          Schema.Union([
            Literal("stop"),
            Struct({
              id: Str,
              do: Schema.Literals(CONTROL_COMMANDS),
              rate: optionalKey(Num),
              over: optionalKey(Num),
              at: Num,
            }),
          ]),
        ),
        // Со `stop`: сколько ещё могут доработать начатые итерации; нет — две секунды.
        grace_ms: optionalKey(Num),
      }),
      error: failures,
    }),
  )
  .middleware(RunAuthorization) {}

// ── Оператор (ADMIN_TOKEN) ─────────────────────────────────────────────────

const keyId = { params: { id: Str } }
const AccessRequest = Struct({
  request_id: Str,
  email: Str,
  note: NullOr(Str),
  source: NullOr(Str),
  status: Schema.Literals(["open", "handled"]),
  operator_note: NullOr(Str),
  created_at: Str,
  handled_at: NullOr(Str),
})
const Invite = { label: Str, ...Rates, credits: Num, max_uses: Num, expires_at: NullOr(Str) }

/** Без токена оператора — 401 до обработчика и до разбора тела. */
export class OperatorAuthorization extends HttpApiMiddleware.Service<OperatorAuthorization>()(
  "capacitylab-edge/shared/api/OperatorAuthorization",
) {}

class Admin extends HttpApiGroup.make("admin")
  .add(
    HttpApiEndpoint.post("issueKey", "/admin/keys", {
      payload: IssueKey,
      success: Struct({
        key_id: Str,
        key: Str,
        note: Str,
        allowed_hosts: List(Str),
        ...Rates,
        ...Flags,
        balance: Num,
        key_page: Str,
      }).pipe(status(201)),
      error: failures,
    }),
    HttpApiEndpoint.get("keys", "/admin/keys", {
      success: Struct({
        keys: List(
          Struct({
            key_id: Str,
            label: Str,
            allowed_hosts: List(Str),
            ...Rates,
            ...Flags,
            ...RunLimits,
            balance: Num,
            revoked: Bool,
            user_id: NullOr(Str),
            email: NullOr(Str),
            access_keys: List(AccessKey),
          }),
        ),
      }),
      error: failures,
    }),
    HttpApiEndpoint.post("keyLimits", "/admin/keys/:id/limits", {
      ...keyId,
      payload: UpdateKeyLimits,
      success: Struct({ key_id: Str, ...Rates, ...Flags, ...RunLimits }),
      error: failures,
    }),
    HttpApiEndpoint.post("keyHosts", "/admin/keys/:id/hosts", {
      ...keyId,
      payload: UpdateKeyHosts,
      success: Struct({ key_id: Str, allowed_hosts: List(Str) }),
      error: failures,
    }),
    HttpApiEndpoint.post("rotateKey", "/admin/keys/:id/rotate", {
      ...keyId,
      success: Struct({ key_id: Str, key: Str, note: Str, ...StoppedRuns }),
      error: failures,
    }),
    HttpApiEndpoint.post("linkUser", "/admin/keys/:id/user", {
      ...keyId,
      payload: UserLink,
      success: Struct({ key_id: Str, user_id: NullOr(Str) }),
      error: failures,
    }),
    HttpApiEndpoint.post("findUser", "/admin/users/find", {
      payload: FindUser,
      success: Struct({
        user_id: Str,
        email: Str,
        created_at: Str,
        delete_requested_at: NullOr(Str),
        key_id: NullOr(Str),
        key_revoked_at: NullOr(Str),
      }),
      error: failures,
    }),
    HttpApiEndpoint.post("signOutUser", "/admin/users/:id/sign-out", {
      ...keyId,
      success: Struct({ user_id: Str, sessions_ended: Schema.Number }),
      error: failures,
    }),
    HttpApiEndpoint.delete("deleteUser", "/admin/users/:id", {
      ...keyId,
      success: Struct({ user_id: Str, deleted: Literal(true) }),
      error: failures,
    }),
    HttpApiEndpoint.post("accessKey", "/admin/access-keys/:id", {
      ...keyId,
      success: Struct({ ...AccessKey.fields, key_id: Str, ...StoppedRuns }),
      error: failures,
    }),
    // Движок ключа доступа (openspec/changes/cloud-engine-choice): go — умолчание сервиса.
    HttpApiEndpoint.post("keyEngine", "/admin/access-keys/:id/engine", {
      ...keyId,
      payload: KeyEngine,
      success: Struct({ id: Str, key_id: Str, engine: EngineName }),
      error: failures,
    }),
    HttpApiEndpoint.post("resetEngines", "/admin/engines/reset", {
      success: Struct({ reset: List(Str) }),
      error: failures,
    }),
    // Предел цели, согласованный с её владельцем (openspec/changes/many-machines): повтор заменяет прежний.
    HttpApiEndpoint.post("targetLimit", "/admin/keys/:id/target-limits", {
      ...keyId,
      payload: SetTargetLimit,
      success: Struct({ key_id: Str, ...TargetLimit.fields, note: NullOr(Str) }),
      error: failures,
    }),
    HttpApiEndpoint.get("targetLimits", "/admin/keys/:id/target-limits", {
      ...keyId,
      success: Struct({
        key_id: Str,
        target_limits: List(Struct({ ...TargetLimit.fields, note: NullOr(Str), created_at: Str })),
      }),
      error: failures,
    }),
    HttpApiEndpoint.post("removeTargetLimit", "/admin/keys/:id/target-limits/remove", {
      ...keyId,
      payload: TargetHost,
      success: Struct({ key_id: Str, host: Str, removed: Bool }),
      error: failures,
    }),
    // Остановить всё, что сейчас шлёт нагрузку на хост, чьи бы ключи это ни были.
    HttpApiEndpoint.post("stopHost", "/admin/hosts/stop", {
      payload: TargetHost,
      success: Struct({ host: Str, ...StoppedRuns }),
      error: failures,
    }),
    HttpApiEndpoint.post("revokeKey", "/admin/keys/:id/revoke", {
      ...keyId,
      success: Struct({ key_id: Str, revoked: Literal(true), ...StoppedRuns }),
      error: failures,
    }),
    HttpApiEndpoint.post("credit", "/admin/keys/:id/credit", {
      ...keyId,
      payload: Credit,
      success: Struct({ key_id: Str, applied: Bool, balance: Num }),
      error: failures,
    }),
    HttpApiEndpoint.get("runs", "/admin/runs", {
      query: { key: optional(Param) },
      success: Struct({ runs: List(Struct({ key_id: Str, machine_id: NullOr(Str), ...Run.fields })) }),
      error: failures,
    }),
    HttpApiEndpoint.post("stopRun", "/admin/runs/:id/stop", { ...keyId, success: Run, error: failures }),
    HttpApiEndpoint.get("creditsCheck", "/admin/credits/check", {
      query: { after: optional(Param) },
      success: Schema.Record(Str, Schema.Unknown),
      error: failures,
    }),
    // Сверка счетов и ключей с моделью (openspec keys-in-model): страницами, `next` — следующая.
    HttpApiEndpoint.get("customersCheck", "/admin/customers/check", {
      query: { after: optional(Param) },
      success: Schema.Record(Str, Schema.Unknown),
      error: failures,
    }),
    HttpApiEndpoint.post("customerRestate", "/admin/customers/:id/restate", {
      ...keyId,
      success: Struct({ key_id: Str, keys: Num }),
      error: failures,
    }),
    HttpApiEndpoint.get("runsCheck", "/admin/runs/check", {
      query: { after: optional(Param) },
      success: Schema.Record(Str, Schema.Unknown),
      error: failures,
    }),
    HttpApiEndpoint.post("refundRun", "/admin/runs/:id/refund", {
      ...keyId,
      payload: RunRefund,
      success: Run,
      error: failures,
    }),
    HttpApiEndpoint.post("compensateRun", "/admin/runs/:id/compensate", {
      ...keyId,
      payload: RunCompensation,
      success: Run,
      error: failures,
    }),
    HttpApiEndpoint.get("runDossier", "/admin/runs/:id/dossier", {
      ...keyId,
      success: Schema.StructWithRest(Struct({ schema: Str }), [Schema.Record(Str, Schema.Unknown)]),
      error: failures,
    }),
    HttpApiEndpoint.get("runSummary", "/admin/runs/:id/summary", {
      ...keyId,
      success: Struct({ schema: Str, run_id: Str, spec: Schema.Record(Str, Schema.Unknown), summary: RunSummary }),
      error: failures,
    }),
    HttpApiEndpoint.get("runHistory", "/admin/runs/:id/history", {
      ...keyId,
      query: {
        limit: optional(Param),
        cursor: optional(Param),
        include_other_scenarios: optional(Param),
        include_incomparable: optional(Param),
      },
      success: Struct({
        runs: List(Schema.Record(Str, Schema.Unknown)),
        total: Num,
        comparable_total: Num,
        next_cursor: NullOr(Str),
      }),
      error: failures,
    }),
    HttpApiEndpoint.get("feedback", "/admin/feedback", {
      query: { status: StatusFilter },
      success: Struct({ feedback: List(Struct({ key_id: Str, key_label: Str, ...Feedback.fields })) }),
      error: failures,
    }),
    HttpApiEndpoint.post("replyFeedback", "/admin/feedback/:id/reply", {
      ...keyId,
      payload: ReplyFeedback,
      success: Feedback,
      error: failures,
    }),
    HttpApiEndpoint.post("createInvite", "/admin/invites", {
      payload: CreateInvite,
      success: Struct({ invite_id: Str, email: Str, invite_url: Str, markdown_url: Str, note: Str, ...Invite }).pipe(
        status(201),
      ),
      error: failures,
    }),
    HttpApiEndpoint.get("invites", "/admin/invites", {
      success: Struct({
        invites: List(
          Struct({
            invite_id: Str,
            ...Invite,
            used_count: Num,
            revoked: Bool,
            email_bound: Bool,
          }),
        ),
      }),
      error: failures,
    }),
    HttpApiEndpoint.post("revokeInvite", "/admin/invites/:id/revoke", {
      ...keyId,
      success: Struct({ invite_id: Str, revoked: Literal(true) }),
      error: failures,
    }),
    HttpApiEndpoint.get("accessRequests", "/admin/access-requests", {
      query: { status: StatusFilter },
      success: Struct({ requests: List(AccessRequest) }),
      error: failures,
    }),
    // Тело необязательно: пустое — то же, что `{}`.
    HttpApiEndpoint.post("handleAccessRequest", "/admin/access-requests/:id/handle", {
      ...keyId,
      payload: HandleAccessRequest,
      success: AccessRequest,
      error: failures,
    }),
    // Тёплый пул Fly (openspec/changes/fly-warm-pool): машины с состоянием Fly и возрастом; удаление свободных.
    HttpApiEndpoint.get("warmPool", "/admin/warm-pool", {
      success: Struct({
        machines: List(
          Struct({
            machine_id: Str,
            region: Str,
            size: Str,
            image: Str,
            age_s: Num,
            ready: Bool,
            run_id: NullOr(Str),
            failed: Bool,
            state: Str,
          }),
        ),
      }),
      error: failures,
    }),
    HttpApiEndpoint.post("drainWarmPool", "/admin/warm-pool/drain", {
      query: { region: optional(Param) },
      success: Struct({ removed: List(Str) }),
      error: failures,
    }),
  )
  .middleware(OperatorAuthorization) {}

export class Api extends HttpApi.make("capacitylab").add(
  Runs,
  Metrics,
  Schedules,
  Suites,
  Account,
  Keys,
  Feedbacks,
  Service,
  Generator,
  Admin,
) {}
