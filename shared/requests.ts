// Формы тел запросов API, общие для Worker (проверяет, src/schema.ts readJson) и CLI (шлёт через
// shared/api.ts). Лишние поля на верхнем уровне — ошибка, а не молчаливое отбрасывание.
import { ApdexTarget } from "./analysis/apdex.js"
import { ServerMetricsSource } from "./analysis/server-metrics.js"
import { SecretRows } from "./program/secret-table"
import { MARK_TEXT_MAX, RUN_NAME_MAX, RUN_NOTE_MAX } from "./analysis/note"
import { ARMED_WAIT_MAX_S, ArmedWait } from "./armed"
import { DateTime, Effect, Option, Schema, Struct } from "effect"
import { GrantKind } from "./credits"
import { MAX_PARTS, MAX_REGIONS, MAX_TAGS, RUN_LIMITS, TAG_PATTERN } from "./run-limits"

import { intBetween, text } from "./schema-fields"
import { LoadPlan, ENGINE_MAX_IN_FLIGHT } from "./load-plan"
import { ClientInfo } from "./analysis/client-info"
import { PLAN_DIGEST_PATTERN } from "./plan-digest"

/**
 * Момент времени с провода: ISO 8601 с датой, временем и поясом (`Z` или `±hh:mm`). Время без пояса
 * (`2026-12-20T02:00:00`, `2026-12-20`) отклоняется: Worker прочёл бы его как UTC, а клиент имел в виду свой пояс.
 */
const decodeUtc = Schema.decodeUnknownOption(Schema.DateTimeUtcFromString)
export const IsoTimeWithZone = text(40).check(
  Schema.isPattern(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,9})?)?(?:Z|[+-]\d{2}:\d{2})$/i),
  Schema.makeFilter((value) => Option.isSome(decodeUtc(value)) || "Not a real date and time."),
)
export const isIsoTimeWithZone = Schema.is(IsoTimeWithZone)

/** Момент IsoTimeWithZone в миллисекундах (DateTimeUtcFromString); время без пояса или не время — undefined. */
export const instantOf = (value: unknown): number | undefined =>
  isIsoTimeWithZone(value) ? Option.getOrUndefined(Option.map(decodeUtc(value), DateTime.toEpochMillis)) : undefined

export { StopConditions } from "./load-plan"
export {
  Summary,
  SUMMARY_SCHEMA,
  StoredSummary,
  type SoakQuarter,
  type StageSummary,
  type StepCacheHits,
  type StepFailures,
  type StreamSummary,
  type TokenUsage,
  type WebsocketSummary,
  type MediaSummary,
  type VoiceSummary,
} from "./analysis/summary"

export { MAX_TAGS, TAG_PATTERN } from "./run-limits"
export const RunTag = Schema.String.check(
  Schema.isPattern(TAG_PATTERN, {
    message: "A tag is up to 64 characters: letters, digits and . _ : = / + -, starting with a letter or digit.",
  }),
)

/** Значения секретов прогона по именам. */
const Secrets = Schema.Record(text(64), text(4096)).check(Schema.isMaxProperties(RUN_LIMITS.secrets.ceiling))

/** Имя прогона: одна непустая строка. */
export const RunName = Schema.String.check(
  Schema.isMaxLength(RUN_NAME_MAX, { message: `A name is up to ${RUN_NAME_MAX} characters.` }),
  Schema.makeFilter((name) => (name.trim() !== "" && !/\p{Cc}/u.test(name)) || "A name is one line of text."),
)
export const RunNote = Schema.String.check(
  Schema.isMaxLength(RUN_NOTE_MAX, { message: `A note is up to ${RUN_NOTE_MAX} characters.` }),
)

/** `PATCH /runs/:id`: `null` или пустая заметка убирают поле. */
export const RunPatch = Schema.Struct({
  name: Schema.optionalKey(Schema.NullOr(RunName)),
  note: Schema.optionalKey(Schema.NullOr(RunNote)),
})
export const MarkInput = Schema.Struct({
  at_ms: Schema.Int.check(Schema.isGreaterThanOrEqualTo(0)),
  text: Schema.String.check(
    Schema.isMaxLength(MARK_TEXT_MAX, { message: `The text of a mark is up to ${MARK_TEXT_MAX} characters.` }),
    Schema.makeFilter((text) => (text.trim() !== "" && !/\p{Cc}/u.test(text)) || "The text of a mark is one line."),
  ),
})

/**
 * Запрос на облачный прогон папки LOAD/: план `capacitylab.load-plan/1` (`spec`) и опциональные значения секретов.
 */
const runRequestOf = <S extends Schema.Top>(spec: S) =>
  Schema.Struct({
    spec,
    secrets: Schema.optionalKey(Secrets),
    /** Строки таблиц учётных записей плана (`secretData`): хранятся и стираются вместе с секретами. */
    secret_data: Schema.optionalKey(SecretRows),
    /**
     * Регион генератора: откуда идёт нагрузка. Умолчания нет; допустимые коды — FLY_REGIONS.
     * В схеме поле необязательное, чтобы отказ назвал список регионов, а не «нет поля».
     */
    region: Schema.optionalKey(text(16)),
    /**
     * Несколько регионов с весами вместо одного: план делится между машинами в этих регионах в
     * долях весов (src/rules.ts planRegions). Указывается либо `region`, либо `regions`.
     */
    regions: Schema.optionalKey(Schema.Record(text(16), intBetween(1, 100)).check(Schema.isMaxProperties(MAX_REGIONS))),
    /** Сколько машин в регионе делят нагрузку; нет — наименьшее число, которому она по силам. С `regions` не сочетается. */
    machines: Schema.optionalKey(intBetween(1, MAX_PARTS)),
    /** Ядер у машины генератора; нет — наименьший размер, которому нагрузка по силам. Мал — отказ, а не замена. */
    machine_size: Schema.optionalKey(Schema.Literals([1, 2, 4])),
    /** Готовые машины ждут `POST /runs/:id/start`; за `max_wait_s` команды нет — нагрузки не будет. */
    armed: Schema.optionalKey(
      Schema.Struct({ max_wait_s: ArmedWait.pipe(Schema.withDecodingDefaultKey(Effect.succeed(ARMED_WAIT_MAX_S))) }),
    ),
    /** С каким своим завершённым прогоном сравнить этот (иначе — с предыдущим подходящим). */
    baseline_run_id: Schema.optionalKey(text(64).check(Schema.isMinLength(1))),
    /** Метки прогона: по ним `GET /runs?tag=` выбирает серию. Повторы схлопываются, лимит — после этого. */
    tags: Schema.optionalKey(
      Schema.Array(RunTag).check(
        Schema.isMaxLength(64),
        Schema.makeFilter((tags) => new Set(tags).size <= MAX_TAGS || `At most ${MAX_TAGS} distinct tags.`),
      ),
    ),
    /** Границы Apdex и порог индекса: считаются по сводке, движку не нужны. */
    apdex: Schema.optionalKey(ApdexTarget),
    /** Имя и заметка: для людей, на digest, сравнение и итог не влияют; в повторе запроса не сверяются. */
    name: Schema.optionalKey(RunName),
    note: Schema.optionalKey(RunNote),
    /** Паспорт со стороны клиента: команда, настройки, сборка (shared/analysis/client-info.ts). В повторе запроса не сверяется. */
    client: Schema.optionalKey(ClientInfo),
    /** Prometheus клиента: спрашивают после прогона, значения заголовков стирают после последнего забора. */
    server_metrics: Schema.optionalKey(ServerMetricsSource),
    /** Согласованная цена в кредитах: дороже — отказ price_over_max до списания. У программы — сумма шагов. */
    max_price_credits: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
    /** Отпечаток согласованного плана (shared/plan-digest.ts): другой план — отказ plan_changed до списания. */
    expected_plan_digest: Schema.optionalKey(text(80).check(Schema.isPattern(PLAN_DIGEST_PATTERN))),
    /** Явное согласие запускать прогон параллельно с другим активным прогоном на тот же хост. */
    allow_overlap: Schema.optionalKey(Schema.Boolean),
    /** Отложенный прогон (src/schedules.ts): время старта, ISO 8601 с часовым поясом, от минуты до 7 суток вперёд. */
    start_at: Schema.optionalKey(
      text(40).check(
        Schema.makeFilter(
          (value) =>
            isIsoTimeWithZone(value) ||
            "start_at is an ISO 8601 time with a time zone, e.g. 2026-12-20T02:00:00+03:00 or …Z.",
        ),
      ),
    ),
    /** Отложенный прогон: запустить, как только откроется окно тестирования хоста (уже открыто — сразу). */
    start_when_window_opens: Schema.optionalKey(Schema.Boolean),
    /**
     * ЧЕРНОВИК: программа после этого прогона (src/program.ts) — подтверждение на доле найденного
     * предела, затем soak на той же частоте. Шаблоны скомпилированы на постоянной частоте и пересчитываются сервером.
     */
    program: Schema.optionalKey(
      Schema.Struct({
        steps: Schema.Array(
          Schema.Struct({
            kind: Schema.Literals(["confirm", "soak"]),
            ratio: Schema.Finite.check(
              Schema.makeFilter((value) => (value > 0 && value <= 1) || "ratio is a fraction from 0 to 1."),
            ),
            spec,
            mix: Schema.Record(text(120), intBetween(1, 1000)).check(
              Schema.isMinProperties(1),
              Schema.isMaxProperties(64),
            ),
            maxVUs: Schema.optionalKey(intBetween(1, ENGINE_MAX_IN_FLIGHT)),
            secrets: Schema.optionalKey(Secrets),
          }),
        ).check(Schema.isMinLength(1), Schema.isMaxLength(2)),
      }),
    ),
  }).check(
    Schema.makeFilter(
      (request: { readonly start_at?: string; readonly start_when_window_opens?: boolean }) =>
        !(request.start_at !== undefined && request.start_when_window_opens === true) ||
        "Give either start_at or start_when_window_opens.",
    ),
  )

/**
 * Запрос на прогон: задание — план `capacitylab.load-plan/1` (решение «продолжать», задача 13b
 * openspec/changes/archive/2026-12-13-own-generator). CLI старше CLI_MIN_VERSION получает 426 по версии, клиент без заголовка версии с
 * прежним заданием — 400 схемы.
 */
export const RunRequest = runRequestOf(LoadPlan)
export type RunRequest = typeof RunRequest.Type

/** Обращение агента клиента: что пошло не так, на чём застрял. */
/** POST /admin/access-keys/:id: продлить (`expires_at`, null — бессрочный) или отозвать ключ доступа. */
export const AccessKeyChange = Schema.Struct({
  expires_at: Schema.optional(Schema.NullOr(Schema.String)),
  revoked: Schema.optional(Schema.Literal(true)),
})

/** Привязка счёта к пользователю входа (`user_…`) или отвязка (`null`). */
export const UserLink = Schema.Struct({
  user_id: Schema.NullOr(Schema.String.check(Schema.isPattern(/^user_[A-Za-z0-9]{8,64}$/))),
})

/** Почта — в теле: адреса запросов попадают в логи. */
export const FindUser = Schema.Struct({ email: text(320) })

export const SubmitFeedback = Schema.Struct({
  message: text(4000).check(Schema.isMinLength(1)),
  run_id: Schema.optionalKey(text(128).check(Schema.isMinLength(1))),
})

export const ReplyFeedback = Schema.Struct({
  reply: text(4000).check(Schema.isMinLength(1)),
  /** Без статуса ответ закрывает вопрос как `answered`. */
  status: Schema.Literals(["answered", "closed"]).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed("answered" as const)),
  ),
})

const label = text(128).check(Schema.isMinLength(1))
const Hosts = Schema.Array(text(253)).check(Schema.isMinLength(1), Schema.isMaxLength(32))
const credits = intBetween(1, 1_000_000)

/** Лимиты ключа, которые задают выпуск, правка и инвайт: частота и длительность — обязательные при выпуске. */
const keyRates = { max_rps: intBetween(1, 100_000), max_duration_s: intBetween(1, 86_400) }
const keyOptions = {
  max_concurrent_runs: Schema.optionalKey(intBetween(1, 50)),
  static_egress: Schema.optionalKey(Schema.Boolean),
  private_reports: Schema.optionalKey(Schema.Boolean),
}

export const IssueKey = Schema.Struct({
  label,
  hosts: Hosts,
  ...keyRates,
  ...keyOptions,
  credits: Schema.optionalKey(credits),
})

export const UpdateKeyLimits = Schema.Struct({
  ...Struct.map(keyRates, Schema.optionalKey),
  ...keyOptions,
  max_request_bytes: Schema.optionalKey(intBetween(65_536, RUN_LIMITS.requestBytes.ceiling)),
  max_workflows: Schema.optionalKey(intBetween(1, RUN_LIMITS.workflows.ceiling)),
  max_secrets: Schema.optionalKey(intBetween(0, RUN_LIMITS.secrets.ceiling)),
  max_machines: Schema.optionalKey(intBetween(1, RUN_LIMITS.machines.ceiling)),
})

export const EngineName = Schema.Literals(["go", "blood"])
export const KeyEngine = Schema.Struct({ engine: EngineName })

export const TargetHost = Schema.Struct({ host: text(253).check(Schema.isMinLength(1)) })
export const SetTargetLimit = Schema.Struct({
  ...TargetHost.fields,
  max_request_rate: intBetween(1, 1_000_000),
  expires_at: text(40).check(
    Schema.makeFilter((value) => isIsoTimeWithZone(value) || "expires_at is an ISO 8601 time with a time zone."),
  ),
  note: Schema.optionalKey(text(400)),
})

export const UpdateKeyHosts = Schema.Struct({
  add: Schema.optionalKey(Hosts),
  remove: Schema.optionalKey(Hosts),
  hosts: Schema.optionalKey(Hosts),
})

const EMAIL_PATTERN = /^[^\s@]+@[^\s@]+\.[^\s@]+$/u

/** Инвайт — одному человеку (#256): ключ по нему получает только вошедший с этой почтой. */
export const CreateInvite = Schema.Struct({
  label,
  email: text(254).check(
    Schema.makeFilter((value) => EMAIL_PATTERN.test(value.trim()) || "Enter a valid email address."),
  ),
  ...keyRates,
  max_concurrent_runs: keyOptions.max_concurrent_runs,
  credits,
  max_uses: intBetween(1, 1_000),
  expires_in_days: Schema.optionalKey(intBetween(1, 365)),
})

export const Credit = Schema.Struct({
  amount: credits,
  kind: GrantKind,
  ref: text(128).check(Schema.isMinLength(1)),
  note: Schema.optionalKey(text(512)),
})

/** Операторский выпуск придержанного возврата: без суммы, её знает модель прогона. */
export const RunRefund = Schema.Struct({})

/** Компенсация за закрытый прогон: часть списанного или всё, по основанию `ref` — одно основание компенсирует один раз. */
export const RunCompensation = Schema.Struct({
  amount: credits,
  ref: text(128).check(Schema.isMinLength(1)),
  reason: text(500).check(Schema.isMinLength(1)),
})

/** Заявка на пробный ключ с лендинга capacitylab.dev (POST /access-requests). */
export const SubmitAccessRequest = Schema.Struct({
  email: text(254).check(
    Schema.makeFilter((value) => EMAIL_PATTERN.test(value.trim()) || "Enter a valid email address."),
  ),
  note: Schema.optionalKey(text(500)),
  source: Schema.optionalKey(text(200)),
  /** Скрытое поле-приманка от ботов: у живого браузера всегда пустое. */
  website: Schema.optionalKey(text(200)),
})

export const HandleAccessRequest = Schema.Struct({
  /** Без статуса заявка становится `handled`. */
  status: Schema.Literals(["open", "handled"]).pipe(Schema.withDecodingDefaultKey(Effect.succeed("handled" as const))),
  operator_note: Schema.optionalKey(text(500)),
})

export const MAX_WINDOWS = 8

/** Адрес извещений об исходе (PUT /me/webhook). */
export const WebhookInput = Schema.Struct({ url: Schema.String.check(Schema.isMaxLength(2048)) })

export const MAX_NOTIFICATIONS = 20
export const NOTIFICATION_EVENTS = ["started", "pass", "fail", "not_delivered", "aborted"] as const
const hostName = Schema.String.check(Schema.isMinLength(1), Schema.isMaxLength(253))
/** Подписка на исходы прогонов (POST /notifications). Без `events` — все исходы, кроме `pass` и `started`. */
export const NotificationInput = Schema.Struct({
  kind: Schema.Literals(["webhook", "slack", "teams", "discord", "email"]),
  url: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(2048))),
  to: Schema.optionalKey(Schema.Array(Schema.String.check(Schema.isMaxLength(254))).check(Schema.isMaxLength(10))),
  events: Schema.optionalKey(
    Schema.Array(Schema.Literals(NOTIFICATION_EVENTS)).check(Schema.isMinLength(1), Schema.isMaxLength(5)),
  ),
  tags: Schema.optionalKey(
    Schema.Array(Schema.String.check(Schema.isPattern(TAG_PATTERN))).check(Schema.isMaxLength(MAX_TAGS)),
  ),
  hosts: Schema.optionalKey(Schema.Array(hostName).check(Schema.isMaxLength(20))),
  template: Schema.optionalKey(Schema.String.check(Schema.isMaxLength(4096))),
})
export type NotificationInput = typeof NotificationInput.Type

export const MAX_SUITE_RUNS = 20
const suiteName = text(80).check(Schema.isMinLength(1))
/** Набор прогонов (POST /suites): готовые планы, порядок и согласие на сумму. */
export const SuiteRequest = Schema.Struct({
  suite: suiteName,
  order: Schema.Literals(["sequential", "parallel"]),
  on_fail: Schema.Literals(["stop", "continue"]),
  allow_overlap: Schema.optionalKey(Schema.Boolean),
  max_price_credits: Schema.optionalKey(Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))),
  runs: Schema.Array(
    Schema.Struct({
      name: suiteName,
      /** false — провал условий этого прогона на набор не влияет. */
      gate: Schema.optionalKey(Schema.Boolean),
      request: RunRequest,
    }),
  ).check(
    Schema.isMinLength(1),
    Schema.isMaxLength(MAX_SUITE_RUNS),
    Schema.makeFilter(
      (rows) => new Set(rows.map((row) => row.name)).size === rows.length || "The names of the runs must differ.",
    ),
  ),
})
export type SuiteRequest = typeof SuiteRequest.Type

/** Часовой пояс окон, если его не передали. */
export const DEFAULT_WINDOW_TZ = "UTC"

/** Окна тестирования хоста (PUT /me/windows/:host): дни недели, время с и до, часовой пояс IANA. */
export const WindowInput = Schema.Struct({
  tz: Schema.String.check(Schema.isMaxLength(64)).pipe(
    Schema.withDecodingDefaultKey(Effect.succeed(DEFAULT_WINDOW_TZ)),
  ),
  windows: Schema.Array(
    Schema.Struct({
      days: Schema.String.check(Schema.isMaxLength(64)),
      from: Schema.String.check(Schema.isMaxLength(5)),
      to: Schema.String.check(Schema.isMaxLength(5)),
    }),
  ).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_WINDOWS)),
})
