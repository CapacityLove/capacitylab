// Протокол живого хода многомашинного прогона (openspec: live-run-coordinator, online-run-diagnostics).
// Чистые типы и схемы кадра capacitylab.bucket/1; I/O живёт в RunCoordinator (src/coordinator.ts).
import type { ControlOrder } from "./live-control"
import { Schema } from "effect"
import { PLAN_OPERATIONS_MAX } from "./load-plan"
import { Histogram } from "./analysis/summary"
import { text } from "./schema-fields"

const num = Schema.Finite
const count = Schema.Int.check(Schema.isGreaterThanOrEqualTo(0))
/** Имя из плана (ступень, транзакция, операция): id плана — до 128 символов. */
const name = text(128)
/** Счёты по причинам и типам медиа: классы ошибок движка, а не произвольные ключи. */
const counts = Schema.Record(name, count).check(Schema.isMaxProperties(128))

/** Кадр части, байт: замеры пятидесяти машин за секунду должны уместиться в памяти координатора. */
export const FRAME_MAX_BYTES = 256 * 1024

export const PartSecondBucket = Schema.Struct({
  k: Schema.Int,
  stage_id: name,
  sent: count,
  failed: count,
  in_flight_avg: Schema.optionalKey(num),
  dispatch_delay_p99_ms: Schema.optionalKey(num),
  latency_hist: Schema.optionalKey(Histogram),
  ops: Schema.optionalKey(
    Schema.Array(
      Schema.Struct({
        i: Schema.Int,
        operation: Schema.optionalKey(name),
        sent: count,
        failed: count,
        reasons: Schema.optionalKey(counts),
      }),
    ).check(Schema.isMaxLength(PLAN_OPERATIONS_MAX)),
  ),
  media_failed: Schema.optionalKey(counts),
  /** Замеры полок за секунду: их пишет и читает движок, координатор только передаёт ведущей части. */
  evidence: Schema.optionalKey(Schema.Unknown),
})
export type PartSecondBucket = typeof PartSecondBucket.Type

export const BucketHealth = Schema.Struct({
  cpu_pct: num,
  rss_mb: num,
  sched_p99_ms: num,
  /** Самый занятый поток движка, % ядра. */
  thread_pct: Schema.optionalKey(num),
})
export type BucketHealth = typeof BucketHealth.Type

/** Решение ведущей части о ступенях; момент назначает координатор, один для всех частей. */
const StageOrder = Schema.Struct({
  cut: Schema.optionalKey(name),
  end: Schema.optionalKey(name),
  cancel_streams: Schema.optionalKey(Schema.Boolean),
  /** Нагрузка кончается на этой ступени. */
  last: Schema.optionalKey(Schema.Boolean),
  next: Schema.optionalKey(Schema.Struct({ index: count, rate_milli: count })),
})
export type StageOrder = typeof StageOrder.Type

export const BucketFrame = Schema.Struct({
  schema: Schema.Literal("capacitylab.bucket/1"),
  part: Schema.Int,
  seq: Schema.Int,
  watermark: Schema.Int,
  buckets: Schema.Array(PartSecondBucket),
  health: BucketHealth,
  /** Закрытые ступени с вердиктом, решение и последняя полученная секунда замеров — только от ведущей части. */
  stages: Schema.optionalKey(Schema.Array(Schema.Unknown)),
  order: Schema.optionalKey(StageOrder),
  judged: Schema.optionalKey(Schema.Int),
})
export type BucketFrame = typeof BucketFrame.Type

export type CoordinatorCommand =
  /** Команда человека на ходу; `effective_at_ms` — как у ступеней. */
  | (ControlOrder & { readonly type: "control"; readonly effective_at_ms: number })
  | { readonly type: "sync_ack"; readonly client_send_ms: number; readonly server_ms: number }
  | {
      readonly type: "start"
      readonly t0_ms: number
      /** Часть судит ступени за весь прогон. */
      readonly leads: boolean
      readonly setup_outputs?: Record<string, Record<string, unknown>>
      /** Пауза между опросами, 200–1000 мс; без неё — 200. Прежний движок поля не знает и опрашивает по-прежнему. */
      readonly poll_ms?: number
    }
  /** Замеры за секунду `k` от начала нагрузки: одна сумма всех частей; `missing` в ней — скольких не хватает. */
  | { readonly type: "evidence"; readonly k: number; readonly parts: ReadonlyArray<unknown> }
  | { readonly type: "drain"; readonly reason: string; readonly deadline_ms: number; readonly grace_ms?: number }
  | { readonly type: "submit_result"; readonly deadline_ms: number }
  | { readonly type: "refused"; readonly reason?: string }
  | { readonly type: "run_setup" }
  | {
      readonly type: "run_teardown"
      readonly setup_outputs?: Record<string, Record<string, unknown>>
      readonly budget_ms: number
    }
  | {
      readonly type: "stage"
      readonly index: number
      readonly total_rate_milli: number
      /** Абсолютный Unix epoch ms, выровненный на целую секунду от t0_ms. */
      readonly effective_at_ms: number
    }
  | {
      readonly type: "cut_stage"
      readonly stage_id: string
      /** Абсолютный Unix epoch ms, выровненный на целую секунду от t0_ms. */
      readonly effective_at_ms: number
      readonly cancel_streams?: boolean
      readonly last?: boolean
      readonly end?: string
    }
