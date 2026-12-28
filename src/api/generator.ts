// Генератор (группа generator в shared/api.ts).
import { HttpApiBuilder } from "effect/http-api"
import { acceptPartResult, claimPartJob, partByToken } from "../parts"
import { HttpError, sha256Hex, TokenRejected } from "../http"
import { CAPTURE_MAX_BYTES } from "../../shared/program/capture-files"
import { putCapture } from "../capture-store"
import { Api } from "../../shared/api"
import { acceptProgress, PROGRESS_MAX_BYTES } from "../runs"
import { readCapped, readJson, Summary } from "../schema"
import { LOG_PACKET_MAX_BYTES, LogPacket } from "../../shared/analysis/run-journal"
import { addToJournal } from "../journal-store"
import { DEBUG_MAX_BYTES, debugTooLarge, FAILURES_MAX_BYTES, putDebugJournal, putFailureSamples } from "../debug-store"
import { Schema } from "effect"
import { seriesChecked, SUMMARY_MAX_BYTES } from "../../shared/analysis/summary"
import { runWithToken } from "./context"
import { coordinatorStub } from "../coordinator"
import { findRun, hasParts, presentRun, specOf } from "../runs"
import { acceptLocalRun, uploadOf } from "../local-runs"
import { LOCAL_RUN_FACTS_BYTES, LocalRun } from "../../shared/local-run"

// ── Генератор (одноразовый токен машины) ─────────────────────────────────
// Любая машина — часть прогона: токен узнаётся по части. У прогона на одной машине
// токен части и есть токен прогона.

/** Столько символов последней ошибки генератора (x-capacitylab-error) сохраняется. */
const GENERATOR_ERROR_MAX_CHARS = 300

const notWaiting = () => new TokenRejected(410, "job_unavailable", "No job: the run is not waiting for a generator.")
const notExpected = () => new TokenRejected(409, "result_not_expected", "Result rejected: the run is not in progress.")

export const GeneratorLive = HttpApiBuilder.group(Api, "generator", (handlers) =>
  handlers
    .handle("job", ({ params }) =>
      runWithToken(async ({ env, credits, now }, token) => {
        const part = await partByToken(env.DB, params.id, token)
        if (part === undefined) throw notWaiting()
        return claimPartJob(env, credits, part, now)
      }),
    )
    // Снимок движка прогона на одной машине; ответ несёт команду stop, если прогон попросили остановить.
    .handleRaw("progress", ({ params }) =>
      runWithToken(async ({ request, env, credits, now }, token) => {
        const snapshot = await readJson(request, Schema.Record(Schema.String, Schema.Unknown), {
          maxBytes: PROGRESS_MAX_BYTES,
        })
        return acceptProgress(env, credits, { runId: params.id, tokenHash: await sha256Hex(token) }, snapshot, now)
      }),
    )
    .handleRaw("debug", ({ params, query }) =>
      runWithToken(async ({ request, env, db }, token) => {
        const part = await partByToken(env.DB, params.id, token)
        const run = part === undefined ? null : await findRun(db, params.id)
        if (part === undefined || run === null || run.finishedAt !== null) throw notExpected()
        const max = query.kind === "failures" ? FAILURES_MAX_BYTES : DEBUG_MAX_BYTES
        const body = await readCapped(request, max, debugTooLarge(max))
        await (query.kind === "failures"
          ? putFailureSamples(env.REPORTS, run, part.part, body)
          : putDebugJournal(env.REPORTS, run, body))
        return { ok: true as const }
      }),
    )
    .handleRaw("putCapture", ({ params, query }) =>
      runWithToken(async ({ request, env, db }, token) => {
        const part = await partByToken(env.DB, params.id, token)
        const run = part === undefined ? null : await findRun(db, params.id)
        if (part === undefined || run === null || run.finishedAt !== null) throw notExpected()
        const body = await readCapped(
          request,
          CAPTURE_MAX_BYTES,
          () => new HttpError(413, "body_too_large", `The file is larger than ${CAPTURE_MAX_BYTES} bytes.`),
        )
        await putCapture(env.REPORTS, run, { name: params.name, part: part.part, format: query.format }, body)
        return { ok: true as const }
      }),
    )
    .handleRaw("log", ({ params }) =>
      runWithToken(async ({ request, env, db }, token) => {
        const part = await partByToken(env.DB, params.id, token)
        const run = part === undefined ? null : await findRun(db, params.id)
        if (part === undefined || run === null || run.finishedAt !== null) throw notExpected()
        const packet = await readJson(request, LogPacket, {
          onExcessProperty: "ignore",
          maxBytes: LOG_PACKET_MAX_BYTES,
        })
        await addToJournal(env.REPORTS, run, part.part, packet)
        return { ok: true as const }
      }),
    )
    .handleRaw("localRun", ({ params }) =>
      runWithToken(async ({ request, env, db, origins, now }, token) => {
        const upload = await uploadOf(db, params.id, token, now)
        await acceptLocalRun(
          env,
          upload,
          await readJson(request, LocalRun, { maxBytes: SUMMARY_MAX_BYTES + LOCAL_RUN_FACTS_BYTES }),
          now,
        )
        const { id, status_url, report_url } = presentRun((await findRun(db, params.id))!, origins, null)
        return { id, status_url, report_url }
      }),
    )
    .handleRaw("result", ({ params, headers }) =>
      runWithToken(async ({ request, env, db, launcher, credits, now, defer }, token) => {
        // Токен проверяется до разбора тела: этот адрес не ограничен по частоте, и чужой запрос не должен
        // стоить разбора полумегабайтной сводки по схеме.
        const part = await partByToken(env.DB, params.id, token)
        if (part === undefined) throw notExpected()
        // Игнорируем лишние поля в сводке генератора, чтобы новые образы не ломались об старый Worker.
        // Сводка со ступенями и ошибками по шагам бывает больше 64 КБ по умолчанию.
        // Испорченные ряды транзакций и операций убираются до схемы: сводка принимается без них (`live-series`).
        const summary = await readJson(request, Summary, {
          onExcessProperty: "ignore",
          maxBytes: SUMMARY_MAX_BYTES,
          prepare: seriesChecked,
        })
        // Код выхода генератора и его последняя ошибка; без этих заголовков прогон считается завершившимся нормально.
        const exitHeader = headers["x-capacitylab-exit-code"] ?? "0"
        const exitCode = /^\d{1,3}$/.test(exitHeader) && Number(exitHeader) <= 255 ? Number(exitHeader) : 0
        const reason = (headers["x-capacitylab-error"] ?? "")
          .replace(/[^A-Za-z0-9 :._,()/=-]/g, "")
          .slice(0, GENERATOR_ERROR_MAX_CHARS)
        const exit = { exitCode, ...(reason ? { reason } : {}) }
        const runRow = await findRun(db, params.id)
        if (runRow !== null && hasParts(specOf(runRow))) {
          await coordinatorStub(env, params.id).submitResult(params.id, part.part, summary, exit)
        } else {
          await acceptPartResult(env, launcher, credits, part, summary, now, exit, defer)
        }
        return { ok: true as const }
      }),
    ),
)
