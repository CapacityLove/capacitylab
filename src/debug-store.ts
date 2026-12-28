// Журнал разового прогона (`run --debug`) и образцы провалов (`capture`) в R2: 7 дней (правило бакета), только хозяину
// прогона. Журнал — один объект, образцы — по объекту на машину: сводит их чтение, поэтому машины друг друга не ждут.
// В D1 о нём ничего нет: его стирает удаление прогона (src/run-delete.ts), а удаление аккаунта — весь его префикс.
import type { Summary } from "../shared/analysis/summary"
import { addSamples, NO_SAMPLES, renderSamples, samplesTotals, type FailureSamples } from "./failure-samples"
import { HttpError } from "./http"

/** Столько журнал живёт: правило бакета удаляет объект не точно в срок, поэтому старый не отдаётся и до удаления. */
const DEBUG_TTL_MS = 7 * 24 * 60 * 60_000
/** Предел движка на журнал (`journal_bytes`). */
export const DEBUG_MAX_BYTES = 10 * 1024 * 1024
/** Три файла по 4 МиБ: ведущая машина шлёт вместе образцы setup, нагрузки и teardown. */
export const FAILURES_MAX_BYTES = 12 * 1024 * 1024

type Owner = { readonly id: string; readonly keyId: string }

export const debugPrefixOf = (keyId: string): string => `debug/${keyId}/`
export const journalKeyOf = (run: Owner): string => `${debugPrefixOf(run.keyId)}${run.id}/journal.jsonl`

const failuresPrefix = (run: Owner): string => `${debugPrefixOf(run.keyId)}${run.id}/failures-`

export const debugTooLarge = (max_bytes: number) => () =>
  new HttpError(413, "body_too_large", `The debug journal is larger than ${max_bytes} bytes.`, { max_bytes })

const unavailable = (run: Owner, cause: unknown): HttpError => {
  console.error(JSON.stringify({ event: "debug_journal_storage", run_id: run.id, cause: String(cause) }))
  return new HttpError(503, "storage_unavailable", "The debug journal's storage does not answer: retry shortly.")
}

export async function putDebugJournal(bucket: R2Bucket, run: Owner, journal: string): Promise<void> {
  await bucket
    .put(journalKeyOf(run), journal, { httpMetadata: { contentType: "application/x-ndjson" } })
    .catch((error) => {
      throw unavailable(run, error)
    })
}

export async function putFailureSamples(bucket: R2Bucket, run: Owner, part: number, samples: string): Promise<void> {
  await bucket
    .put(`${failuresPrefix(run)}${part}.jsonl`, samples, { httpMetadata: { contentType: "application/x-ndjson" } })
    .catch((error) => {
      throw unavailable(run, error)
    })
}

/** Образцы всех машин вместе. Файлы читаются по одному: вместе они не поместились бы в память. */
async function failureSamplesOf(bucket: R2Bucket, run: Owner, now: number): Promise<FailureSamples> {
  const { objects } = await bucket.list({ prefix: failuresPrefix(run) })
  let samples = NO_SAMPLES
  for (const { key, uploaded } of objects) {
    if (uploaded.getTime() + DEBUG_TTL_MS <= now) continue
    samples = addSamples(samples, (await (await bucket.get(key))?.text()) ?? "")
  }
  return samples
}

/** `captured` прогона из нескольких машин; хранилище не ответило — undefined: сводка важнее. */
export const capturedOf = (bucket: R2Bucket, run: Owner, now: number): Promise<Summary["captured"]> =>
  failureSamplesOf(bucket, run, now).then(samplesTotals, (error) => {
    unavailable(run, error)
    return undefined
  })

export async function readFailureSamples(bucket: R2Bucket, run: Owner, now: number): Promise<string> {
  const samples = await failureSamplesOf(bucket, run, now).catch((error) => {
    throw unavailable(run, error)
  })
  if (samples.header === undefined)
    throw new HttpError(
      404,
      "debug_not_found",
      "This run has no captured failures: they are kept for 7 days when a step has `capture`.",
    )
  return renderSamples(samples)
}

export async function readDebugJournal(bucket: R2Bucket, run: Owner, now: number): Promise<string> {
  const object = await bucket.get(journalKeyOf(run)).catch((error) => {
    throw unavailable(run, error)
  })
  if (object === null || object.uploaded.getTime() + DEBUG_TTL_MS <= now)
    throw new HttpError(
      404,
      "debug_not_found",
      "This run has no debug journal: only a run started with --debug has one, for 7 days.",
    )
  return object.text().catch((error) => {
    throw unavailable(run, error)
  })
}
