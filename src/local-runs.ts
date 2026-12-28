// Прогоны на машинах клиента в общей истории (`capacitylab-load upload`): место с одноразовым токеном, затем одна
// сводка. Модель счёта о них не знает: машин сервиса и списания нет.
import { and, count, eq, gte, isNull, lt, max, sql } from "drizzle-orm"
import type { LocalRun } from "../shared/local-run"
import { summaryNumbersOf } from "./parts"
import { dbOf, keys, localUploads, rowFields, runs, type Db } from "./db"
import { HttpError, randomToken, sha256Hex, TokenRejected } from "./http"
import type { Key } from "./api/context"
import { factInserts, runFactsOf } from "./run-facts"
import { settleOutcomes } from "./run-outcomes"
import type { PublicRunSpec } from "./runs"
import { dropUnlinked, putSummary } from "./summary-store"

const UPLOAD_TTL_MS = 60 * 60_000
const DAY_MS = 24 * 60 * 60_000
export const LOCAL_RUNS_PER_DAY = 100
/** Регион прогона на своей машине: с облачными он не сравнивается сам, с такими же — сравним. */
const OWN_REGION = "own_machine"

/** `POST /local-runs`: место под сводку на час. */
export async function openLocalRun(db: Db, key: Pick<Key, "id" | "access">, now: number) {
  const id = `run_${randomToken(12)}`
  const uploadToken = randomToken(32)
  const today = db
    .select({ n: count() })
    .from(localUploads)
    .where(and(eq(localUploads.keyId, key.id), gte(localUploads.createdAt, now - DAY_MS)))
  const row = { runId: id, keyId: key.id, accessKeyId: key.access?.id ?? null, createdAt: now }
  const [, opened] = await db.batch([
    db.delete(localUploads).where(and(eq(localUploads.keyId, key.id), lt(localUploads.createdAt, now - DAY_MS))),
    db
      .insert(localUploads)
      .select(
        db
          .select(rowFields(localUploads, { ...row, tokenHash: await sha256Hex(uploadToken) }))
          .from(keys)
          .where(and(eq(keys.id, key.id), lt(sql`${today}`, LOCAL_RUNS_PER_DAY))),
      )
      .returning({ id: localUploads.runId }),
  ])
  if (opened.length === 0)
    throw new HttpError(429, "local_runs_limit", `An account takes ${LOCAL_RUNS_PER_DAY} local runs a day.`, {
      max_per_day: LOCAL_RUNS_PER_DAY,
    })
  return { id, upload_token: uploadToken, expires_at: new Date(now + UPLOAD_TTL_MS).toISOString() }
}

/** Место по токену: чужой, старый и уже потраченный токен — отказ до разбора тела. */
export async function uploadOf(db: Db, runId: string, token: string, now: number) {
  const [upload] = await db
    .select({ upload: localUploads, taken: runs.id, privateReports: keys.privateReports })
    .from(localUploads)
    .innerJoin(keys, and(eq(keys.id, localUploads.keyId), isNull(keys.revokedAt)))
    .leftJoin(runs, eq(runs.id, localUploads.runId))
    .where(and(eq(localUploads.runId, runId), eq(localUploads.tokenHash, await sha256Hex(token))))
    .limit(1)
  if (upload === undefined || upload.upload.createdAt < now - UPLOAD_TTL_MS)
    throw new TokenRejected(410, "upload_expired", "This upload token is unknown or older than an hour: start again.")
  if (upload.taken !== null) throw alreadyUploaded()
  return { ...upload.upload, privateReports: upload.privateReports }
}

const alreadyUploaded = () => new HttpError(409, "already_uploaded", "This upload token has already taken a summary.")

/** `PUT /local-runs/:id`: закрытый прогон одной вставкой. Время — сервиса: часам отправителя верить нельзя. */
export async function acceptLocalRun(
  env: Pick<Env, "DB" | "REPORTS">,
  upload: Awaited<ReturnType<typeof uploadOf>>,
  { status, name, tags, target, summary: sent }: LocalRun,
  now: number,
): Promise<void> {
  const db = dbOf(env.DB)
  // Это ставит только сервис: присланное выдало бы чужое сравнение и время за свои.
  const {
    previous: _previous,
    noise: _noise,
    regions: _regions,
    started_at: _started,
    ended_at: _ended,
    ...summary
  } = sent
  const { origins, ...load } = target
  const spec: PublicRunSpec = {
    ...load,
    target_origin: origins[0]!,
    ...(origins.length === 1 ? {} : { target_origins: [...origins] }),
    workflows: [...target.workflows],
    region: OWN_REGION,
    source: "own_machine",
    ...(tags === undefined ? {} : { tags: [...new Set(tags)] }),
    ...(summary.generator === undefined
      ? {}
      : { machine: { cpus: summary.generator.cpus, memory_mb: summary.generator.memory_mb } }),
    ...(summary.engine === undefined ? {} : { engine: summary.engine }),
    ...(upload.privateReports ? { private_reports: true as const } : {}),
  }
  const { runId, keyId, accessKeyId, tokenHash } = upload
  const facts = runFactsOf(spec)
  const summaryKey = await putSummary(env.REPORTS, "summaries", { keyId, runId }, summary)
  const run = db.insert(runs).select(
    db
      .select(
        rowFields(runs, {
          id: runId,
          keyId,
          accessKeyId,
          idempotencyKey: `local:${runId}`,
          spec: JSON.stringify(spec),
          specHash: tokenHash,
          runTokenHash: tokenHash,
          // Колонка требует цену больше нуля; у прогона с `source` её не показывают (priceOf).
          price: 1,
          status,
          ...(name === undefined ? {} : { name }),
          summaryKey,
          ...summaryNumbersOf(summary),
          createdAt: now,
          chargedAt: now,
          finishedAt: now,
          seq: sql`${db
            .select({ next: sql`coalesce(${max(runs.seq)}, 0) + 1` })
            .from(runs)
            .where(eq(runs.keyId, keyId))}`,
          ...facts.columns,
        }),
      )
      .from(keys)
      .where(and(eq(keys.id, keyId), isNull(keys.revokedAt))),
  )
  try {
    await db.batch([run, ...factInserts(db, runId, facts, { hosts: [], requestRate: 0 })])
  } catch (error) {
    await dropUnlinked(env.REPORTS, summaryKey)
    // Второй запрос с тем же токеном успел раньше: прогон с этим id уже есть.
    if (String(error).includes("UNIQUE")) throw alreadyUploaded()
    throw error
  }
  await settleOutcomes(env, db, runId)
}
