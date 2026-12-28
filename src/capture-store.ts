// Файлы из полученных значений (`captures`) в R2: по объекту на машину, вместе их сводит чтение. Живут, как отчёт: до
// удаления прогона или счёта. Отдаются только ключу прогона, по публичной ссылке их нет.
import { HttpError } from "./http"
import { deletePrefix } from "./summary-store"

type Owner = Readonly<{ id: string; keyId: string }>
export type CaptureFormat = "csv" | "jsonl"

export const capturesPrefixOf = (keyId: string): string => `captures/${keyId}/`
const runPrefix = (run: Owner): string => `${capturesPrefixOf(run.keyId)}${run.id}/`
const filePrefix = (run: Owner, name: string): string => `${runPrefix(run)}${name}/`

const unavailable = (run: Owner, cause: unknown): HttpError => {
  console.error(JSON.stringify({ event: "capture_storage", run_id: run.id, cause: String(cause) }))
  return new HttpError(503, "storage_unavailable", "The storage of the run's files does not answer: retry shortly.")
}

export async function putCapture(
  bucket: R2Bucket,
  run: Owner,
  file: Readonly<{ name: string; part: number; format: CaptureFormat }>,
  body: string,
): Promise<void> {
  await bucket
    .put(`${filePrefix(run, file.name)}${String(file.part).padStart(4, "0")}.${file.format}`, body, {
      httpMetadata: { contentType: file.format === "csv" ? "text/csv" : "application/x-ndjson" },
    })
    .catch((error) => {
      throw unavailable(run, error)
    })
}

/** Файл целиком: у CSV первая строка каждой машины — столбцы, и остаётся она одна. */
export async function readCapture(bucket: R2Bucket, run: Owner, name: string): Promise<string> {
  try {
    const { objects } = await bucket.list({ prefix: filePrefix(run, name) })
    const texts: string[] = []
    for (const { key } of objects) {
      const text = (await (await bucket.get(key))?.text()) ?? ""
      texts.push(texts.length > 0 && key.endsWith(".csv") ? text.slice(text.indexOf("\n") + 1) : text)
    }
    if (objects.length > 0) return texts.join("")
  } catch (error) {
    throw unavailable(run, error)
  }
  throw new HttpError(404, "capture_not_found", `This run has no file \`${name}\`: its summary lists \`captures\`.`)
}

export const deleteCaptures = (bucket: R2Bucket, run: Owner) => deletePrefix(bucket, runPrefix(run))
