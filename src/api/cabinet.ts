// Страницы кабинета `/account*`: вход по cookie сессии, HTML с сервера.
import { renderServerMetrics } from "../../shared/analysis/views/server-metrics"
import { loadAxisOf, serverMetricsOf } from "../server-metrics"
import { segmentDataOf } from "../../shared/analysis/segment"
import { tapeOf } from "../journal-store"
import type { RunJournal } from "../../shared/analysis/run-journal"
import type { TimesView } from "../../shared/analysis/views/percentile-table"
import { and, count, desc, eq, inArray, isNotNull, lte, min, sql, isNull } from "drizzle-orm"
import { QueryBuilder } from "drizzle-orm/sqlite-core"
import { accessKeys, chargedRun, keys, ledger, runShares, runs, runTags, scheduledRuns } from "../db"
import { taggedWith } from "../run-facts"
import { HttpError, sha256Hex } from "../http"
import { CreditsUnavailable } from "../../shared/credits"
import { afterCursor, balanceOf, cursorOf, parseCursor, type RunCursor } from "../runs"
import { annotated, type AnnotatedRun } from "../run-notes"
import { enableShare, findSharedRun, revokeShare, sharedRunIds, shareOfRun, shareUrls } from "../share"
import { htmlHeaders, SHARED_SSE_HEADERS, sharedHeaders } from "../ui/headers"
import { langOf, langOfAccept, t, type Lang } from "../ui/i18n"
import { plansPage, refusalPage, revokedPage, type ConnectState } from "../ui/plans"
import { ownRun, requireCabinetKey, requirePerson, requireSameOrigin, type CabinetKey, type Deps } from "./context"
import { checkoutUrl, polarOf, polarOff } from "../polar"
import { accountOf, claimInvite } from "./claim"
import { guestSecretOf } from "../guest"
import { eraseSession, returnCookie, toSignIn } from "../sign-in/person"
import { signInResponse } from "../sign-in/routes"
import { connectedFragments } from "../ui/connect"
import { searchPage, type SearchRow } from "../ui/runs"
import { likePattern, runQueryOf } from "../../shared/views/search"
import type { Db, RunRow } from "../db"
import {
  colorOf,
  OPERATION_GREY,
  OPERATION_PALETTE,
  RATE_UNITS,
  rateUnitOf,
  scenarioOf,
  usd,
  type RateUnit,
} from "../../shared/views/units"
import {
  deletedPage,
  settingsPage,
  SETTINGS_TABS,
  type Display,
  type SettingsTab,
  type SettingsView,
} from "../ui/settings"
import { deleteAccount } from "./key-actions"
import { issuingSecret } from "./account-model"
import {
  accessKeysOf,
  issueAccessKey,
  ownAccessKey,
  presentKey,
  revokeAccessKey,
  rotateAccessKey,
  setKeyLimits,
} from "./access-keys"
import { type KeyLimits, keyLimitsOf } from "../key-limits"
import { checkKeyRequest } from "../access"
import { Result } from "effect"
import { insightsOf, liveHintOf } from "../../shared/analysis/views/insights"
import { runComparisonOf } from "../../shared/analysis/views/diff"
import { formatDay, zoneOf } from "../../shared/views/time"
import { planLoadOf, scenarioGraphOf, type ScenarioPlan } from "../../shared/views/scenario"
import { workflowColor } from "../ui/scenario"
import { PLAN_DIGEST, planModelKey, type PlanModel } from "../plans"
import { planLabelOf, planPage, type PlanView } from "../ui/plan-view"
import { planPrompt, type SmokeRef } from "../ui/connect"
import { cancelScheduledOf, scheduledPageOf, scheduleFromSlot, schedulePageOf } from "./schedule-page"
import { chartViewOf, columnsOf, nestMoveRows, operationRows } from "../../shared/analysis/views/run-detail"
import { findRun, hasParts, presentRun, priceOf, specOf, stopRun } from "../runs"
import { patchElements } from "../ui/sse"
import { runSpecOf } from "../stored"
import { summaryOfRun } from "../summary-store"
import type { Summary } from "../schema"
import { reportParts } from "../../shared/analysis/report"
import { limitEstimateOf, verdictOf } from "../../shared/analysis/views/verdict"
import { liveFailureLines, type LiveStage } from "../../shared/analysis/progress"
import { liveStateOfRun, NO_LIVE } from "../coordinator"
import type { LiveState } from "../coordinator/live"
import { transactionSharesOf } from "../../shared/views/scenario"
import { analysisPage, pendingAnalysisPage, type AnalysisView } from "../ui/report"
import { journeyOf } from "../../shared/views/journey"
import { RecentItems, type NavSection, type RecentItem, type ShellView } from "../ui/nav"
import { metricChangesOf, pairSnapshot, sameTargetSql } from "../comparison"
import {
  capacityPoints,
  compareMetricOf,
  compareWarnings,
  operationChanges,
  sloLineOf,
} from "../../shared/analysis/views/compare"
import { comparePage } from "../ui/compare"
import { stageElapsed } from "../../shared/analysis/stages"
import type { StopConditions } from "../../shared/load-plan"
import { heldIsLowerBound, heldTargetRps } from "../../shared/analysis/staircase"
import type { ChartView } from "../../shared/analysis/views/run-detail"
import {
  factCurve,
  latencyCurves,
  liveCurve,
  peakOf,
  planCurve,
  runStateOf,
  stageMarks,
  stageStepMatrix,
  workflowPlans,
  type ViewPoint,
} from "../../shared/analysis/views/run"
import {
  gameLoad,
  gameReplyLines,
  liveGame,
  stageReplies,
  summaryGame,
  type GameData,
  latencyLines,
  liveDecisions,
  liveStageMarks,
  replyLines,
  summaryStageMarks,
  type StageMark,
  liveOperationRows,
  liveSeries,
  liveTps,
  loadLayers,
  loadTotal,
  OTHER_LAYER,
  searchPlan,
  summaryDecisions,
  summarySeries,
  type SeriesData,
} from "../../shared/analysis/views/series"
import { isActiveView, runBodyHtml, runPage, sharedNotFoundPage, sharedRevokedBodyHtml, type RunView } from "../ui/run"
import { accountIsFull, decideLogin, pendingLogin } from "./cli-login"
import { cliLoginPage } from "../ui/cli-login"
import { storedScopesOf } from "../access"
import type { Origins } from "../origins"

type Key = CabinetKey

const html = (body: string, status = 200, headers = htmlHeaders()) => new Response(body, { status, headers })

/** Страница прогона, с которой пришла форма; у остальных форм — кабинет. */
const runPageOf = (request: Request) =>
  /^\/account\/runs\/[\w-]+(?=\/)/.exec(new URL(request.url).pathname)?.[0] ?? "/account"

/**
 * Ключ страницы или готовый ответ: без входа GET ведёт на вход, POST — 401 со ссылкой и без действия; первый вход —
 * новый счёт и окно подключения с его ключом; отозванный счёт — страница с причиной. Остальные ошибки идут дальше.
 */
async function cabinetKey(deps: Deps["Service"], lang: Lang, returnTo?: string): Promise<Key | Response> {
  try {
    return await requireCabinetKey(deps.request, deps.db, deps.env)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 401)
      return deps.request.method === "GET"
        ? toSignIn(deps.request, deps.origins.app)
        : html(refusalPage(lang, t(lang, "sessionEnded"), returnTo ?? runPageOf(deps.request)), 401)
    if (error.code === "no_key_linked") return firstSignIn(deps, lang)
    if (error.code === "key_revoked") return html(revokedPage(lang), 403)
    throw error
  }
}

/** Первый вход человека: гостевой счёт этого браузера становится его, иначе счёт с 0 кредитов и Планы с окном подключения (ключ main — один раз). */
async function firstSignIn(deps: Deps["Service"], lang: Lang): Promise<Key | Response> {
  const person = await requirePerson(deps.request, deps.env)
  const account = await issuingSecret(
    accountOf(deps.db, deps.credits, person, deps.now, { guest: guestSecretOf(deps.request) }),
  )
  const key = await requireCabinetKey(deps.request, deps.db, deps.env)
  if (account.secret === undefined) return key
  const secret = account.secret
  const body = await plansHtml(deps, key, lang, () => ({ kind: "dialog", secret, hint: secret.slice(-4) }))
  return html(body)
}

const qb = new QueryBuilder()
/**
 * Первый запрос ключом счёта — шаг «Подключение»: самый ранний `last_used_at` его ключей доступа;
 * `keys.first_used_at` — то, что успели записать до scoped-keys (новых записей нет).
 */
const firstUsedOf = sql<number | null>`coalesce(${keys.firstUsedAt}, ${qb
  .select({ at: min(accessKeys.lastUsedAt) })
  .from(accessKeys)
  .where(eq(accessKeys.keyId, keys.id))})`
/** Хвост секрета ключа main для маски `cl_••••<hint>` в промпте подключения. */
const mainHintOf = sql<string | null>`${qb
  .select({ hint: accessKeys.keyHint })
  .from(accessKeys)
  .where(and(eq(accessKeys.keyId, keys.id), eq(accessKeys.isMain, true)))}`

/** Сколько прогонов приходит за один чанк в «Недавних» панели (первый экран + подгрузка при прокрутке). */
export const RECENT_CHUNK = 25

/** Имя, данное прогону клиентом, важнее заголовка сценария. */
const shownTitle = sql<string | null>`coalesce(${runs.name}, ${runs.title})`

async function recentRunsChunk(
  db: Deps["Service"]["db"],
  keyId: string,
  before?: RunCursor,
): Promise<{ readonly items: RecentItem[]; readonly nextCursor: string | null; readonly newestCreatedAt: number }> {
  const where =
    before === undefined
      ? and(eq(runs.keyId, keyId), chargedRun)
      : and(eq(runs.keyId, keyId), chargedRun, afterCursor(before))
  const rows = await db
    .select({
      id: runs.id,
      seq: runs.seq,
      status: runs.status,
      target: runs.targetOrigin,
      title: shownTitle,
      createdAt: runs.createdAt,
    })
    .from(runs)
    .where(where)
    .orderBy(desc(runs.createdAt), desc(runs.id))
    .limit(RECENT_CHUNK + 1)
  const hasMore = rows.length > RECENT_CHUNK
  const slice = hasMore ? rows.slice(0, RECENT_CHUNK) : rows
  const last = slice[slice.length - 1]
  return {
    items: slice.map((run) => ({
      href: `/account/runs/${encodeURIComponent(run.id)}`,
      label: `${runLabelOf(run)} · ${run.title ?? hostOf(run.target ?? "")}`,
      status: run.status,
    })),
    nextCursor: hasMore && last !== undefined ? cursorOf(last) : null,
    newestCreatedAt: slice[0]?.createdAt ?? 0,
  }
}

const hostOf = (origin: string): string => {
  try {
    return new URL(origin).host
  } catch {
    return origin
  }
}

/** Имя операции для страниц: из `operations` прогона, у прогонов без них — id (stepId). */
export const operationNamesOf = (
  ...specs: ReadonlyArray<{ operations?: ReadonlyArray<{ id: string; name: string }> }>
) => {
  const names = new Map(specs.flatMap((spec) => (spec.operations ?? []).map((op) => [op.id, op.name] as const)))
  return (id: string): string => names.get(id) ?? id
}

/** Цвет операции по палитре сценария; у прогонов без `operations` цвета нет — все были бы серыми. */
const colorField = (operation: string, scenario: ReadonlyArray<string>): { color?: string } =>
  scenario.length === 0 ? {} : { color: colorOf(operation, scenario) }

/** Номер прогона в тексте: «R7»; у прогонов без номера (части) — начало id. */
export const runLabelOf = (run: { id: string; seq: number | null }): string =>
  run.seq === null ? run.id.slice(0, 8) : `R${run.seq}`

/**
 * Каркас, запущенный до запросов самой страницы: его запросы к D1 идут вместе с ними, а не после.
 * Если страница ответит раньше (404, отказ), отказ каркаса не всплывает необработанным.
 */
export function shellEarly(
  db: Deps["Service"]["db"],
  request: Request,
  key: Key,
  section: NavSection,
): Promise<ShellView> {
  const shell = shellOf(db, request, key, section)
  shell.catch(() => undefined)
  return shell
}

/** Каркас вокруг страницы: «Недавние», число запланированных, почта аккаунта и путь до первого прогона. */
export async function shellOf(
  db: Deps["Service"]["db"],
  request: Request,
  key: Key,
  section: NavSection,
): Promise<ShellView> {
  const keyId = key.id
  const smoke = eq(runs.smoke, true)
  const loaded = eq(runs.smoke, false)
  const [recentChunk, scheduled, owner, smokeDone, runDone] = await Promise.all([
    recentRunsChunk(db, keyId),
    db
      .select({ n: count() })
      .from(scheduledRuns)
      .where(and(eq(scheduledRuns.keyId, keyId), eq(scheduledRuns.status, "scheduled"))),
    db
      .select({
        firstUsedAt: firstUsedOf,
        lastPlanDigest: keys.lastPlanDigest,
        lastPlanAt: keys.lastPlanAt,
      })
      .from(keys)
      .where(eq(keys.id, keyId))
      .limit(1),
    db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.keyId, keyId), eq(runs.status, "done"), smoke))
      .limit(1),
    db
      .select({ id: runs.id })
      .from(runs)
      .where(and(eq(runs.keyId, keyId), eq(runs.status, "done"), loaded))
      .limit(1),
  ])
  // Последний предпросмотр новее последнего прогона — первым в «Недавних».
  const lastPlan = owner[0]
  const planItem: RecentItem[] =
    lastPlan?.lastPlanDigest != null && lastPlan.lastPlanAt != null && lastPlan.lastPlanAt > recentChunk.newestCreatedAt
      ? [
          {
            href: `/account/plans/${encodeURIComponent(lastPlan.lastPlanDigest)}`,
            label: planLabelOf(langOf(request), lastPlan.lastPlanDigest),
            status: "plan",
          },
        ]
      : []
  const items: RecentItem[] = [...planItem, ...recentChunk.items]
  return {
    section,
    open: !/(?:^|;\s*)nav=closed(?:;|$)/.test(request.headers.get("cookie") ?? ""),
    theme: displayOfCookies(request).theme,
    tz: displayOfCookies(request).tz,
    scheduled: scheduled[0]?.n ?? 0,
    recent: items,
    recentNext: recentChunk.nextCursor,
    path: new URL(request.url).pathname,
    email: key.person.email,
    journey: journeyOf({
      firstUsedAt: owner[0]?.firstUsedAt ?? null,
      // Шаг «План» готов и без предпросмотра, если уже есть прогон не-smoke (design: «или есть не-smoke прогон»).
      lastPlanDigest: owner[0]?.lastPlanDigest ?? (runDone.length > 0 ? "run" : null),
      smokeDone: smokeDone.length > 0,
      runDone: runDone.length > 0,
    }),
  }
}

/** Прогон ключа страницей; чужой или несуществующий — 404 страницей. */
async function cabinetRun(deps: Deps["Service"], key: Key, lang: Lang, id: string): Promise<RunRow | Response> {
  try {
    return await ownRun(deps.db, key, id)
  } catch (error) {
    if (error instanceof HttpError && error.status === 404) return html(refusalPage(lang, error.message), 404)
    throw error
  }
}

/** Ход прогона из RunCoordinator; у закончившегося со сводкой он не нужен. */
const liveOf = async (env: Env, run: RunRow): Promise<LiveState> =>
  run.summaryKey !== null ? NO_LIVE : liveStateOfRun(env, run)

/** Что страница прогона берёт из запроса: вид графиков из адреса, столбцы из cookie, «сейчас». */
export type RunDisplay = {
  readonly params: URLSearchParams
  readonly columns: string | undefined
  readonly now: number
  readonly cookie: string
}

const displayOf = (request: Request, now: number): RunDisplay => ({
  params: new URL(request.url).searchParams,
  columns: /(?:^|;\s*)cols=([^;]*)/.exec(request.headers.get("cookie") ?? "")?.[1],
  now,
  cookie: request.headers.get("cookie") ?? "",
})

/** Параметры отображения публичной ссылки: cookie полностью игнорируются (UTC, tps, все столбцы). */
const sharedDisplayOf = (request: Request, now: number): RunDisplay => ({
  params: new URL(request.url).searchParams,
  columns: undefined,
  now,
  cookie: "",
})

/** Ряд цифр хода: запросов/с — последняя точка той же кривой, что на графике; запросов и доля ошибок с начала. */
function liveTotalsOf(
  live: LiveState,
  fact: ReadonlyArray<{ v: number }>,
): { rps: number; requests: number; inFlight: number; failedRate: number; failures?: string[] } {
  const requests = live.points.reduce((n, p) => n + p.sent, 0)
  const failed = live.points.reduce((n, p) => n + p.failed, 0)
  const failures = liveFailureLines(live.failures)
  return {
    rps: fact.at(-1)?.v ?? 0,
    requests,
    inFlight: live.snapshot.in_flight ?? 0,
    failedRate: requests > 0 ? failed / requests : 0,
    ...(failures.length === 0 ? {} : { failures }),
  }
}

/**
 * Ряды страницы прогона (live-series): слои «Нагрузки» по разрезу из адреса, план (TPS без фоновых или по решениям
 * поиска; в RPS — без фоновых, у поиска — нет) и p95 операций во времени.
 */
function seriesViewOf(input: {
  data: SeriesData
  view: ChartView
  spec: ReturnType<typeof specOf>
  summary: Summary | null
  decisions: ReturnType<typeof liveDecisions>
  /** Границы ступеней поиска на графике времени. */
  marks: ReadonlyArray<StageMark>
  /** p95 ответа на ход по ступеням (WebSocket); только в итоге и только без рядов игры. */
  replies: ReturnType<typeof replyLines>
  /** Ряды игры (game-series): p95 ответа на ход по секундам — главные линии, запросы HTTP — бледные. */
  game: GameData | undefined
  now: number | undefined
  nameOf: (operation: string) => string
  handleOf: (operation: string) => string | undefined
  colorOf: (operation: string) => string | undefined
}): NonNullable<RunView["series"]> {
  const { data, view } = input
  const handles = data.operations.some((op) => input.handleOf(op) !== undefined)
  const cut = view.loadCut === "handles" && !handles ? "operations" : view.loadCut
  const search = input.spec.search !== undefined || input.decisions.length > 0 || input.summary?.search !== undefined
  const plan: ViewPoint[] =
    cut === "transactions"
      ? search
        ? searchPlan(input.decisions, input.now)
        : planCurve(input.spec, input.summary, "tps")
      : search
        ? []
        : planCurve(input.spec, input.summary, "rps")
  const opIndex = new Map(data.operations.map((op, k) => [op, k] as const))
  const graphIndex = (workflow: string) => {
    const k = input.spec.graph?.workflows.findIndex((w) => w.id === workflow) ?? -1
    return k < 0 ? undefined : k
  }
  const layers = loadLayers(data, cut, input.handleOf).map((layer, i) => ({
    name:
      layer.key === OTHER_LAYER
        ? OTHER_LAYER
        : cut === "operations"
          ? input.nameOf(layer.key)
          : cut === "transactions"
            ? (input.spec.graph?.workflows.find((w) => w.id === layer.key)?.program.name ?? layer.name)
            : layer.name,
    // Транзакция — цветом своей колонки в графе сценария, операция и ручка — цветом операции, «Прочие» — серым.
    color:
      layer.key === OTHER_LAYER
        ? OPERATION_GREY
        : cut === "transactions"
          ? workflowColor(graphIndex(layer.key) ?? i)
          : (input.colorOf(
              cut === "operations"
                ? layer.key
                : (data.operations.find((op) => input.handleOf(op) === layer.key) ?? layer.key),
            ) ?? OPERATION_PALETTE[(opIndex.get(layer.key) ?? i) % OPERATION_PALETTE.length]!),
    values: layer.values,
  }))
  return {
    plan,
    layers,
    total: loadTotal(data, cut),
    latency: [
      ...latencyLines(data).map((line, k) => ({
        name: input.nameOf(line.operation),
        color: input.colorOf(line.operation) ?? OPERATION_PALETTE[k % OPERATION_PALETTE.length]!,
        values: line.values,
        ...(input.game === undefined ? {} : { muted: true }),
      })),
      ...(input.game === undefined ? [] : gameReplyLines(input.game)).map((line, k) => ({
        name: line.name,
        color: OPERATION_PALETTE[(data.operations.length + k) % OPERATION_PALETTE.length]!,
        values: line.values,
      })),
      ...(input.game === undefined ? input.replies : []).map((line, k) => ({
        name: line.name,
        color: OPERATION_PALETTE[(data.operations.length + k) % OPERATION_PALETTE.length]!,
        values: line.values,
      })),
    ],
    marks: input.marks,
    handles,
  }
}

/** Последние секунды хода для живой подсказки без ступеней. */
const LIVE_HINT_WINDOW_S = 30

/** Доля транзакций через операцию из графа плана (`spec.graph`); без графа — нет. */
const sharesOf = (spec: ReturnType<typeof specOf>): ReadonlyMap<string, number> | undefined =>
  spec.graph === undefined ? undefined : transactionSharesOf(scenarioGraphOf(spec.graph))

/**
 * Закрытые ступени хода и имена операций последнего снимка для живой подсказки: `steps[i]`
 * ступени — операция `operations[i]` снимка.
 */
function liveStagesInput(run: RunRow, spec: ReturnType<typeof specOf>, live: LiveState) {
  if (hasParts(spec)) return {}
  const operations = (live.snapshot.operations ?? []).map((row) => row.operation)
  return { stages: live.stages, operations }
}

/** Поля шапки: одинаковы у прогона в любом состоянии и не зависят от того, что он измерил. */
function runHeadOf(
  run: AnnotatedRun,
  origins: Origins,
  spec: ReturnType<typeof specOf>,
  signals: LiveState["signals"],
  display: RunDisplay,
) {
  const status = presentRun(run, origins, null).status
  const active = status === "starting" || status === "armed" || status === "running" || status === "stopping"
  const startedAt = run.claimedAt ?? run.createdAt
  return {
    id: run.id,
    label: runLabelOf(run),
    ...((run.name ?? spec.title) === undefined ? {} : { title: run.name ?? spec.title }),
    ...(run.note === null ? {} : { note: run.note }),
    ...(run.marks === undefined || run.marks.length === 0 ? {} : { marks: run.marks }),
    status,
    createdAt: run.createdAt,
    ...(run.claimedAt === null ? {} : { startedAt: run.claimedAt }),
    ...(run.finishedAt === null || active ? {} : { finishedAt: run.finishedAt }),
    now: display.now,
    tz: zoneOf(safeDecode(/(?:^|;\s*)tz=([^;]*)/.exec(display.cookie)?.[1])),
    tags: spec.tags ?? [],
    target: spec.target_origin,
    durationS: spec.duration_s,
    price: usd(priceOf(run)),
    ...(run.source === null ? {} : { source: run.source }),
    ...(active
      ? { progress: Math.min(1, Math.max(0, (display.now - startedAt) / Math.max(1, spec.duration_s * 1000))) }
      : {}),
    units: rateUnitOf(/(?:^|;\s*)units=([^;]*)/.exec(display.cookie)?.[1]),
    ...(signals === undefined ? {} : { signals }),
    columns: columnsOf(display.columns),
    ...(spec.baseline_run_id === undefined ? {} : { baselineId: spec.baseline_run_id }),
  }
}

/** Измеренное прогоном: чем живой прогон отличается от закончившегося. */
type MeasuredView = Pick<
  RunView,
  | "fact"
  | "stages"
  | "latency"
  | "result"
  | "live"
  | "segment"
  | "insights"
  | "diff"
  | "hint"
  | "series"
  | "seriesCuts"
  | "game"
  | "view"
  | "hasStageSteps"
  | "stageLoad"
  | "stageLatency"
  | "operations"
  | "baselineId"
>

/** Прогон ещё ничего не измерил, или измеренное скрыто. */
const unmeasured = (display: RunDisplay): MeasuredView => ({
  fact: [],
  stages: [],
  view: chartViewOf(display.params, false),
  hasStageSteps: false,
  stageLoad: [],
  stageLatency: { stages: [], series: [] },
  operations: [],
})

/** «Нагрузка» и p95 операций: выбранный разрез и сразу все остальные — меню переключает их на месте (view-inplace). */
function seriesFields(
  input: Omit<Parameters<typeof seriesViewOf>[0], "data"> & { data: SeriesData | undefined },
): Pick<RunView, "series" | "seriesCuts"> {
  const { data, view } = input
  if (data === undefined) return {}
  const cutOf = (loadCut: ChartView["loadCut"]) => seriesViewOf({ ...input, data, view: { ...view, loadCut } })
  const seriesCuts = { transactions: cutOf("transactions"), operations: cutOf("operations"), handles: cutOf("handles") }
  return { series: seriesCuts[view.loadCut], seriesCuts }
}

const gameField = (game: GameData | undefined, unit: string | undefined): Pick<RunView, "game"> =>
  game === undefined ? {} : { game: { ...gameLoad(game), ...(unit === undefined ? {} : { unit }) } }

/** Ручки операций спеки (method и path из плана, live-series): до сводки других нет. */
const specHandlesOf = (spec: ReturnType<typeof specOf>): ReadonlyMap<string, string> =>
  new Map(
    (spec.operations ?? []).flatMap((op) =>
      op.method === undefined || op.path === undefined ? [] : [[op.id, `${op.method} ${op.path}`] as const],
    ),
  )

const unitNameOf = (stages: ReadonlyArray<LiveStage>): string | undefined =>
  stages.find((s) => s.units !== undefined)?.units?.many

/** Живой прогон: ход и последний снимок. */
function liveViewOf(run: RunRow, spec: ReturnType<typeof specOf>, live: LiveState, display: RunDisplay): MeasuredView {
  const { points, snapshot, stages } = live
  const curve = liveCurve(points)
  const rows = { series: snapshot.series, points }
  const data = liveSeries(rows)
  const game = liveGame(rows)
  const transactions = snapshot.transactions_total
  const scenario = scenarioOf(spec.operations)
  const nameOf = operationNamesOf(spec)
  const handles = specHandlesOf(spec)
  const empty = unmeasured(display)
  const last = Math.max(...points.map((p) => p.t_s), 0)
  const recent = points.filter((p) => p.t_s > last - LIVE_HINT_WINDOW_S)
  return {
    ...empty,
    fact: curve.fact,
    latency: { med: [], p99: curve.p99 },
    live: {
      ...liveTotalsOf(live, curve.fact),
      ...(transactions === undefined || data === undefined ? {} : { tps: liveTps(data), transactions }),
    },
    hint: liveHintOf({
      ...liveStagesInput(run, spec, live),
      shares: sharesOf(spec),
      window: { sent: recent.reduce((n, p) => n + p.sent, 0), failed: recent.reduce((n, p) => n + p.failed, 0) },
    }),
    ...seriesFields({
      data,
      view: empty.view,
      spec,
      summary: null,
      decisions: liveDecisions(stages),
      marks: liveStageMarks(stages),
      replies: [],
      game,
      now: data?.points.at(-1)?.end,
      nameOf,
      handleOf: (op) => handles.get(op),
      colorOf: (op) => colorField(op, scenario).color,
    }),
    ...gameField(game, unitNameOf(stages)),
    operations: liveOperationRows(snapshot).map((row) => {
      const [method = "", path = row.operation] = (handles.get(row.operation) ?? "").split(" ")
      return { ...row, method, path, name: nameOf(row.operation), ...colorField(row.operation, scenario) }
    }),
  }
}

/**
 * p95 по ступеням итога. Комнаты (game-series): подпись ступени — уровень поиска («16 games»), ответ на ход —
 * главные линии, запросы HTTP шагов — бледные.
 */
function stageLatencyOf(
  summary: Summary,
  spec: ReturnType<typeof specOf>,
  handles: ReadonlyMap<string, string>,
): RunView["stageLatency"] {
  const matrix = stageStepMatrix(summary)
  const replies = stageReplies(summary)
  const scenario = scenarioOf(spec.operations)
  const nameOf = operationNamesOf(spec)
  const hasReplies = replies.series.length > 0
  return {
    stages: hasReplies ? replies.labels : matrix.stages,
    series: [
      ...matrix.rows.map((row) => ({
        id: row.operation,
        name: nameOf(row.operation),
        handle: handles.get(row.operation) ?? row.operation,
        values: row.cells.map((c) => c?.p95 ?? null),
        ...colorField(row.operation, scenario),
        ...(hasReplies ? { muted: true } : {}),
      })),
      ...replies.series.map((line, k) => ({
        id: `reply:${line.name}`,
        name: line.name,
        handle: line.name,
        values: line.values,
        color: OPERATION_PALETTE[(matrix.rows.length + k) % OPERATION_PALETTE.length]!,
      })),
    ],
  }
}

type Conditions = StopConditions["conditions"] | undefined

/** Сравнение с базой, если сводка его несёт. */
function diffField(summary: Summary, conditions: Conditions): Pick<RunView, "diff"> {
  const baseId = summary.previous?.run_id
  const comparison = runComparisonOf(summary, { conditions })
  return comparison === undefined || baseId === undefined
    ? {}
    : { diff: { baseId, baseLabel: baseId.slice(0, 8), comparison, summary } }
}

/** Закончившийся прогон: всё из сводки. */
function finishedViewOf(
  run: RunRow,
  spec: ReturnType<typeof specOf>,
  summary: Summary,
  live: LiveState,
  display: RunDisplay,
  units: RateUnit,
): MeasuredView {
  const conditions = spec.stop_conditions?.conditions
  const hasStageSteps = (summary.stages ?? []).some((stage) => (stage.steps ?? []).length > 0)
  const elapsed = summary.stages === undefined ? [] : stageElapsed(summary.stages, summary.duration_s)
  const scenario = scenarioOf(spec.operations)
  const nameOf = operationNamesOf(spec)
  const handles = new Map((summary.operations ?? []).map((op) => [op.operation, `${op.method} ${op.path}`] as const))
  const specHandles = specHandlesOf(spec)
  const view = chartViewOf(display.params, hasStageSteps)
  const game = summaryGame(summary)
  const baselineId = spec.baseline_run_id ?? summary.previous?.run_id
  const segment = segmentDataOf(summary, nameOf)
  return {
    fact: factCurve(summary),
    stages: stageMarks(summary),
    latency: latencyCurves(summary),
    result: {
      requests: summary.requests,
      failedRate: summary.failed_rate,
      verdict: verdictOf(summary, conditions),
      estimate: limitEstimateOf(summary, conditions, units),
    },
    insights: insightsOf(summary, sharesOf(spec), {
      targetOriginsCount: Math.max(1, spec.target_origins?.length ?? 1),
      ...(conditions === undefined ? {} : { conditions }),
    }),
    ...diffField(summary, conditions),
    ...(baselineId === undefined ? {} : { baselineId }),
    ...seriesFields({
      data: summarySeries(summary),
      view,
      spec,
      summary,
      decisions: summaryDecisions(summary),
      marks: summaryStageMarks(summary),
      replies: replyLines(summary),
      game,
      now: undefined,
      nameOf,
      handleOf: (op) => handles.get(op) ?? specHandles.get(op),
      colorOf: (op) => colorField(op, scenario).color,
    }),
    ...(segment === undefined ? {} : { segment }),
    ...gameField(game, summary.search?.unit_names?.many ?? unitNameOf(live.stages)),
    view,
    hasStageSteps,
    stageLoad: (summary.stages ?? []).map((stage, i) => ({
      id: stage.id,
      rate: (elapsed[i] ?? 0) > 0 ? stage.business_operations / elapsed[i]! : 0,
    })),
    stageLatency: stageLatencyOf(summary, spec, handles),
    operations: nestMoveRows(
      operationRows(summary).map((row) =>
        row.move === undefined
          ? { ...row, name: nameOf(row.operation), ...colorField(row.operation, scenario) }
          : // Ход — под своим шагом и его цветом: «play › play_card».
            { ...row, name: `${row.move.step} › ${row.move.name}` },
      ),
    ),
  }
}

/** Прогон, который можно показать целиком: закончившийся, живой или ещё без единой точки. */
function openRunView(
  run: RunRow,
  summary: Summary | null,
  spec: ReturnType<typeof specOf>,
  head: ReturnType<typeof runHeadOf>,
  live: LiveState,
  display: RunDisplay,
): RunView {
  const isLive = summary === null && live.points.length > 0
  const measured =
    summary !== null
      ? finishedViewOf(run, spec, summary, live, display, head.units)
      : isLive
        ? liveViewOf(run, spec, live, display)
        : unmeasured(display)
  const plan = planCurve(spec, summary)
  const names = Object.fromEntries((spec.operations ?? []).map((op) => [op.id, op.name]))
  const roomSearch = spec.search !== undefined && (summary?.search?.unit === "rooms" || measured.game !== undefined)
  return {
    ...head,
    ...measured,
    private: false,
    state: runStateOf(run.status, isLive),
    plan,
    peak: peakOf(plan),
    ...(spec.graph === undefined
      ? {}
      : { scenario: scenarioViewOf(spec.graph, summary, loadModeOf(display.params), names, { roomSearch }) }),
    hasReport: run.status === "done",
  }
}

/** Ключ `private_reports`: только шапка — ни плана, ни измерений, ни графа, ни отчёта. */
function privateRunView(
  run: RunRow,
  spec: ReturnType<typeof specOf>,
  head: ReturnType<typeof runHeadOf>,
  display: RunDisplay,
): RunView {
  return {
    ...head,
    ...unmeasured(display),
    private: true,
    state: runStateOf(run.status, false),
    plan: [],
    peak: peakOf(planCurve(spec, null)),
    hasReport: false,
  }
}

/** Публичная ссылка: без номера и цены прогона и без следов других прогонов ключа (база и сравнение с ней). */
function sharedRunView(view: RunView, shareBase: string): RunView {
  const { diff: _diff, baselineId: _baselineId, ...visible } = view
  return { ...visible, label: view.id.slice(0, 8), price: "", hasReport: view.result !== undefined, shareBase }
}

/** Модель страницы прогона. Что скрыть от зрителя, решается только здесь: `private_reports` и публичная ссылка. */
export function runViewOf(
  run: AnnotatedRun,
  summary: Summary | null,
  origins: Origins,
  live: LiveState,
  display: RunDisplay,
  shareBase?: string,
): RunView {
  const spec = specOf(run)
  const head = runHeadOf(run, origins, spec, live.signals, display)
  const view =
    spec.private_reports === true
      ? privateRunView(run, spec, head, display)
      : openRunView(run, summary, spec, head, live, display)
  const axis = loadAxisOf(run, summary)
  const withMetrics =
    spec.private_reports === true || run.serverMetrics === undefined || axis === undefined
      ? view
      : {
          ...view,
          serverMetricsHtml: renderServerMetrics(run.serverMetrics, axis, { shared: shareBase !== undefined }),
        }
  return shareBase === undefined ? withMetrics : sharedRunView(withMetrics, shareBase)
}

/** Модель анализа завершённого прогона: графики на компонентах и разделы отчёта shared/analysis/report.ts. */
export function analysisViewOf(
  run: AnnotatedRun,
  summary: Summary,
  options?: {
    readonly shared?: boolean
    readonly tz?: string
    readonly view?: TimesView | undefined
    readonly journal?: RunJournal | undefined
  },
): AnalysisView {
  const spec = specOf(run)
  // Отчёт читает spec строкой: начало нагрузки и overlapped лежат в колонках, specOf их возвращает.
  const summaryJson = JSON.stringify(summary)
  const parts = reportParts(
    {
      ...run,
      spec: JSON.stringify(spec),
      summary: summaryJson,
      ...(run.claimedAt === null ? {} : { startedAt: run.claimedAt }),
      journal: options?.journal,
      loadStartedAt: run.t0Ms,
    },
    summaryJson,
    options,
  )
  const latencyOf = new Map((summary.workflows ?? []).map((w) => [w.workflow, w]))
  return {
    id: run.id,
    headerHtml: parts.header,
    bodyHtml: parts.body,
    plan: planCurve(spec, summary),
    fact: factCurve(summary),
    stages: stageMarks(summary),
    latency: latencyCurves(summary),
    ...(run.claimedAt === null ? {} : { clock: { start: run.claimedAt, tz: options?.tz ?? "UTC" } }),
    workflows: workflowPlans(spec).map((w) => {
      const measured = latencyOf.get(w.id)
      return {
        ...w,
        ...(measured === undefined ? {} : { iterations: measured.iterations, p95: measured.duration_ms.p95 }),
      }
    }),
    matrix: (() => {
      const nameOf = operationNamesOf(spec)
      const scenario = scenarioOf(spec.operations)
      const matrix = stageStepMatrix(summary)
      return {
        ...matrix,
        rows: matrix.rows.map((row) => ({
          ...row,
          operation: nameOf(row.operation),
          ...colorField(row.operation, scenario),
        })),
      }
    })(),
  }
}

/** Сколько прошлых прогонов на тот же хост в спарклайне. */
const SPARK_RUNS = 8
/** Сколько прогонов того же хоста в выпадающих списках сравнения. */
const PICK_RUNS = 30

/** Выдержанная частота для сравнения — те же правила, что у отчёта (`heldTargetRps`); нижняя граница поиска помечена. */
function heldTpsOf(run: RunRow, summary: Summary | null): { tps: number; lowerBound: boolean } | null {
  const held = summary === null ? undefined : heldTargetRps(summary, specOf(run).stop_conditions?.conditions)
  return held === undefined ? null : { tps: held, lowerBound: heldIsLowerBound(summary!) }
}

/** Сравнение ровно двух закрытых прогонов ключа: первый в адресе — база. */
async function compare(deps: Deps["Service"], key: Key, lang: Lang): Promise<Response> {
  const params = new URL(deps.request.url).searchParams
  const ids = params.getAll("run")
  const metric = compareMetricOf(params.get("metric"))
  if (ids.length !== 2 || ids[0] === ids[1])
    return html(
      refusalPage(lang, lang === "ru" ? "Выберите ровно два разных прогона." : "Pick exactly two different runs."),
      400,
    )
  const shell = shellEarly(deps.db, deps.request, key, "search")
  const found = await Promise.all(ids.map((id) => cabinetRun(deps, key, lang, id)))
  const rows: RunRow[] = []
  for (const run of found) {
    if (run instanceof Response) return run
    // Ключ private_reports: сводок в кабинете нет, сравнивать нечего — как несуществующий прогон.
    if (specOf(run).private_reports === true)
      return html(refusalPage(lang, lang === "ru" ? "Прогон не найден." : "Run not found."), 404)
    if (run.status === "starting" || run.status === "running") {
      return html(
        refusalPage(lang, lang === "ru" ? "Прогон ещё идёт." : "The run is still going.", `/account/runs/${run.id}`),
        409,
      )
    }
    rows.push(run)
  }
  // База — более ранний прогон, в каком бы порядке их ни выбрали.
  const [baseRow, runRow] = (rows as [RunRow, RunRow]).sort(
    (a, b) => a.createdAt - b.createdAt || a.id.localeCompare(b.id),
  ) as [RunRow, RunRow]
  const { REPORTS } = deps.env
  const [base, run] = await Promise.all([summaryOfRun(REPORTS, baseRow), summaryOfRun(REPORTS, runRow)])
  const spec = specOf(runRow)
  const [baseMetrics, runMetrics] = await Promise.all([
    serverMetricsOf(deps.db, baseRow.id),
    serverMetricsOf(deps.db, runRow.id),
  ])
  const [history, choices] = await Promise.all([
    deps.db
      .select({ id: runs.id, summaryKey: runs.summaryKey })
      .from(runs)
      .where(
        and(
          eq(runs.keyId, key.id),
          eq(runs.status, "done"),
          isNotNull(runs.summaryKey),
          lte(runs.createdAt, runRow.createdAt),
          sameTargetSql(spec),
        ),
      )
      .orderBy(desc(runs.createdAt))
      .limit(SPARK_RUNS),
    // Списки «База» и «Сравнить с»: закрытые прогоны того же хоста, новые сверху.
    deps.db
      .select({ id: runs.id, seq: runs.seq })
      .from(runs)
      .where(and(eq(runs.keyId, key.id), inArray(runs.status, ["done", "failed", "stopped"]), sameTargetSql(spec)))
      .orderBy(desc(runs.createdAt))
      .limit(PICK_RUNS),
  ])
  const pastSummaries = (await Promise.all(history.reverse().map((row) => summaryOfRun(REPORTS, row)))).filter(
    (summary) => summary !== null,
  )
  const label = (row: RunRow) => runLabelOf(row)
  const side = (row: RunRow) => {
    const s = specOf(row)
    return {
      label: label(row),
      targetOrigin: s.target_origin,
      digest: s.digest,
      smoke: s.smoke,
      ...(s.overlapped ? { overlapped: true } : {}),
    }
  }
  return html(
    comparePage(
      lang,
      {
        base: { id: baseRow.id, label: label(baseRow) },
        run: { id: runRow.id, label: label(runRow) },
        series: [
          { name: label(baseRow), points: base === null ? [] : capacityPoints(base, metric) },
          { name: label(runRow), points: run === null ? [] : capacityPoints(run, metric) },
        ],
        metric,
        slo: sloLineOf(spec.stop_conditions?.conditions, metric),
        choices: choices.map((row) => ({ id: row.id, label: runLabelOf(row) })),
        changes: operationChanges(base ?? {}, run ?? {}, pastSummaries, metric).map((change) => ({
          ...change,
          operation: operationNamesOf(specOf(runRow), specOf(baseRow))(change.operation),
          ...colorField(change.operation, scenarioOf(specOf(baseRow).operations ?? specOf(runRow).operations)),
        })),
        warnings: compareWarnings(side(baseRow), side(runRow)),
        host: hostOf(spec.target_origin),
        held: [heldTpsOf(baseRow, base), heldTpsOf(runRow, run)],
        errors: [base?.failed_rate ?? null, run?.failed_rate ?? null],
        ...(() => {
          // Выводы между прогонами (run-comparison): снимок базы тем же сборщиком, что при приёмке результата.
          if (base === null || run === null) return {}
          const { server_metrics: serverMetrics } = metricChangesOf(
            { run: baseRow, summary: base, metrics: baseMetrics },
            { run: runRow, summary: run, metrics: runMetrics },
          )
          const measured = serverMetrics === undefined ? {} : { serverMetrics }
          const paired = { ...run, previous: pairSnapshot(runRow, baseRow, base) }
          const comparison = runComparisonOf(paired, { conditions: specOf(runRow).stop_conditions?.conditions })
          const names = operationNamesOf(specOf(runRow), specOf(baseRow))
          const operations = new Set([
            ...(run.operations ?? []).map((row) => row.operation),
            ...(run.failures ?? []).map((row) => row.operation),
          ])
          return comparison === undefined
            ? measured
            : {
                ...measured,
                diff: {
                  comparison,
                  summary: paired,
                  names: Object.fromEntries([...operations].map((id) => [id, names(id)])),
                },
              }
        })(),
      },
      await shell,
    ),
  )
}

/** Интервал опроса потока, мс: параметр `interval`, по умолчанию раз в секунду. */
const LIVE_INTERVAL = { min: 100, max: 5_000, default: 1_000 }
/** Поток живёт не дольше: последним событием ставит заново `#run-live`, и Datastar переподключается. */
const LIVE_MAX_MS = 10 * 60_000

/**
 * Поток Datastar: раз в интервал читает прогон и шлёт `#run-body`, только если он изменился. Прогон
 * закрылся — шлёт итог и заканчивается. Отмена потока (вкладка закрыта или скрыта) останавливает цикл.
 */
function liveStream(deps: Deps["Service"], runId: string, lang: Lang): Response {
  const asked = Number(new URL(deps.request.url).searchParams.get("interval"))
  const interval =
    Number.isFinite(asked) && asked > 0
      ? Math.min(LIVE_INTERVAL.max, Math.max(LIVE_INTERVAL.min, asked))
      : LIVE_INTERVAL.default
  const encoder = new TextEncoder()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = Date.now()
      let last = ""
      try {
        while (!cancelled) {
          const run = await findRun(deps.db, runId)
          if (run === null) break
          const view = runViewOf(
            await annotated(deps.db, run),
            await summaryOfRun(deps.env.REPORTS, run),
            deps.origins,
            await liveOf(deps.env, run),
            displayOf(deps.request, Date.now()),
          )
          const fragment = runBodyHtml(lang, view)
          if (fragment !== last) {
            controller.enqueue(encoder.encode(patchElements(fragment)))
            last = fragment
          }
          if (!isActiveView(view)) {
            controller.enqueue(encoder.encode(patchElements('<div id="run-live"></div>')))
            break
          }
          if (Date.now() - startedAt >= LIVE_MAX_MS) {
            controller.enqueue(
              encoder.encode(
                patchElements(
                  `<div id="run-live" data-init="@get(location.pathname + '/live' + location.search)"></div>`,
                  "replace",
                ),
              ),
            )
            break
          }
          await scheduler.wait(interval)
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "live_stream_failed", run_id: runId, message: String(error) }))
      }
      if (!cancelled) controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-content-type-options": "nosniff",
    },
  })
}

/** Фиксированный интервал опроса публичного SSE-потока `/s/:token/live` (`?interval` игнорируется). */
const SHARED_LIVE_INTERVAL_MS = 2_000

/** Публичная страница одного прогона `GET /s/:token` без авторизации, cookie и каркаса кабинета. */
export async function sharedRunPageResponse(deps: Deps["Service"], token: string): Promise<Response> {
  const lang = langOfAccept(deps.request)
  const run = await findSharedRun(deps.db, token)
  if (run === null) return new Response(sharedNotFoundPage(lang), { status: 404, headers: sharedHeaders(false) })
  const points = await liveOf(deps.env, run)
  const summary = await summaryOfRun(deps.env.REPORTS, run)
  const view = runViewOf(run, summary, deps.origins, points, sharedDisplayOf(deps.request, deps.now), `/s/${token}`)
  return new Response(runPage(lang, view), { status: 200, headers: sharedHeaders(isActiveView(view)) })
}

/** Публичный подробный отчёт `GET /s/:token/report` без биллинга, сравнения с базой и скриптов. */
export async function sharedReportPageResponse(deps: Deps["Service"], token: string): Promise<Response> {
  const lang = langOfAccept(deps.request)
  const run = await findSharedRun(deps.db, token)
  if (run === null) return new Response(sharedNotFoundPage(lang), { status: 404, headers: sharedHeaders(false) })
  const runHref = `/s/${token}`
  const headers = sharedHeaders(false)
  const summary = await summaryOfRun(deps.env.REPORTS, run)
  if (summary === null) {
    const over = run.status === "failed" || run.status === "stopped" || run.status === "done"
    return new Response(
      pendingAnalysisPage(lang, run.id, undefined, undefined, { runHref, mode: "shared-static", over }),
      { status: 200, headers },
    )
  }
  return new Response(
    analysisPage(
      lang,
      analysisViewOf(run, summary, { shared: true, journal: await tapeOf(deps.env, run) }),
      undefined,
      {
        runHref,
        mode: "shared-static",
      },
    ),
    { status: 200, headers },
  )
}

/**
 * Публичный поток `GET /s/:token/live`: фиксированный интервал 2 s (игнорирует `?interval`), пустые cookie
 * на каждом тике, перепроверка токена на каждом тике и чистое закрытие при отзыве/замене/удалении.
 */
export async function sharedLiveStream(
  deps: Deps["Service"],
  token: string,
  options?: { readonly intervalMs?: number; readonly maxMs?: number },
): Promise<Response> {
  const lang = langOfAccept(deps.request)
  const initial = await findSharedRun(deps.db, token)
  if (initial === null) return new Response(sharedNotFoundPage(lang), { status: 404, headers: sharedHeaders(false) })
  const interval = options?.intervalMs ?? SHARED_LIVE_INTERVAL_MS
  const maxMs = options?.maxMs ?? LIVE_MAX_MS
  const shareBase = `/s/${token}`
  const encoder = new TextEncoder()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = Date.now()
      let last = ""
      let first = true
      try {
        while (!cancelled) {
          const run = first ? initial : await findSharedRun(deps.db, token)
          first = false
          if (cancelled) break
          if (run === null) {
            controller.enqueue(encoder.encode(patchElements('<div id="run-live"></div>')))
            controller.enqueue(encoder.encode(patchElements(sharedRevokedBodyHtml(lang))))
            break
          }
          const points = await liveOf(deps.env, run)
          const summary = await summaryOfRun(deps.env.REPORTS, run)
          if (cancelled) break
          const view = runViewOf(
            run,
            summary,
            deps.origins,
            points,
            sharedDisplayOf(deps.request, Date.now()),
            shareBase,
          )
          const fragment = runBodyHtml(lang, view)
          if (fragment !== last) {
            controller.enqueue(encoder.encode(patchElements(fragment)))
            last = fragment
          }
          if (!isActiveView(view)) {
            controller.enqueue(encoder.encode(patchElements('<div id="run-live"></div>')))
            break
          }
          if (Date.now() - startedAt >= maxMs) {
            controller.enqueue(
              encoder.encode(
                patchElements(
                  `<div id="run-live" data-init="@get(location.pathname + '/live' + location.search)"></div>`,
                  "replace",
                ),
              ),
            )
            break
          }
          await scheduler.wait(interval)
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "shared_live_stream_failed", message: String(error) }))
      }
      if (!cancelled) controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return new Response(body, { headers: SHARED_SSE_HEADERS })
}

/** Планы ключа; `connect` решает, что над прогонами: по первому запросу и подсказке ключа main. */
async function plansHtml(
  deps: Deps["Service"],
  key: Key,
  lang: Lang,
  connect: (connected: boolean, hint: string | null) => ConnectState,
): Promise<string> {
  const { db, request } = deps
  const [[own], shell] = await Promise.all([
    db
      .select({ firstUsedAt: firstUsedOf, keyHint: mainHintOf, lastPlanDigest: keys.lastPlanDigest })
      .from(keys)
      .where(eq(keys.id, key.id))
      .limit(1),
    shellOf(db, request, key, "plans"),
  ])
  const state = connect(own?.firstUsedAt != null, own?.keyHint ?? null)
  // Последний план ключа — его страница; модели нет (30 дней прошло) или плана не было — пустое состояние.
  const view =
    state.kind === "plan" && own?.lastPlanDigest != null ? await planViewOf(deps, key, own.lastPlanDigest) : null
  if (view !== null) return planPage(lang, view, shell, "/account/plans")
  const prompt = state.kind === "plan" ? planPrompt(await smokeRefOf(db, key.id)) : planPrompt()
  return plansPage(lang, { private: key.privateReports === true, prompt }, shell, state)
}

/**
 * Инвайт формой со своей страницы: новый счёт — Планы с окном подключения и ключом внутри; счёт уже был —
 * кредиты и пределы прибавлены, 303 на Планы.
 */
async function claimFromBrowser(deps: Deps["Service"], lang: Lang): Promise<Response> {
  const { request, db, now } = deps
  requireSameOrigin(request, deps.origins.app)
  const form = await request.formData().catch(() => null)
  const token = form?.get("invite")
  const person = await requirePerson(request, deps.env).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 401) return null
    throw error
  })
  if (person === null) {
    // Инвайт переживает вход: страница вернёт к нему, и «Получить ключ» нажимают уже со входом.
    const back = typeof token === "string" && token.length <= 128 ? `/i/${encodeURIComponent(token)}` : "/account"
    return signInResponse(lang, { step: "email" }, 401, { "set-cookie": returnCookie(back, deps.origins.app) })
  }
  try {
    const claimed = await claimInvite(db, deps.credits, { token: typeof token === "string" ? token : "", person }, now)
    if (claimed.secret === undefined)
      return new Response(null, { status: 303, headers: { location: "/account/plans", "cache-control": "no-store" } })
    const secret = claimed.secret
    const key = await requireCabinetKey(request, db, deps.env)
    const body = await plansHtml(deps, key, lang, () => ({ kind: "dialog", secret, hint: secret.slice(-4) }))
    return html(body)
  } catch (error) {
    if (error instanceof HttpError && error.code === "invite_already_used")
      return html(refusalPage(lang, t(lang, "inviteUsed"), "/account/plans"), 409)
    if (error instanceof HttpError && error.code === "invite_for_another_email")
      return html(refusalPage(lang, t(lang, "inviteOtherEmail"), "/account"), 403)
    if (error instanceof HttpError && error.code === "key_revoked") return html(revokedPage(lang), 403)
    if (error instanceof HttpError && error.status === 404)
      return html(refusalPage(lang, error.message, "/account"), 404)
    if (error instanceof CreditsUnavailable)
      return html(refusalPage(lang, t(lang, "creditsUnavailable"), "/account"), 503)
    throw error
  }
}

/** Сколько строк показывает поиск и по скольким последним прогонам считаются теги ключа. */
const SEARCH_ROWS = 100
const TAG_COUNT_RUNS = 500
const TAG_COUNT_TOP = 50

/** Метки последних прогонов ключа по частоте. */
const tagCounts = (db: Db, keyId: string) => {
  const recent = db
    .select({ id: runs.id })
    .from(runs)
    .where(and(eq(runs.keyId, keyId), chargedRun))
    .orderBy(desc(runs.createdAt))
    .limit(TAG_COUNT_RUNS)
    .as("recent")
  return db
    .select({ tag: runTags.tag, runs: count() })
    .from(runTags)
    .innerJoin(recent, eq(runTags.runId, recent.id))
    .groupBy(runTags.tag)
    .orderBy(desc(count()), runTags.tag)
    .limit(TAG_COUNT_TOP)
}

/** Cookie отображения: от них зависит HTML, поэтому они входят в `ETag`. */
const DISPLAY_COOKIES = ["lang", "theme", "tz", "units", "nav"] as const

function displayCookies(request: Request): string {
  const cookie = request.headers.get("cookie") ?? ""
  return DISPLAY_COOKIES.map(
    (name) => `${name}=${new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(cookie)?.[1] ?? ""}`,
  ).join(";")
}

/** Поиск прогонов ключа: `ETag` от изменений прогонов, адреса и cookie отображения; совпал — 304. */
async function searchRuns(deps: Deps["Service"], key: Key, lang: Lang): Promise<Response> {
  const { db, request } = deps
  const url = new URL(request.url)
  const [[stamp], [shareStamp]] = await Promise.all([
    db
      .select({
        n: count(),
        created: sql<number | null>`max(${runs.createdAt})`,
        claimed: sql<number | null>`max(${runs.claimedAt})`,
        finished: sql<number | null>`max(${runs.finishedAt})`,
        stopping: sql<number | null>`max(${runs.stopRequestedAt})`,
        edited: sql<number | null>`max(${runs.editedAt})`,
      })
      .from(runs)
      .where(and(eq(runs.keyId, key.id), chargedRun)),
    db
      .select({ n: count(), created: sql<number | null>`max(${runShares.createdAt})` })
      .from(runShares)
      .innerJoin(runs, eq(runShares.runId, runs.id))
      .where(eq(runs.keyId, key.id)),
  ])
  // «Сегодня» и «вчера» в таблице меняются в полночь пояса клиента: день — часть ETag.
  const today = formatDay(
    deps.now,
    zoneOf(safeDecode(/(?:^|;\s*)tz=([^;]*)/.exec(request.headers.get("cookie") ?? "")?.[1])),
    lang,
  )
  const etag = `W/"${(await sha256Hex(JSON.stringify([stamp, shareStamp, url.search, displayCookies(request), lang, today]))).slice(0, 32)}"`
  const cacheHeaders = { "cache-control": "private, no-cache", etag, vary: "Cookie" }
  if (request.headers.get("if-none-match") === etag) return new Response(null, { status: 304, headers: cacheHeaders })
  const query = runQueryOf(url.searchParams)
  const textMatch =
    query.q === ""
      ? undefined
      : sql`(lower(coalesce(${runs.name}, '') || ' ' || coalesce(${runs.title}, '')) LIKE ${likePattern(query.q)} ESCAPE '\\'${query.seq === null ? sql`` : sql` OR ${runs.seq} = ${query.seq}`})`
  const [rows, keyTags, shell] = await Promise.all([
    db
      .select({
        id: runs.id,
        seq: runs.seq,
        status: runs.status,
        createdAt: runs.createdAt,
        title: shownTitle,
        spec: runs.spec,
        source: runs.source,
      })
      .from(runs)
      .where(and(eq(runs.keyId, key.id), chargedRun, ...query.tags.map((tag) => taggedWith(db, tag)), textMatch))
      .orderBy(desc(runs.createdAt), desc(runs.seq))
      .limit(SEARCH_ROWS),
    tagCounts(db, key.id),
    shellOf(db, request, key, "search"),
  ])
  const shared = await sharedRunIds(
    db,
    rows.map((row) => row.id),
  )
  const view: SearchRow[] = rows.map((row) => ({
    id: row.id,
    label: runLabelOf(row),
    title: row.title,
    tags: runSpecOf(row.spec).tags ?? [],
    status: row.status as SearchRow["status"],
    createdAt: row.createdAt,
    shared: shared.has(row.id),
    ownMachine: row.source !== null,
  }))
  return html(searchPage(lang, { query, rows: view, keyTags, now: deps.now }, shell), 200, htmlHeaders(cacheHeaders))
}

/** Сколько ждёт поток подключения и как часто читает первый запрос ключом. */
const CONNECT_MAX_MS = 10 * 60_000
const CONNECT_INTERVAL_MS = 2_000

/** Поток «агент подключился»: при первом запросе ключом заменяет блок промптом плана и обновляет путь. */
function connectStream(deps: Deps["Service"], key: Key, lang: Lang): Response {
  const encoder = new TextEncoder()
  let cancelled = false
  const body = new ReadableStream<Uint8Array>({
    async start(controller) {
      const startedAt = Date.now()
      try {
        while (!cancelled && Date.now() - startedAt < CONNECT_MAX_MS) {
          const [row] = await deps.db
            .select({ firstUsedAt: firstUsedOf })
            .from(keys)
            .where(eq(keys.id, key.id))
            .limit(1)
          if (row?.firstUsedAt != null) {
            const shell = await shellOf(deps.db, deps.request, key, "plans")
            for (const fragment of connectedFragments(lang, shell.journey))
              controller.enqueue(encoder.encode(patchElements(fragment)))
            break
          }
          await scheduler.wait(CONNECT_INTERVAL_MS)
        }
      } catch (error) {
        console.error(JSON.stringify({ event: "connect_stream_failed", key_id: key.id, message: String(error) }))
      }
      if (!cancelled) controller.close()
    },
    cancel() {
      cancelled = true
    },
  })
  return new Response(body, {
    headers: {
      "content-type": "text/event-stream",
      "cache-control": "no-cache, no-transform",
      "x-content-type-options": "nosniff",
    },
  })
}

/** Граф, нагрузка по плану и факт из скелета плана и сводки прогона по тому же сценарию. */
export function scenarioViewOf(
  graph: ScenarioPlan,
  summary: Summary | null,
  mode: "operations" | "transactions",
  names: Readonly<Record<string, string>>,
  options?: { readonly roomSearch?: boolean },
) {
  const actual =
    summary === null ? undefined : { operations: summary.operations ?? [], workflows: summary.workflows ?? [] }
  const scenario = scenarioGraphOf(graph, actual)
  const elapsed = summary?.stages === undefined ? [] : stageElapsed(summary.stages, summary.duration_s)
  const fact =
    summary?.stages === undefined || summary.stages.length === 0
      ? undefined
      : Object.fromEntries(
          summary.stages.map((stage, i) => [
            stage.id,
            (elapsed[i] ?? 0) > 0 ? stage.business_operations / elapsed[i]! : 0,
          ]),
        )
  // Поиск комнат держит число партий, а не частоту: нагрузка по плану в TPS/RPS ему ничего не говорит.
  if (options?.roomSearch === true) return { scenario, stages: [], mode, names }
  return { scenario, stages: planLoadOf(graph, scenario), mode, names, ...(fact === undefined ? {} : { fact }) }
}

const loadModeOf = (params: URLSearchParams): "operations" | "transactions" =>
  params.get("plan") === "transactions" ? "transactions" : "operations"

/** Последний завершённый smoke ключа для промпта «+ План»: метка и хост. */
async function smokeRefOf(db: Deps["Service"]["db"], keyId: string): Promise<SmokeRef | undefined> {
  const [smoke] = await db
    .select({ id: runs.id, seq: runs.seq, target: runs.targetOrigin })
    .from(runs)
    .where(and(eq(runs.keyId, keyId), eq(runs.status, "done"), eq(runs.smoke, true)))
    .orderBy(desc(runs.createdAt))
    .limit(1)
  return smoke === undefined ? undefined : { label: runLabelOf(smoke), host: hostOf(smoke.target ?? "") }
}

/** Вид плана: модель предпросмотра ключа и факт последнего завершённого прогона с тем же digest; модели нет — null. */
async function planViewOf(deps: Deps["Service"], key: Key, digest: string): Promise<PlanView | null> {
  const { db, request, env } = deps
  const object = PLAN_DIGEST.test(digest) ? await env.REPORTS.get(planModelKey(key.id, digest)) : null
  if (object === null) return null
  const model = (await object.json()) as PlanModel
  const [[latest], smoke] = await Promise.all([
    db
      .select()
      .from(runs)
      .where(and(eq(runs.keyId, key.id), eq(runs.status, "done"), eq(runs.digest, digest), isNull(runs.source)))
      .orderBy(runs.smoke, desc(runs.createdAt))
      .limit(1),
    smokeRefOf(db, key.id),
  ])
  const summary =
    latest === undefined || specOf(latest).private_reports === true ? null : await summaryOfRun(env.REPORTS, latest)
  const names = Object.fromEntries(model.operations.map((op) => [op.id, op.name]))
  return {
    digest: model.digest,
    ...(model.title === undefined ? {} : { title: model.title }),
    targets: model.targets.map(hostOf),
    price: usd(model.price),
    schedule: model.schedule,
    prompt: planPrompt(smoke),
    ...scenarioViewOf(model.graph, summary, loadModeOf(new URL(request.url).searchParams), names),
  }
}

/** Страница плана по digest; чужой, устаревший или несуществующий план не различаем — 404. */
async function planPageOf(deps: Deps["Service"], key: Key, lang: Lang, segment: string): Promise<Response> {
  // Адрес приходит как `sha256%3A…`: двоеточие в ссылке CLI закодировано.
  const digest = safeDecode(segment) ?? ""
  const shell = shellEarly(deps.db, deps.request, key, "plans")
  const view = await planViewOf(deps, key, digest)
  if (view === null) return html(refusalPage(lang, t(lang, "planNotFound"), "/account/plans"), 404)
  return html(planPage(lang, view, await shell))
}

/** Cookie отображения: язык, тема, пояс, единицы; неверные значения — по умолчанию. */
export function displayOfCookies(request: Request): Display {
  const cookie = request.headers.get("cookie") ?? ""
  const value = (name: string) => new RegExp(`(?:^|;\\s*)${name}=([^;]*)`).exec(cookie)?.[1]
  const theme = value("theme")
  const tz = zoneOf(safeDecode(value("tz")))
  return {
    lang: langOf(request),
    theme: theme === "light" || theme === "dark" ? theme : "auto",
    tz,
    units: rateUnitOf(value("units")),
  }
}

const validZone = (zone: string): boolean => zone !== "" && zoneOf(zone) === zone

const safeDecode = (value: string | undefined): string | undefined => {
  try {
    return value === undefined ? undefined : decodeURIComponent(value)
  } catch {
    return undefined
  }
}

const BILLING = "/account/settings?tab=billing"
/** Сколько начислений во вкладке «Оплата». */
const CREDIT_ROWS = 20

const settingsTabOf = (value: string | null): SettingsTab =>
  SETTINGS_TABS.includes(value as SettingsTab) ? (value as SettingsTab) : "account"

async function settingsHtml(
  deps: Deps["Service"],
  key: Key,
  lang: Lang,
  extra: { tab: SettingsTab; secret?: string; error?: string },
  status = 200,
): Promise<Response> {
  const { db, request } = deps
  const [balance, credits, accessKeys, shell] = await Promise.all([
    balanceOf(db, key.id),
    db
      .select({ at: ledger.createdAt, kind: ledger.kind, ref: ledger.ref, note: ledger.note, amount: ledger.amount })
      .from(ledger)
      .where(and(eq(ledger.keyId, key.id), inArray(ledger.kind, ["grant", "compensation"])))
      .orderBy(desc(ledger.createdAt))
      .limit(CREDIT_ROWS),
    accessKeysOf(db, key.id),
    shellOf(db, request, key, null),
  ])
  const view: SettingsView = {
    ...extra,
    email: key.person.email,
    balance: usd(balance),
    credits: credits.map((row) => ({
      at: row.at,
      source:
        row.kind === "compensation"
          ? ("compensation" as const)
          : row.ref.startsWith("invite:")
            ? ("invite" as const)
            : row.ref.startsWith("polar:")
              ? row.amount < 0
                ? ("moneyBack" as const)
                : ("purchase" as const)
              : ("grant" as const),
      note: row.note,
      amount: row.amount < 0 ? `−${usd(-row.amount)}` : usd(row.amount),
    })),
    topUp: polarOf(deps.env) !== null,
    display: displayOfCookies(request),
    keys: accessKeys.map(presentKey),
    now: deps.now,
  }
  // Секрет показывается один раз: ответ не кешируется.
  return html(settingsPage(lang, view, shell), status, { ...htmlHeaders(), "cache-control": "no-store, no-transform" })
}

const DISPLAY_MAX_AGE = 31_536_000
const DAY_MS = 24 * 60 * 60 * 1000

/**
 * Выпуск ключа из кабинета: те же проверки, что у `POST /keys` (метка, права, срок до года, предел),
 * без canManage — сессия владельца имеет все права счёта. Срок — `ttl_days`, пусто — бессрочный.
 */
async function issueFromForm(deps: Deps["Service"], key: Key, form: FormData): Promise<{ secret: string }> {
  const ttl = String(form.get("ttl_days") ?? "").trim()
  const days = ttl === "" ? null : Number(ttl)
  if (days !== null && !(Number.isInteger(days) && days > 0))
    throw new HttpError(400, "invalid_expiry", "The expiry must be a whole number of days, at most a year.")
  const checked = checkKeyRequest(
    {
      label: form.get("label"),
      scopes: form.getAll("scope"),
      expiresAt: days === null ? null : deps.now + days * DAY_MS,
    },
    deps.now,
  )
  if (Result.isFailure(checked))
    throw new HttpError(checked.failure.status, checked.failure.code, checked.failure.message)
  const limits = limitsFromForm(form)
  const { secret } = await issuingSecret(
    issueAccessKey(deps.credits, deps.db, key.id, { ...checked.success, limits }, "cabinet", deps.now),
  )
  return { secret }
}

/** Пределы ключа из формы: пустое поле — предел счёта, хосты через запятую или с новой строки. */
function limitsFromForm(form: FormData): KeyLimits | null {
  const text = (name: string) => String(form.get(name) ?? "").trim()
  const numbers = ["max_run_credits", "max_day_credits", "max_month_credits", "max_rps"]
    .filter((name) => text(name) !== "")
    .map((name) => [name, Number(text(name))])
  const hosts = text("allowed_hosts")
    .split(/[\s,]+/)
    .filter((host) => host !== "")
  const limits = keyLimitsOf({
    ...Object.fromEntries(numbers),
    ...(hosts.length === 0 ? {} : { allowed_hosts: hosts }),
  })
  if (Result.isFailure(limits)) throw new HttpError(400, "invalid_key_request", limits.failure)
  return limits.success
}

/** POST настроек: отображение, ключи доступа (выпуск, перевыпуск, отзыв одного ключа). Только со своей страницы. */
async function settingsPost(deps: Deps["Service"], path: ReadonlyArray<string>): Promise<Response | undefined> {
  const { request, db } = deps
  requireSameOrigin(request, deps.origins.app)
  const lang = langOf(request)
  const action = path.slice(1).join("/")
  const keyAction = /^keys\/(ak_[A-Za-z0-9_-]+)\/(rotate|revoke|limits)$/.exec(action)
  if (!["settings/display", "settings/topup", "keys"].includes(action) && keyAction === null) return undefined
  const key = await cabinetKey(deps, lang, action === "settings/topup" ? BILLING : undefined)
  if (key instanceof Response) return key
  const form = await request.formData().catch(() => new FormData())
  const field = (name: string) => {
    const value = form.get(name)
    return typeof value === "string" ? value : ""
  }
  if (action === "settings/topup") {
    const polar = polarOf(deps.env)
    if (polar === null) throw polarOff()
    try {
      const location = await checkoutUrl(polar, key.id, `${deps.origins.app}${BILLING}`)
      return new Response(null, { status: 303, headers: { location, "cache-control": "no-store" } })
    } catch (error) {
      if (error instanceof HttpError)
        return settingsHtml(deps, key, lang, { tab: "billing", error: t(lang, "topUpFailed") }, error.status)
      throw error
    }
  }
  if (action === "settings/display") {
    const cookie = (name: string, value: string) =>
      `${name}=${encodeURIComponent(value)}; path=/account; max-age=${DISPLAY_MAX_AGE}; samesite=lax; secure`
    const headers = new Headers({ location: "/account/settings?tab=display", "cache-control": "no-store" })
    const langValue = field("lang")
    if (langValue === "ru" || langValue === "en") headers.append("set-cookie", cookie("lang", langValue))
    const theme = field("theme")
    if (theme === "light" || theme === "dark" || theme === "auto") headers.append("set-cookie", cookie("theme", theme))
    const tz = field("tz")
    if (validZone(tz)) headers.append("set-cookie", cookie("tz", tz))
    const units = field("units")
    if (RATE_UNITS.includes(units as RateUnit)) headers.append("set-cookie", cookie("units", units))
    return new Response(null, { status: 303, headers })
  }
  {
    try {
      if (action === "keys")
        return settingsHtml(deps, key, lang, { tab: "connect", ...(await issueFromForm(deps, key, form)) })
      const row = await ownAccessKey(db, key.id, keyAction![1]!)
      if (keyAction![2] === "rotate") {
        const { secret } = await issuingSecret(
          rotateAccessKey(deps.env, deps.launcher, deps.credits, db, row, "cabinet", deps.now),
        )
        return settingsHtml(deps, key, lang, { tab: "connect", secret })
      }
      if (keyAction![2] === "limits") {
        await setKeyLimits(deps.credits, row, limitsFromForm(form), "cabinet", deps.now)
        return settingsHtml(deps, key, lang, { tab: "connect" })
      }
      // «Отозвать» — один ключ, не счёт: кабинет работает и после отзыва всех ключей.
      await revokeAccessKey(deps.env, deps.launcher, deps.credits, db, row, "cabinet", deps.now)
      return new Response(null, {
        status: 303,
        headers: { location: "/account/settings?tab=connect", "cache-control": "no-store" },
      })
    } catch (error) {
      if (error instanceof HttpError && error.status < 500)
        return settingsHtml(deps, key, lang, { tab: "connect", error: error.message }, error.status)
      throw error
    }
  }
}

/** Удаление аккаунта, и отозванного тоже: подтверждается почтой, с которой человек вошёл. */
async function deletePost(deps: Deps["Service"]): Promise<Response> {
  const { request, db } = deps
  requireSameOrigin(request, deps.origins.app)
  const lang = langOf(request)
  const key = await cabinetKey(deps, lang)
  const revoked = key instanceof Response && key.status === 403
  if (key instanceof Response && !revoked) return key
  const person = await requirePerson(request, deps.env)
  const [account] = await db.select({ id: keys.id }).from(keys).where(eq(keys.clerkUserId, person.userId)).limit(1)
  if (account === undefined) return html(refusalPage(lang, t(lang, "sessionEnded"), "/account"), 409)
  const refused = (error: string, status: number) =>
    key instanceof Response
      ? html(revokedPage(lang, error), status)
      : settingsHtml(deps, key, lang, { tab: "account", error }, status)
  const form = await request.formData().catch(() => new FormData())
  if (
    String(form.get("email") ?? "")
      .trim()
      .toLowerCase() !== person.email
  )
    return refused(t(lang, "deleteMismatch"), 400)
  try {
    await deleteAccount(
      deps.env,
      deps.launcher,
      db,
      deps.credits,
      { keyId: account.id, userId: person.userId },
      deps.now,
    )
  } catch (error) {
    if (error instanceof HttpError && error.status === 409) return refused(error.message, 409)
    throw error
  }
  return html(deletedPage(lang), 200, htmlHeaders({ "set-cookie": eraseSession }))
}

/**
 * Вход CLI: страница `GET /account/cli?code=` и формы approve/deny. POST с истёкшей
 * сессией — 401 со ссылкой на страницу, без авто-повтора формы: он потерял бы `code`.
 */
async function cliLoginRoute(deps: Deps["Service"], path: ReadonlyArray<string>): Promise<Response | undefined> {
  const { request, db, now } = deps
  const lang = langOf(request)
  const notFound = () => html(refusalPage(lang, t(lang, "cliLoginNotFound")), 404)
  if (request.method === "GET" && path.length === 2) {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    const login = await pendingLogin(db, new URL(request.url).searchParams.get("code") ?? "", now)
    if (login === undefined) return notFound()
    return html(
      cliLoginPage(lang, {
        code: login.userCode,
        label: login.label,
        scopes: storedScopesOf(login.scopes),
        ttlDays: login.ttlDays,
        openedAt: new Date(login.createdAt).toISOString().slice(0, 16).replace("T", " ") + " UTC",
        full: await accountIsFull(db, key.id, now),
      }),
    )
  }
  if (request.method !== "POST" || path.length !== 3 || (path[2] !== "approve" && path[2] !== "deny")) return undefined
  requireSameOrigin(request, deps.origins.app)
  const form = await request.formData().catch(() => new FormData())
  const code = typeof form.get("code") === "string" ? (form.get("code") as string) : ""
  let key: Key
  try {
    key = await requireCabinetKey(request, db, deps.env).catch(async (error: unknown) => {
      // Первый вход прямо из `capacitylab-load login`: счёт создаётся, ключ CLI получит этим же входом.
      if (!(error instanceof HttpError) || error.code !== "no_key_linked") throw error
      await accountOf(db, deps.credits, await requirePerson(request, deps.env), now, {
        guest: guestSecretOf(request),
      })
      return requireCabinetKey(request, db, deps.env)
    })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 401)
      return html(refusalPage(lang, t(lang, "cliLoginSession"), `/account/cli?code=${encodeURIComponent(code)}`), 401)
    if (error.status === 403) return html(refusalPage(lang, error.message), 403)
    throw error
  }
  const allow = path[2] === "approve"
  const decided = await decideLogin(db, code, allow ? { allow: true, accountId: key.id } : { allow: false }, now)
  if (!decided) return notFound()
  return html(refusalPage(lang, t(lang, allow ? "cliLoginDone" : "cliLoginDenied")))
}

/** Ответ на адрес кабинета или undefined, если адрес не его. */
export async function cabinet(deps: Deps["Service"], path: ReadonlyArray<string>): Promise<Response | undefined> {
  const { request, db } = deps
  if (path[0] !== "account") return undefined
  // Остановка формой: как POST /runs/:id/stop, только со страницы кабинета; ответ — снова вид прогона.
  if (request.method === "POST" && path.length === 4 && path[1] === "runs" && path[3] === "stop") {
    requireSameOrigin(request, deps.origins.app)
    const lang = langOf(request)
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    const run = await cabinetRun(deps, key, lang, path[2]!)
    if (run instanceof Response) return run
    await stopRun(deps.env, deps.launcher, deps.credits, run, deps.now, { graceful: true, defer: deps.defer })
    return new Response(null, {
      status: 303,
      headers: { location: `/account/runs/${encodeURIComponent(run.id)}`, "cache-control": "no-store" },
    })
  }
  // Публичная ссылка на прогон: включить, заменить, отозвать.
  if (
    request.method === "POST" &&
    path[1] === "runs" &&
    ((path.length === 4 && path[3] === "share") ||
      (path.length === 5 && path[3] === "share" && (path[4] === "rotate" || path[4] === "revoke")))
  ) {
    requireSameOrigin(request, deps.origins.app)
    const lang = langOf(request)
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    const run = await cabinetRun(deps, key, lang, path[2]!)
    if (run instanceof Response) return run
    const action = path.length === 4 ? "enable" : path[4]!
    if (action === "revoke") {
      await revokeShare(db, run.id)
    } else {
      if (specOf(run).private_reports === true) {
        return html(
          refusalPage(lang, t(lang, "sharePrivateRefused"), `/account/runs/${encodeURIComponent(run.id)}`),
          409,
        )
      }
      await enableShare(db, run, deps.now, { rotate: action === "rotate" })
    }
    return new Response(null, {
      status: 303,
      headers: { location: `/account/runs/${encodeURIComponent(run.id)}`, "cache-control": "no-store" },
    })
  }
  if (request.method === "POST" && path.length === 2 && path[1] === "schedule") {
    requireSameOrigin(request, deps.origins.app)
    const lang = langOf(request)
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return scheduleFromSlot(deps, key, lang)
  }
  if (request.method === "POST" && path.length === 4 && path[1] === "scheduled" && path[3] === "cancel") {
    requireSameOrigin(request, deps.origins.app)
    const lang = langOf(request)
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return cancelScheduledOf(deps, key, lang, path[2]!)
  }
  if (path.length >= 2 && path[1] === "cli") return cliLoginRoute(deps, path)
  if (request.method === "POST" && path.length === 2 && path[1] === "claim")
    return claimFromBrowser(deps, langOf(request))
  if (request.method === "POST" && (path[1] === "settings" || path[1] === "keys")) return settingsPost(deps, path)
  if (request.method === "POST" && path.length === 2 && path[1] === "delete") return deletePost(deps)
  if (request.method !== "GET") return undefined
  if (path.length === 1)
    return new Response(null, { status: 302, headers: { location: "/account/plans", "cache-control": "no-store" } })
  const lang = langOf(request)
  if (path.length === 2 && path[1] === "plans") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return html(
      await plansHtml(deps, key, lang, (connected, hint) => (connected ? { kind: "plan" } : { kind: "waiting", hint })),
    )
  }
  if (path.length === 2 && path[1] === "settings") {
    // Polar дописывает к адресу возврата токен своего покупателя: он не должен остаться в адресе.
    if (new URL(request.url).searchParams.has("customer_session_token"))
      return new Response(null, { status: 303, headers: { location: BILLING, "cache-control": "no-store" } })
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return settingsHtml(deps, key, lang, { tab: settingsTabOf(new URL(request.url).searchParams.get("tab")) })
  }
  if (path.length === 2 && path[1] === "schedule") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return schedulePageOf(deps, key, lang)
  }
  if (path.length === 3 && path[1] === "scheduled") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return scheduledPageOf(deps, key, lang, path[2]!)
  }
  if (path.length === 3 && path[1] === "plans") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return planPageOf(deps, key, lang, path[2]!)
  }
  if (path.length === 3 && path[1] === "runs") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    const shell = shellEarly(db, request, key, null)
    const found = await cabinetRun(deps, key, lang, path[2]!)
    if (found instanceof Response) return found
    const run = await annotated(db, found)
    const isPrivate = specOf(run).private_reports === true
    const [points, summary, shellView, activeShare] = await Promise.all([
      liveOf(deps.env, run),
      summaryOfRun(deps.env.REPORTS, run),
      shell,
      isPrivate ? Promise.resolve(null) : shareOfRun(db, run.id),
    ])
    const share = isPrivate
      ? undefined
      : { runId: run.id, url: activeShare === null ? null : shareUrls(deps.origins.app, activeShare.token).url }
    return html(
      runPage(lang, runViewOf(run, summary, deps.origins, points, displayOf(request, deps.now)), shellView, share),
    )
  }
  if (path.length === 2 && path[1] === "runs") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return searchRuns(deps, key, lang)
  }
  if (path.length === 2 && path[1] === "compare") {
    const key = await cabinetKey(deps, lang)
    if (key instanceof Response) return key
    return compare(deps, key, lang)
  }
  if (path.length === 2 && path[1] === "recent") {
    const key = await requireCabinetKey(request, db, deps.env)
    const rawBefore = new URL(request.url).searchParams.get("before")
    const before = rawBefore === null ? undefined : parseCursor(rawBefore)
    if (rawBefore !== null && before === undefined)
      return new Response("Invalid cursor", { status: 400, headers: { "cache-control": "no-store" } })
    const chunk = await recentRunsChunk(db, key.id, before)
    const headers = new Headers({ "content-type": "text/html; charset=utf-8", "cache-control": "private, no-store" })
    if (chunk.nextCursor !== null) headers.set("x-next-cursor", chunk.nextCursor)
    return new Response(String(RecentItems({ items: chunk.items })), { status: 200, headers })
  }
  if (path.length === 3 && path[1] === "connect" && path[2] === "live") {
    const key = await requireCabinetKey(request, db, deps.env)
    return connectStream(deps, key, lang)
  }
  if (path.length === 4 && path[1] === "runs" && path[3] === "live") {
    const key = await requireCabinetKey(request, db, deps.env)
    const run = await ownRun(db, key, path[2]!)
    return liveStream(deps, run.id, lang)
  }
  return undefined
}
