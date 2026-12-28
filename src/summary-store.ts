// Сводки прогонов и их машин лежат в R2, а в D1 — ключ объекта: `runs.summary_key` и
// `run_parts.summary_key`. Объект пишется раньше ссылки на него и потом не меняется: у каждой записи свой ключ.
import { asc, eq, inArray } from "drizzle-orm"
import { runParts, runs, type Db } from "./db"
import { HttpError } from "./http"
import type { Summary } from "./schema"
import { summaryOrNull } from "./stored"

/** Сводка прогона хранится до удаления аккаунта, сводка машины — 30 дней (правило бакета): после склейки она не нужна. */
type Kind = "summaries" | "part-summaries"

/** Очерк сценария прогона (`shared/analysis/scenario.ts`): хранится, сколько и сводка. */
export const scenarioKeyOf = (run: { readonly keyId: string; readonly id: string }) =>
  `scenarios/${run.keyId}/${run.id}.json`

/** Хозяин объекта: по `keyId` в начале ключа сводки аккаунта удаляются все разом. */
type Owner = { readonly keyId: string; readonly runId: string }

/** R2 не ответил: причина — в лог, наружу 503. */
function storageUnavailable(event: string, runId: string, cause: unknown, what: "saved to" | "read from"): HttpError {
  console.error(JSON.stringify({ event, run_id: runId, cause: String(cause) }))
  return new HttpError(503, "storage_unavailable", `The run's result could not be ${what} storage: retry shortly.`)
}

/** Положить сводку новым объектом; ответ — его ключ для D1. */
export async function putSummary(bucket: R2Bucket, kind: Kind, owner: Owner, summary: Summary): Promise<string> {
  const key = `${kind}/${owner.keyId}/${owner.runId}/${crypto.randomUUID()}.json`
  await bucket
    .put(key, JSON.stringify(summary), { httpMetadata: { contentType: "application/json" } })
    .catch((error) => {
      throw storageUnavailable("summary_write_failed", owner.runId, error, "saved to")
    })
  return key
}

/**
 * Удалить объект, на который D1 не сослался: условная запись ключа никого не нашла. По другим исходам удалять нельзя —
 * ссылка могла записаться. Сбой оставляет лишний объект, которого никто не видит.
 */
export async function dropUnlinked(bucket: R2Bucket, key: string): Promise<void> {
  await bucket
    .delete(key)
    .catch((error) => console.log(JSON.stringify({ event: "summary_orphan", key, cause: String(error) })))
}

/**
 * Сводка строки прогона или машины. null — её нет, объект пропал или испорчен (событие `summary_unreadable`): одна
 * такая сводка не роняет кабинет и сравнение. R2 не ответил — 503: это не то же, что прогон без результата.
 */
export async function readSummary(
  bucket: R2Bucket,
  row: { readonly summaryKey: string | null },
  runId: string,
): Promise<Summary | null> {
  if (row.summaryKey === null) return null
  const text = await bucket
    .get(row.summaryKey)
    .then((object) => object?.text())
    .catch((error) => {
      throw storageUnavailable("summary_read_failed", runId, error, "read from")
    })
  if (text === undefined) {
    console.log(JSON.stringify({ event: "summary_unreadable", run_id: runId, cause: "the object is missing" }))
    return null
  }
  return summaryOrNull(text, runId)
}

export const summaryOfRun = (
  bucket: R2Bucket,
  run: { readonly id: string; readonly summaryKey: string | null },
): Promise<Summary | null> => readSummary(bucket, run, run.id)

/** Ключи сводок аккаунта из D1: прогоны переносили между счетами вручную, и `keyId` в ключе бывает прежним. */
export async function summaryKeysOf(db: Db, keyId: string): Promise<string[]> {
  const [ofRuns, ofParts] = await Promise.all([
    db.select({ key: runs.summaryKey }).from(runs).where(eq(runs.keyId, keyId)).orderBy(asc(runs.id)),
    db
      .select({ key: runParts.summaryKey })
      .from(runParts)
      .innerJoin(runs, eq(runs.id, runParts.runId))
      .where(eq(runs.keyId, keyId)),
  ])
  return [...ofRuns, ...ofParts].flatMap(({ key }) => (key === null ? [] : [key]))
}

/** Параметров в одном запросе D1 — до 100. */
const KEYS_PER_QUERY = 90

/** Какие из этих объектов ещё нужны строкам D1. */
export async function linkedSummaries(db: Db, names: ReadonlyArray<string>): Promise<Set<string>> {
  const linked = new Set<string>()
  for (let i = 0; i < names.length; i += KEYS_PER_QUERY) {
    const chunk = names.slice(i, i + KEYS_PER_QUERY)
    const [ofRuns, ofParts] = await db.batch([
      db.select({ key: runs.summaryKey }).from(runs).where(inArray(runs.summaryKey, chunk)),
      db.select({ key: runParts.summaryKey }).from(runParts).where(inArray(runParts.summaryKey, chunk)),
    ])
    for (const { key } of [...ofRuns, ...ofParts]) if (key !== null) linked.add(key)
  }
  return linked
}

/** Префиксы сводок аккаунта: под ними и объекты, на которые D1 так и не сослался. */
export const summaryPrefixesOf = (keyId: string): string[] => [`summaries/${keyId}/`, `part-summaries/${keyId}/`]

/** R2 удаляет до 1000 объектов за вызов. */
const DELETE_CHUNK = 100

export const deleteObjects = async (bucket: R2Bucket, names: ReadonlyArray<string>) => {
  for (let i = 0; i < names.length; i += DELETE_CHUNK) await bucket.delete(names.slice(i, i + DELETE_CHUNK))
}

/** Удалить всё под префиксом, кроме `keep`: R2 отдаёт до 1000 объектов за раз. */
export async function deletePrefix(bucket: R2Bucket, prefix: string, keep?: (names: string[]) => Promise<Set<string>>) {
  let cursor: string | undefined
  do {
    const page: R2Objects = await bucket.list({ prefix, ...(cursor === undefined ? {} : { cursor }) })
    const names = page.objects.map((object) => object.key)
    const kept = await keep?.(names)
    await deleteObjects(
      bucket,
      names.filter((name) => kept?.has(name) !== true),
    )
    cursor = page.truncated ? page.cursor : undefined
  } while (cursor !== undefined)
}
