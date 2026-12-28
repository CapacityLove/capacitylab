// Показатели серверов рядом с нагрузкой (metrics.server-side): cron спрашивает Prometheus клиента после закрытия
// прогона и ещё раз через 30 и 90 с, потому что последние точки приходят поздно. Вердикт прогона от них не зависит.
import { and, asc, eq, inArray, isNotNull, lte, notInArray } from "drizzle-orm"
import { Option, Schema } from "effect"
import type { LoadAxis } from "../shared/analysis/views/server-metrics"
import {
  betterServerMetrics,
  fetchServerMetrics,
  SERVER_METRICS_RETRY_MS,
  ServerMetrics,
  ServerMetricsSource,
} from "../shared/analysis/server-metrics"
import { ACTIVE_RUN_STATUSES, rowFields, runs, runServerMetrics, type Db, type RunRow } from "./db"
import { addressesOf } from "./proof"
import { isPrivateAddress, isPrivateOrLocalHostname } from "./rules"
import type { Summary } from "./schema"
import { summaryOfRun } from "./summary-store"

const BATCH = 5
/** Параллельный тик не берёт те же строки: прогоны пачки идут по одному, до 20 с каждый. */
const LEASE_MS = 180_000
/** Ответы одного забора вместе: их держат в памяти Worker'а, а размер выбирает чужой сервер. */
const ANSWERS_MAX_BYTES = 4 * 1024 * 1024

const decodeSource = Schema.decodeUnknownOption(Schema.fromJsonString(ServerMetricsSource))
const decodeMetrics = Schema.decodeUnknownOption(Schema.fromJsonString(ServerMetrics))

/** Источник ложится в базу вместе с прогоном и только если прогон вставлен. */
export const serverMetricsInsert = (db: Db, runId: string, source: ServerMetricsSource) =>
  db.insert(runServerMetrics).select(
    db
      .select(
        rowFields(runServerMetrics, {
          runId,
          source: JSON.stringify(source),
          attempts: 0,
          nextAttemptAt: 0,
          result: null,
        }),
      )
      .from(runs)
      .where(eq(runs.id, runId)),
  )

export async function serverMetricsOf(db: Db, runId: string): Promise<ServerMetrics | undefined> {
  const [row] = await db
    .select({ result: runServerMetrics.result })
    .from(runServerMetrics)
    .where(eq(runServerMetrics.runId, runId))
  return row?.result == null ? undefined : Option.getOrUndefined(decodeMetrics(row.result))
}

/** Когда шла нагрузка; undefined — её не было. */
export function loadAxisOf(run: Pick<RunRow, "t0Ms" | "claimedAt">, summary: Summary | null): LoadAxis | undefined {
  if (summary === null) return undefined
  const told = summary.started_at === undefined ? Number.NaN : Date.parse(summary.started_at)
  const startedMs = run.t0Ms ?? (Number.isNaN(told) ? run.claimedAt : told)
  return startedMs === null ? undefined : { startedMs, load: summary }
}

/** Имя, за которым стоит внутренний адрес, не спрашивают: сервис не ходит в чужую закрытую сеть. */
async function reachable(fetcher: typeof fetch, url: string): Promise<boolean> {
  const { hostname, protocol } = new URL(url)
  if (protocol !== "https:" || isPrivateOrLocalHostname(hostname)) return false
  const addresses = await addressesOf(fetcher, hostname)
  return addresses.length > 0 && !addresses.some(isPrivateAddress)
}

/** Все ответы одного забора делят один предел; ответ, на котором он кончился, обрывается (`unreachable`). */
export function withinBytes(fetcher: typeof fetch, max: number): typeof fetch {
  let left = max
  return (async (input: RequestInfo | URL, init?: RequestInit) => {
    const response = await fetcher(input, init)
    if (response.body === null) return response
    const counted = response.body.pipeThrough(
      new TransformStream<Uint8Array, Uint8Array>({
        transform(chunk, controller) {
          left -= chunk.byteLength
          if (left < 0) controller.error(new RangeError("the answers are too large"))
          else controller.enqueue(chunk)
        },
      }),
    )
    return new Response(counted, response)
  }) as typeof fetch
}

async function collect(env: Pick<Env, "REPORTS">, fetcher: typeof fetch, row: Due, now: number) {
  const source = Option.getOrUndefined(decodeSource(row.metrics.source))
  const axis = loadAxisOf(row.run, await summaryOfRun(env.REPORTS, row.run))
  // Нагрузки не было — спрашивать не о чем.
  if (source === undefined || axis?.load.duration_s === undefined) return { source: null }
  const before = row.metrics.result === null ? undefined : Option.getOrUndefined(decodeMetrics(row.metrics.result))
  const load = { startedMs: axis.startedMs, endedMs: axis.startedMs + axis.load.duration_s * 1000 }
  const refused = (() => Promise.reject(new TypeError("private address"))) as unknown as typeof fetch
  const asked = (await reachable(fetcher, source.url)) ? withinBytes(fetcher, ANSWERS_MAX_BYTES) : refused
  const result = JSON.stringify(betterServerMetrics(before, await fetchServerMetrics(source, load, asked)))
  const pause = SERVER_METRICS_RETRY_MS[row.metrics.attempts]
  const nextAttemptAt = pause === undefined ? now : Math.max(now, (row.run.finishedAt ?? now) + pause)
  return { result, nextAttemptAt, ...(pause === undefined ? { source: null } : {}) }
}

type Due = { readonly metrics: typeof runServerMetrics.$inferSelect; readonly run: RunRow }

/** Очередной забор у закрытых прогонов; после последнего источник вместе с секретами стирается. */
export async function collectServerMetrics(
  env: Pick<Env, "REPORTS">,
  db: Db,
  fetcher: typeof fetch,
  now: number,
): Promise<number> {
  const due: Due[] = await db
    .select({ metrics: runServerMetrics, run: runs })
    .from(runServerMetrics)
    .innerJoin(runs, eq(runs.id, runServerMetrics.runId))
    .where(
      and(
        isNotNull(runServerMetrics.source),
        lte(runServerMetrics.nextAttemptAt, now),
        notInArray(runs.status, [...ACTIVE_RUN_STATUSES]),
      ),
    )
    .orderBy(asc(runServerMetrics.nextAttemptAt))
    .limit(BATCH)
  if (due.length === 0) return 0
  await db
    .update(runServerMetrics)
    .set({ nextAttemptAt: now + LEASE_MS })
    .where(
      inArray(
        runServerMetrics.runId,
        due.map(({ run }) => run.id),
      ),
    )
  // По одному: ответы нескольких клиентов разом не помещаются в память Worker'а.
  for (const row of due) {
    const own = eq(runServerMetrics.runId, row.run.id)
    // Забор считается до запроса: оборвавший Worker на каждом заборе не повторяется без конца.
    const spent = row.metrics.attempts > SERVER_METRICS_RETRY_MS.length
    await db
      .update(runServerMetrics)
      .set(spent ? { source: null } : { attempts: row.metrics.attempts + 1 })
      .where(own)
    if (spent) continue
    try {
      await db
        .update(runServerMetrics)
        .set(await collect(env, fetcher, row, now))
        .where(own)
    } catch (error) {
      console.log(JSON.stringify({ event: "server_metrics_failed", run: row.run.id, cause: String(error) }))
    }
  }
  return due.length
}
