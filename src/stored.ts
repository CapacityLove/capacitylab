// Чтение JSON-колонок D1 через Effect Schema. Испорченная строка бросает ошибку, как прежде
// бросал JSON.parse. Сводки и runs.spec лежат с любой прошлой версии генератора и Worker:
// у них проверяется только, что это объект (shared/json-readers.ts).
import { Schema } from "effect"
import { jsonReader as reader, looseObject, looseObjectReader } from "../shared/json-readers"
import { RunRequest, StoredSummary, type Summary } from "./schema"
import { SpecRef } from "./spec-store"
import type { ProgramState } from "./program"
import type { PublicRunSpec, StoredJobPayload } from "./runs"
import type { TestWindow } from "./windows"
import type { LoadPlan } from "../shared/load-plan"

/**
 * План в D1 уже прошёл проверку при приёме (или пересчитан сервером): здесь — объект или ссылка на R2.
 * Прежний формат задания до задачи 13b больше не встречается в scheduled_runs (проверено по D1, #517).
 */
const StoredPlan = Schema.Union([SpecRef, looseObject<LoadPlan>()])
const Strings = Schema.Array(Schema.String)
const Secrets = Schema.Record(Schema.String, Schema.String)

/** Объект сводки в R2 (src/summary-store.ts): только summary/2. */
const summaryOf: (json: string) => Summary = reader(StoredSummary)

/**
 * Сводка для списков, видов и сравнения: одна испорченная или не summary/2 сводка не должна ронять GET /runs,
 * кабинет и сравнение для всего ключа. Её заменяет null, а оператор видит событие `summary_unreadable` в логе.
 */
export function summaryOrNull(json: string, runId: string): Summary | null {
  try {
    return summaryOf(json)
  } catch (error) {
    console.log(JSON.stringify({ event: "summary_unreadable", run_id: runId, cause: String(error).slice(0, 200) }))
    return null
  }
}

/** `runs.spec`. */
export const runSpecOf: (json: string) => PublicRunSpec = looseObjectReader<PublicRunSpec>()

/** `runs.job_payload`. */
export const jobPayloadOf: (json: string) => StoredJobPayload = reader(
  Schema.Struct({
    run_id: Schema.String,
    plan: StoredPlan,
    secrets: Schema.optionalKey(Secrets),
  }),
)

/** `scheduled_runs.request`: запрос без расписания; spec — план или ссылка на R2. */
export const storedRequestOf: (json: string) => Omit<RunRequest, "spec"> & { spec: LoadPlan | SpecRef } = reader(
  Schema.Struct({ ...RunRequest.fields, spec: StoredPlan }),
)

/** `scheduled_runs.program`. */
export const programOf: (json: string) => ProgramState = reader(
  Schema.Struct({
    steps: Schema.Array(
      Schema.Struct({
        kind: Schema.Literals(["confirm", "soak"]),
        ratio: Schema.Finite,
        spec: StoredPlan,
        mix: Schema.Record(Schema.String, Schema.Finite),
        maxVUs: Schema.optionalKey(Schema.Finite),
        secrets: Schema.optionalKey(Secrets),
      }),
    ),
    rate: Schema.optionalKey(Schema.Finite),
    base: Schema.Struct({
      region: RunRequest.fields.region,
      regions: RunRequest.fields.regions,
      tags: RunRequest.fields.tags,
      machines: RunRequest.fields.machines,
      max_price_credits: RunRequest.fields.max_price_credits,
      allow_overlap: RunRequest.fields.allow_overlap,
      client: RunRequest.fields.client,
    }),
  }),
)

/** `keys.allowed_hosts` и прочие JSON-массивы строк. */
export const stringsOf: (json: string) => readonly string[] = reader(Strings)

/** `test_windows.windows`. */
export const storedWindowsOf: (json: string) => readonly TestWindow[] = reader(
  Schema.Array(Schema.Struct({ days: Schema.Array(Schema.Finite), from: Schema.Finite, to: Schema.Finite })),
)
