// Схема D1 (SQLite) — единственный источник истины для таблиц и миграций Drizzle.
// Триггеры append-only на ledger живут в custom-миграции migrations/0001_ledger_append_only.sql.
import { sql } from "drizzle-orm"
import {
  check,
  index,
  integer,
  primaryKey,
  real,
  sqliteTable,
  text,
  unique,
  uniqueIndex,
} from "drizzle-orm/sqlite-core"
import type { EmailKey, InviteId, InviteKey } from "../../shared/credits"

/**
 * Счёт клиента: баланс, прогоны, расписания, окна, базы, хосты и пределы (исторически — «ключ»).
 * Секреты — в access_keys. `key_hash` остаётся до второго выпуска scoped-keys (задача 10): его читает
 * прежний Worker, пока выкатывается новый, поэтому новый код пишет хэш ключа main и сюда.
 */
export const keys = sqliteTable("keys", {
  id: text("id").primaryKey(),
  label: text("label").notNull(),
  allowedHosts: text("allowed_hosts").notNull(), // JSON-массив "host" или "host:port"
  maxRps: integer("max_rps").notNull(),
  maxDurationS: integer("max_duration_s").notNull(),
  maxConcurrentRuns: integer("max_concurrent_runs").notNull().default(5),
  staticEgress: integer("static_egress", { mode: "boolean" }).notNull().default(false),
  privateReports: integer("private_reports", { mode: "boolean" }).notNull().default(false),
  // Пределы одного прогона ключа; умолчания и потолки — RUN_LIMITS в shared/run-limits.ts.
  maxRequestBytes: integer("max_request_bytes").notNull().default(2_097_152),
  maxWorkflows: integer("max_workflows").notNull().default(32),
  maxSecrets: integer("max_secrets").notNull().default(16),
  maxMachines: integer("max_machines").notNull().default(8),
  createdAt: integer("created_at").notNull(), // мс с эпохи, как и все времена ниже
  revokedAt: integer("revoked_at"),
  clerkUserId: text("clerk_user_id").unique(), // auth_users.id того, кто видит этот счёт в кабинете; имя колонки прежнее
  email: text("email"), // почта входа в день открытия счёта: снимок, входа не решает
  firstUsedAt: integer("first_used_at"), // первый запрос с ключом: шаг «Подключение» пути кабинета
  keyHint: text("key_hint"), // последние 4 символа секрета для маски cl_••••<hint>; пишется при выдаче и перевыпуске
  lastPlanDigest: text("last_plan_digest"), // последний предпросмотр плана (scenario-funnel): «Недавние» и шаг «План»
  lastPlanAt: integer("last_plan_at"),
  /** Клиент удалил аккаунт (или последняя попытка cron); стирается, когда удалены все его данные (`purgeAccounts`). */
  deleteRequestedAt: integer("delete_requested_at"),
})

/**
 * Ключ доступа `cl_…` счёта: права, срок, отзыв. Секрет не хранится —
 * только SHA-256 и подсказка из последних 4 символов. Ключ main выпущен вместе со счётом.
 */
export const accessKeys = sqliteTable(
  "access_keys",
  {
    id: text("id").primaryKey(), // ak_…
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    keyHash: text("key_hash").notNull().unique(),
    keyHint: text("key_hint"),
    label: text("label").notNull(),
    scopes: text("scopes").notNull(), // JSON-массив прав (shared/scopes.ts)
    isMain: integer("is_main", { mode: "boolean" }).notNull().default(false),
    expiresAt: integer("expires_at"),
    revokedAt: integer("revoked_at"),
    lastUsedAt: integer("last_used_at"),
    createdBy: text("created_by"), // ak_… выпустившего ключа; null — оператор, инвайт или кабинет
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("access_keys_key").on(table.keyId),
    uniqueIndex("access_keys_main").on(table.keyId).where(sql`${table.isMain} = 1`),
  ],
)

/**
 * Пределы ключа доступа, которые ставит человек (6.20): NULL — предел счёта. Кредиты прогона, дня и месяца UTC держит
 * модель счёта, частоту и хосты — edge. Нет строки — нет пределов. Внешнего ключа нет: строка пишется раньше ключа.
 */
export const keyLimits = sqliteTable("key_limits", {
  accessKeyId: text("access_key_id").primaryKey(),
  maxRunCredits: integer("max_run_credits"),
  maxDayCredits: integer("max_day_credits"),
  maxMonthCredits: integer("max_month_credits"),
  maxRps: integer("max_rps"),
  allowedHosts: text("allowed_hosts"), // JSON-массив имён или `*.имя`
})

export type KeyLimitsRow = typeof keyLimits.$inferSelect

/** Выбор движка на ключ, пока их было два. Таблицу никто не читает; она остаётся, чтобы откат сервиса на прежнюю версию работал. */
export const keyEngines = sqliteTable("key_engines", {
  accessKeyId: text("access_key_id").primaryKey(),
  engine: text("engine", { enum: ["go", "blood"] }).notNull(),
  setAt: integer("set_at").notNull(),
})

export type AccessKeyRow = typeof accessKeys.$inferSelect

export const runs = sqliteTable(
  "runs",
  {
    id: text("id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    /** Ключ доступа, которым создан прогон; null — до scoped-keys. */
    accessKeyId: text("access_key_id").references(() => accessKeys.id),
    idempotencyKey: text("idempotency_key").notNull(),
    /** Нечувствительная часть описания нагрузки: url, method, rps, duration_s. */
    spec: text("spec").notNull(),
    /** SHA-256 полного RunSpec: проверяет совпадение повторов Idempotency-Key без хранения секретов. */
    specHash: text("spec_hash").notNull(),
    /** Полный RunSpec (включая headers/body). Живёт только в starting и стирается при выдаче задания или закрытии. */
    jobPayload: text("job_payload"),
    /** Заявленная пиковая частота прогона (итер/с): по ней считается сумма активного rps ключа. */
    rps: integer("rps").notNull().default(0),
    price: integer("price").notNull(),
    /** Сколько из price возвращено при закрытии (сумма строк refund журнала по этому прогону). Баланс считает журнал. */
    refunded: integer("refunded").notNull().default(0),
    /** Сколько из списанного оператор вернул компенсациями (`CompensateRun`, пишет проекция Runs). */
    compensated: integer("compensated").notNull().default(0),
    /**
     * Когда модель счёта списала цену и создала прогон (`Launching`, пишет проекция Runs). NULL — заявка: прогон
     * записан со всеми проверками, кроме баланса. Заявка держит слот, но её не видят списки, не закрывает
     * `closeRun`, а машины создаёт запрос, чей запуск модель приняла (`launch_claimed_at` — тот же момент).
     */
    chargedAt: integer("charged_at"),
    status: text("status", { enum: ["starting", "running", "done", "failed", "stopped"] }).notNull(),
    runTokenHash: text("run_token_hash").notNull(), // одноразовый токен генератора, только хэш
    machineId: text("machine_id"),
    /** Как стартовали машины прогона: warm, cold или mixed у частей. */
    launch: text("launch", { enum: ["warm", "cold", "mixed"] }),
    /**
     * Объект R2 со сводкой прогона (src/summary-store.ts); null — сводки нет.
     */
    summaryKey: text("summary_key"),
    /** Числа сводки для списков прогонов: p95 всех запросов, мс, и доля ошибок. */
    p95Ms: real("p95_ms"),
    failedRate: real("failed_rate"),
    /**
     * Денормализованные признаки сравнимости из summary/2 (компаратор истории): runFlaw === null —
     * недостатка нет.
     */
    runFlaw: text("run_flaw"),
    sloStopped: integer("slo_stopped", { mode: "boolean" }),
    unsentShare: real("unsent_share"),
    error: text("error"),
    createdAt: integer("created_at").notNull(),
    claimedAt: integer("claimed_at"), // когда генератор забрал задание
    finishedAt: integer("finished_at"),
    /** Когда клиент попросил остановить прогон движка: пока прогон идёт, API показывает его как `stopping`. */
    stopRequestedAt: integer("stop_requested_at"),
    /** Сколько начатым итерациям дали доработать после этой просьбы; null — как без срока (STOP_GRACE_MS). */
    stopGraceMs: integer("stop_grace_ms"),
    /** Когда подтвердилось уничтожение машин закрытого прогона (Fly или оператор): тогда выплачен возврат. Пишет модель `Run`. */
    machinesGoneAt: integer("machines_gone_at"),
    /** Последняя попытка уничтожить машины закрытого прогона: по ней cron чередует прогоны (`releaseMachines`). */
    releaseTriedAt: integer("release_tried_at"),
    /** Оператор узнал, что возврат придержан: обращение одно на прогон. */
    releaseAlertedAt: integer("release_alerted_at"),
    /** Когда модель запустила прогон: пишет проекция Runs. NULL — прогон старше модели. */
    launchClaimedAt: integer("launch_claimed_at"),
    /** Номер прогона внутри ключа («R7» в кабинете): max(seq)+1 той же вставкой. */
    seq: integer("seq"),
    /**
     * Признаки `spec`, по которым ищут запросы (src/run-facts.ts): пишутся той же вставкой, что и spec, а spec после
     * неё не меняется. Хосты, регионы и метки — строками в run_targets, run_regions и run_tags.
     */
    smoke: integer("smoke", { mode: "boolean" }).notNull().default(false),
    targetOrigin: text("target_origin"),
    title: text("title"),
    digest: text("digest"),
    /** Секунды машины по плану: `duration_s + overhead_s + drain_s`; по ним cron закрывает прогон без результата. */
    runSeconds: integer("run_seconds"),
    /** Начало нагрузки, epoch ms: пишется один раз, когда модель даёт старт. Setup до него не оплачивается. */
    t0Ms: integer("t0_ms"),
    /** До какого момента готовые машины ждут команду старта; NULL — не ждут или ещё не готовы. */
    armedUntil: integer("armed_until"),
    /** Прогон шёл параллельно с другим не-smoke прогоном этого ключа на тот же хост (allowOverlap). */
    overlapped: integer("overlapped", { mode: "boolean" }).notNull().default(false),
    /** `own_machine` — сводку прислал клиент со своей машины (src/local-runs.ts): машин сервиса и списания не было. */
    source: text("source", { enum: ["own_machine"] }),
    /** Имя и заметка клиента: `POST /runs` и `PATCH /runs/:id`. На сравнение и итог не влияют. */
    name: text("name"),
    note: text("note"),
    editedAt: integer("edited_at"),
    /** `--profile` из команды клиента (src/run-facts.ts): фильтр `GET /runs?profile=`. */
    profile: text("profile"),
    /** Исход закрытого прогона по его условиям (`capacitylab.verdict/1`): пишет src/outcomes.ts после закрытия. */
    outcome: text("outcome"),
    /**
     * Клиент удалил прогон: его не видит никто, кроме учёта списаний. Строка остаётся, чтобы повтор того же
     * Idempotency-Key не запустил и не списал прогон снова.
     */
    deletedAt: integer("deleted_at"),
    /** Когда стёрты объекты и описание удалённого прогона (src/run-delete.ts); NULL — доведёт cron. */
    purgedAt: integer("purged_at"),
  },
  (table) => [
    unique("runs_key_idempotency_unique").on(table.keyId, table.idempotencyKey),
    uniqueIndex("runs_key_seq").on(table.keyId, table.seq),
    index("runs_key_status").on(table.keyId, table.status),
    // Идущие прогоны всех ключей (cron, агент, занятость региона): без него — скан всей истории раз в минуту.
    index("runs_status_created").on(table.status, table.createdAt),
    // Закрытые прогоны, чьи машины Fly не подтвердил (`releaseMachines`, cron): их единицы.
    index("runs_machines_held").on(table.finishedAt).where(sql`${table.machinesGoneAt} IS NULL`),
    // Страницы `GET /runs`: по паре «время создания, id».
    index("runs_key_created").on(table.keyId, table.createdAt, table.id),
    index("runs_key_outcome").on(table.keyId, table.outcome, table.createdAt),
    index("runs_key_profile").on(table.keyId, table.profile, table.createdAt),
    index("runs_no_outcome")
      .on(table.finishedAt)
      .where(sql`${table.outcome} IS NULL AND ${table.finishedAt} IS NOT NULL`),
    index("runs_unpurged").on(table.deletedAt).where(sql`${table.deletedAt} IS NOT NULL AND ${table.purgedAt} IS NULL`),
    check("runs_price_positive", sql`${table.price} > 0`),
    check("runs_status_valid", sql`${table.status} IN ('starting', 'running', 'done', 'failed', 'stopped')`),
  ],
)

/** Место под сводку прогона на своей машине: токен на час, потрачен, когда есть прогон с этим id. */
export const localUploads = sqliteTable(
  "local_uploads",
  {
    runId: text("run_id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    accessKeyId: text("access_key_id"),
    tokenHash: text("token_hash").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("local_uploads_key").on(table.keyId, table.createdAt)],
)

/** Хосты прогона (`target_origins`, иначе `target_origin`): по ним ищется оверлап двух прогонов. */
export const runTargets = sqliteTable(
  "run_targets",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    origin: text("origin").notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.origin] })],
)

/** Регионы генераторов прогона (`region` и регионы его частей): по ним машина агента занята. */
export const runRegions = sqliteTable(
  "run_regions",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    region: text("region").notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.region] })],
)

/** Запросы/с, которые прогон пошлёт каждому хосту: сумма по идущим прогонам всех ключей не выше предела хоста. */
export const runLoad = sqliteTable(
  "run_load",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    host: text("host").notNull(),
    requestRate: integer("request_rate").notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.host] }), index("run_load_host").on(table.host)],
)

/** Предел хоста, согласованный с владельцем (src/target-limits.ts): пишет только оператор, срок обязателен. */
export const targetLimits = sqliteTable(
  "target_limits",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    host: text("host").notNull(),
    maxRequestRate: integer("max_request_rate").notNull(),
    expiresAt: integer("expires_at").notNull(),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.keyId, table.host] })],
)
export type TargetLimitRow = typeof targetLimits.$inferSelect

/** Метки прогона: фильтр и подсказки кабинета и `GET /runs?tag=`. */
export const runTags = sqliteTable(
  "run_tags",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    tag: text("tag").notNull(),
  },
  (table) => [primaryKey({ columns: [table.runId, table.tag] })],
)

/** Отметки клиента на оси нагрузки: «перезапустили базу» на +06:30. */
export const runMarks = sqliteTable(
  "run_marks",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    atMs: integer("at_ms").notNull(),
    text: text("text").notNull(),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [index("run_marks_run").on(table.runId, table.atMs)],
)

/** Показатели серверов клиента за время прогона (src/server-metrics.ts); `source` с секретами стирает последний забор. */
export const runServerMetrics = sqliteTable(
  "run_server_metrics",
  {
    runId: text("run_id")
      .primaryKey()
      .references(() => runs.id),
    source: text("source"),
    attempts: integer("attempts").notNull(),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    result: text("result"),
  },
  (table) => [index("run_server_metrics_due").on(table.nextAttemptAt)],
)

/** Журнал баланса: только дописывание (триггеры против UPDATE/DELETE). Баланс = SUM(amount). */
export const ledger = sqliteTable(
  "ledger",
  {
    id: integer("id").primaryKey({ autoIncrement: true }),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    amount: integer("amount").notNull(),
    kind: text("kind", { enum: ["grant", "charge", "refund", "compensation"] }).notNull(),
    ref: text("ref").notNull(), // основание; повтор с тем же ref не начисляет дважды
    runId: text("run_id"),
    note: text("note"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    unique("ledger_key_ref_unique").on(table.keyId, table.ref),
    // Возврат прогона ищут без ключа (`refundRefOf`, `refundRowOf`): прогон могли перенести на другой.
    index("ledger_ref").on(table.ref),
    index("ledger_run").on(table.runId),
    check("ledger_amount_nonzero", sql`${table.amount} <> 0`),
    check("ledger_kind_valid", sql`${table.kind} IN ('grant', 'charge', 'refund', 'compensation')`),
  ],
)

/**
 * Часть прогона из нескольких генераторов: машина в своём регионе со своей долей плана. У прогона
 * с одной машиной частей нет: он живёт в `runs` как раньше.
 *   starting ─(забрала задание)─▶ ready ─(общий старт разрешён)─▶ running ─(результат)─▶ done
 *                                                                    └─(не прислала)─▶ lost
 */
export const runParts = sqliteTable(
  "run_parts",
  {
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    part: integer("part").notNull(), // номер части в порядке запроса, с нуля
    region: text("region").notNull(),
    weight: integer("weight").notNull(),
    /** Доля плана: `executionSegment` этой машины. */
    segment: text("segment").notNull(),
    tokenHash: text("token_hash").notNull(), // одноразовый токен этой машины, только хэш
    /** Ставка машины части, кредитов за минуту, и её цена: списание считается по части. */
    creditsPerMinute: integer("credits_per_minute").notNull(),
    price: integer("price").notNull(),
    status: text("status", { enum: ["starting", "ready", "running", "done", "lost"] }).notNull(),
    machineId: text("machine_id"),
    claimedAt: integer("claimed_at"), // когда машина забрала задание
    finishedAt: integer("finished_at"), // когда прислала результат или была закрыта
    /** Объект R2 со сводкой этой машины (src/summary-store.ts): нужен до закрытия прогона, хранится 30 дней. */
    summaryKey: text("summary_key"),
    /** Код выхода генератора этой машины и его последняя ошибка: по ним прогон отличает остановку от обрыва. */
    exitCode: integer("exit_code"),
    exitReason: text("exit_reason"),
  },
  (table) => [
    primaryKey({ columns: [table.runId, table.part] }),
    uniqueIndex("run_parts_token_unique").on(table.tokenHash),
    check("run_parts_status_valid", sql`${table.status} IN ('starting', 'ready', 'running', 'done', 'lost')`),
  ],
)
export type RunPartRow = typeof runParts.$inferSelect

export type KeyRow = typeof keys.$inferSelect
export type RunRow = typeof runs.$inferSelect
/** Непубличная инвайт-ссылка для знакомых: секрет хранится только SHA-256, выдаёт ключи до maxUses. */
export const invites = sqliteTable(
  "invites",
  {
    id: text("id").$type<InviteId>().primaryKey(),
    tokenHash: text("token_hash").$type<InviteKey>().notNull().unique(),
    label: text("label").notNull(),
    maxRps: integer("max_rps").notNull(),
    maxDurationS: integer("max_duration_s").notNull(),
    maxConcurrentRuns: integer("max_concurrent_runs").notNull().default(5),
    credits: integer("credits").notNull(),
    maxUses: integer("max_uses").notNull(),
    usedCount: integer("used_count").notNull().default(0),
    expiresAt: integer("expires_at"),
    revokedAt: integer("revoked_at"),
    createdAt: integer("created_at").notNull(),
    /** SHA-256 of the email the invite is for (`InviteBound`, #256); `null` — anyone with the link. */
    emailKey: text("email_key").$type<EmailKey>(),
  },
  (table) => [
    check("invites_max_uses_positive", sql`${table.maxUses} > 0`),
    check("invites_used_within_max", sql`${table.usedCount} >= 0 AND ${table.usedCount} <= ${table.maxUses}`),
  ],
)

export type InviteRow = typeof invites.$inferSelect

/**
 * Обращение по ключу: что пошло не так у агента клиента (`agent`) или обрыв прогона, о котором
 * сообщил сам генератор (`generator`). Оператор отвечает и меняет статус.
 */
export const feedback = sqliteTable(
  "feedback",
  {
    id: text("id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    runId: text("run_id"),
    source: text("source", { enum: ["agent", "generator"] }).notNull(),
    message: text("message").notNull(),
    status: text("status", { enum: ["open", "answered", "closed"] }).notNull(),
    reply: text("reply"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    index("feedback_key_created").on(table.keyId, table.createdAt),
    index("feedback_status_created").on(table.status, table.createdAt),
    check("feedback_source_valid", sql`${table.source} IN ('agent', 'generator')`),
    check("feedback_status_valid", sql`${table.status} IN ('open', 'answered', 'closed')`),
  ],
)

export type FeedbackRow = typeof feedback.$inferSelect

/**
 * Закреплённая база сравнения: с этим прогоном сравниваются следующие прогоны ключа на тот же
 * адрес (`target` — отсортированные origin через пробел), пока не закрепят другой. Релизный гейт
 * в CI закрепляет последний принятый релиз, чтобы медленные релизы не становились базой.
 */
export const baselines = sqliteTable(
  "baselines",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    target: text("target").notNull(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    pinnedAt: integer("pinned_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.keyId, table.target] })],
)

/**
 * Окна тестирования хоста по ключу: когда на него можно давать нагрузку. `windows` — JSON
 * `[{days: [0..6], from, to}]` (минуты суток в часовом поясе `tz`); нет строки — ограничений нет.
 */
export const testWindows = sqliteTable(
  "test_windows",
  {
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    host: text("host").notNull(),
    tz: text("tz").notNull(),
    windows: text("windows").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [primaryKey({ columns: [table.keyId, table.host] })],
)

export type TestWindowRow = typeof testWindows.$inferSelect

/**
 * Задание агенту региона без Fly (AGENT_REGIONS): одна часть прогона ждёт, пока агент её заберёт.
 * `run_token` живёт до выдачи агенту (или до конца прогона) и стирается: дальше генератор держит его сам.
 */
export const agentJobs = sqliteTable(
  "agent_jobs",
  {
    id: text("id").primaryKey(),
    runId: text("run_id")
      .notNull()
      .references(() => runs.id),
    region: text("region").notNull(),
    jobUrl: text("job_url").notNull(),
    resultUrl: text("result_url").notNull(),
    runToken: text("run_token"),
    maxSeconds: integer("max_seconds").notNull(),
    status: text("status", { enum: ["queued", "running", "finished", "expired"] }).notNull(),
    stopRequested: integer("stop_requested", { mode: "boolean" }).notNull().default(false),
    agentId: text("agent_id"),
    createdAt: integer("created_at").notNull(),
    claimedAt: integer("claimed_at"),
  },
  (table) => [
    index("agent_jobs_status_region").on(table.status, table.region),
    index("agent_jobs_run").on(table.runId),
    check("agent_jobs_status_valid", sql`${table.status} IN ('queued', 'running', 'finished', 'expired')`),
  ],
)

/**
 * Отложенный прогон: запрос POST /runs, который cron выполнит в `start_at` (src/schedules.ts).
 * `request` (с секретами) живёт до запуска, отказа или отмены и стирается.
 */
export const scheduledRuns = sqliteTable(
  "scheduled_runs",
  {
    id: text("id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    /** Ключ доступа, которым поставлен запуск; шаги программы наследуют его. */
    accessKeyId: text("access_key_id").references(() => accessKeys.id),
    idempotencyKey: text("idempotency_key").notNull(),
    specHash: text("spec_hash").notNull(),
    request: text("request"),
    origin: text("origin").notNull(),
    startAt: integer("start_at").notNull(),
    deadline: integer("deadline").notNull(),
    status: text("status", { enum: ["scheduled", "launching", "started", "failed", "cancelled"] }).notNull(),
    runId: text("run_id"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    /** Шаг программы (src/program.ts): search → confirm → soak; null — одиночное расписание. */
    step: text("step"),
    /** Оставшиеся шаги программы: шаблоны запросов (с секретами) и доля предела; стирается в конце. */
    program: text("program"),
    /** Расписание следующего шага, когда этот закончился и программа пошла дальше. */
    nextId: text("next_id"),
    /** Неделя расписания (schedule-timeline): сколько держит окно (прогон с запуском и завершением) и сам прогон, мс. */
    windowMs: integer("window_ms"),
    runMs: integer("run_ms"),
    /** Хосты целей прогона (JSON-массив): события недели по хостам и конфликты окон. */
    hosts: text("hosts"),
    createdAt: integer("created_at").notNull(),
    updatedAt: integer("updated_at").notNull(),
  },
  (table) => [
    uniqueIndex("scheduled_runs_key_idempotency").on(table.keyId, table.idempotencyKey),
    index("scheduled_runs_status_start").on(table.status, table.startAt),
    check(
      "scheduled_runs_status_valid",
      sql`${table.status} IN ('scheduled', 'launching', 'started', 'failed', 'cancelled')`,
    ),
  ],
)

export type ScheduledRunRow = typeof scheduledRuns.$inferSelect

/**
 * Заявка на пробный ключ с сайта capacitylab.dev (POST /access-requests).
 * Оператор просматривает открытые заявки через `op requests` и высылает инвайт-ссылку вручную.
 */
export const accessRequests = sqliteTable(
  "access_requests",
  {
    id: text("id").primaryKey(),
    email: text("email").notNull(),
    note: text("note"),
    source: text("source"),
    status: text("status", { enum: ["open", "handled"] }).notNull(),
    operatorNote: text("operator_note"),
    createdAt: integer("created_at").notNull(),
    handledAt: integer("handled_at"),
  },
  (table) => [
    index("access_requests_status_created").on(table.status, table.createdAt),
    index("access_requests_email_status").on(table.email, table.status),
    check("access_requests_status_valid", sql`${table.status} IN ('open', 'handled')`),
  ],
)

export type AccessRequestRow = typeof accessRequests.$inferSelect

/**
 * Вход CLI через подтверждение в кабинете. `id` — SHA-256 `device_code`
 * (сам код у CLI), `user_code` — то, что видит владелец. Ключ выпускается при опросе после Allow,
 * секрет здесь не хранится. Переходы условные: pending → approved|denied, approved → issued.
 */
export const cliLogins = sqliteTable(
  "cli_logins",
  {
    id: text("id").primaryKey(),
    userCode: text("user_code").notNull(),
    status: text("status", { enum: ["pending", "approved", "denied", "issued"] }).notNull(),
    label: text("label").notNull(),
    scopes: text("scopes").notNull(), // JSON-массив прав
    ttlDays: integer("ttl_days").notNull(),
    accountId: text("account_id"), // keys.id подтвердившего
    ip: text("ip").notNull(),
    lastPollAt: integer("last_poll_at"),
    createdAt: integer("created_at").notNull(),
    expiresAt: integer("expires_at").notNull(),
  },
  (table) => [
    index("cli_logins_user_code").on(table.userCode),
    index("cli_logins_ip_status").on(table.ip, table.status),
    index("cli_logins_expires").on(table.expiresAt),
    check("cli_logins_status_valid", sql`${table.status} IN ('pending', 'approved', 'denied', 'issued')`),
  ],
)

export type CliLoginRow = typeof cliLogins.$inferSelect

/**
 * Публичная ссылка на один прогон без аккаунта: ровно одна активная ссылка на прогон.
 * Отзыв — DELETE, замена — INSERT … ON CONFLICT(run_id) DO UPDATE; удаление аккаунта чистит перед runs.
 */
export const runShares = sqliteTable("run_shares", {
  runId: text("run_id")
    .primaryKey()
    .references(() => runs.id),
  token: text("token").notNull().unique(),
  createdAt: integer("created_at").notNull(),
  /** Показывать по ссылке имя, заметку и отметки: только если владелец включил это сам. */
  notes: integer("notes", { mode: "boolean" }).notNull().default(false),
})

/**
 * Тёплый пул Fly: созданные, но не запускавшиеся машины генератора.
 * Готова — когда Fly показал `stopped` (`ready_at`); занята прогоном навсегда (`run_id`). Удаляет машину
 * только тот, кто изъял её строку (`DELETE … WHERE run_id IS NULL RETURNING`).
 */
export const warmMachines = sqliteTable("warm_machines", {
  machineId: text("machine_id").primaryKey(),
  region: text("region").notNull(),
  size: text("size").notNull(),
  image: text("image").notNull(),
  version: text("version"),
  createdAt: integer("created_at").notNull(),
  readyAt: integer("ready_at"),
  runId: text("run_id"),
  takenAt: integer("taken_at"),
  /** Тёплый старт не удался (отказ или машина осталась stopped): после трёх подряд пул не пополняется. */
  failedAt: integer("failed_at"),
})

/** Времена Better Auth — `Date`; в D1 — мс с эпохи, как все остальные. */
const instant = (name: string) => integer(name, { mode: "timestamp_ms" })

/**
 * Вход: таблицы Better Auth, которые он читает и пишет через `drizzleAdapter`. Человек — это
 * `id`, и `keys.clerk_user_id` хранит его; почта всегда доказана. Имя, картинка, токены Google, IP и user-agent
 * всегда пусты: колонок требует библиотека.
 */
export const authUsers = sqliteTable("auth_users", {
  id: text("id").primaryKey(), // user_ + 32 hex, у перенесённых — прежний id
  name: text("name").notNull(),
  email: text("email").notNull().unique(), // нижний регистр (src/sign-in/email.ts)
  emailVerified: integer("email_verified", { mode: "boolean" }).notNull(),
  image: text("image"),
  createdAt: instant("created_at").notNull(),
  updatedAt: instant("updated_at").notNull(),
  /** Человек удаляет аккаунт: cron удалит его, когда на него не ссылается ни один счёт. Новый вход снимает отметку. */
  deleteRequestedAt: integer("delete_requested_at"),
})

export type AuthUserRow = typeof authUsers.$inferSelect

export const authSessions = sqliteTable(
  "auth_sessions",
  {
    id: text("id").primaryKey(),
    token: text("token").notNull().unique(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    expiresAt: instant("expires_at").notNull(),
    ipAddress: text("ip_address"),
    userAgent: text("user_agent"),
    createdAt: instant("created_at").notNull(),
    updatedAt: instant("updated_at").notNull(),
  },
  (table) => [index("auth_sessions_user").on(table.userId), index("auth_sessions_expires").on(table.expiresAt)],
)

/** Привязка Google: его id пользователя (`sub`) — один на человека. */
export const authAccounts = sqliteTable(
  "auth_accounts",
  {
    id: text("id").primaryKey(),
    accountId: text("account_id").notNull(),
    providerId: text("provider_id").notNull(),
    userId: text("user_id")
      .notNull()
      .references(() => authUsers.id, { onDelete: "cascade" }),
    accessToken: text("access_token"),
    refreshToken: text("refresh_token"),
    idToken: text("id_token"),
    accessTokenExpiresAt: instant("access_token_expires_at"),
    refreshTokenExpiresAt: instant("refresh_token_expires_at"),
    scope: text("scope"),
    password: text("password"),
    createdAt: instant("created_at").notNull(),
    updatedAt: instant("updated_at").notNull(),
  },
  (table) => [
    unique("auth_accounts_provider_account").on(table.providerId, table.accountId),
    index("auth_accounts_user").on(table.userId),
  ],
)

/** Коды из писем (зашифрованы) и state входа через Google. */
export const authVerifications = sqliteTable(
  "auth_verifications",
  {
    id: text("id").primaryKey(),
    identifier: text("identifier").notNull(),
    value: text("value").notNull(),
    expiresAt: instant("expires_at").notNull(),
    createdAt: instant("created_at").notNull(),
    updatedAt: instant("updated_at").notNull(),
  },
  (table) => [
    index("auth_verifications_identifier").on(table.identifier),
    index("auth_verifications_expires").on(table.expiresAt),
  ],
)

/** Сколько кодов выпущено за окно: `key` — предел и SHA-256 почты или IP, у общего предела — `all`. */
export const authCodeLimits = sqliteTable(
  "auth_code_limits",
  {
    key: text("key").notNull(),
    windowStart: integer("window_start").notNull(), // начало часа или суток UTC, мс
    count: integer("count").notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.key, table.windowStart] }),
    index("auth_code_limits_window").on(table.windowStart),
  ],
)

/** Адрес извещений счёта (src/webhooks.ts). `id` меняется с каждым новым адресом: из него выводится секрет подписи. */
export const webhooks = sqliteTable("webhooks", {
  keyId: text("key_id")
    .primaryKey()
    .references(() => keys.id),
  id: text("id").notNull(),
  url: text("url").notNull(),
  createdAt: integer("created_at").notNull(),
  disabledAt: integer("disabled_at"), // получатель ответил 410
})

/** Набор прогонов (src/suites.ts): порядок, правило после провала и код худшего прогона. */
export const suites = sqliteTable(
  "suites",
  {
    id: text("id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    /** Ключ доступа, которым поставлен набор: его годность проверяет запуск каждого прогона. */
    accessKeyId: text("access_key_id").references(() => accessKeys.id),
    idempotencyKey: text("idempotency_key").notNull(),
    specHash: text("spec_hash").notNull(),
    name: text("name").notNull(),
    order: text("run_order", { enum: ["sequential", "parallel"] }).notNull(),
    onFail: text("on_fail", { enum: ["stop", "continue"] }).notNull(),
    origin: text("origin").notNull(),
    price: integer("price").notNull(),
    createdAt: integer("created_at").notNull(),
    /** Человек остановил набор: новые прогоны не ставятся. */
    stoppedAt: integer("stopped_at"),
    finishedAt: integer("finished_at"),
    exitCode: integer("exit_code"),
    checkedAt: integer("checked_at").notNull(),
  },
  (table) => [
    uniqueIndex("suites_key_idempotency").on(table.keyId, table.idempotencyKey),
    index("suites_open").on(table.finishedAt, table.checkedAt),
  ],
)

/** Прогон набора: ждёт, пока нет `schedule_id`; кончился — есть `ended_at`. Запрос с секретами стирается, когда уходит в расписание. */
export const suiteRuns = sqliteTable(
  "suite_runs",
  {
    suiteId: text("suite_id")
      .notNull()
      .references(() => suites.id),
    position: integer("position").notNull(),
    name: text("name").notNull(),
    gate: integer("gate", { mode: "boolean" }).notNull(),
    price: integer("price").notNull(),
    request: text("request"),
    windowMs: integer("window_ms").notNull(),
    runMs: integer("run_ms").notNull(),
    origins: text("origins").notNull(),
    scheduleId: text("schedule_id"),
    outcome: text("outcome"),
    exitCode: integer("exit_code"),
    errorCode: text("error_code"),
    errorMessage: text("error_message"),
    endedAt: integer("ended_at"),
  },
  (table) => [
    primaryKey({ columns: [table.suiteId, table.position] }),
    index("suite_runs_schedule").on(table.scheduleId),
  ],
)

/** Подписки на извещения (src/notifications.ts), до 20 на счёт; адрес — секрет и наружу целиком не отдаётся. */
export const notifications = sqliteTable(
  "notifications",
  {
    id: text("id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    kind: text("kind", { enum: ["webhook", "slack", "teams", "discord"] }).notNull(),
    url: text("url").notNull(),
    /** Списки JSON; пустые `tags` и `hosts` — любой прогон. */
    events: text("events").notNull(),
    tags: text("tags").notNull(),
    hosts: text("hosts").notNull(),
    template: text("template"),
    /** Неудачных попыток подряд: на двадцатой подписка выключается. */
    failures: integer("failures").notNull(),
    createdAt: integer("created_at").notNull(),
    disabledAt: integer("disabled_at"),
  },
  (table) => [
    index("notifications_key").on(table.keyId, table.createdAt),
    check("notifications_kind_valid", sql`${table.kind} IN ('webhook', 'slack', 'teams', 'discord')`),
  ],
)

/**
 * Доставки извещений. `run_id` пуст у проверочной; у прогона на адрес счёта доставка одна: её id — `dlv_<run_id>`, у
 * подписки — `dlv_<подписка>_<прогон>_<событие>`.
 */
export const webhookDeliveries = sqliteTable(
  "webhook_deliveries",
  {
    id: text("id").primaryKey(),
    keyId: text("key_id")
      .notNull()
      .references(() => keys.id),
    runId: text("run_id"),
    suiteId: text("suite_id"),
    /** Подписка и её событие; пусто — адрес счёта. */
    notificationId: text("notification_id"),
    event: text("event"),
    status: text("status", { enum: ["pending", "delivered", "failed"] }).notNull(),
    attempts: integer("attempts").notNull(),
    nextAttemptAt: integer("next_attempt_at").notNull(),
    lastStatus: integer("last_status"),
    lastError: text("last_error"),
    lastAttemptAt: integer("last_attempt_at"),
    createdAt: integer("created_at").notNull(),
  },
  (table) => [
    index("webhook_deliveries_run").on(table.runId),
    index("webhook_deliveries_due").on(table.status, table.nextAttemptAt),
    index("webhook_deliveries_key").on(table.keyId, table.createdAt),
    check("webhook_deliveries_status_valid", sql`${table.status} IN ('pending', 'delivered', 'failed')`),
  ],
)
