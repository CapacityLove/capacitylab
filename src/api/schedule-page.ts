// Страница расписания кабинета (schedule-timeline, задача 3): неделя ключа по модели `weekOf` —
// окна, прогоны, отложенные; EventCalendar рисует её из JSON-блока, без JS — таблица.
import { and, eq, gte, inArray, lt } from "drizzle-orm"
import { chargedRun, runs, scheduledRuns, testWindows } from "../db"
import { storedWindowsOf, stringsOf } from "../stored"
import { canonicalHost } from "../windows"
import { specOf } from "../runs"
import { weekOf, zonedToUtc, type WeekRun, type WeekSchedule, type WeekWindow } from "../../shared/views/week"
import { schedulePage, type ScheduleView, type SlotState, type WeekMode } from "../ui/schedule"
import { scheduledPage } from "../ui/scheduled"
import { cancelSchedule, findSchedule, scheduleOf, scheduleRun } from "../schedules"
import { PLAN_DIGEST, planModelKey, planRequestKey } from "../plans"
import { hardLimitsOf } from "../rules"
import { RunRequest } from "../schema"
import { Schema } from "effect"
import { formatClock, formatWhen, isoWithOffset } from "../../shared/views/time"
import { HttpError } from "../http"
import { refusalPage } from "../ui/plans"
import { t } from "../ui/i18n"
import type { Lang } from "../ui/i18n"
import { htmlHeaders } from "../ui/headers"
import { displayOfCookies, runLabelOf, shellEarly, shellOf } from "./cabinet"
import type { CabinetKey as Key, Deps } from "./context"
const html = (body: string, status = 200) => new Response(body, { status, headers: htmlHeaders() })

const DAY_MS = 86_400_000
const hostOfOrigin = (origin: string) => canonicalHost(new URL(origin).hostname)

export const weekModeOf = (value: string | null): WeekMode => (value === "day" || value === "hosts" ? value : "week")

export type SlotPlan = {
  readonly digest: string
  readonly title: string | null
  readonly kept: boolean
  /** Из метаданных предпросмотра; у старых планов их нет. */
  readonly durationS?: number
  readonly hosts?: ReadonlyArray<string>
}

/** Последние предпросмотры ключа (`scenario-funnel`): одним list R2 с метаданными, новые сверху. */
async function slotPlansOf(env: Deps["Service"]["env"], keyId: string): Promise<SlotPlan[]> {
  const listed = await env.REPORTS.list({ prefix: `plans/${keyId}/`, include: ["customMetadata"], limit: 200 })
  return listed.objects
    .filter((object) => object.key.endsWith(".json") && !object.key.endsWith(".request.json"))
    .sort((a, b) => b.uploaded.getTime() - a.uploaded.getTime())
    .slice(0, 10)
    .map((object) => ({
      digest: object.key.slice(`plans/${keyId}/`.length, -".json".length),
      title: object.customMetadata?.["title"] ?? null,
      kept: object.customMetadata?.["kept"] === "1",
      ...(Number(object.customMetadata?.["duration_s"]) > 0
        ? { durationS: Number(object.customMetadata!["duration_s"]) }
        : {}),
      ...(object.customMetadata?.["hosts"]
        ? { hosts: object.customMetadata["hosts"].split(",").filter((h) => h !== "") }
        : {}),
    }))
}

async function scheduleViewOf(
  deps: Deps["Service"],
  key: Key,
  params: URLSearchParams,
  slot?: SlotState,
): Promise<ScheduleView> {
  const { db, request, now, env } = deps
  const tz = displayOfCookies(request).tz
  const week = params.get("week") ?? undefined
  const range = weekOf({ now, tz, ...(week === undefined ? {} : { week }), windows: [], runs: [], schedules: [] })
  const [windowRows, runRows, scheduleRows, plans] = await Promise.all([
    db.select().from(testWindows).where(eq(testWindows.keyId, key.id)),
    db
      .select()
      .from(runs)
      .where(
        and(
          eq(runs.keyId, key.id),
          chargedRun,
          gte(runs.createdAt, range.start - DAY_MS),
          lt(runs.createdAt, range.end),
        ),
      ),
    db
      .select()
      .from(scheduledRuns)
      .where(
        and(
          eq(scheduledRuns.keyId, key.id),
          inArray(scheduledRuns.status, ["scheduled", "launching"]),
          gte(scheduledRuns.startAt, range.start - DAY_MS),
          lt(scheduledRuns.startAt, range.end),
        ),
      ),
    slotPlansOf(env, key.id),
  ])
  const windows: WeekWindow[] = windowRows.map((row) => ({
    host: row.host,
    tz: row.tz,
    windows: storedWindowsOf(row.windows),
  }))
  const weekRuns: WeekRun[] = runRows.flatMap((run) => {
    const spec = specOf(run)
    const start = run.claimedAt ?? run.createdAt
    const hosts = [...new Set((spec.target_origins ?? [spec.target_origin]).map(hostOfOrigin))]
    return hosts.map((host) => ({
      id: run.id,
      label: runLabelOf(run),
      host,
      status: run.status,
      start,
      end: run.finishedAt,
      plannedEnd: start + (spec.duration_s + (spec.overhead_s ?? 0)) * 1000,
    }))
  })
  // Окно и прогон пишутся с schedule-timeline; ждущих строк без них нет.
  const schedules: WeekSchedule[] = scheduleRows.flatMap((row) =>
    row.windowMs === null || row.runMs === null
      ? []
      : [
          {
            id: row.id,
            label: row.step ?? row.id.slice(4, 10),
            hosts: row.hosts === null ? [] : [...stringsOf(row.hosts)],
            startAt: row.startAt,
            windowMs: row.windowMs,
            runMs: row.runMs,
          },
        ],
  )
  const model = weekOf({ now, tz, ...(week === undefined ? {} : { week }), windows, runs: weekRuns, schedules })
  return {
    week: model,
    mode: weekModeOf(params.get("view")),
    now,
    prodHosts: windows.map((w) => w.host),
    plans,
    slot: slot ?? (params.get("slot") === "1" ? { open: true } : { open: false }),
  }
}

export async function schedulePageOf(deps: Deps["Service"], key: Key, lang: Lang): Promise<Response> {
  const [view, shell] = await Promise.all([
    scheduleViewOf(deps, key, new URL(deps.request.url).searchParams),
    shellOf(deps.db, deps.request, key, "schedule"),
  ])
  return html(schedulePage(lang, view, shell))
}

const LOCAL_INPUT = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})$/
/** «2026-12-12T14:05» из поля `datetime-local` в поясе клиента. */
const localInputOf = (ms: number, tz: string) => formatWhen(ms, tz).replace(" ", "T")

/**
 * Запланировать из слота: тот же запрос, что агент послал бы в `POST /runs` с `start_at`, из полного запроса
 * предпросмотра, через ту же постановку. Ошибка — неделя с открытым поповером; без запроса — промпт агенту.
 */
export async function scheduleFromSlot(deps: Deps["Service"], key: Key, lang: Lang): Promise<Response> {
  const { request, env, now } = deps
  const form = await request.formData()
  const field = (name: string) => {
    const value = form.get(name)
    return typeof value === "string" ? value : ""
  }
  const tz = displayOfCookies(request).tz
  const params = new URLSearchParams()
  if (field("week") !== "") params.set("week", field("week"))
  if (weekModeOf(field("view")) !== "week") params.set("view", weekModeOf(field("view")))
  const digest = field("digest")
  const startInput = field("start")
  const again = async (status: number, slot: SlotState) => {
    const [view, shell] = await Promise.all([
      scheduleViewOf(deps, key, params, slot),
      shellOf(deps.db, request, key, "schedule"),
    ])
    return html(schedulePage(lang, view, shell), status)
  }
  const parsed = LOCAL_INPUT.exec(startInput)
  if (parsed === null) return again(400, { open: true, digest, start: startInput, error: t(lang, "slotStartInvalid") })
  const startAt = zonedToUtc(
    Number(parsed[1]),
    Number(parsed[2]),
    Number(parsed[3]),
    Number(parsed[4]),
    Number(parsed[5]),
    tz,
  )
  if (!PLAN_DIGEST.test(digest) || (await env.REPORTS.head(planModelKey(key.id, digest))) === null) {
    return new Response(refusalPage(lang, t(lang, "planNotFound"), "/account/schedule"), {
      status: 404,
      headers: htmlHeaders(),
    })
  }
  const stored = await env.REPORTS.get(planRequestKey(key.id, digest))
  if (stored === null)
    return again(409, { open: true, digest, start: startInput, prompt: slotPromptOf(digest, startAt, tz) })
  if (startAt <= now) return again(400, { open: true, digest, start: startInput, error: t(lang, "slotStartPast") })
  try {
    const runRequest = {
      ...Schema.decodeUnknownSync(RunRequest)(await stored.json()),
      start_at: new Date(startAt).toISOString(),
    }
    // Двойной клик ставит одно расписание, а после отмены или отказа — новое: к ключу добавляется id закончившегося.
    const slot = `browser:${digest.slice(0, 64)}:${startAt}`
    let idempotencyKey = slot
    let earlier = await findSchedule(deps.db, key.id, idempotencyKey)
    while (earlier?.status === "cancelled" || earlier?.status === "failed") {
      idempotencyKey = `${slot}:${earlier.id}`
      earlier = await findSchedule(deps.db, key.id, idempotencyKey)
    }
    const scheduled = await scheduleRun({
      env,
      credits: deps.credits,
      key,
      hard: hardLimitsOf(env),
      idempotencyKey,
      request: runRequest,
      origin: deps.origins.api,
      now,
    })
    // Окно уже открыто и начало наступило — постановка отвечает «сейчас»; из браузера сразу не запускаем.
    if (scheduled.kind === "now")
      return again(409, { open: true, digest, start: startInput, error: t(lang, "slotStartPast") })
    const week = weekOf({ now, tz, windows: [], runs: [], schedules: [] })
    const target = weekOf({ now: startAt, tz, windows: [], runs: [], schedules: [] }).week
    params.delete("week")
    if (target !== week.week) params.set("week", target)
    const query = params.toString()
    return new Response(null, {
      status: 303,
      headers: { location: `/account/schedule${query === "" ? "" : `?${query}`}`, "cache-control": "no-store" },
    })
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    const next =
      typeof error.details["next_window_start"] === "string" ? Date.parse(error.details["next_window_start"]) : NaN
    return again(error.status, {
      open: true,
      digest,
      start: startInput,
      error: error.code === "outside_test_window" ? t(lang, "slotOutsideWindow") : error.message,
      ...(Number.isNaN(next) ? {} : { next: localInputOf(next, tz), nextLabel: formatClock(next, tz) }),
    })
  }
}

/** Промпт агенту для плана, чей полный запрос не хранится: без ключа и секретов. */
export const slotPromptOf = (digest: string, startAt: number, tz: string): string =>
  `Запланируй план ${digest} на ${isoWithOffset(startAt, tz)}: capacitylab-load run ./LOAD --at ${isoWithOffset(startAt, tz)}`

/** Вид отложенного прогона; чужой и несуществующий — 404 одинаково. */
export async function scheduledPageOf(deps: Deps["Service"], key: Key, lang: Lang, id: string): Promise<Response> {
  const { db, request, now } = deps
  const shell = shellEarly(db, request, key, "schedule")
  const row = await scheduleOf(db, key.id, id).catch((error: unknown) => {
    if (error instanceof HttpError && error.status === 404) return null
    throw error
  })
  if (row === null)
    return new Response(refusalPage(lang, t(lang, "scheduleNotFound"), "/account/schedule"), {
      status: 404,
      headers: htmlHeaders(),
    })
  return html(
    scheduledPage(
      lang,
      {
        id: row.id,
        label: row.step ?? row.id.slice(4, 10),
        status: row.status,
        hosts: row.hosts === null ? [] : [...stringsOf(row.hosts)],
        startAt: row.startAt,
        windowEnd: row.windowMs === null ? null : row.startAt + row.windowMs,
        runHref: row.runId === null ? null : `/account/runs/${encodeURIComponent(row.runId)}`,
        error: row.errorMessage,
        tz: displayOfCookies(request).tz,
        now,
      },
      await shell,
    ),
  )
}

/** Отмена из браузера: та же `cancelSchedule`, что `DELETE /schedules/:id`; ответ — неделя. Запущенный — в вид прогона. */
export async function cancelScheduledOf(deps: Deps["Service"], key: Key, lang: Lang, id: string): Promise<Response> {
  try {
    await cancelSchedule(deps.db, deps.credits, key.id, id, deps.now)
  } catch (error) {
    if (!(error instanceof HttpError)) throw error
    if (error.status === 404)
      return new Response(refusalPage(lang, t(lang, "scheduleNotFound"), "/account/schedule"), {
        status: 404,
        headers: htmlHeaders(),
      })
    if (error.code === "schedule_started") {
      const runId = error.details["run_id"]
      if (typeof runId === "string")
        return new Response(null, {
          status: 303,
          headers: { location: `/account/runs/${encodeURIComponent(runId)}`, "cache-control": "no-store" },
        })
      return new Response(refusalPage(lang, t(lang, "scheduleStarted"), "/account/schedule"), {
        status: 409,
        headers: htmlHeaders(),
      })
    }
    throw error
  }
  return new Response(null, { status: 303, headers: { location: "/account/schedule", "cache-control": "no-store" } })
}
