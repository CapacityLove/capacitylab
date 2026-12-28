// Файл сырых запросов (`output.raw-samples`): что в него попадает и сколько места ему дано. Имена полей — те же, что у
// движка (src/plan/samples.blood): метки и метаданные идут за ними как `label.<имя>` и `meta.<имя>`.
import { Schema } from "effect"
import { intBetween, text } from "../schema-fields"

export const SAMPLE_FIELDS = [
  "t",
  "stage",
  "workflow",
  "step",
  "iteration",
  "attempt",
  "method",
  "path",
  "status",
  "reason",
  "ms",
  "intended_ms",
  "dns_ms",
  "connect_ms",
  "tls_ms",
  "ttfb_ms",
  "download_ms",
  "body_in",
  "new_conn",
  "trace_id",
  "in_flight",
  "role",
  "kept_by",
]
const MIB = 1024 * 1024
export const SAMPLES_MAX_BYTES = 1024 * MIB
/** Не больше стольких на прогон; у файла предел тот же. */
const bytes = intBetween(MIB, 50 * 1024 * MIB)

export const samplesSchema = Schema.Struct({
  /** Без имени файла: у `--samples` формат называет расширение. */
  format: Schema.optionalKey(Schema.Literals(["jsonl", "csv"])),
  share: Schema.optionalKey(Schema.Finite.check(Schema.isBetween({ minimum: 0.0001, maximum: 1 }))),
  only: Schema.optionalKey(
    Schema.Union([Schema.Literals(["all", "errors"]), Schema.Struct({ slowerThanMs: intBetween(1, 3_600_000) })]),
  ),
  steps: Schema.optionalKey(Schema.Array(text(128)).check(Schema.isMinLength(1), Schema.isMaxLength(200))),
  fields: Schema.optionalKey(
    Schema.Array(text(128))
      .check(Schema.isMinLength(1), Schema.isMaxLength(64))
      .check(
        Schema.makeFilter((fields) => {
          const wrong = fields.find((name) => !SAMPLE_FIELDS.includes(name) && !/^(?:label|meta)\../u.test(name))
          return (
            wrong === undefined ||
            `There is no field "${wrong}": ${SAMPLE_FIELDS.join(", ")}, label.<name> or meta.<name>`
          )
        }),
      ),
  ),
  maxBytes: Schema.optionalKey(bytes),
  split: Schema.optionalKey(
    Schema.Struct({ bytes: Schema.optionalKey(bytes), seconds: Schema.optionalKey(intBetween(10, 86_400)) }),
  ),
})
export type Samples = typeof samplesSchema.Type
